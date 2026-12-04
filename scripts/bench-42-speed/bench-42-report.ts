import { random } from './contracts.ts';
import type { Engine, Options, Phase } from './contracts.ts';
import type {
  ProviderAttempt,
  ProviderReceipt,
} from './bench-42-provider-fixture.ts';
import type { A4Observation, ConnectionWindow } from './postgres.ts';

export type BrowserMarks = {
  actionEpochMs: number;
  promptEpochMs?: number;
  nativeTurnBound: boolean;
  observedElapsedMs?: number;
  firstTextMs?: number;
  nativeTerminalMonoMs?: number;
  nativeTerminalElapsedMs?: number;
  finishedMs?: number;
  finishedPaintMs?: number;
  ackMs?: number;
  foreground: boolean;
};

export type PreparationEvidence = {
  draftMatches?: boolean;
  sendEnabled?: boolean;
};

export function finishedWithin(
  marks: BrowserMarks | undefined,
  timeoutMs: number,
) {
  if (
    !marks?.foreground ||
    !marks.nativeTurnBound ||
    marks.firstTextMs === undefined ||
    marks.finishedMs === undefined ||
    marks.ackMs === undefined ||
    marks.nativeTerminalElapsedMs === undefined
  )
    return false;
  return (
    marks.firstTextMs >= 0 &&
    marks.finishedMs >= marks.firstTextMs &&
    marks.ackMs >= 0 &&
    marks.nativeTerminalElapsedMs >= 0 &&
    Math.max(marks.finishedMs, marks.ackMs, marks.nativeTerminalElapsedMs) <=
      timeoutMs
  );
}

export function overlappingSubmissions(samples: Sample[]) {
  if (samples.length <= 1) return true;
  const starts: number[] = [],
    ends: number[] = [];
  for (const { browser } of samples) {
    if (!browser?.foreground || !browser.nativeTurnBound) return false;
    const sent = browser.promptEpochMs;
    const observedEnd = browser.nativeTerminalElapsedMs;
    if (sent === undefined || observedEnd === undefined) return false;
    const end = browser.actionEpochMs + observedEnd;
    if (
      !Number.isFinite(sent) ||
      !Number.isFinite(end) ||
      sent < browser.actionEpochMs ||
      end <= sent
    )
      return false;
    starts.push(sent);
    ends.push(end);
  }
  return Math.max(...starts) < Math.min(...ends);
}

export type Sample = {
  engine: Engine;
  trace: string;
  index: number;
  phase: Phase;
  concurrency: number;
  width: number;
  order: number;
  sessionKey?: string;
  requestKey?: string;
  concurrentSubmissions?: boolean;
  providerDisconnectedMonoMs?: number;
  status: 'ok' | 'failed' | 'timeout';
  failure?: string;
  browser?: BrowserMarks;
  preparation?: PreparationEvidence;
  a4?: A4Observation;
  providerClientAttempts?: string[];
  providerClientWrites?: string[];
  provider: ProviderAttempt[];
};

export type PgWindow = ConnectionWindow & {
  concurrency: number;
  width: number;
  phase: Phase;
  engine: Engine;
};

export function accountForProviderRequests(
  samples: Sample[],
  accepted: ProviderReceipt[],
  written: ProviderReceipt[],
  started: ProviderReceipt[],
) {
  const counts = (engine: Engine) => {
    const select = (rows: ProviderReceipt[]) =>
      rows.filter((row) => row.engine === engine);
    const admissions = select(accepted);
    const writes = select(written);
    const fetches = select(started);
    const attributions = samples
      .filter((sample) => sample.engine === engine)
      .flatMap(({ provider, trace }) =>
        provider.map(({ wire }) => ({ engine, wire, trace })),
      );
    const key = ({ wire, trace }: ProviderReceipt) =>
      wire + ':' + (trace ?? '');
    const known = new Set(admissions.map(key));
    const sameIds = (rows: ProviderReceipt[]) =>
      rows.length === known.size &&
      new Set(rows.map(({ wire }) => wire)).size === known.size &&
      rows.every((row) => row.trace !== undefined && known.has(key(row)));
    return {
      accepted: admissions.length,
      written: writes.length,
      started: fetches.length,
      attributed: attributions.length,
      balanced:
        sameIds(admissions) &&
        sameIds(writes) &&
        sameIds(fetches) &&
        sameIds(attributions),
    };
  };
  const native = counts('native-dsh');
  const allrice = counts('allrice');
  return {
    nativeDsh: native,
    allrice,
    balanced: native.balanced && allrice.balanced,
  };
}

