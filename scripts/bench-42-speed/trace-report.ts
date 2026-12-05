import { distribution } from './bench-42-report.ts';
import type { PgWindow, Sample } from './bench-42-report.ts';
import type { Probe } from './contracts.ts';
import { check } from './contracts.ts';

export type WireEvent = {
  stage: string;
  engine?: Sample['engine'];
  wire?: string;
  trace?: string;
  requestId?: string;
  nativeCallKey?: string;
  atMonoMs: number;
};

export type WorkerEvent = {
  stage: string;
  atMonoMs: number;
  workerPid: number;
  seq?: number;
  requestKey?: string;
  sessionKey?: string;
  nativeCallKey?: string;
  referenceKey?: string;
  referenceAttemptKey?: string;
  referenceRequestKey?: string;
  kind?: string;
  checkpoint?: string;
  code?: string;
  errorType?: string;
  backendPid?: number;
  connectionId?: number;
  purpose?: string;
  factory?: string;
  callerStack?: string[];
  connectStack?: string[];
  reason?: string;
  queued?: boolean;
  outcome?: string;
  durationMs?: number;
  gcKind?: number;
  gcFlags?: number;
  ok?: boolean;
  enqueuedMonoMs?: number;
  startedMonoMs?: number;
  windowStart?: number;
  p95Ms?: number;
  maxMs?: number;
  count?: number;
  expectedSamples?: number;
  missedSamples?: number;
  missedWindows?: number;
  timerDriftMs?: number;
  writer?: { pending: number; dropped: number; peakPending: number };
};

export async function readTraceEvents(
  lines: AsyncIterable<string> | Iterable<string>,
) {
  const events: WorkerEvent[] = [];
  for await (const line of lines) {
    if (!line) continue;
    try {
      const event = JSON.parse(line) as WorkerEvent;
      if (
        !event ||
        typeof event.stage !== 'string' ||
        !Number.isFinite(event.atMonoMs)
      )
        return { events, invalid: true };
      events.push(event);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return { events, invalid: true };
    }
  }
  return { events, invalid: false };
}

export function postgresAttribution(
  worker: WorkerEvent[],
  windows: PgWindow[],
) {
  const connection = ({ connectionId, workerPid }: WorkerEvent) =>
    connectionId === undefined ? undefined : workerPid + ':' + connectionId;
  const opened = worker.filter(({ stage }) => stage === 'pg.physical_open');
  const closes = index(
    worker.filter(({ stage }) => stage === 'pg.physical_close'),
    connection,
  );
  const queries = index(
    worker.filter(({ stage }) => stage === 'pg.sql_ready'),
    connection,
  );
  return windows.map((window) => {
    const within = ({ atMonoMs }: WorkerEvent) =>
      atMonoMs >= (window.fromMonoMs ?? Infinity) &&
      atMonoMs <= (window.toMonoMs ?? -Infinity);
    const measured = opened.filter(within);
    const sources = new Map<
      string,
      {
        purpose: string;
        factory: string;
        callerStack: string[];
        opened: number;
        closed: number;
        singleSql: number;
        closeReasons: Record<string, number>;
      }
    >();
    for (const event of measured) {
      const purpose = event.purpose ?? 'unattributed';
      const factory = event.factory ?? 'unobserved';
      const callerStack = event.callerStack?.length
        ? event.callerStack
        : (event.connectStack ?? []);
      const id = JSON.stringify([purpose, factory, callerStack]);
      const group = sources.get(id) ?? {
        purpose,
        factory,
        callerStack,
        opened: 0,
        closed: 0,
        singleSql: 0,
        closeReasons: {},
      };
      const closed = closes(connection(event))[0];
      group.opened++;
      if (closed) {
        group.closed++;
        if (queries(connection(event)).length === 1) group.singleSql++;
        const reason = closed.reason ?? 'unobserved';
        group.closeReasons[reason] = (group.closeReasons[reason] ?? 0) + 1;
      }
      sources.set(id, group);
    }
    const acquisitions = worker.filter(
      (event) => event.stage === 'pg.short_read_acquire' && within(event),
    );
    return {
      phase: window.phase,
      concurrency: window.concurrency,
      width: window.width,
      fromMonoMs: window.fromMonoMs,
      toMonoMs: window.toMonoMs,
      pgLogPhysical: window.physical,
      pgLogBefore: window.before,
      pgLogOpened: window.opened,
      workerPhysical: measured.length,
      shortRead: {
        acquired: acquisitions.filter(({ outcome }) => outcome === 'ok').length,
        queued: acquisitions.filter(({ queued }) => queued).length,
        rejected: acquisitions.filter(({ outcome }) => outcome !== 'ok').length,
        waitMs: distribution(
          acquisitions.flatMap((event) =>
            event.queued
              ? (difference(event.startedMonoMs, event.atMonoMs) ?? [])
              : [],
          ),
        ),
        retired: worker.filter(
          (event) => event.stage === 'pg.short_read_retire' && within(event),
        ).length,
      },
      sources: [...sources.values()].sort(
        (a, b) => b.singleSql - a.singleSql || b.opened - a.opened,
      ),
    };
  });
}

