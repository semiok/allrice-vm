import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  batches,
  loopbackOrigin,
  optionsFrom,
  promptFor,
} from './contracts.ts';
import {
  accountForProviderRequests,
  bootstrap,
  finishedWithin,
  overlappingSubmissions,
  pairedCsv,
  pairSamples,
  report,
} from './bench-42-report.ts';
import type { PgWindow, Sample } from './bench-42-report.ts';
import {
  connectionSummary,
  requestShape,
} from './bench-42-provider-fixture.ts';
import { connectionWindow, dispatchClaim } from './postgres.ts';

const args = [
  '--person-vm-template',
  '/tmp/private.json',
  '--pg-bin',
  '/tmp/pg/bin',
  '--out',
  '/tmp/new-result',
];

function run(engine: Sample['engine'], index: number, first: number): Sample {
  return {
    engine,
    index,
    trace: index.toString(16).padStart(32, '0'),
    requestKey: engine + ':' + index,
    order: engine === 'allrice' ? 1 : 0,
    phase: 'measure',
    width: 1,
    concurrency: 1,
    status: 'ok',
    browser: {
      actionEpochMs: 1000,
      nativeTurnBound: true,
      firstTextMs: first,
      finishedMs: first + 300,
      foreground: true,
    },
    provider: [
      {
        wire: 'a'.repeat(32),
        alpn: 'http/1.1-implicit',
        connection: engine === 'allrice' ? 1 : 2,
        model: 'gpt-6.2-sol',
        effort: 'high',
        status: 'completed',
        historyDigest: 'dialog',
        historyBytes: 500,
        outputBytes: 100,
        reused: index !== 0,
        resumedTls: false,
      },
    ],
  };
}

describe('isolated pair plan', () => {
  it('requires explicit isolated VM inputs and distinct concurrency groups', () => {
    expect(() => optionsFrom(['--out', '/tmp/evidence'])).toThrow(
      'person-vm-template-and-pg-bin-required',
    );
    expect(() => optionsFrom(args.concat('--concurrency', '1,1'))).toThrow(
      'duplicate-concurrency',
    );
    expect(() => loopbackOrigin('https://shared.example.com:444')).toThrow(
      'isolated-loopback-origin-required',
    );
    expect(() => loopbackOrigin('http://127.0.0.1:4200/path')).toThrow(
      'isolated-loopback-origin-required',
    );
  });

  it('keeps the same batch width on both engines, uses a seeded order and retains a short batch', () => {
    const options = optionsFrom(
      args.concat('--runs', '5', '--warmup', '2', '--concurrency', '1,4'),
    );
    const matrix = [...batches(options)];
    expect([...batches(options)]).toEqual(matrix);
    const slots = matrix.flatMap(({ slots }) => slots);
    expect(new Set(slots.map(({ trace }) => trace)).size).toBe(slots.length);
    expect(
      [...batches({ ...options, engine: 'native-dsh' })].flatMap(
        ({ slots }) => slots,
      ),
    ).toEqual(slots);
    expect(
      [...batches({ ...options, seed: options.seed + 1 })][0]?.slots[0]?.trace,
    ).not.toBe(slots[0]?.trace);
    expect(
      matrix
        .filter(({ concurrency }) => concurrency === 4)
        .map(({ width }) => width),
    ).toEqual([2, 4, 1]);
    expect(matrix.map(({ order }) => order[0])).toContain('native-dsh');
    expect(matrix.map(({ order }) => order[0])).toContain('allrice');
    expect(matrix.every(({ order }) => new Set(order).size === 2)).toBe(true);
  });
});