export type Pair = {
  trace: string;
  index: number;
  concurrency: number;
  width: number;
  native?: Sample;
  allrice?: Sample;
  matched: boolean;
  firstDeltaMs: number | null;
  finishedDeltaMs: number | null;
};

function at(sorted: number[], quantile: number) {
  return sorted[Math.ceil(quantile * sorted.length) - 1]!;
}

function sorted(values: number[]) {
  return values.slice().sort((a, b) => a - b);
}

export function distribution(values: number[]) {
  const ordered = sorted(values);
  return {
    n: ordered.length,
    p50: ordered.length ? at(ordered, 0.5) : null,
    p95: ordered.length ? at(ordered, 0.95) : null,
  };
}

function plannedBounds(exact: number[], censored: number[], expected: number) {
  const lower = sorted(exact.concat(censored));
  const upper = sorted(exact);
  const unavailable = Math.max(0, expected - lower.length);
  const rank = (quantile: number) => Math.ceil(expected * quantile) - 1;
  // For the low rank, place unknown values before the known bounds. For the
  // high rank, place them after exact observations. Missing ranks are unbounded.
  return {
    plannedLowerBound: {
      p50: lower[rank(0.5) - unavailable] ?? null,
      p95: lower[rank(0.95) - unavailable] ?? null,
    },
    plannedUpperBound: {
      p50: upper[rank(0.5)] ?? null,
      p95: upper[rank(0.95)] ?? null,
    },
  };
}

/** Each draw preserves all matched pairs from one independently ordered batch. */
export function bootstrap(
  batches: number[][],
  seed: number,
  iterations = 2000,
) {
  const deltas = batches.flat();
  const estimate = distribution(deltas);
  if (!deltas.length)
    return { ...estimate, batches: 0, p50Ci95: null, p95Ci95: null };
  const draw = random(seed);
  const p50: number[] = [],
    p95: number[] = [];
  for (let iteration = 0; iteration < iterations; iteration++) {
    const replicate = sorted(
      batches.flatMap(() => batches[Math.floor(draw() * batches.length)]!),
    );
    p50.push(at(replicate, 0.5));
    p95.push(at(replicate, 0.95));
  }
  const interval = (values: number[]) => {
    const ordered = sorted(values);
    return [at(ordered, 0.025), at(ordered, 0.975)] as const;
  };
  return {
    ...estimate,
    batches: batches.length,
    p50Ci95: interval(p50),
    p95Ci95: interval(p95),
  };
}

function batchDeltas(
  pairs: Pair[],
  metric: 'firstDeltaMs' | 'finishedDeltaMs',
) {
  const groups = new Map<number, number[]>();
  for (const pair of pairs) {
    const value = pair[metric];
    if (value === null) continue;
    const id = Math.floor(pair.index / pair.concurrency);
    const deltas = groups.get(id) ?? [];
    deltas.push(value);
    groups.set(id, deltas);
  }
  return [...groups.values()];
}

export function pairSamples(samples: Sample[]) {
  const slots = new Map<string, Sample[]>();
  for (const run of samples.filter((sample) => sample.phase === 'measure')) {
    const legs = slots.get(run.trace) ?? [];
    legs.push(run);
    slots.set(run.trace, legs);
  }
  return [...slots.values()]
    .map((legs): Pair => {
      const first = legs[0]!;
      const native = legs.find((leg) => leg.engine === 'native-dsh');
      const allrice = legs.find((leg) => leg.engine === 'allrice');
      const a = allrice?.provider[0],
        n = native?.provider[0];
      const matched =
        legs.length === 2 &&
        native?.status === 'ok' &&
        allrice?.status === 'ok' &&
        native.index === allrice.index &&
        native.concurrency === allrice.concurrency &&
        native.width === allrice.width &&
        native.order !== allrice.order &&
        (native.width === 1 ||
          (native.concurrentSubmissions === true &&
            allrice.concurrentSubmissions === true)) &&
        a?.historyDigest !== undefined &&
        a.historyDigest === n?.historyDigest &&
        a.historyBytes === n.historyBytes &&
        a.outputBytes === n.outputBytes &&
        a.model === n.model &&
        a.effort === n.effort &&
        a.alpn === n.alpn;
      const delta = (metric: 'firstTextMs' | 'finishedMs') => {
        const left = allrice?.browser?.[metric],
          right = native?.browser?.[metric];
        return matched && left !== undefined && right !== undefined
          ? left - right
          : null;
      };
      return {
        trace: first.trace,
        index: first.index,
        concurrency: first.concurrency,
        width: first.width,
        native,
        allrice,
        matched,
        firstDeltaMs: delta('firstTextMs'),
        finishedDeltaMs: delta('finishedMs'),
      };
    })
    .sort((a, b) => a.concurrency - b.concurrency || a.index - b.index);
}