type GuestEvent =
  | {
      stage: 'guest.stream_fetch' | 'guest.frame';
      kind?: 'text-delta' | 'tool-call-delta' | 'finish';
      referenceKey: string;
      atGuestMonoMs: number;
    }
  | {
      stage: 'guest.reference_send' | 'guest.reference_recv';
      referenceRequestKey: string;
      atGuestMonoMs: number;
    };

export function guestEvents(output: string): GuestEvent[] {
  check(!output || output.endsWith('\n'), 'guest-trace-truncated');
  return output
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const row = JSON.parse(line) as GuestEvent;
      check(
        row && Number.isFinite(row.atGuestMonoMs) && row.atGuestMonoMs >= 0,
        'guest-trace-invalid',
      );
      if (
        row.stage === 'guest.reference_send' ||
        row.stage === 'guest.reference_recv'
      ) {
        check(
          typeof row.referenceRequestKey === 'string' &&
            /^[0-9a-f]{24}$/u.test(row.referenceRequestKey),
          'guest-trace-invalid',
        );
        return {
          stage: row.stage,
          referenceRequestKey: row.referenceRequestKey,
          atGuestMonoMs: row.atGuestMonoMs,
        };
      }
      check(
        'referenceKey' in row &&
          typeof row.referenceKey === 'string' &&
          /^[0-9a-f]{24}$/u.test(row.referenceKey) &&
          ((row.stage === 'guest.stream_fetch' && row.kind === undefined) ||
            (row.stage === 'guest.frame' &&
              ['text-delta', 'tool-call-delta', 'finish'].includes(
                row.kind ?? '',
              ))),
        'guest-trace-invalid',
      );
      return {
        stage: row.stage,
        kind: row.kind,
        referenceKey: row.referenceKey,
        atGuestMonoMs: row.atGuestMonoMs,
      };
    });
}

type LockWait = {
  backendPid: number;
  atEpochMs: number;
  waitedMs: number;
  acquired: boolean;
};

export function pgLockEvents(log: string, database: string): LockWait[] {
  return log.split('\n').flatMap((line) => {
    const [, pid, db, , epoch, message] = line.split('|');
    if (db !== database || !pid || !/^\d+$/u.test(pid)) return [];
    const wait =
      /\b(still waiting for|acquired) \w+Lock on .+ after (\d+(?:\.\d+)?) ms/u.exec(
        message ?? '',
      );
    const atEpochMs = epoch ? Date.parse(epoch) : NaN;
    if (!wait || !Number.isFinite(atEpochMs)) return [];
    return [
      {
        backendPid: Number(pid),
        atEpochMs,
        waitedMs: Number(wait[2]),
        acquired: wait[1] === 'acquired',
      },
    ];
  });
}

function index<T>(items: T[], key: (item: T) => string | number | undefined) {
  const entries = new Map<string | number, T[]>();
  for (const item of items) {
    const id = key(item);
    if (id === undefined) continue;
    const group = entries.get(id) ?? [];
    group.push(item);
    entries.set(id, group);
  }
  return (id: string | number | undefined) =>
    id === undefined ? [] : (entries.get(id) ?? []);
}

function one<T>(items: T[], where: (item: T) => boolean): T | undefined {
  const matches = items.filter(where);
  return matches.length === 1 ? matches[0] : undefined;
}

function difference(start?: number, end?: number) {
  if (start !== undefined && end !== undefined) return end - start;
}

/** Both directions constrain the same Guest-to-Host monotonic offset.
 * Host issue precedes the response headers observed by Guest. */
export function referenceClockBounds(
  ack: number | undefined,
  entered: number,
  issued: number,
  guestSend: number,
  guestRecv: number,
) {
  if (
    ![entered, issued, guestSend, guestRecv].every(Number.isFinite) ||
    issued < entered ||
    guestRecv < guestSend
  )
    return;
  const lower = issued - guestRecv;
  const upper = entered - guestSend;
  if (lower > upper) return;
  return {
    guestToHostOffsetMs: { lower, upper },
    ackToGuestSendMs:
      ack === undefined
        ? undefined
        : { lower: guestSend + lower - ack, upper: guestSend + upper - ack },
    guestSendToHostEnterMs: { lower: 0, upper: upper - lower },
  };
}