describe('pair evidence', () => {
  it('requires an observed terminal to prove the concurrency of a timed-out leg', () => {
    const samples = Array.from({ length: 4 }, (_, index) =>
      run('allrice', index, 100),
    );
    for (const [index, sample] of samples.entries()) {
      sample.browser!.actionEpochMs = 1000 + index * 15;
      sample.browser!.promptEpochMs = sample.browser!.actionEpochMs + 5;
      sample.browser!.nativeTerminalElapsedMs = sample.browser!.finishedMs;
    }
    const [first, , , last] = samples;
    last!.status = 'timeout';
    last!.browser!.finishedMs = undefined;
    last!.browser!.nativeTerminalElapsedMs = undefined;
    last!.browser!.observedElapsedMs = 1000;
    expect(overlappingSubmissions(samples)).toBe(false);
    last!.browser!.nativeTerminalElapsedMs = 400;
    expect(overlappingSubmissions(samples)).toBe(true);
    last!.browser!.nativeTurnBound = false;
    expect(overlappingSubmissions(samples)).toBe(false);
    last!.browser!.nativeTurnBound = true;
    first!.browser!.nativeTerminalElapsedMs = 40;
    expect(overlappingSubmissions(samples)).toBe(false);
  });

  it('rejects overlapping clicks when their actual prompt RPCs were serial', () => {
    const first = run('native-dsh', 0, 200);
    const second = run('native-dsh', 1, 200);
    Object.assign(first.browser!, {
      actionEpochMs: 1000,
      promptEpochMs: 1010,
      nativeTerminalElapsedMs: 600,
    });
    Object.assign(second.browser!, {
      actionEpochMs: 1595,
      promptEpochMs: 1611,
      nativeTerminalElapsedMs: 600,
    });
    expect(overlappingSubmissions([first, second])).toBe(false);
    second.browser!.promptEpochMs = 1598;
    expect(overlappingSubmissions([first, second])).toBe(true);
  });

  it('uses the endpoint timestamps when the polling read itself falls after the timeout', () => {
    const marks = {
      actionEpochMs: 1000,
      nativeTurnBound: true,
      foreground: true,
      firstTextMs: 200,
      ackMs: 100,
      nativeTerminalElapsedMs: 980,
      finishedMs: 990,
      observedElapsedMs: 1020,
    };
    expect(finishedWithin(marks, 1000)).toBe(true);
    expect(
      finishedWithin({ ...marks, nativeTerminalElapsedMs: 1010 }, 1000),
    ).toBe(false);
    expect(finishedWithin({ ...marks, finishedMs: 1010 }, 1000)).toBe(false);
  });

  it('takes percentiles of each pair delta and resamples entire pairs', () => {
    const pairs = pairSamples([
      run('native-dsh', 0, 5),
      run('allrice', 0, 300),
      run('native-dsh', 1, 200),
      run('allrice', 1, 201),
      run('native-dsh', 2, 210),
      run('allrice', 2, 250),
    ]);
    const deltas = pairs.map(({ firstDeltaMs }) => firstDeltaMs!);
    expect(deltas).toEqual([295, 1, 40]);
    expect(
      bootstrap(
        deltas.map((delta) => [delta]),
        42,
      ),
    ).toEqual({
      n: 3,
      batches: 3,
      p50: 40,
      p95: 295,
      p50Ci95: [1, 295],
      p95Ci95: [1, 295],
    });
  });

  it('keeps a whole concurrency batch when bootstrapping and counts functional successes separately', () => {
    const options = optionsFrom(
      args.concat('--warmup', '0', '--runs', '8', '--concurrency', '4'),
    );
    const samples = Array.from({ length: 8 }, (_, index) =>
      (['native-dsh', 'allrice'] as const).map((engine) => ({
        ...run(
          engine,
          index,
          engine === 'allrice' ? (index < 4 ? 105 : 200) : 100,
        ),
        concurrency: 4,
        width: 4,
        concurrentSubmissions: true,
      })),
    ).flat();
    expect(
      report(options, samples, [], true).groups[0]?.firstTextDeltaMs,
    ).toMatchObject({
      batches: 2,
      n: 8,
      p95Ci95: [5, 100],
    });
    for (const sample of samples.filter(
      ({ engine, index }) => engine === 'allrice' && index < 4,
    )) {
      sample.concurrentSubmissions = false;
      if (sample.index === 0) sample.status = 'timeout';
    }
    expect(report(options, samples, [], true).groups[0]).toMatchObject({
      matched: 4,
      engines: {
        allrice: {
          ok: 7,
          successRate: 7 / 8,
          concurrentSubmissionsUnconfirmed: 4,
        },
      },
    });
  });

  it('keeps timeouts, missing legs and mismatched histories in the denominator', () => {
    const timeout = {
      ...run('allrice', 0, 100),
      browser: {
        actionEpochMs: 1000,
        nativeTurnBound: true,
        foreground: true,
        firstTextMs: 100,
        observedElapsedMs: 42000,
      },
      status: 'timeout' as const,
      failure: 'timeout',
    };
    const drift = run('allrice', 1, 100);
    drift.provider[0]!.historyDigest = 'different-dialog';
    const gate = report(
      optionsFrom(args),
      [
        run('native-dsh', 0, 10),
        timeout,
        run('native-dsh', 1, 11),
        drift,
        run('native-dsh', 2, 12),
      ],
      [],
      true,
    );
    expect(gate.status).toBe('fail');
    expect(gate.firstFailure).toBe(timeout);
    expect(gate.groups[0]).toMatchObject({
      matched: 0,
      expected: 3,
      engines: {
        allrice: {
          successRate: 1 / 3,
          firstText: {
            n: 2,
            p50: 100,
            unfinished: 1,
            censored: 0,
            notSubmitted: 1,
            timeoutLowerBound: { p95: 100 },
          },
          finished: {
            unfinished: 2,
            censored: 1,
            notSubmitted: 1,
            timeoutLowerBound: { p95: 42000 },
          },
        },
      },
    });
    expect(gate.pairs.map(({ firstDeltaMs }) => firstDeltaMs)).toEqual([
      null,
      null,
      null,
    ]);
  });

  it('keeps the three-pair profile out of the formal gate', () => {
    const gate = report(
      optionsFrom(args),
      [
        { ...run('native-dsh', 3, 10), phase: 'warmup' },
        { ...run('allrice', 3, 1010), phase: 'warmup' },
        ...[0, 1, 2].flatMap((i) => [
          run('native-dsh', i, 10),
          run('allrice', i, 1010),
        ]),
      ],
      [],
      true,
    );
    expect(gate.status).toBe('smoke');
    expect(gate.gateProfile).toBe(false);
    expect(
      report(
        optionsFrom(args),
        gate.pairs.flatMap((pair) => [pair.native!, pair.allrice!]),
        [],
        true,
      ).status,
    ).toBe('fail');
  });

  it('sends a formal endpoint to review when a censored value can change the gate', () => {
    const options = optionsFrom(
      args.concat('--warmup', '30', '--runs', '200', '--concurrency', '1,4'),
    );
    const engines = ['native-dsh', 'allrice'] as const;
    const warmup: Sample[] = [1, 4].flatMap((concurrency) =>
      Array.from({ length: 30 }, (_, index) =>
        engines.map((engine) => ({
          ...run(engine, index, 100),
          phase: 'warmup' as const,
          concurrency,
          width: concurrency,
          concurrentSubmissions: true,
        })),
      ).flat(),
    );
    const measured = Array.from({ length: 200 }, (_, index) =>
      engines.map((engine) => {
        const sample = run(engine, index, 100);
        sample.browser!.finishedMs = index >= 189 ? 7000 : 400;
        if (engine === 'allrice') {
          sample.a4 = {
            state: 'succeeded',
            commits: [],
            claims: 1,
            enqueueToClaimMs: 1,
          };
          if (index === 199) {
            sample.status = 'timeout';
            sample.browser!.finishedMs = undefined;
            sample.browser!.observedElapsedMs = 5000;
          }
        }
        return sample;
      }),
    ).flat();
    const pg = [
      {
        concurrency: 1,
        width: 1,
        engine: 'allrice',
        phase: 'measure',
        before: 1,
        opened: 1,
        closed: 0,
        after: 2,
        physical: 2,
        peak: 2,
      },
    ] satisfies PgWindow[];
    const gate = report(options, [...warmup, ...measured], pg, true);
    expect(
      gate.groups.find(({ concurrency }) => concurrency === 1),
    ).toMatchObject({
      state: 'review',
      matched: 199,
      engines: {
        allrice: {
          finished: {
            p95: 7000,
            plannedLowerBound: { p95: 5000 },
            plannedUpperBound: { p95: 7000 },
          },
        },
      },
    });

    for (const sample of measured) {
      const browser = sample.browser!;
      browser.finishedMs = 400;
      if (sample.engine !== 'allrice') continue;
      if (sample.index < 198)
        sample.a4!.enqueueToClaimMs = sample.index >= 189 ? 150 : 20;
      else {
        sample.a4 = undefined;
        sample.status = 'timeout';
        browser.nativeTurnBound = false;
        browser.finishedMs = undefined;
        browser.observedElapsedMs = 45000;
      }
    }
    expect(
      report(options, [...warmup, ...measured], pg, true).groups[0],
    ).toMatchObject({
      state: 'review',
      matched: 198,
      engines: {
        allrice: {
          a4EnqueueToClaim: {
            p95: 20,
            plannedLowerBound: { p95: 20 },
            plannedUpperBound: { p95: 150 },
          },
          finished: { n: 198, censored: 0, plannedLowerBound: { p95: 400 } },
        },
      },
    });
    for (const [high, p95] of [
      [10, 10],
      [12, 510],
    ] as const) {
      for (const sample of measured) {
        const browser = sample.browser!;
        browser.nativeTurnBound = true;
        browser.finishedMs = 1000;
        sample.status = 'ok';
        if (sample.engine !== 'allrice') continue;
        browser.firstTextMs = sample.index >= 200 - high ? 610 : 110;
        sample.a4 = {
          state: 'succeeded',
          commits: [],
          claims: 1,
          enqueueToClaimMs: 1,
        };
      }
      expect(
        report(options, [...warmup, ...measured], pg, true).groups[0],
      ).toMatchObject({
        state: 'review',
        firstTextDeltaMs: { p95, p95Ci95: [10, 510] },
      });
    }
  });

  it('excludes background observations from exact endpoint latency', () => {
    const sample = run('allrice', 0, 10);
    sample.status = 'failed';
    sample.browser!.foreground = false;
    const gate = report(
      optionsFrom(args),
      [sample, run('allrice', 1, 500)],
      [],
      true,
    );
    expect(gate.groups[0]?.engines.allrice.firstText).toMatchObject({
      n: 1,
      p50: 500,
    });
  });

  it('counts an observed first text and right-censors a final frame received after the deadline', () => {
    const sample = run('allrice', 0, 100);
    sample.status = 'timeout';
    sample.browser!.finishedMs = 1010;
    sample.browser!.observedElapsedMs = 1020;
    const gate = report(
      optionsFrom(args.concat('--timeout-ms', '1000')),
      [sample],
      [],
      true,
    );
    expect(gate.groups[0]?.engines.allrice).toMatchObject({
      firstText: { n: 1, p50: 100 },
      finished: { n: 0, censored: 1, timeoutLowerBound: { p50: 1000 } },
    });
  });

  it('keeps an early painted terminal out of the exact completion distribution when the leg timed out', () => {
    const sample = run('allrice', 0, 100);
    sample.status = 'timeout';
    sample.failure = 'timeout';
    sample.browser!.observedElapsedMs = 1030;
    const gate = report(
      optionsFrom(args.concat('--timeout-ms', '1000')),
      [sample],
      [],
      true,
    );
    expect(gate.firstFailure).toBe(sample);
    expect(gate.groups[0]?.engines.allrice).toMatchObject({
      ok: 0,
      firstText: { n: 1, p50: 100 },
      finished: { n: 0, censored: 0, timeoutLowerBound: { p50: null } },
    });
    const [header, row] = pairedCsv(gate.pairs, 1000).split('\n');
    expect(
      row?.split(',')[header!.split(',').indexOf('allrice_final_ms')],
    ).toBe('');
  });

  it('checks actual overlap for a single-engine concurrency group', () => {
    const options = optionsFrom(
      args.concat(
        '--engine',
        'native-dsh',
        '--warmup',
        '0',
        '--runs',
        '4',
        '--concurrency',
        '4',
      ),
    );
    const samples = Array.from({ length: 4 }, (_, index) => ({
      ...run('native-dsh', index, 100),
      concurrency: 4,
      width: 4,
      concurrentSubmissions: false,
    }));
    const gate = report(options, samples, [], true);
    expect(gate.status).toBe('fail');
    expect(gate.groups[0]?.engines['native-dsh']).toMatchObject({
      ok: 4,
      concurrentSubmissionsUnconfirmed: 4,
    });
    for (const sample of samples) sample.concurrentSubmissions = true;
    expect(report(options, samples, [], true).status).toBe('diagnostic');
  });

  it('omits late and background first-text marks from the paired export', () => {
    const options = optionsFrom(args.concat('--timeout-ms', '1000'));
    const late = run('allrice', 0, 1010);
    late.status = 'timeout';
    const background = run('allrice', 1, 100);
    background.browser!.foreground = false;
    background.status = 'failed';
    const gate = report(options, [late, background], [], true);
    const [header, ...rows] = pairedCsv(gate.pairs, options.timeoutMs)
      .trimEnd()
      .split('\n');
    const firstText = header!.split(',').indexOf('allrice_first_ms');
    expect(rows.length).toBe(2);
    expect(rows.map((row) => row.split(',')[firstText])).toEqual(['', '']);
    expect(gate.groups[0]?.engines.allrice.firstText.n).toBe(0);
  });

  it('keeps a failed terminal out of the exact completion distribution', () => {
    const sample = run('allrice', 0, 100);
    sample.status = 'failed';
    sample.failure = 'native-turn-unconfirmed';
    const gate = report(optionsFrom(args), [sample], [], true);
    expect(gate.groups[0]?.engines.allrice).toMatchObject({
      firstText: { n: 1, p50: 100 },
      finished: { n: 0, unfinished: 3 },
    });
  });
});