type BrowserEndpoint = 'firstTextMs' | 'finishedMs';

export function exactBrowserEndpoint(
  sample: Sample | undefined,
  metric: BrowserEndpoint,
  timeoutMs: number,
) {
  const browser = sample?.browser;
  if (!browser?.foreground || !browser.nativeTurnBound) return;
  const value = browser[metric];
  if (
    value === undefined ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > timeoutMs
  )
    return;
  if (
    metric === 'finishedMs' &&
    (sample?.status !== 'ok' ||
      browser.firstTextMs === undefined ||
      value < browser.firstTextMs)
  )
    return;
  return value;
}

function stages(samples: Sample[], expected: number, timeoutMs: number) {
  const attempts = samples.flatMap((sample) => sample.provider);
  const claims = samples.flatMap(({ a4 }) => a4?.enqueueToClaimMs ?? []);
  const validBrowser = samples.filter(
    ({ browser }) => browser?.foreground && browser.nativeTurnBound,
  );
  const collect = (metric: (sample: Sample) => number | undefined) =>
    distribution(
      samples.flatMap((sample) => {
        const value = metric(sample);
        return value === undefined ? [] : [value];
      }),
    );
  const latency = (metric: BrowserEndpoint) => {
    const complete = samples.flatMap(
      (sample) => exactBrowserEndpoint(sample, metric, timeoutMs) ?? [],
    );
    const unfinished = Math.max(0, expected - complete.length);
    const censored = validBrowser.flatMap(({ status, browser }) =>
      status === 'timeout' &&
      (browser?.[metric] ?? Infinity) > timeoutMs &&
      browser?.observedElapsedMs !== undefined
        ? [Math.min(browser.observedElapsedMs, timeoutMs)]
        : [],
    );
    return {
      ...distribution(complete),
      unfinished,
      censored: censored.length,
      notSubmitted: Math.max(
        0,
        expected -
          samples.filter(({ requestKey }) => requestKey !== undefined).length,
      ),
      timeoutLowerBound: distribution(complete.concat(censored)),
      ...plannedBounds(complete, censored, expected),
    };
  };
  const ok = samples.filter((sample) => sample.status === 'ok').length;
  return {
    attempted: samples.length,
    expected,
    ok,
    successRate: ok / expected,
    concurrentSubmissionsUnconfirmed: samples.filter(
      ({ width, concurrentSubmissions }) =>
        width > 1 && concurrentSubmissions !== true,
    ).length,
    timeout: samples.filter((sample) => sample.status === 'timeout').length,
    firstText: latency('firstTextMs'),
    finished: latency('finishedMs'),
    nativeAck: collect((run) => run.browser?.ackMs),
    a4EnqueueToClaim: {
      ...distribution(claims),
      ...plannedBounds(claims, [], expected),
    },
    a4Reclaims: samples.reduce(
      (count, run) => count + Math.max(0, (run.a4?.claims ?? 0) - 1),
      0,
    ),
    providerBodyToDelta: collect((run) => {
      const attempt = run.provider[0];
      if (
        attempt?.firstBodyWriteMonoMs === undefined ||
        attempt.firstDeltaMonoMs === undefined
      )
        return;
      return attempt.firstDeltaMonoMs - attempt.firstBodyWriteMonoMs;
    }),
    providerPayloadBytes: distribution(
      attempts.flatMap(({ wireBytes }) => wireBytes ?? []),
    ),
    provider: {
      requests: attempts.length,
      socketsWithTracedRequests: new Set(
        attempts.map(({ connection }) => connection),
      ).size,
      tcpReuseRate: attempts.length
        ? attempts.filter(({ reused }) => reused).length / attempts.length
        : null,
      tlsConnectionReuseRate: attempts.length
        ? attempts.filter(({ reused }) => reused).length / attempts.length
        : null,
      tlsResumedHandshakes: attempts.filter(
        ({ reused, resumedTls }) => !reused && resumedTls,
      ).length,
    },
  };
}