/** A constrained offset from Guest monotonic to Host monotonic. One-way
 * latency has an interval because no shared epoch is assumed for the VM. */
export function guestFrameBounds(
  workerFetch: number | undefined,
  workerFrame: number | undefined,
  guestFetch: number | undefined,
  guestFrame: number | undefined,
  browserFrame: number | undefined,
  browserErrorMs = 0,
) {
  if (
    workerFetch === undefined ||
    workerFrame === undefined ||
    guestFetch === undefined ||
    guestFrame === undefined
  )
    return;
  const lower = workerFrame - guestFrame;
  const upper = Math.min(
    workerFetch - guestFetch,
    browserFrame === undefined
      ? Infinity
      : browserFrame + browserErrorMs - guestFrame,
  );
  if (lower > upper) return;
  return {
    workerToGuestMs: { lower: 0, upper: upper - lower },
    guestToBrowserMs:
      browserFrame === undefined
        ? undefined
        : {
            lower: Math.max(
              0,
              browserFrame - browserErrorMs - guestFrame - upper,
            ),
            upper: browserFrame + browserErrorMs - guestFrame - lower,
          },
    guestToHostOffsetMs: { lower, upper },
  };
}

export type ClockBridge = {
  hostMonoMs: number;
  hostEpochMs: number;
  uncertaintyMs: number;
};