it('selects the claim that armed the accepted dispatch after an earlier claim was replaced', () => {
  const row = (stage: string, claimId: string, atEpochMs: number) => ({
    stage,
    claimId,
    atEpochMs,
  });
  const rows = [
    row('a4.claim_commit', 'first', 10),
    row('a4.arm_commit', 'first', 12),
    row('a4.claim_commit', 'second', 30),
    row('a4.arm_commit', 'second', 40),
    row('a4.recovery_claim_commit', 'recovery', 50),
    row('a4.native_receipt_commit', 'second', 70),
    row('a4.terminal_commit', '', 70),
  ];
  expect(dispatchClaim(rows)?.atEpochMs).toBe(30);
});

it('counts physical provider connections even when TLS or request admission fails', () => {
  expect(
    connectionSummary([
      { id: 1, openedMonoMs: 1, closedMonoMs: 2, requests: 0 },
      {
        id: 2,
        openedMonoMs: 2,
        closedMonoMs: 7,
        tls: { alpn: 'http/1.1', resumed: false },
        requests: 0,
      },
      {
        id: 3,
        openedMonoMs: 3,
        closedMonoMs: 9,
        tls: { alpn: 'http/1.1', resumed: true },
        requests: 2,
        engine: 'allrice',
      },
    ]),
  ).toMatchObject({
    all: {
      physicalTcpConnections: 3,
      tlsHandshakes: 2,
      requests: 2,
      withoutRequest: 2,
    },
    unattributed: { physicalTcpConnections: 2 },
  });
});