function limits(first: boolean) {
  return first
    ? { absolute50: 1500, absolute95: 3000, delta50: 200, delta95: 500 }
    : { absolute50: 3800, absolute95: 6500, delta50: 400, delta95: 900 };
}

type GateState = 'pass' | 'fail' | 'review' | 'smoke';

export function report(
  options: Options,
  samples: Sample[],
  pg: PgWindow[],
  released: boolean,
) {
  const pairs = pairSamples(samples);
  const gateProfile =
    options.engine === 'paired' &&
    options.heat === 'warm' &&
    options.warmup >= 30 &&
    options.runs >= 200 &&
    [1, 4].every((n) => options.concurrency.includes(n));
  const requiredEngines: readonly Engine[] =
    options.engine === 'paired' ? ['native-dsh', 'allrice'] : [options.engine];
  const warmupPass = options.concurrency.every((concurrency) =>
    requiredEngines.every(
      (engine) =>
        samples.filter(
          (run) =>
            run.phase === 'warmup' &&
            run.concurrency === concurrency &&
            run.engine === engine &&
            (run.width === 1 || run.concurrentSubmissions === true) &&
            run.status === 'ok',
        ).length === options.warmup,
    ),
  );
  const groups = options.concurrency.flatMap((concurrency) => {
    const measured = samples.filter(
      (sample) =>
        sample.phase === 'measure' && sample.concurrency === concurrency,
    );
    const widths = new Set([
      Math.min(concurrency, options.runs),
      ...measured.map(({ width }) => width),
    ]);
    if (options.runs % concurrency) widths.add(options.runs % concurrency);
    return [...widths]
      .sort((a, b) => b - a)
      .map((width) => {
        const expected =
          width === concurrency
            ? options.runs - (options.runs % concurrency)
            : options.runs % concurrency;
        const selected = measured.filter((run) => run.width === width);
        const slots = pairs.filter(
          (pair) => pair.concurrency === concurrency && pair.width === width,
        );
        const rates = {
          'native-dsh': stages(
            selected.filter((run) => run.engine === 'native-dsh'),
            expected,
            options.timeoutMs,
          ),
          allrice: stages(
            selected.filter((run) => run.engine === 'allrice'),
            expected,
            options.timeoutMs,
          ),
        };
        const matched = slots.filter(({ matched }) => matched).length;
        const firstText = bootstrap(
          batchDeltas(slots, 'firstDeltaMs'),
          options.seed,
        );
        const finished = bootstrap(
          batchDeltas(slots, 'finishedDeltaMs'),
          options.seed,
        );
        const coverage = requiredEngines.every(
          (engine) =>
            rates[engine].attempted === expected &&
            (options.engine === 'paired' ||
              rates[engine].concurrentSubmissionsUnconfirmed === 0),
        );
        const success =
          requiredEngines.every(
            (engine) => rates[engine].successRate >= 0.99,
          ) &&
          (options.engine !== 'paired' || matched / expected >= 0.99);
        let state: GateState = coverage && success ? 'smoke' : 'fail';
        if (
          state === 'smoke' &&
          gateProfile &&
          width === concurrency &&
          (width === 1 || width === 4)
        ) {
          state =
            warmupPass &&
            pg.some(
              (window) =>
                window.engine === 'allrice' &&
                window.concurrency === concurrency &&
                window.width === width &&
                window.phase === 'measure' &&
                window.physical > 0,
            )
              ? 'pass'
              : 'fail';
          const claim = rates.allrice.a4EnqueueToClaim;
          if (width === 1) {
            if (
              (claim.plannedLowerBound.p50 ?? 0) > 30 ||
              (claim.plannedLowerBound.p95 ?? 0) > 120
            )
              state = 'fail';
            else if (
              state === 'pass' &&
              ((claim.plannedUpperBound.p50 ?? Infinity) > 30 ||
                (claim.plannedUpperBound.p95 ?? Infinity) > 120)
            )
              state = 'review';
          }
          for (const [delta, absolute, budget] of [
            [firstText, rates.allrice.firstText, limits(true)],
            [finished, rates.allrice.finished, limits(false)],
          ] as const) {
            if (
              !delta.p50Ci95 ||
              !delta.p95Ci95 ||
              delta.p50Ci95[0] > budget.delta50 ||
              delta.p95Ci95[0] > budget.delta95 ||
              (absolute.plannedLowerBound.p50 ?? 0) > budget.absolute50 ||
              (absolute.plannedLowerBound.p95 ?? 0) > budget.absolute95
            )
              state = 'fail';
            else if (
              state === 'pass' &&
              ((absolute.plannedUpperBound.p50 ?? Infinity) >
                budget.absolute50 ||
                (absolute.plannedUpperBound.p95 ?? Infinity) >
                  budget.absolute95 ||
                delta.p50Ci95[1] > budget.delta50 ||
                delta.p95Ci95[1] > budget.delta95)
            )
              state = 'review';
          }
        }
        return {
          concurrency,
          width,
          expected,
          matched,
          matchedRate: matched / expected,
          state,
          engines: rates,
          firstTextDeltaMs: firstText,
          finishedDeltaMs: finished,
        };
      });
  });
  const firstFailure =
    samples.find((sample) => sample.status !== 'ok') ??
    pairs.find((pair) => options.engine === 'paired' && !pair.matched);
  const status =
    !released || !warmupPass || groups.some(({ state }) => state === 'fail')
      ? 'fail'
      : groups.some(({ state }) => state === 'review')
        ? 'review'
        : gateProfile
          ? 'pass'
          : options.engine === 'paired' &&
              options.runs >= 3 &&
              options.warmup > 0
            ? 'smoke'
            : 'diagnostic';
  return {
    status,
    gateProfile,
    warmupPass,
    released,
    firstFailure,
    groups,
    pg,
    pairs,
  };
}