export function segmentedTraces(
  samples: Sample[],
  wire: WireEvent[],
  worker: WorkerEvent[],
  guest: GuestEvent[],
  locks: LockWait[],
  clocks: ReadonlyMap<string, ClockBridge>,
) {
  const byWire = index(wire, (event) => event.wire);
  const byWireTrace = index(
    wire,
    (event) => event.trace && event.engine + ':' + event.trace,
  );
  const wireByCall = index(wire, (event) => event.nativeCallKey);
  const byRequest = index(worker, (event) => event.requestKey);
  const byRoot = index(worker, (event) => event.sessionKey);
  const byCall = index(worker, (event) => event.nativeCallKey);
  const streamByReference = index(
    worker.filter((event) => !event.nativeCallKey),
    (event) => event.referenceKey,
  );
  const byReference = index(guest, (event) =>
    'referenceKey' in event ? event.referenceKey : undefined,
  );
  const byReferenceRequest = index(guest, (event) =>
    'referenceRequestKey' in event ? event.referenceRequestKey : undefined,
  );
  const ackByRequest = index(
    wire.filter((event) => event.stage === 'guest.inbox.accepted'),
    (event) => event.requestId,
  );
  const loops = worker.filter((event) => event.stage === 'worker.event_loop');
  const gcByWorker = index(
    worker.filter((event) => event.stage === 'worker.gc'),
    (event) => event.workerPid,
  );
  const seals = index(
    worker.filter(({ stage }) => stage === 'gateway.seal_branch'),
    (event) => event.nativeCallKey,
  );
  const attempts = index(worker, (event) => event.referenceAttemptKey);
  const queries = index(
    worker.filter((event) => event.stage === 'pg.sql_ready'),
    (event) => event.backendPid,
  );
  const locksByQuery = new Map<WorkerEvent, LockWait[]>();
  for (const lock of locks) {
    const query = one(queries(lock.backendPid), (row) => {
      if (row.startedMonoMs === undefined) return false;
      // Both readings use M1 wall time after applying a measured host bridge.
      const bridge = clocks.get('run');
      if (!bridge) return false;
      const ms = lock.atEpochMs - bridge.hostEpochMs + bridge.hostMonoMs;
      return (
        ms >= row.startedMonoMs - bridge.uncertaintyMs &&
        ms <= row.atMonoMs + bridge.uncertaintyMs
      );
    });
    if (query)
      locksByQuery.set(query, [...(locksByQuery.get(query) ?? []), lock]);
  }

  const rows = samples.map((sample) => {
    const {
      engine,
      trace,
      index: pair,
      phase,
      requestKey,
      sessionKey,
      browser,
    } = sample;
    const bridge = clocks.get(engine + ':' + trace);
    const origin =
      bridge && browser?.foreground
        ? browser.actionEpochMs - bridge.hostEpochMs + bridge.hostMonoMs
        : undefined;
    const afterClick = (elapsed?: number) =>
      origin !== undefined && elapsed !== undefined
        ? origin + elapsed
        : undefined;
    const ack =
      engine === 'allrice'
        ? one(ackByRequest(requestKey), () => true)?.atMonoMs
        : afterClick(browser?.ackMs);
    const scopedRequest = engine === 'allrice' ? requestKey : undefined;
    const scopedSession = engine === 'allrice' ? sessionKey : undefined;
    const bound = byRequest(scopedRequest).filter(
      (event) => event.stage === 'worker.native_call_bound',
    );
    const referenceAttempts = bound.map((call) => {
      const events = attempts(call.referenceAttemptKey).filter(
        (event) => event.workerPid === call.workerPid,
      );
      const enter = one(
        events,
        (event) => event.stage === 'host.reference_enter',
      );
      const selected = one(
        events,
        (event) => event.stage === 'worker.reference_selected',
      );
      const issued = one(
        events,
        (event) =>
          event.stage === 'worker.reference_issued' &&
          event.nativeCallKey === call.nativeCallKey,
      );
      const referenceRequestKey = selected?.referenceRequestKey;
      const guestRequest = byReferenceRequest(referenceRequestKey);
      const guestSend = one(
        guestRequest,
        (event) => event.stage === 'guest.reference_send',
      )?.atGuestMonoMs;
      const guestRecv = one(
        guestRequest,
        (event) => event.stage === 'guest.reference_recv',
      )?.atGuestMonoMs;
      const entered = enter?.atMonoMs;
      const selectedAt = selected?.atMonoMs;
      const issuedAt = issued?.atMonoMs;
      const clockBounds =
        entered !== undefined &&
        selectedAt !== undefined &&
        issuedAt !== undefined &&
        entered <= selectedAt &&
        selectedAt <= issuedAt &&
        guestSend !== undefined &&
        guestRecv !== undefined
          ? referenceClockBounds(ack, entered, issuedAt, guestSend, guestRecv)
          : undefined;
      return {
        referenceRequestKey,
        referenceAttemptKey: call.referenceAttemptKey,
        nativeCallKey: call.nativeCallKey,
        referenceKey: issued?.referenceKey,
        guestSendMonoMs: guestSend,
        guestRecvMonoMs: guestRecv,
        hostEnterMonoMs: entered,
        selectionMonoMs: selectedAt,
        issuedMonoMs: issuedAt,
        ackToSelectionMs: difference(ack, selectedAt),
        hostEnterToSelectionMs: difference(entered, selectedAt),
        guestRoundTripMs: difference(guestSend, guestRecv),
        clockBounds,
      };
    });
    const unissued = byRoot(scopedSession).filter(
      (event) =>
        event.stage === 'worker.failure' &&
        !event.requestKey &&
        !event.nativeCallKey &&
        Boolean(requestKey),
    );
    const stages = new Set<WorkerEvent>([
      ...byRequest(scopedRequest),
      ...bound.flatMap(({ nativeCallKey }) => byCall(nativeCallKey)),
      ...byRequest(scopedRequest)
        .filter((event) => event.stage === 'worker.reference_issued')
        .flatMap((event) => streamByReference(event.referenceKey)),
      ...byRoot(scopedSession)
        .filter(
          (row) =>
            row.stage === 'worker.reference_selected' && Boolean(requestKey),
        )
        .flatMap((row) =>
          attempts(row.referenceAttemptKey).filter(
            (event) => !event.requestKey && !event.nativeCallKey,
          ),
        ),
    ]);
    const ownWire = (event: WireEvent) =>
      event.engine === engine &&
      (event.trace === trace ||
        (event.trace === undefined &&
          bound.some(
            (call) =>
              call.nativeCallKey && call.nativeCallKey === event.nativeCallKey,
          )));
    const wireIds = new Set([
      ...byWireTrace(engine + ':' + trace).flatMap((event) => event.wire ?? []),
      ...bound.flatMap((call) =>
        wireByCall(call.nativeCallKey)
          .filter(ownWire)
          .flatMap((event) => event.wire ?? []),
      ),
      ...sample.provider.map((provider) => provider.wire),
    ]);
    const ordered = [...wireIds]
      .map((id) => ({
        id,
        provider: one(sample.provider, (provider) => provider.wire === id),
        events: byWire(id).filter(ownWire),
      }))
      .sort(
        (a, b) =>
          (a.events[0]?.atMonoMs ?? Infinity) -
          (b.events[0]?.atMonoMs ?? Infinity),
      );
    const resolved = ordered.map(({ id, provider: receipt, events }) => {
      const fetch = one(
        events,
        (event) => event.stage === 'provider.fetch_started',
      );
      const write = one(
        events,
        (event) => event.stage === 'provider.first_body_write',
      );
      const rejected = one(
        events,
        (event) => event.stage === 'provider.fetch_rejected',
      );
      const bind = one(
        bound,
        (event) =>
          event.nativeCallKey === fetch?.nativeCallKey &&
          Boolean(event.nativeCallKey),
      );
      const issued =
        bind &&
        one(
          byCall(bind.nativeCallKey),
          (event) =>
            event.stage === 'worker.reference_issued' &&
            event.requestKey === requestKey,
        );
      const linked =
        engine === 'native-dsh'
          ? Boolean(receipt && requestKey && fetch?.trace === trace)
          : Boolean(
              issued &&
              (!write || fetch?.nativeCallKey === write.nativeCallKey),
            );
      return {
        id,
        receipt,
        fetch,
        write,
        rejected,
        bind,
        issued,
        linked,
      };
    });
    const firstFetch = resolved
      .flatMap(({ id, linked, fetch }) =>
        linked && fetch ? [{ id, atMonoMs: fetch.atMonoMs }] : [],
      )
      .sort((a, b) => a.atMonoMs - b.atMonoMs)[0];
    // The fixture is the only source of model frames. An attempted socket
    // write can be buffered and never reach it, so use the fixture receipts.
    const responseWires = resolved.filter((wire) => wire.receipt);
    const textWire = one(
      responseWires,
      (wire) => wire.receipt?.deltaKind !== 'tool',
    );
    const responseWiresByCall = index(
      responseWires,
      (wire) => wire.issued?.nativeCallKey,
    );
    const timelines = resolved.map(
      ({ id, receipt, fetch, write, rejected, bind, issued, linked }) => {
        // Fixture receipt order is fixed even when another wire is incomplete.
        const leg =
          linked && receipt ? sample.provider.indexOf(receipt) + 1 : undefined;
        const callWires = responseWiresByCall(issued?.nativeCallKey);
        const call =
          linked && issued && callWires.length === 1 && callWires[0]?.id === id
            ? byCall(issued.nativeCallKey).filter(
                (event) => event.referenceKey === issued.referenceKey,
              )
            : [];
        const provider = linked ? receipt : undefined;
        const fetchAt = linked ? fetch?.atMonoMs : undefined;
        const writeAt = linked ? write?.atMonoMs : undefined;
        const kind =
          provider?.deltaKind === 'tool' ? 'tool-call-delta' : 'text-delta';
        const workerFetch = one(
          call,
          (event) => event.stage === 'worker.stream_fetch',
        );
        const workerFrame = one(
          call,
          (event) =>
            event.stage === 'worker.first_frame' && event.kind === kind,
        );
        const guestFetch = one(
          byReference(workerFetch?.referenceKey),
          (event) => event.stage === 'guest.stream_fetch',
        );
        const guestFrame = one(
          byReference(workerFetch?.referenceKey),
          (event) => event.stage === 'guest.frame' && event.kind === kind,
        );
        const joined = one(
          call,
          (event) => event.stage === 'worker.terminal_join',
        );
        const reference = one(
          referenceAttempts,
          (attempt) =>
            attempt.nativeCallKey === bind?.nativeCallKey &&
            attempt.referenceKey === issued?.referenceKey,
        );
        const textResponse = Boolean(provider && id === textWire?.id);
        const toolReceiptMs = sample.schedule?.receiptBound
          ? sample.schedule.receipt?.elapsedMs
          : undefined;
        const painted = afterClick(
          provider?.deltaKind === 'tool' && leg === 1
            ? toolReceiptMs
            : textResponse
              ? browser?.firstTextMs
              : undefined,
        );
        const terminal = textResponse
          ? afterClick(browser?.nativeTerminalElapsedMs)
          : undefined;
        const guest = guestFrameBounds(
          workerFetch?.atMonoMs,
          workerFrame?.atMonoMs,
          guestFetch?.atGuestMonoMs,
          guestFrame?.atGuestMonoMs,
          painted,
          bridge?.uncertaintyMs,
        );
        return {
          wire: id,
          leg,
          kind,
          requestKey,
          nativeCallKey: bind?.nativeCallKey,
          observedNativeCallKey: fetch?.nativeCallKey,
          linked,
          referenceKey: workerFetch?.referenceKey,
          fetchMonoMs: fetch?.atMonoMs,
          fetchRejectedMonoMs: rejected?.atMonoMs,
          firstBodyWriteMonoMs: write?.atMonoMs,
          workerFrameMonoMs: workerFrame?.atMonoMs,
          guestFrameMonoMs: guestFrame?.atGuestMonoMs,
          clickToAckMs: difference(origin, ack),
          ackToFetchMs:
            id === firstFetch?.id ? difference(ack, fetchAt) : undefined,
          toolResultToConfirmationFetchMs:
            leg === 2
              ? difference(afterClick(toolReceiptMs), fetchAt)
              : undefined,
          fetchToFirstBodyWriteMs: difference(fetchAt, writeAt),
          firstBodyWriteToFirstProviderBodyMs: difference(
            writeAt,
            provider?.firstResponseBodyMonoMs,
          ),
          firstBodyWriteToFirstDeltaMs: difference(
            writeAt,
            provider?.firstDeltaMonoMs,
          ),
          firstDeltaToWorkerFrameMs: difference(
            provider?.firstDeltaMonoMs,
            workerFrame?.atMonoMs,
          ),
          guest,
          firstDeltaToBrowserMs: difference(
            provider?.firstDeltaMonoMs,
            painted,
          ),
          eofToTerminalJoinMs: difference(
            provider?.eofMonoMs,
            joined?.atMonoMs,
          ),
          terminalJoinToBrowserMs: difference(joined?.atMonoMs, terminal),
          eofToNativeTerminalBrowserMs: difference(
            provider?.eofMonoMs,
            terminal,
          ),
          complete: Boolean(
            fetch &&
            write &&
            provider?.firstResponseBodyMonoMs !== undefined &&
            provider.firstDeltaMonoMs !== undefined &&
            provider.eofMonoMs !== undefined &&
            origin !== undefined &&
            ack !== undefined &&
            painted !== undefined &&
            (!textResponse || terminal !== undefined) &&
            (engine === 'native-dsh' ||
              (bind &&
                reference?.clockBounds &&
                workerFetch &&
                workerFrame &&
                guestFrame &&
                guest &&
                joined)),
          ),
        };
      },
    );
    const workerPids = new Set([...stages].map((event) => event.workerPid));
    const loopEnd = afterClick(
      browser?.nativeTerminalElapsedMs ?? browser?.observedElapsedMs,
    );
    const sql = [...stages].filter((event) => event.stage === 'pg.sql_ready');
    const failures = [...new Set([...stages, ...unissued])].filter(
      (event) => event.stage === 'worker.failure',
    );
    return {
      engine,
      trace,
      pair,
      phase,
      concurrency: sample.concurrency,
      width: sample.width,
      order: sample.order,
      requestKey,
      sessionKey,
      status: sample.status,
      failure: sample.failure,
      clock: bridge,
      ackMonoMs: ack,
      clickToAckMs: difference(origin, ack),
      acceptedAttempts: sample.provider.length,
      referenceAttempts,
      timelines,
      failures,
      gatewayTiming: [...stages]
        .filter((event) => event.stage === 'gateway.timing')
        .map((event) => ({
          ...event,
          sealBranch: seals(event.nativeCallKey)[0]?.kind,
        })),
      postgres: {
        checkoutMs: distribution(
          [...stages].flatMap((event) =>
            event.stage === 'pg.pool_checkout'
              ? (difference(event.startedMonoMs, event.atMonoMs) ?? [])
              : [],
          ),
        ),
        driverQueueMs: distribution(
          sql.flatMap(
            (row) => difference(row.enqueuedMonoMs, row.startedMonoMs) ?? [],
          ),
        ),
        sqlRoundTripMs: distribution(
          sql.flatMap(
            (row) => difference(row.startedMonoMs, row.atMonoMs) ?? [],
          ),
        ),
        backendPids: [...new Set(sql.flatMap((row) => row.backendPid ?? []))],
        lockWaits: sql.flatMap((query) => locksByQuery.get(query) ?? []),
      },
      workerLoopWindows: loops.filter(
        (event) =>
          workerPids.has(event.workerPid) &&
          event.windowStart !== undefined &&
          origin !== undefined &&
          loopEnd !== undefined &&
          event.windowStart < loopEnd &&
          event.atMonoMs > origin,
      ),
      workerGc: [...workerPids].flatMap((pid) =>
        gcByWorker(pid).filter(
          ({ startedMonoMs, durationMs }) =>
            origin !== undefined &&
            loopEnd !== undefined &&
            startedMonoMs !== undefined &&
            durationMs !== undefined &&
            startedMonoMs < loopEnd &&
            startedMonoMs + durationMs > origin,
        ),
      ),
    };
  });
  const mapped = new Set(rows.flatMap((row) => row.failures));
  const mappedLocks = new Set(rows.flatMap((row) => row.postgres.lockWaits));
  return {
    rows,
    unmappedLocks: locks.filter((lock) => !mappedLocks.has(lock)),
    unboundFailures: worker.filter(
      (row) => row.stage === 'worker.failure' && !mapped.has(row),
    ),
    coverage: rows.reduce(
      (counts, row) => {
        const seen = counts[row.engine];
        seen.samples++;
        seen.attempts += row.timelines.length;
        const linked = row.timelines.filter((wire) => wire.linked);
        if (
          row.status === 'ok' &&
          linked.length > 0 &&
          linked.length === row.acceptedAttempts &&
          linked.every((wire) => wire.complete)
        )
          seen.complete++;
        return counts;
      },
      {
        'native-dsh': { samples: 0, attempts: 0, complete: 0 },
        allrice: { samples: 0, attempts: 0, complete: 0 },
      },
    ),
  };
}