it('matches model, effort and the single submitted prompt while retaining runtime context size', () => {
  const content = promptFor('chat-short', 'a'.repeat(32));
  const input = [
    { role: 'user', content },
    {
      role: 'user',
      content:
        'Time sampled while preparing turn 1, step 1: 2026-12-04T08:00:00-08:00\nBrowser time zone for this request: Asia/Shanghai.\nElapsed since the preceding model-visible message: 0s.',
    },
  ];
  const make = (effort: string, instructions: string, messages = input) =>
    Buffer.from(
      JSON.stringify({
        model: 'gpt-6.2-sol',
        stream: true,
        reasoning: { effort },
        input: messages,
        instructions,
      }),
    );
  const witness = (messages: typeof input, kinds: string[]) =>
    messages.map(({ content }, index) => [
      kinds[index],
      createHash('sha256').update(content).digest('hex'),
    ]);
  const original = witness(input, ['user', 'time-context']);
  const native = requestShape(make('high', 'Native'), original);
  const accountInput = input.concat({
    role: 'user',
    content: 'Account environment projection.',
  });
  const accountWitness = witness(accountInput, [
    'user',
    'time-context',
    'skill-catalog',
  ]);
  const allrice = requestShape(
    make('high', 'AllRice composition', accountInput),
    accountWitness,
  );
  expect(native.latest).toBe(content);
  expect(native.historyDigest).toBe(allrice.historyDigest);
  expect(native.historyBytes).toBe(Buffer.byteLength(content));
  expect(allrice.projections.map(({ kind }) => kind)).toEqual([
    'time-context',
    'skill-catalog',
  ]);
  expect(native.decodedBytes).toBeLessThan(allrice.decodedBytes);
  expect(() => requestShape(make('medium', 'Wrong effort'), original)).toThrow(
    'provider-route-drift',
  );
  expect(() =>
    requestShape(
      make(
        'high',
        'Past reply',
        input.concat({ role: 'assistant', content: 'Earlier reply' }),
      ),
      original,
    ),
  ).toThrow('provider-dialog-has-prior-turn');
  const spoof = input.concat({
    role: 'user',
    content:
      'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\n\nEarlier ordinary user input.',
  });
  const spoofBody = make('high', 'Past prompt', spoof);
  const previousTurn = requestShape(
    spoofBody,
    witness(spoof, ['user', 'time-context', 'user']),
  );
  expect(previousTurn.historyMessages).toBe(2);
  expect(previousTurn.historyDigest).not.toBe(native.historyDigest);
  const unidentified = requestShape(
    make('high', 'Unclassified source', accountInput),
    witness(accountInput, ['user', 'time-context', 'unknown-source']),
  );
  expect(unidentified.unexpectedSources).toEqual(['unknown-source']);
  expect(unidentified.historyMessages).toBe(2);
  expect(() => requestShape(spoofBody, accountWitness)).toThrow(
    'provider-native-source-drift',
  );
});

