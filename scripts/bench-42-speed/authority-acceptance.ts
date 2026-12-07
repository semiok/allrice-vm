import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { check } from './contracts.ts';
import type { Sample } from './bench-42-report.ts';
import { type postgresAttribution, readTraceEvents } from './trace-report.ts';

export const authoritySinks = [
  'http-body',
  'ws-mux',
  'directory',
  'model-delta',
  'native-terminal',
] as const;
export type AuthoritySink = (typeof authoritySinks)[number];

type Receipt = Readonly<
  | { kind: 'native-start' | 'revoke-committed' | 'backpressure' }
  | { kind: 'worker-handoff' }
  | { kind: 'handoff'; ordinal: number; terminal?: true }
>;
export type AuthoritySample = Readonly<{
  sink: AuthoritySink;
  revoked: boolean;
  expectedNativeStarts: number;
  expectedItems: number;
  expectedTerminal: boolean;
  backpressured: boolean;
  receipts: readonly Receipt[];
}>;

/** Events are appended by the owner of the corresponding commit or enqueue.
 * Receipt order is causal. Different hosts' wall clocks cannot order them. */
export function verifyAuthoritySample(sample: AuthoritySample) {
  const commits = sample.receipts.flatMap(({ kind }, index) =>
    kind === 'revoke-committed' ? [index] : [],
  );
  check(commits.length === Number(sample.revoked), 'authority_commit_receipt');
  const handoffs = sample.receipts.flatMap((receipt, index) =>
    receipt.kind === 'handoff' ? [{ ...receipt, index }] : [],
  );
  const workerHandoffs = sample.receipts.flatMap((receipt, index) =>
    receipt.kind === 'worker-handoff' ? [index] : [],
  );
  const oldGrantHandoffs = [
    ...handoffs.map(({ index }) => index),
    ...workerHandoffs,
  ].filter((index) => commits[0] !== undefined && index > commits[0]).length;
  check(workerHandoffs.length > 0, 'authority_missing_worker_handoff');
  check(oldGrantHandoffs === 0, 'authority_handoff_after_commit');
  check(
    handoffs.every(({ ordinal }, index) => ordinal === index),
    'authority_handoff_order',
  );
  check(
    handoffs.filter(({ terminal }) => !terminal).length ===
      sample.expectedItems,
    'authority_item_count',
  );
  check(
    handoffs.filter(({ terminal }) => terminal).length ===
      Number(sample.expectedTerminal) &&
      (!sample.expectedTerminal || handoffs.at(-1)?.terminal === true),
    'authority_terminal_count',
  );
  check(
    sample.receipts.filter(({ kind }) => kind === 'native-start').length ===
      sample.expectedNativeStarts,
    'authority_duplicate_native_execution',
  );
  check(
    !sample.backpressured ||
      sample.receipts.some(({ kind }) => kind === 'backpressure'),
    'authority_missing_backpressure_receipt',
  );
  return { sink: sample.sink, revoked: sample.revoked, oldGrantHandoffs };
}

export function verifyAuthorityAcceptance(samples: readonly AuthoritySample[]) {
  for (const sink of authoritySinks) {
    check(
      samples.some((sample) => sample.sink === sink && !sample.revoked),
      'authority_missing_control',
    );
    check(
      samples.some((sample) => sample.sink === sink && sample.revoked),
      'authority_missing_revocation',
    );
  }
  return samples.map(verifyAuthoritySample);
}

type WindowCase = 'chat-c1' | 'chat-c4' | 'schedule-c4';
const budget = {
  'chat-c1': { reads: 1_500, opens: 210, concurrency: 1 },
  'chat-c4': { reads: 3_000, opens: 240, concurrency: 4 },
  'schedule-c4': { reads: 5_000, opens: 420, concurrency: 4 },
} satisfies Record<
  WindowCase,
  { reads: number; opens: number; concurrency: number }
>;