export function traceSummary(
  traces: ReturnType<typeof segmentedTraces>,
  probe: Probe,
  guestReadFailure?: string,
  postgres: ReturnType<typeof postgresAttribution> = [],
) {
  type Timeline = (typeof traces.rows)[number]['timelines'][number];
  const measured = traces.rows.filter((row) => row.phase === 'measure');
  const fmt = (value: number | null) =>
    value === null ? '—' : value.toFixed(3);
  const reportValues = (values: (engine: Sample['engine']) => number[]) =>
    (['native-dsh', 'allrice'] as const)
      .map((engine) => {
        const stats = distribution(values(engine));
        return stats.n + ' · ' + fmt(stats.p50) + ' / ' + fmt(stats.p95);
      })
      .join(' | ');
  const report = (read: (row: Timeline) => number | undefined) =>
    reportValues((engine) =>
      measured
        .filter((row) => row.engine === engine)
        .flatMap((row) => row.timelines.flatMap((wire) => read(wire) ?? [])),
    );
  const metrics: [string, (row: Timeline) => number | undefined][] = [
    ['ACK → 首次可核对 fetch', (row) => row.ackToFetchMs],
    ['fetch → 首写', (row) => row.fetchToFirstBodyWriteMs],
    [
      '首写 → provider 首响应正文',
      (row) => row.firstBodyWriteToFirstProviderBodyMs,
    ],
    ['首写 → 正文或工具首增量', (row) => row.firstBodyWriteToFirstDeltaMs],
    ['首增量 → Worker 首帧', (row) => row.firstDeltaToWorkerFrameMs],
    ['Worker → Guest 首帧上界', (row) => row.guest?.workerToGuestMs.upper],
    [
      'Guest 首帧 → 浏览器端点上界',
      (row) => row.guest?.guestToBrowserMs?.upper,
    ],
    ['首增量 → 浏览器首字或工具回执', (row) => row.firstDeltaToBrowserMs],
    ['EOF → Worker 终态 join', (row) => row.eofToTerminalJoinMs],
    ['Worker 终态 join → 浏览器原生终帧', (row) => row.terminalJoinToBrowserMs],
    ['EOF → 浏览器原生终帧', (row) => row.eofToNativeTerminalBrowserMs],
  ];
  const gatewayTiming = measured.flatMap((row) => row.gatewayTiming);
  const referenceAttempts = measured.flatMap((row) => row.referenceAttempts);
  type ReferenceAttempt = (typeof referenceAttempts)[number];
  const referenceMetrics: [
    string,
    (attempt: ReferenceAttempt) => number | undefined,
  ][] = [
    ['ACK → selection', (attempt) => attempt.ackToSelectionMs],
    [
      'ACK → Guest 发起请求下界',
      (attempt) => attempt.clockBounds?.ackToGuestSendMs?.lower,
    ],
    [
      'ACK → Guest 发起请求上界',
      (attempt) => attempt.clockBounds?.ackToGuestSendMs?.upper,
    ],
    [
      'Guest 发起 → Host 收到请求头上界',
      (attempt) => attempt.clockBounds?.guestSendToHostEnterMs.upper,
    ],
    [
      'Host 收到请求头 → selection',
      (attempt) => attempt.hostEnterToSelectionMs,
    ],
    ['Guest 发起 → 收到响应头', (attempt) => attempt.guestRoundTripMs],
  ];
  const gatewayGroups = index(
    gatewayTiming,
    (event) => (event.sealBranch ?? 'unobserved') + ' | ' + event.kind,
  );
  const timingKeys = [
    ...new Set(
      gatewayTiming.map(
        (event) => (event.sealBranch ?? 'unobserved') + ' | ' + event.kind,
      ),
    ),
  ].sort();
  return [
    '# B0 分段观测',
    '',
    '探针档位 ' + probe,
    guestReadFailure ? 'Guest 原件读取失败 ' + guestReadFailure : '',
    '| 分段 | 原生 N · P50 / P95（ms） | AllRice N · P50 / P95（ms） |',
    '| --- | --- | --- |',
    '| 点击 → ACK | ' +
      reportValues((engine) =>
        measured
          .filter((row) => row.engine === engine)
          .flatMap((row) => row.clickToAckMs ?? []),
      ) +
      ' |',
    ...metrics.map(([name, read]) => '| ' + name + ' | ' + report(read) + ' |'),
    '',
    '表中聚合测量样本。定时工具调用和确认调用各占一条原始 wire，最后一条关联浏览器原生终帧。逐笔时标和失败检查点见 trace-segments.jsonl。',
    '',
    'Guest 使用独立单调时钟。转发段使用相同 reference 的发送和接收顺序给出上下界。Worker 事件循环窗口与测量重叠时列出，窗口统计由同一 Worker 共享。PG 锁日志仅按唯一 backend PID 与 SQL 在途区间归属，歧义单列。',
    '',
    '## Guest 引用请求',
    '',
    'Host 入口和 selection 走同一单调时钟。Guest 的发送与响应头回执为两个时钟提供因果上下界。两段跨时钟区间共用同一个偏移，逐笔闭合核对见 trace-segments.jsonl。',
    '',
    '| 分段 | AllRice N · P50 / P95（ms） |',
    '| --- | --- |',
    ...referenceMetrics.map(([label, read]) => {
      const stats = distribution(
        referenceAttempts.flatMap((attempt) => read(attempt) ?? []),
      );
      return (
        '| ' +
        label +
        ' | ' +
        stats.n +
        ' · ' +
        fmt(stats.p50) +
        ' / ' +
        fmt(stats.p95) +
        ' |'
      );
    }),
    '',
    '隔离 M1 的进程外抓栈、内存和 PG 快照见 stall-watchdog.jsonl。Worker 恢复后可用同一单调时钟上的 worker.gc 记录核对是否有 GC 与停顿重叠。',
    '',
    '## Wave-2b Gateway 时延',
    '',
    ...(timingKeys.length
      ? [
          '| Seal 分支 | 阶段 | 成功 / 总数 | P50 / P95（ms） |',
          '| --- | --- | --- | --- |',
          ...timingKeys.map((group) => {
            const events = gatewayGroups(group);
            const stats = distribution(
              events
                .filter(({ ok }) => ok)
                .flatMap(({ durationMs }) => durationMs ?? []),
            );
            return (
              '| ' +
              group +
              ' | ' +
              stats.n +
              ' / ' +
              events.length +
              ' | ' +
              fmt(stats.p50) +
              ' / ' +
              fmt(stats.p95) +
              ' |'
            );
          }),
        ]
      : ['测量样本未收到 Gateway 计时事件。']),
    '',
    ...(probe === 'heavy' && postgres.length
      ? [
          '## 物理 PG 连接调用方',
          '',
          '按测量窗口内新建连接排行。单次 SQL 只计已观测关闭且全生命周期恰有一次驱动 SQL 回执的连接。PG 服务端总数还含夹具及 Web 进程。',
          '',
          '| 并发 / 宽度 | 用途 | 工厂与调用栈 | Worker 新连 | 单次 SQL | 已观测关闭 |',
          '| --- | --- | --- | --- | --- | --- |',
          ...postgres
            .filter(({ phase }) => phase === 'measure')
            .flatMap((window) =>
              window.sources
                .slice(0, 10)
                .map(
                  (source) =>
                    '| ' +
                    [
                      window.concurrency + ' / ' + window.width,
                      source.purpose,
                      [source.factory, ...source.callerStack.slice(0, 4)]
                        .map((frame) => '`' + frame + '`')
                        .join('<br>'),
                      source.opened,
                      source.singleSql,
                      source.closed,
                    ].join(' | ') +
                    ' |',
                ),
            ),
          '',
          '各窗口物理建连总数、完整排行、关闭原因与短读池排队和退役见 pg-attribution.json。',
          '',
        ]
      : []),
  ].join('\n');
}