export type Report = ReturnType<typeof report>;

const cell = (value: number | null | undefined) => value?.toFixed(3) ?? '';

export function pairedCsv(pairs: Pair[], timeoutMs: number) {
  const rows = pairs.map((p) =>
    [
      p.trace,
      p.index,
      p.concurrency,
      p.width,
      p.native?.order === 0
        ? 'native-dsh'
        : p.allrice?.order === 0
          ? 'allrice'
          : '',
      p.native?.status ?? 'missing',
      p.allrice?.status ?? 'missing',
      p.matched,
      cell(exactBrowserEndpoint(p.native, 'firstTextMs', timeoutMs)),
      cell(exactBrowserEndpoint(p.allrice, 'firstTextMs', timeoutMs)),
      cell(p.firstDeltaMs),
      cell(exactBrowserEndpoint(p.native, 'finishedMs', timeoutMs)),
      cell(exactBrowserEndpoint(p.allrice, 'finishedMs', timeoutMs)),
      cell(p.finishedDeltaMs),
      cell(p.allrice?.a4?.enqueueToClaimMs),
    ].join(','),
  );
  return [
    'trace,index,concurrency,width,first_engine,native_status,allrice_status,matched,native_first_ms,allrice_first_ms,delta_first_ms,native_final_ms,allrice_final_ms,delta_final_ms,allrice_enqueue_to_claim_ms',
    ...rows,
    '',
  ].join('\n');
}

function stats(value: ReturnType<typeof bootstrap>) {
  const interval = (ci: readonly number[] | null) =>
    ci ? ' [' + ci.map(cell).join(', ') + ']' : '';
  return (
    (cell(value.p50) || '—') +
    interval(value.p50Ci95) +
    ' / ' +
    (cell(value.p95) || '—') +
    interval(value.p95Ci95)
  );
}

export function summary(gate: Report, options: Options, sha: string) {
  return [
    '# B0 隔离配对测速',
    '',
    '提交 ' +
      sha +
      ' · ' +
      options.scenario +
      ' · ' +
      options.heat +
      ' · ' +
      gate.status,
    '',
    '| 计划并发 | 批次宽度 | 配对成功 | 重采样批次 | 原生成功 | AllRice 成功 | 首字 Δ P50 / P95（ms） | 终帧 Δ P50 / P95（ms） | 判定 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...gate.groups.map((g) =>
      [
        '|',
        g.concurrency,
        '|',
        g.width,
        '|',
        g.matched + '/' + g.expected,
        '|',
        g.firstTextDeltaMs.batches,
        '|',
        g.engines['native-dsh'].ok + '/' + g.expected,
        '|',
        g.engines.allrice.ok + '/' + g.expected,
        '|',
        stats(g.firstTextDeltaMs),
        '|',
        stats(g.finishedDeltaMs),
        '|',
        g.state,
        '|',
      ].join(' '),
    ),
    '',
    'Δ 为同一对的 AllRice 减原生时延。括号内为按并发批次重采样的 95% 区间，批内保留原配对。',
    'PG 连接计数、provider TCP/TLS 复用率和失败明细见 gate.json。',
    '',
  ].join('\n');
}