it('reconciles every authenticated provider request, including requests without a sample', () => {
  const samples = [run('native-dsh', 0, 10), run('allrice', 0, 15)];
  const accepted = samples.map(({ engine, provider, trace }) => ({
    engine,
    wire: provider[0]!.wire,
    trace,
  }));
  const unbound = { engine: 'allrice' as const, wire: 'b'.repeat(32) };
  expect(
    accountForProviderRequests(
      samples,
      accepted,
      [...accepted, unbound],
      [...accepted, unbound],
    ),
  ).toEqual({
    nativeDsh: {
      accepted: 1,
      written: 1,
      started: 1,
      attributed: 1,
      balanced: true,
    },
    allrice: {
      accepted: 1,
      written: 2,
      started: 2,
      attributed: 1,
      balanced: false,
    },
    balanced: false,
  });
  expect(
    accountForProviderRequests(
      samples,
      [...accepted, unbound],
      [...accepted, unbound],
      [...accepted, unbound],
    ).balanced,
  ).toBe(false);
  expect(
    accountForProviderRequests(samples, accepted, accepted, [
      ...accepted,
      unbound,
    ]).balanced,
  ).toBe(false);
  expect(
    accountForProviderRequests(samples, accepted, accepted, accepted).balanced,
  ).toBe(true);
  const noTrace = accepted.map(({ engine, wire }) => ({ engine, wire }));
  expect(
    accountForProviderRequests(samples, accepted, noTrace, noTrace).balanced,
  ).toBe(false);
});

it('counts authenticated PostgreSQL backend lifetimes by session identity, excluding observation connections', () => {
  const mark = (session: string, pid: number, app: string, action: string) =>
    [
      session,
      pid,
      'bench',
      app,
      '2026-12-04 12:00:00.000 UTC',
      'LOG:  ' + action,
    ].join('|') + '\n';
  const before =
    mark(
      'a.1',
      1,
      '[unknown]',
      'connection authorized: user=qa database=bench application_name=allrice-worker',
    ) +
    mark(
      'a.2',
      2,
      '[unknown]',
      'connection authorized: user=qa database=bench application_name=bench-observer',
    );
  const after =
    before +
    mark(
      'b.1',
      1,
      '[unknown]',
      'connection authorized: user=qa database=bench application_name=allrice-app',
    ) +
    mark(
      'a.1',
      1,
      'allrice-worker',
      'disconnection: session time: 0:01 user=qa database=bench',
    );
  expect(connectionWindow(before, after, 'bench')).toEqual({
    before: 1,
    opened: 1,
    closed: 1,
    after: 1,
    physical: 2,
    peak: 2,
  });
});
