import { randomUUID, createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import {
  appendFile,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import type { Browser } from '../../apps/web/node_modules/playwright-core';
import {
  launchBenchmarkBrowser,
  openLane,
  startBrowserNetwork,
} from './browser.ts';
import type { Lane } from './browser.ts';
import {
  connectionSummary,
  monoMs,
  outputFor,
  startProvider,
} from './bench-42-provider-fixture.ts';
import type {
  ProviderFixture,
  ProviderReceipt,
} from './bench-42-provider-fixture.ts';
import {
  accountForProviderRequests,
  exactBrowserEndpoint,
  finishedWithin,
  overlappingSubmissions,
  pairedCsv,
  report,
  summary,
} from './bench-42-report.ts';
import type {
  PgWindow,
  PreparationEvidence,
  Sample,
} from './bench-42-report.ts';
import {
  batches,
  BenchError,
  browserSettings,
  check,
  engines,
  failureCode,
  optionsFrom,
  promptFor,
  route,
  scheduleDelay,
} from './contracts.ts';
import type { Engine, Options, Slot } from './contracts.ts';
import { nativeDsh } from './native-dsh.ts';
import {
  joinRestart,
  repository,
  restartJournal,
  wireEnvironment,
  wireLog,
} from './owner.ts';
import type {
  ConfirmRestart,
  Owner,
  OwnerInput,
  RestartObserver,
} from './owner.ts';
import { startPostgres } from './postgres.ts';
import type { BenchPostgres } from './postgres.ts';
import { exec } from './sandbox.ts';
import { createM1AllRiceOwner } from './fixtures/m1-owner.mjs';
import { concurrentScheduleReads, firstScheduleList } from './schedule.ts';
import type { ScheduleRead } from './schedule.ts';
import {
  completeModelSyncTrace,
  guestEvents,
  guestTimingBreakdown,
  managedLegEvidence,
  verifyManagedLegs,
  publicationBreakdown,
  webPublicationEvents,
  pgLockEvents,
  postgresAttribution,
  readTraceEvents,
  segmentedTraces,
  traceSummary,
} from './trace-report.ts';
import type { ClockBridge, WireEvent, WorkerEvent } from './trace-report.ts';
import {
  completeTrace,
  fixtureTraceSealed,
  workerWireFile,
} from './trace-writer.mjs';

const help = [
  'bench-42-speed.ts --out <new absolute directory> [--engine paired|native-dsh|allrice]',
  '  [--person-vm-template <private JSON>] [--pg-bin <PostgreSQL 17 bin directory>] [--browser <Chromium>]',
  '  [--case chat-short|chat-normal|schedule-create] [--heat warm|cold]',
  '  [--probe heavy|light] [--seed 42] [--timeout-ms 45000]',
  '  Smoke defaults to --warmup 1 --runs 3 --concurrency 1.',
  '  P0 profile uses --warmup 30 --runs 200 --concurrency 1,4.',
].join('\n');

const keyOf = (id: string) =>
  createHash('sha256').update(id).digest('hex').slice(0, 24);
type ClientEvidence = ProviderReceipt & {
  atMonoMs: number;
  nativeCallKey?: string;
};
type Leg = {
  sample: Sample;
  lane?: Lane;
  measurement?: Awaited<ReturnType<Lane['prepare']>>;
  guestAckMonoMs?: number;
  failedAtMonoMs?: number;
  laneEvidence?: Record<string, unknown>[];
};
type ScheduledSession = { sample: Sample; session: string };
type ObservedFailure = Pick<
  Sample,
  'trace' | 'index' | 'phase' | 'concurrency' | 'engine'
> & {
  stage: string;
  failure?: string;
};

function firstLegFailure(legs: Leg[]) {
  return legs
    .filter(({ sample }) => sample.status !== 'ok')
    .sort(
      (a, b) => (a.failedAtMonoMs ?? Infinity) - (b.failedAtMonoMs ?? Infinity),
    )[0];
}

async function wireEvents(root: string, engine: Engine) {
  const events = jsonLines<WireEvent>(
    await optionalFile(wireLog(root, engine)),
  );
  if (engine === 'allrice') {
    events.push(
      ...jsonLines<WireEvent>(await optionalFile(join(root, workerWireFile))),
    );
    events.sort((a, b) => a.atMonoMs - b.atMonoMs);
  }
  return events;
}

function optionalFile(path: string) {
  return readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
}

function jsonLines<T>(text: string) {
  return text
    .slice(0, text.lastIndexOf('\n') + 1)
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}

async function readWorkerTrace(path: string) {
  const stream = createReadStream(path, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    return await readTraceEvents(lines);
  } finally {
    lines.close();
    stream.destroy();
  }
}

function clockBridge(): ClockBridge {
  const before = monoMs();
  const hostEpochMs = Date.now();
  const after = monoMs();
  return {
    hostEpochMs,
    hostMonoMs: (before + after) / 2,
    uncertaintyMs: 1 + (after - before) / 2,
  };
}

async function prepareUi(
  lane: Lane | undefined,
  engine: Engine,
  slot: Slot,
  options: Options,
  delaySeconds: number | undefined,
  concurrency: number,
  width: number,
  order: number,
  seen: Set<string>,
  stop: AbortSignal,
): Promise<Leg> {
  const sample: Sample = {
    engine,
    scenario: options.scenario,
    trace: slot.trace,
    phase: slot.phase,
    index: slot.index,
    concurrency,
    width,
    order,
    status: 'failed',
    provider: [],
  };
  const leg: Leg = { sample, lane };
  const laneEvidence: Leg['laneEvidence'] =
    width >= 4 ? (leg.laneEvidence = []) : undefined;
  const preparation: PreparationEvidence = {};
  try {
    stop.throwIfAborted();
    check(lane, 'browser-lane-unavailable');
    leg.measurement = await lane.prepare(
      promptFor(options.scenario, slot.trace, delaySeconds),
      outputFor(options.scenario, delaySeconds),
      seen.has(lane.session),
      preparation,
      delaySeconds,
      laneEvidence &&
        ((stage, fields) =>
          laneEvidence.push({ stage, atMonoMs: monoMs(), ...fields })),
    );
    check(!seen.has(leg.measurement.session), 'concurrency-root-reused');
    seen.add(leg.measurement.session);
    sample.sessionKey = keyOf(leg.measurement.session);
  } catch (error) {
    leg.failedAtMonoMs = monoMs();
    sample.failure = failureCode(error);
    sample.status = sample.failure === 'timeout' ? 'timeout' : 'failed';
    if (Object.keys(preparation).length) sample.preparation = preparation;
    await leg.measurement?.end().catch(() => {});
    leg.measurement = undefined;
  }
  return leg;
}

function measuredWithin(browser: Sample['browser'], options: Options) {
  if (!finishedWithin(browser, options.timeoutMs)) return false;
  if (options.scenario !== 'schedule-create') return true;
  const receipt = browser?.schedule?.receipt?.elapsedMs;
  const paint = browser?.schedule?.paintedMs;
  return (
    receipt !== undefined &&
    paint !== undefined &&
    receipt >= 0 &&
    paint >= 0 &&
    Math.max(receipt, paint) <= options.timeoutMs
  );
}

async function observeUi(leg: Leg, options: Options, stop: AbortSignal) {
  const { sample, measurement } = leg;
  check(measurement, 'batch-preparation-incomplete');
  let clickReturned = false;
  try {
    stop.throwIfAborted();
    await measurement.click(options.timeoutMs);
    clickReturned = true;
    const timer = AbortSignal.any([
      stop,
      AbortSignal.timeout(options.timeoutMs),
    ]);
    for (;;) {
      timer.throwIfAborted();
      const attempt = measurement.attempt;
      if (attempt.error) throw new BenchError(attempt.error);
      sample.browser = (await measurement.marks(timer)) ?? sample.browser;
      if (attempt.error) throw new BenchError(attempt.error);
      if (measuredWithin(sample.browser, options)) {
        sample.status = 'ok';
        break;
      }
      await delay(35, undefined, { signal: timer });
    }
  } catch (error) {
    const failure = failureCode(error);
    const attempt = measurement.attempt;
    leg.laneEvidence?.push({
      stage: 'ui.error',
      atMonoMs: monoMs(),
      clickReturned,
      failure,
      requestKey: attempt.requestId && keyOf(attempt.requestId),
      promptSent: !!attempt.promptSent,
      requestFailure: attempt.requestFailure,
      ...measurement.wireEvidence(),
    });
    const failedAtMonoMs =
      (attempt.error === failure ? attempt.errorAtMonoMs : undefined) ??
      monoMs();
    const finalRead = AbortSignal.any([stop, AbortSignal.timeout(2_000)]);
    await measurement.marks(finalRead).catch(() => {});
    sample.browser = measurement.snapshot() ?? sample.browser;
    if (
      !stop.aborted &&
      failure === 'timeout' &&
      !measurement.attempt.error &&
      measuredWithin(sample.browser, options)
    ) {
      sample.status = 'ok';
    } else {
      leg.failedAtMonoMs = failedAtMonoMs;
      sample.failure = failure;
      sample.status = sample.failure === 'timeout' ? 'timeout' : 'failed';
    }
  } finally {
    const id = measurement.attempt.requestId;
    if (id) sample.requestKey = keyOf(id);
    leg.laneEvidence?.push({
      stage: 'ui.complete',
      atMonoMs: monoMs(),
      clickReturned,
      requestKey: sample.requestKey,
      ...measurement.wireEvidence(),
    });
  }
}

function recordTerminalFailure(leg: Leg) {
  const { sample } = leg;
  const attempt = leg.measurement?.attempt;
  const nativeError = attempt?.error;
  const taskState = sample.a4?.state;
  if (nativeError || taskState === 'failed' || taskState === 'cancelled') {
    const observed =
      (nativeError ? attempt?.errorAtMonoMs : undefined) ?? monoMs();
    sample.status = 'failed';
    if (!sample.failure || observed < (leg.failedAtMonoMs ?? -Infinity)) {
      sample.failure = nativeError ?? 'a4-' + taskState;
      leg.failedAtMonoMs = observed;
    }
    leg.failedAtMonoMs ??= observed;
  }
}

function finalizeLeg(
  leg: Leg,
  provider: ProviderFixture,
  wire: WireEvent[],
  options: Options,
) {
  const { sample } = leg;
  const requestId = leg.measurement?.attempt.requestId;
  const droppedAt = sample.providerDisconnectedMonoMs;
  try {
    const clientWrites = wire.filter(
      ({ stage, trace }) =>
        stage === 'provider.first_body_write' && trace === sample.trace,
    );
    sample.providerClientAttempts = wire.flatMap(({ stage, trace, wire }) =>
      stage === 'provider.fetch_started' && trace === sample.trace && wire
        ? [wire]
        : [],
    );
    sample.providerClientWrites = clientWrites.flatMap(
      ({ wire }) => wire ?? [],
    );
    sample.provider = provider
      .read(sample.engine, sample.trace)
      .map((attempt) => {
        const event = clientWrites.find(({ wire: id }) => id === attempt.wire);
        return { ...attempt, firstBodyWriteMonoMs: event?.atMonoMs };
      });
    if (sample.engine === 'allrice' && requestId) {
      leg.guestAckMonoMs = wire.find(
        ({ stage, requestId: id }) =>
          stage === 'guest.inbox.accepted' && id === requestId,
      )?.atMonoMs;
    }
    if (
      options.scenario === 'schedule-create' &&
      sample.browser?.foreground &&
      sample.browser.nativeTurnBound
    )
      sample.schedule = sample.browser.schedule;
    recordTerminalFailure(leg);
    const attempt = sample.provider[0];
    const scheduled = options.scenario === 'schedule-create';
    const evidence = sample.schedule;
    const receipt = evidence?.receipt;
    const issued = attempt?.scheduleCall;
    const confirmation = sample.provider[1]?.scheduleReceipt;
    if (
      evidence &&
      receipt &&
      issued &&
      attempt?.deltaKind === 'tool' &&
      receipt.toolCallId === issued.callId + '|' + issued.itemId
    )
      evidence.receiptBound = true;
    if (sample.status !== 'ok') return;
    const expected = scheduled ? 2 : 1;
    check(
      clientWrites.length === expected &&
        sample.providerClientAttempts.length === expected &&
        sample.provider.every(
          ({ wire }, index) =>
            clientWrites[index]?.wire === wire &&
            sample.providerClientAttempts?.[index] === wire,
        ),
      'provider-wire-attempt-mismatch',
    );
    check(
      attempt &&
        sample.provider.length === expected &&
        sample.provider.every(
          (part) =>
            part.status === 'completed' &&
            part.firstBodyWriteMonoMs !== undefined &&
            part.receivedBodyMonoMs !== undefined &&
            part.firstDeltaMonoMs !== undefined &&
            part.eofMonoMs !== undefined &&
            part.firstDeltaMonoMs >= part.firstBodyWriteMonoMs,
        ),
      'provider-timeline-unconfirmed',
    );
    if (scheduled)
      check(
        evidence?.receiptBound &&
          receipt &&
          confirmation?.id === receipt.id &&
          confirmation.scheduledAt === receipt.scheduledAt,
        'schedule-receipt-binding-unconfirmed',
      );
    if (droppedAt !== undefined)
      check(
        provider.openedAfter(attempt.connection, droppedAt) && !attempt.reused,
        'cold-provider-connection-unconfirmed',
      );
    if (sample.engine === 'allrice')
      check(
        leg.guestAckMonoMs !== undefined &&
          sample.a4?.state === 'succeeded' &&
          sample.a4.enqueueToClaimMs !== undefined &&
          sample.a4.commits.some(
            ({ stage }) => stage === 'a4.native_receipt_commit',
          ) &&
          sample.a4.commits.some(({ stage }) => stage === 'a4.terminal_commit'),
        'a4-claim-or-native-receipt-unconfirmed',
      );
  } catch (error) {
    leg.failedAtMonoMs ??= monoMs();
    sample.failure ??= failureCode(error);
    if (sample.status === 'ok')
      sample.status = sample.failure === 'timeout' ? 'timeout' : 'failed';
  }
}

async function drainLeg(
  leg: Leg,
  db: BenchPostgres | undefined,
  stop: AbortSignal,
) {
  const { sample, lane, measurement } = leg;
  if (!measurement) return false;
  try {
    const attempt = measurement.attempt;
    for (;;) {
      stop.throwIfAborted();
      if (attempt.requestId) {
        sample.requestKey = keyOf(attempt.requestId);
        if (sample.engine === 'allrice') {
          const person = lane?.target.personId;
          check(person && db, 'allrice-person-unbound');
          sample.a4 = await db.observe(
            person,
            measurement.session,
            attempt.requestId,
          );
          if (
            ['succeeded', 'failed', 'cancelled'].includes(
              sample.a4?.state ?? '',
            )
          ) {
            // Other lanes may still be draining. Preserve this observation
            // before a later browser failure can replace its cause.
            recordTerminalFailure(leg);
            return true;
          }
        } else if (attempt.endedMonoMs !== undefined) {
          recordTerminalFailure(leg);
          return true;
        }
      }
      await delay(65, undefined, { signal: stop });
    }
  } catch (error) {
    leg.failedAtMonoMs ??= monoMs();
    sample.failure ??= failureCode(error);
    if (sample.status === 'ok') sample.status = 'failed';
    return false;
  }
}

function spans({ sample, guestAckMonoMs }: Leg, timeoutMs: number) {
  const {
    trace,
    index,
    phase,
    concurrency,
    width,
    engine,
    browser,
    a4,
    provider,
    requestKey,
    sessionKey,
  } = sample;
  const identity = {
    trace,
    index,
    phase,
    concurrency,
    width,
    engine,
    requestKey,
    sessionKey,
  };
  const span = (
    stage: string,
    domain: string,
    ms: number | undefined,
    backendPid?: number,
  ) =>
    ms === undefined
      ? []
      : [
          {
            ...identity,
            stage,
            domain,
            ms,
            backendPid,
          },
        ];
  const events = [
    ...span('ui.action', 'chromium-epoch', browser?.actionEpochMs),
    ...span('ui.prompt_sent', 'chromium-epoch', browser?.promptEpochMs),
    ...span(
      'reply.visible_text',
      'chromium-elapsed',
      exactBrowserEndpoint(sample, 'firstTextMs', timeoutMs),
    ),
    ...span('reply.done_painted', 'chromium-elapsed', browser?.finishedPaintMs),
    ...span(
      'reply.usable',
      'chromium-elapsed',
      exactBrowserEndpoint(sample, 'finishedMs', timeoutMs),
    ),
    ...span(
      'native.terminal_browser',
      'chromium-elapsed',
      browser?.nativeTerminalElapsedMs,
    ),
    ...span('ui.native_ack_received', 'chromium-elapsed', browser?.ackMs),
    ...span(
      'schedule.tool_result',
      'chromium-elapsed',
      sample.schedule?.receipt?.elapsedMs,
    ),
    ...span(
      'schedule.card_painted',
      'chromium-elapsed',
      sample.schedule?.paintedMs,
    ),
    ...span(
      'native.terminal_observed',
      'host-monotonic',
      browser?.nativeTerminalMonoMs,
    ),
    ...span('guest.inbox.accepted', 'host-monotonic', guestAckMonoMs),
    ...span(
      'provider.batch_disconnect_confirmed',
      'host-monotonic',
      sample.providerDisconnectedMonoMs,
    ),
    ...(a4?.commits ?? []).flatMap(({ stage, atEpochMs, backendPid }) =>
      span(stage, 'postgres-commit-epoch', atEpochMs, backendPid),
    ),
    ...provider.flatMap((attempt) => [
      ...span(
        'provider.first_body_write',
        'host-monotonic',
        attempt.firstBodyWriteMonoMs,
      ),
      ...span(
        'provider.request_body_received',
        'host-monotonic',
        attempt.receivedBodyMonoMs,
      ),
      ...span(
        'provider.first_response_body_write',
        'host-monotonic',
        attempt.firstResponseBodyMonoMs,
      ),
      ...span(
        'provider.first_delta',
        'host-monotonic',
        attempt.firstDeltaMonoMs,
      ),
      ...span('provider.eof', 'host-monotonic', attempt.eofMonoMs),
    ]),
  ];
  if (events.length && !sample.preparation) return events;
  return [
    ...events,
    {
      ...identity,
      stage: events.length ? 'sample.preparation_failed' : 'sample.unobserved',
      status: sample.status,
      failure: sample.failure,
      preparation: sample.preparation,
    },
  ];
}

async function run(options: Options, signal: AbortSignal) {
  await mkdir(options.out, { mode: 0o700 });
  const root = await realpath(await mkdtemp('/tmp/ar42.'));
  const runId = randomUUID().replaceAll('-', '');
  const git = async (...args: string[]) =>
    (await exec('git', args, { cwd: repository, signal })).stdout.trim();
  let provider: ProviderFixture | undefined,
    database: BenchPostgres | undefined;
  const browserOwners = new Map<
    Engine,
    Awaited<ReturnType<typeof launchBenchmarkBrowser>>
  >();
  let owner: Owner | undefined;
  let browserNetwork:
    Awaited<ReturnType<typeof startBrowserNetwork>> | undefined;
  let stock: Awaited<ReturnType<typeof nativeDsh>> | undefined;
  let candidate: ReturnType<Owner['runtime']> | undefined;
  const samples: Sample[] = [],
    scheduled: ScheduledSession[] = [],
    pg: PgWindow[] = [],
    cleanup: string[] = [];
  const writes: ClientEvidence[] = [],
    fetches: ClientEvidence[] = [],
    rejected: ClientEvidence[] = [];
  const wireTrace: WireEvent[] = [];
  const clocks = new Map<string, ClockBridge>([['run', clockBridge()]]);
  let pendingWireLegs: Leg[] | undefined;
  let sealedWireEvents: WireEvent[] | undefined;
  let workerTrace: WorkerEvent[] = [];
  let traceReceipt: unknown;
  let guestTrace: ReturnType<typeof guestEvents> = [];
  let lockTrace: ReturnType<typeof pgLockEvents> = [];
  let guestTraceFailure: string | undefined;
  let guestTraceCollected = false;
  const collectGuest = async () => {
    if (
      !owner ||
      !candidate ||
      guestTraceCollected ||
      (!samples.some(
        (sample) => sample.engine === 'allrice' && sample.requestKey,
      ) &&
        !pendingWireLegs?.some(({ sample }) => sample.requestKey))
    )
      return;
    guestTraceCollected = true;
    try {
      const raw = await owner.collectGuestTrace(AbortSignal.timeout(45_000));
      await save('trace-guest.raw.jsonl', raw);
      guestTrace = guestEvents(raw);
    } catch (error) {
      guestTraceFailure = failureCode(error);
    }
  };
  let sha = '',
    tree = '',
    chrome = '',
    lockSha256 = '',
    setupFailure: string | undefined;
  let firstObservedFailure: ObservedFailure | undefined;
  const delaySeconds =
    options.scenario === 'schedule-create' ? scheduleDelay(options) : undefined;
  let unexpectedBrowserPrompt = false;
  const onUnexpectedPrompt = () => {
    unexpectedBrowserPrompt = true;
  };
  const wire = new Map<Engine, Promise<NodeJS.ProcessEnv>>();
  const append = async (name: string, values: unknown[]) => {
    if (values.length)
      await appendFile(
        join(options.out, name),
        values.map((x) => JSON.stringify(x)).join('\n') + '\n',
        { mode: 0o600 },
      );
  };
  const save = (name: string, data: string) =>
    writeFile(join(options.out, name), data, { flag: 'wx', mode: 0o600 });
  const failureAt = (
    sample: Sample,
    stage: string,
    failure = sample.failure,
  ): ObservedFailure => {
    const { trace, index, phase, concurrency, engine } = sample;
    return { trace, index, phase, concurrency, engine, stage, failure };
  };
  const saveFirst = async (failure: ObservedFailure) => {
    if (firstObservedFailure) return;
    firstObservedFailure = failure;
    await save('first-failure.json', JSON.stringify(failure, null, 2) + '\n');
  };
  let phaseStart:
    | {
        concurrency: number;
        width: number;
        phase: Slot['phase'];
        log: string;
        fromMonoMs: number;
      }
    | undefined;
  const endPhase = async () => {
    if (!database || !phaseStart) return;
    const { log, ...window } = phaseStart;
    pg.push({
      ...window,
      engine: 'allrice',
      toMonoMs: monoMs(),
      ...database.connections(log, await database.logSnapshot()),
    });
    phaseStart = undefined;
  };
  try {
    sha = await git('rev-parse', 'HEAD');
    check(/^[0-9a-f]{40}$/u.test(sha), 'git-head-unavailable');
    tree = await git('rev-parse', sha + '^{tree}');
    check(
      !(await git('status', '--porcelain')),
      'benchmark-worktree-must-be-clean',
    );
    const paintProbe = await git(
      'show',
      sha + ':scripts/bench-42-speed/paint-probe.js',
    );
    lockSha256 = createHash('sha256')
      .update(await readFile(join(repository, 'pnpm-lock.yaml')))
      .digest('hex');
    await save('runs.jsonl', '');
    await save('spans.jsonl', '');
    await save(
      'workspace.json',
      JSON.stringify({ runId, sha, recoveryRoot: root }, null, 2) + '\n',
    );
    provider = await startProvider(root, options.scenario, delaySeconds);
    await save(
      'provider-script.json',
      JSON.stringify({ route, ...provider.script }, null, 2) + '\n',
    );
    if (options.engine !== 'native-dsh')
      database = await startPostgres(
        root,
        options.pgBin!,
        runId,
        signal,
        options.probe,
      );
    const input: OwnerInput = {
      root,
      evidence: options.out,
      runId,
      sha,
      databaseUrl: database?.url,
      wire(engine, runtime) {
        const existing = wire.get(engine);
        if (existing) return existing;
        const configured = wireEnvironment(
          root,
          engine,
          provider!,
          options.probe,
          runtime,
        );
        wire.set(engine, configured);
        return configured;
      },
    };
    if (options.engine !== 'native-dsh') {
      owner = createM1AllRiceOwner({
        personVmTemplate: options.personVmTemplate!,
      });
      await owner.start(input, signal);
      candidate = owner.runtime();
    }
    await database?.install();
    const network = await startBrowserNetwork();
    browserNetwork = network;
    const readyOrder: readonly Engine[] =
      options.engine === 'paired'
        ? ['allrice', 'native-dsh']
        : [options.engine];
    const browsers = new Map<Engine, Browser>();
    const engineBrowser = async (engine: Engine) => {
      const existing = browsers.get(engine);
      if (existing) return existing;
      const browserOwner = await launchBenchmarkBrowser(
        root,
        options.out,
        network,
        options.browser,
        engine,
      );
      browserOwners.set(engine, browserOwner);
      const browser = await browserOwner.connect(signal);
      const version = browser.version();
      check(!chrome || chrome === version, 'browser-version-mismatch');
      chrome = version;
      browsers.set(engine, browser);
      return browser;
    };
    let currentConcurrency = 0;
    const lanes = new Map<string, Lane>();
    const sessions = {
      'native-dsh': new Set<string>(),
      allrice: new Set<string>(),
    };
    for (const batch of batches(options)) {
      signal.throwIfAborted();
      const phase = batch.slots[0]!.phase;
      if (batch.concurrency !== currentConcurrency) {
        await endPhase();
        for (const lane of lanes.values()) await lane.close();
        lanes.clear();
        currentConcurrency = batch.concurrency;
      }
      if (
        phaseStart &&
        (phaseStart.phase !== phase || phaseStart.width !== batch.width)
      )
        await endPhase();
      const missing = readyOrder
        .flatMap((engine) =>
          batch.slots.map((slot) => ({ engine, index: slot.lane })),
        )
        .filter(({ engine, index }) => !lanes.has(engine + ':' + index));
      for (const { engine, index } of missing) {
        if (engine === 'native-dsh' && !stock) {
          stock = await nativeDsh(input, signal, candidate?.checkout);
          if (candidate)
            check(
              candidate.identity.dsh === stock.identity.dsh &&
                candidate.identity.adapter === stock.identity.adapter &&
                candidate.identity.codec === stock.identity.codec,
              'runtime-version-mismatch',
            );
        }
        const target =
          engine === 'native-dsh' && stock
            ? stock.target
            : await owner!.target(engine);
        check(target.runId === runId, 'foreign-lease');
        if (engine === 'allrice') {
          check(target.personId && database, 'allrice-ownership-unconfirmed');
          await database.register(target.personId, runId);
        }
        const browser = await engineBrowser(engine);
        const lane = await openLane(
          browser,
          network,
          engine,
          target,
          paintProbe,
          signal,
          onUnexpectedPrompt,
        );
        const laneKey = engine + ':' + index;
        lanes.set(laneKey, lane);
        lane.context.once('close', () => {
          if (lanes.get(laneKey) === lane) lanes.delete(laneKey);
        });
      }
      if (database && !phaseStart) {
        const log = await database.logSnapshot();
        phaseStart = {
          concurrency: batch.concurrency,
          width: batch.width,
          phase,
          fromMonoMs: monoMs(),
          log,
        };
      }
      for (const slot of batch.slots)
        provider.expect(
          slot.trace,
          promptFor(options.scenario, slot.trace, delaySeconds),
        );
      for (const [order, engine] of batch.order.entries()) {
        const legs: Leg[] = [];
        for (const slot of batch.slots) {
          const lane = lanes.get(engine + ':' + slot.lane);
          legs.push(
            await prepareUi(
              lane,
              engine,
              slot,
              options,
              delaySeconds,
              batch.concurrency,
              batch.width,
              order,
              sessions[engine],
              signal,
            ),
          );
        }
        const droppedAt =
          options.heat === 'cold' ? await provider.disconnect() : undefined;
        const prepared = legs.every(({ measurement }) => measurement);
        let settled = false;
        if (prepared && !unexpectedBrowserPrompt) {
          await Promise.all(legs.map((leg) => observeUi(leg, options, signal)));
          const drainSignal = AbortSignal.any([
            signal,
            AbortSignal.timeout(options.timeoutMs),
          ]);
          settled = (
            await Promise.all(
              legs.map((leg) => drainLeg(leg, database, drainSignal)),
            )
          ).every(Boolean);
        } else {
          for (const leg of legs)
            leg.sample.failure ??= unexpectedBrowserPrompt
              ? 'batch-extra-prompt-unconfirmed'
              : 'batch-preparation-incomplete';
        }
        const observationEndConfirmed = (
          await Promise.allSettled(legs.map((leg) => leg.measurement?.end()))
        ).every(({ status }) => status === 'fulfilled');
        for (const { sample, measurement } of legs)
          sample.browser = measurement?.snapshot() ?? sample.browser;
        const overlap =
          prepared && overlappingSubmissions(legs.map(({ sample }) => sample));
        for (const leg of legs) {
          const { sample } = leg;
          // Native/A4 failures are already known even if wire capture stalls.
          recordTerminalFailure(leg);
          clocks.set(engine + ':' + sample.trace, clockBridge());
          sample.concurrentSubmissions = overlap;
          sample.providerDisconnectedMonoMs = droppedAt;
        }
        if (engine === 'allrice') {
          try {
            // Visibility of prior wire marks is confirmed after measurement.
            await owner!.flushWire(
              AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs)]),
            );
          } catch (error) {
            const failure =
              failureCode(error) === 'timeout'
                ? 'worker-wire-drain-timeout'
                : 'worker-wire-drain-unconfirmed';
            setupFailure ??= failure;
            pendingWireLegs = legs;
            const wireFailure = failureAt(
              legs[0]!.sample,
              'wire-drain',
              failure,
            );
            const earlier = firstLegFailure(legs);
            await saveFirst(
              earlier ? failureAt(earlier.sample, 'creation') : wireFailure,
            );
            await save(
              'first-wire-drain-failure.json',
              JSON.stringify(wireFailure, null, 2) + '\n',
            );
            throw error;
          }
        }
        const events = await wireEvents(root, engine);
        for (const leg of legs) {
          finalizeLeg(leg, provider, events, options);
          samples.push(leg.sample);
          if (leg.measurement && options.scenario === 'schedule-create')
            scheduled.push({
              sample: leg.sample,
              session: leg.measurement.session,
            });
        }
        await append(
          'runs.jsonl',
          legs.map(({ sample }) => sample),
        );
        await append(
          'lane-evidence.jsonl',
          legs.flatMap(({ sample, laneEvidence }) =>
            (laneEvidence ?? []).map((event) => ({
              engine: sample.engine,
              index: sample.index,
              phase: sample.phase,
              sessionKey: sample.sessionKey,
              ...event,
            })),
          ),
        );
        const first = !firstObservedFailure && firstLegFailure(legs);
        if (first) await saveFirst(failureAt(first.sample, 'creation'));
        const firstFailurePage = first ? first.lane?.page : undefined;
        await append(
          'spans.jsonl',
          legs.map((leg) => spans(leg, options.timeoutMs)).flat(),
        );
        if (firstFailurePage) {
          const capture = new AbortController();
          try {
            await Promise.race([
              firstFailurePage
                .screenshot({
                  path: join(options.out, 'first-failure.png'),
                  timeout: 2500,
                })
                .catch(() => {}),
              delay(3_000, undefined, { signal: capture.signal }),
            ]);
          } finally {
            capture.abort();
          }
        }
        check(!unexpectedBrowserPrompt, 'batch-extra-prompt-unconfirmed');
        check(
          observationEndConfirmed,
          'batch-browser-context-close-unconfirmed',
        );
        check(
          settled,
          prepared
            ? 'batch-quiescence-unconfirmed'
            : 'batch-preparation-unconfirmed',
        );
      }
    }
    if (options.scenario === 'schedule-create') {
      await endPhase();
      await collectGuest();
      for (const lane of lanes.values()) await lane.close();
      const bySample = new Map(
        scheduled.map((row) => [
          row.sample.engine + ':' + row.sample.trace,
          row,
        ]),
      );
      let firstReadFailure = false;
      for (const stage of ['reconnected', 'restarted'] as const) {
        const replay = new Map<Engine, Lane>();
        const unavailable = new Map<Engine, string>();
        const journals = new Map(
          (stage === 'restarted' ? readyOrder : []).map(
            (engine) =>
              [
                engine,
                restartJournal((step, phase, fields) =>
                  append('schedule-restart-steps.jsonl', [
                    {
                      engine,
                      step,
                      phase,
                      atMonoMs: monoMs(),
                      atEpochMs: Date.now(),
                      ...fields,
                    },
                  ]),
                ),
              ] as const,
          ),
        );
        const observe = (engine: Engine): RestartObserver | undefined =>
          journals.get(engine)?.observe;
        const firstReads = new Map(
          readyOrder.flatMap((engine) => {
            const observer = observe(engine);
            return observer
              ? [[engine, firstScheduleList(observer)] as const]
              : [];
          }),
        );
        const connect = async (
          engine: Engine,
          opening = AbortSignal.any([signal, AbortSignal.timeout(240_000)]),
        ) => {
          const started = performance.now();
          const lane = await openLane(
            await engineBrowser(engine),
            network,
            engine,
            engine === 'allrice' ? await owner!.target(engine) : stock!.target,
            paintProbe,
            signal,
            onUnexpectedPrompt,
            opening,
            observe(engine),
          );
          const readyAt = performance.now();
          replay.set(engine, lane);
          await append('schedule-joins.jsonl', [
            { engine, stage, elapsedMs: readyAt - started },
          ]);
          return { lane, readyAt };
        };
        async function restart(engine: Engine, active: AbortSignal) {
          const mark = observe(engine)!;
          const confirm: ConfirmRestart =
            engine === 'allrice'
              ? await owner!.restart(active, mark)
              : await stock!.restart(active);
          const result = await joinRestart(
            confirm(active).then(async (receipt) => {
              await append('schedule-restart-backend.jsonl', [
                { engine, ...receipt },
              ]);
              return receipt;
            }),
            connect(engine, active),
            mark,
          );
          const { startedAtMs, ...proof } = result.process;
          await append('schedule-restarts.jsonl', [
            {
              engine,
              ...proof,
              elapsedMs: result.workbench.readyAt - startedAtMs,
            },
          ]);
        }
        try {
          for (const engine of readyOrder) {
            if (!scheduled.some((row) => row.sample.engine === engine))
              continue;
            const active = AbortSignal.any([
              signal,
              AbortSignal.timeout(240_000),
            ]);
            try {
              if (stage === 'restarted') await restart(engine, active);
              else await connect(engine, active);
            } catch (error) {
              const failure =
                journals.get(engine)?.failure(error) ?? failureCode(error);
              unavailable.set(engine, failure);
              await observe(engine)?.('restart-join', 'error', {
                failure,
              });
            }
          }
          for (const batch of batches(options)) {
            for (const engine of batch.order) {
              const rows = batch.slots.flatMap(
                (slot) => bySample.get(engine + ':' + slot.trace) ?? [],
              );
              if (!rows.length) continue;
              signal.throwIfAborted();
              let lane = replay.get(engine);
              let failure = unavailable.get(engine);
              const firstRead = firstReads.get(engine)?.(rows[0]!.sample.trace);
              if (!failure && lane?.page.isClosed()) {
                await lane.close();
                try {
                  ({ lane } = await connect(engine));
                } catch (error) {
                  lane = undefined;
                  failure = failureCode(error);
                }
              }
              let results: (ScheduleRead | undefined)[] = [];
              let closeUnconfirmed = false;
              if (!failure && lane) {
                try {
                  const outcome = await lane.readSchedules(
                    rows.map(({ session, sample }) => ({
                      session,
                      receipt: sample.schedule?.receiptBound
                        ? sample.schedule.receipt
                        : undefined,
                    })),
                    options.timeoutMs,
                    firstRead?.start,
                  );
                  results = outcome.reads;
                  failure = outcome.interruption;
                  closeUnconfirmed = outcome.closeUnconfirmed;
                } catch (error) {
                  failure = failureCode(error);
                }
              }
              await firstRead?.finish(results[0], failure);
              const concurrent = concurrentScheduleReads(
                batch.width,
                results.flatMap((read) => read ?? []),
              );
              const outcomes = rows.map(({ sample }, index) => ({
                sample,
                result: results[index],
              }));
              for (const { sample, result } of outcomes.sort(
                (a, b) =>
                  (a.result?.failedEpochMs ??
                    a.result?.endedEpochMs ??
                    Infinity) -
                  (b.result?.failedEpochMs ??
                    b.result?.endedEpochMs ??
                    Infinity),
              )) {
                const reason =
                  result?.failure ??
                  (!result
                    ? (failure ?? 'schedule-durable-connection-unconfirmed')
                    : undefined);
                const checkFailure =
                  reason ??
                  (!concurrent
                    ? 'schedule-read-overlap-unconfirmed'
                    : undefined);
                const evidence = (sample.schedule ??= {});
                if (result) evidence[stage] = { ...result, concurrent };
                if (checkFailure) evidence.failure ??= checkFailure;
                await append('schedule-durability.jsonl', [
                  {
                    trace: sample.trace,
                    index: sample.index,
                    phase: sample.phase,
                    engine,
                    stage,
                    concurrency: batch.concurrency,
                    width: batch.width,
                    order: batch.order.indexOf(engine),
                    taskId: evidence.receiptBound
                      ? evidence.receipt?.id
                      : undefined,
                    result: evidence[stage],
                    failure: checkFailure,
                  },
                ]);
                if (checkFailure && !firstReadFailure) {
                  firstReadFailure = true;
                  const witness = failureAt(sample, stage, checkFailure);
                  await saveFirst(witness);
                  await save(
                    'first-schedule-read-failure.json',
                    JSON.stringify(witness, null, 2) + '\n',
                  );
                  if (!closeUnconfirmed && !lane?.page.isClosed())
                    await lane?.page
                      .screenshot({
                        path: join(
                          options.out,
                          'first-schedule-read-failure.png',
                        ),
                        timeout: 2500,
                      })
                      .catch(() => {});
                }
              }
              // Keep the interrupted batch evidence before stopping a run
              // whose previous browser requests cannot be proven quiescent.
              check(!closeUnconfirmed, 'schedule-read-quiescence-unconfirmed');
            }
          }
          const cleanupLane = stage === 'restarted' && replay.get('allrice');
          if (cleanupLane) {
            const owned = scheduled.flatMap(({ sample, session }) => {
              const { receipt, receiptBound, restarted } =
                sample.schedule ?? {};
              return sample.engine === 'allrice' &&
                receiptBound &&
                receipt &&
                restarted?.count === 1
                ? [{ session, receipt }]
                : [];
            });
            if (owned.length) {
              const accountId = cleanupLane.accountId;
              check(owner && accountId, 'schedule-cleanup-scope-unconfirmed');
              await owner.retireSchedules(
                accountId,
                owned.map(({ session, receipt }) => ({
                  session,
                  id: receipt.id,
                })),
                AbortSignal.any([signal, AbortSignal.timeout(240_000)]),
              );
              await append(
                'schedule-cleanup.jsonl',
                owned.map(({ session, receipt }) => ({
                  sessionKey: keyOf(session),
                  taskId: receipt.id,
                  confirmedAbsent: true,
                })),
              );
            }
          }
        } finally {
          const closed = await Promise.allSettled(
            [...replay.values()].map((lane) => lane.close()),
          );
          check(
            closed.every(({ status }) => status === 'fulfilled'),
            'schedule-read-quiescence-unconfirmed',
          );
        }
      }
    }
  } catch (error) {
    setupFailure ??= failureCode(error);
  } finally {
    const dispose = async (name: string, close: () => Promise<unknown>) => {
      try {
        await close();
      } catch {
        cleanup.push(name);
      }
    };
    await dispose('pg-evidence', endPhase);
    await collectGuest();
    for (const [engine, browserOwner] of browserOwners)
      await dispose('browser-' + engine, () => browserOwner.close());
    await dispose('browser-network', async () => browserNetwork?.close());
    if (unexpectedBrowserPrompt)
      setupFailure ??= 'batch-extra-prompt-unconfirmed';
    await dispose('native-host', async () => stock?.close());
    await dispose('allrice-owner', async () => {
      if (owner) {
        const receipt = await owner.close(AbortSignal.timeout(240_000));
        check(
          receipt.runId === runId && receipt.released === true,
          'owner-release-unconfirmed',
        );
      }
    });
    await dispose('provider', async () => provider?.close());
    await dispose('provider-write-evidence', async () => {
      if (!provider) return;
      for (const engine of engines) {
        const events = await wireEvents(root, engine);
        if (engine === 'allrice' && pendingWireLegs) sealedWireEvents = events;
        for (const event of events) {
          wireTrace.push({
            ...event,
            engine,
            ...(event.requestId && { requestId: keyOf(event.requestId) }),
          });
          if (!event.wire) continue;
          const entry = {
            engine,
            wire: event.wire,
            atMonoMs: event.atMonoMs,
            trace: event.trace,
            nativeCallKey: event.nativeCallKey,
          };
          if (event.stage === 'provider.first_body_write') writes.push(entry);
          if (event.stage === 'provider.fetch_started') fetches.push(entry);
          if (event.stage === 'provider.fetch_rejected') rejected.push(entry);
        }
      }
      await append('provider-writes.jsonl', writes);
      await append('provider-fetches.jsonl', fetches);
      await append('provider-rejections.jsonl', rejected);
      await append('provider-receipts.jsonl', provider.receipts());
    });
    await dispose('trace-evidence', async () => {
      const original = join(root, 'worker-trace.jsonl');
      const receipt = await optionalFile(
        join(root, 'worker-trace-receipt.json'),
      );
      if (receipt) {
        await save('trace-worker-receipt.json', receipt);
        try {
          traceReceipt = JSON.parse(receipt);
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          setupFailure ??= 'worker-trace-receipt-invalid';
        }
      }
      const evidence = join(options.out, 'trace-worker.jsonl');
      const copied = await copyFile(
        original,
        evidence,
        constants.COPYFILE_EXCL,
      ).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return false;
          throw error;
        },
      );
      if (copied) {
        const trace = await readWorkerTrace(evidence);
        workerTrace = trace.events;
        if (trace.invalid) setupFailure ??= 'worker-trace-record-invalid';
      }
      if (options.scenario === 'schedule-create')
        await append(
          'schedule-restart-supervisor.jsonl',
          workerTrace.filter((event) => event.stage.startsWith('supervisor.')),
        );
      if (database && options.probe === 'heavy')
        lockTrace = pgLockEvents(
          await database.logSnapshot(),
          'bench42_' + runId,
        );
      await append('trace-guest.jsonl', guestTrace);
      await append('trace-pg-locks.jsonl', lockTrace);
    });
    if (!cleanup.includes('allrice-owner'))
      await dispose('postgres', async () => database?.close());
    if (!cleanup.length)
      await dispose('scratch', () =>
        rm(root, { force: true, recursive: true }),
      );
  }
  const traceSealPid = owner?.traceSealPid;
  const traceComplete =
    completeTrace(traceReceipt, workerTrace, runId) &&
    fixtureTraceSealed(traceReceipt, runId, traceSealPid);
  if (candidate && !traceComplete)
    setupFailure ??= 'worker-trace-writer-unconfirmed';
  if (pendingWireLegs) {
    for (const leg of pendingWireLegs) {
      if (traceComplete && sealedWireEvents && provider)
        finalizeLeg(leg, provider, sealedWireEvents, options);
      else if (leg.sample.status === 'ok') {
        leg.sample.status = 'failed';
        leg.sample.failure = 'worker-wire-evidence-unconfirmed';
      }
      samples.push(leg.sample);
    }
    await append(
      'runs.jsonl',
      pendingWireLegs.map(({ sample }) => sample),
    );
    await append(
      'spans.jsonl',
      pendingWireLegs.flatMap((leg) => spans(leg, options.timeoutMs)),
    );
  }
  await append('guest-timings.jsonl', guestTimingBreakdown(guestTrace));
  const managedLegs = managedLegEvidence(guestTrace, workerTrace, wireTrace);
  await append('managed-legs.jsonl', managedLegs);
  const managedAcceptance =
    options.engine !== 'native-dsh' &&
    (options.scenario === 'chat-normal' ||
      options.scenario === 'schedule-create')
      ? verifyManagedLegs(
          [...batches(options)].flatMap(({ slots }) =>
            slots.map(({ trace }) => trace),
          ),
          options.scenario === 'schedule-create' ? 2 : 1,
          samples,
          managedLegs,
          guestTrace,
          workerTrace,
          wireTrace,
        )
      : undefined;
  if (managedAcceptance && !managedAcceptance.ok)
    setupFailure ??= 'managed-leg-evidence-unconfirmed';
  const modelSyncComplete = completeModelSyncTrace(workerTrace, guestTrace);
  if (!modelSyncComplete) setupFailure ??= 'model-sync-trace-unconfirmed';
  try {
    const web = webPublicationEvents(
      await optionalFile(join(options.out, 'trace-web.jsonl')),
    );
    const timings = publicationBreakdown(samples, guestTrace, workerTrace, web);
    await append('publication-timings.jsonl', timings);
    if (managedAcceptance?.ok) {
      const delivered = new Set(
        timings
          .filter(
            (row) => row.terminal && row.webToNativeTerminalMs !== undefined,
          )
          .map((row) => row.requestKey),
      );
      if (
        samples.some(
          (sample) =>
            sample.engine === 'allrice' &&
            sample.status === 'ok' &&
            !delivered.has(sample.requestKey),
        )
      )
        setupFailure ??= 'terminal-publication-trace-unconfirmed';
    }
  } catch (error) {
    setupFailure ??= failureCode(error);
  }
  const result = report(options, samples, pg, cleanup.length === 0);
  const attribution = postgresAttribution(workerTrace, pg);
  if (options.probe === 'heavy' && candidate)
    await save(
      'pg-attribution.json',
      JSON.stringify(attribution, null, 2) + '\n',
    );
  const traces = segmentedTraces(
    samples,
    wireTrace,
    workerTrace,
    guestTrace,
    lockTrace,
    clocks,
  );
  const probeGaps = traces.rows
    .filter(
      (row) =>
        row.engine === 'allrice' &&
        row.status === 'ok' &&
        (!row.workerLoopWindows.some(
          (window) =>
            (window.count ?? 0) > 0 || (window.missedWindows ?? 0) > 0,
        ) ||
          (options.probe === 'heavy' &&
            (!row.postgres.checkoutMs.n || !row.postgres.sqlRoundTripMs.n))),
    )
    .map(({ trace, pair, phase, concurrency }) => ({
      trace,
      pair,
      phase,
      concurrency,
    }));
  if (probeGaps.length) setupFailure ??= 'worker-resource-probe-incomplete';
  if (
    engines.some(
      (engine) =>
        traces.coverage[engine].complete !==
        samples.filter(
          (sample) => sample.engine === engine && sample.status === 'ok',
        ).length,
    )
  )
    setupFailure ??= guestTraceFailure ?? 'trace-segment-incomplete';
  await append('trace-segments.jsonl', traces.rows);
  await append('trace-unbound-failures.jsonl', traces.unboundFailures);
  await append('trace-unbound-locks.jsonl', traces.unmappedLocks);
  await save(
    'trace-summary.md',
    traceSummary(traces, options.probe, guestTraceFailure, attribution),
  );
  const providerConnections =
    provider && connectionSummary(provider.connections());
  const providerRequests =
    provider &&
    accountForProviderRequests(samples, provider.receipts(), writes, fetches);
  if (providerRequests && !providerRequests.balanced)
    setupFailure ??= 'provider-request-accounting';
  const gate = {
    ...result,
    firstObservedFailure,
    firstFailure: firstObservedFailure
      ? samples.find(
          (sample) =>
            sample.trace === firstObservedFailure!.trace &&
            sample.engine === firstObservedFailure!.engine,
        )
      : result.firstFailure,
    providerConnections,
    providerRequests,
    trace: {
      coverage: traces.coverage,
      ...(candidate && {
        writer: {
          complete: traceComplete,
          traceSealPid,
          receipt: traceReceipt,
        },
      }),
      guestTraceFailure,
      modelSyncComplete,
      managedAcceptance,
      unboundFailures: traces.unboundFailures.length,
      unboundLocks: traces.unmappedLocks.length,
      probeGaps,
    },
    status: setupFailure ? ('fail' as const) : result.status,
    identity: {
      runId,
      sha,
      tree,
      lockSha256,
      nativeDsh: stock?.identity,
      allrice: candidate?.identity,
      guest: candidate?.guest,
    },
    machine: {
      platform: platform(),
      release: release(),
      arch: arch(),
      cpu: cpus()[0]?.model,
      memoryBytes: totalmem(),
    },
    browser: { version: chrome, ...browserSettings },
    postgres: database?.version,
    route,
    matrix: {
      engine: options.engine,
      case: options.scenario,
      heat: options.heat,
      probe: options.probe,
      coldDimension: options.heat === 'cold' ? 'provider-tcp' : undefined,
      history: 'empty-root',
      titleGeneration: 'disabled',
      warmup: options.warmup,
      runs: options.runs,
      concurrency: options.concurrency,
      seed: options.seed,
      timeoutMs: options.timeoutMs,
    },
    setupFailure,
    cleanup: {
      unconfirmed: cleanup,
      recoveryRoot: cleanup.length ? root : undefined,
    },
  };
  await save('gate.json', JSON.stringify(gate, null, 2) + '\n');
  if (provider)
    await save(
      'provider-connections.jsonl',
      provider
        .connections()
        .map((event) => JSON.stringify(event) + '\n')
        .join(''),
    );
  await save('paired.csv', pairedCsv(gate.pairs, options.timeoutMs));
  await save('summary.md', summary(gate, options, sha));
  console.log('bench-42-speed ' + gate.status + ' ' + options.out);
  return ['pass', 'smoke', 'diagnostic'].includes(gate.status) ? 0 : 1;
}

if (process.argv.slice(2).includes('--help')) console.log(help);
else {
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  process
    .on('SIGINT', interrupt)
    .on('SIGTERM', interrupt)
    .on('SIGHUP', interrupt);
  try {
    process.umask(0o077);
    process.exitCode = await run(
      optionsFrom(process.argv.slice(2)),
      stop.signal,
    );
  } catch (error) {
    console.error('bench-42-speed ' + failureCode(error));
    process.exitCode = 2;
  } finally {
    process
      .off('SIGINT', interrupt)
      .off('SIGTERM', interrupt)
      .off('SIGHUP', interrupt);
  }
}