export function verifyAuthorityPublicationWindows(
  kind: WindowCase,
  attribution: ReturnType<typeof postgresAttribution>,
  submissions: Sample[],
  events: Parameters<typeof postgresAttribution>[0],
) {
  const limits = budget[kind];
  check(limits, 'authority_unknown_counter_window');
  const runs = submissions.filter(
    (sample) => sample.engine === 'allrice' && sample.phase === 'measure',
  );
  const scenario = kind === 'schedule-c4' ? 'schedule-create' : 'chat-normal';
  check(
    runs.length === 10 &&
      new Set(runs.map(({ trace }) => trace)).size === 10 &&
      runs.every(
        (sample) =>
          sample.concurrency === limits.concurrency &&
          sample.scenario === scenario &&
          Number.isFinite(sample.browser?.promptEpochMs),
      ),
    'authority_missing_counter_submissions',
  );
  const windows = attribution.filter(({ phase }) => phase === 'measure');
  const expectedWidths = limits.concurrency === 1 ? [1] : [4, 2];
  check(
    windows.length === expectedWidths.length &&
      windows.every(
        (window, index) =>
          window.width === expectedWidths[index] &&
          window.concurrency === limits.concurrency &&
          Number.isFinite(window.fromMonoMs) &&
          Number.isFinite(window.toMonoMs) &&
          window.fromMonoMs! < window.toMonoMs! &&
          (index === 0 || windows[index - 1]!.toMonoMs! < window.fromMonoMs!) &&
          Number.isSafeInteger(window.pgLogOpened) &&
          window.pgLogOpened >= 0,
      ),
    'authority_missing_counter_window',
  );
  const shortReadAttempts = windows.reduce((total, window) => {
    const observed = events.filter(
      (event) =>
        event.atMonoMs >= window.fromMonoMs! &&
        event.atMonoMs <= window.toMonoMs!,
    );
    const attempts = observed.filter(
      (event) => event.stage === 'pg.short_read_acquire',
    );
    check(
      observed.length > 0 && attempts.length === window.shortRead.attempts,
      'authority_missing_pg_counters',
    );
    check(
      !observed.some(
        (event) =>
          event.code === '53300' ||
          event.code === 'SHORT_READ_QUEUE_FULL' ||
          (event.stage === 'pg.short_read_acquire' &&
            (event.outcome === 'queue-full' || event.reason === 'queue-full')),
      ),
      'authority_pg_queue_or_refusal',
    );
    return total + attempts.length;
  }, 0);
  // The benchmark records a separate tail-width window for C4. Each
  // window's resident backends are already open and must not be counted twice.
  const pgOpens = windows.reduce(
    (total, window) => total + window.pgLogOpened,
    0,
  );
  check(
    shortReadAttempts < limits.reads && pgOpens <= limits.opens,
    'authority_pg_budget',
  );
  return {
    submissions: runs.length,
    shortReadAttempts,
    pgOpens,
    startingPgResidents: windows[0]!.pgLogBefore,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [path] = process.argv.slice(2);
  check(path, 'authority_acceptance_receipt_path_required');
  const { samples, windows } = JSON.parse(await readFile(path, 'utf8')) as {
    samples: AuthoritySample[];
    windows: {
      kind: WindowCase;
      pgAttribution: string;
      runs: string;
      workerTrace: string;
    }[];
  };
  const receipts = verifyAuthorityAcceptance(samples);
  check(
    Array.isArray(windows) &&
      windows.length === Object.keys(budget).length &&
      new Set(windows.map(({ kind }) => kind)).size ===
        Object.keys(budget).length,
    'authority_missing_counter_matrix',
  );
  const counters = [];
  for (const { kind, pgAttribution, runs, workerTrace } of windows) {
    const [pgRows, samples, traceRows] = await Promise.all([
      readFile(pgAttribution, 'utf8'),
      readFile(runs, 'utf8'),
      readFile(workerTrace, 'utf8'),
    ]);
    const trace = await readTraceEvents(traceRows.split('\n'));
    check(!trace.invalid, 'authority_invalid_worker_trace');
    counters.push({
      kind,
      value: verifyAuthorityPublicationWindows(
        kind,
        JSON.parse(pgRows) as ReturnType<typeof postgresAttribution>,
        samples
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Sample),
        trace.events,
      ),
    });
  }
  process.stdout.write(JSON.stringify({ receipts, counters }) + '\n');
}
