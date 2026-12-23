import { distribution } from './bench-42-report.ts';
import type { PgWindow, Sample } from './bench-42-report.ts';
import type { GuestTurnRead, Probe, ShortReadOrigin } from './contracts.ts';
import { check } from './contracts.ts';

export type WireEvent = {
  stage: string;
  engine?: Sample['engine'];
  wire?: string;
  trace?: string;
  requestId?: string;
  nativeCallKey?: string;
  workerPid?: number;
  wireAttemptId?: number;
  tlsReadyMonoMs?: number;
  clientReused?: boolean;
  peerKey?: string;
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
  nativeAttemptKey?: string;
  handleKey?: string;
  referenceRequestKey?: string;
  modelProtocol?: 'managed';
  modelRoute?: boolean;
  wire?: string;
  wireAttemptId?: number;
  authorizationId?: number;
  phase?: string;
  claimKey?: string;
  frameKey?: string;
  streamKey?: string;
  a4WriteId?: number;
  hostKey?: string;
  shortReadId?: number;
  shortReadTransactionId?: number;
  readerPool?: 'short-read' | 'admission-binding' | 'account-dedicated';
  kind?: string;
  checkpoint?: string;
  code?: string;
  errorType?: string;
  causeCode?: string;
  innerReason?: string;
  retryReason?: string;
  proofInvalidation?: string;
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
  remainingMs?: number;
  gcKind?: number;
  gcFlags?: number;
  ok?: boolean;
  enqueuedMonoMs?: number;
  startedMonoMs?: number;
  windowStart?: number;
  p95Ms?: number;
  maxMs?: number;
  count?: number;
  joined?: boolean;
  recovered?: boolean;
  expectedSamples?: number;
  missedSamples?: number;
  missedWindows?: number;
  timerDriftMs?: number;
  writer?: { pending: number; dropped: number; peakPending: number };
} & Partial<ShortReadOrigin>;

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
  const requestOwner = requestScope(worker);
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
    const requestScopes = acquisitions.map(requestOwner);
    const readerPools = new Map<string, number>();
    const logicalOrigins = new Map<
      string,
      Pick<
        ShortReadOrigin,
        | 'logicalOrigin'
        | 'endpoint'
        | 'logicalKind'
        | 'logicalCaller'
        | 'logicalPhase'
      > & {
        attempts: number;
        queued: number;
        rejected: number;
      }
    >();
    for (const event of acquisitions) {
      const readerPool = event.readerPool ?? 'short-read';
      readerPools.set(readerPool, (readerPools.get(readerPool) ?? 0) + 1);
      const logicalOrigin = event.logicalOrigin ?? 'unknown';
      const { endpoint, logicalKind, logicalCaller, logicalPhase } = event;
      const key = JSON.stringify([
        logicalOrigin,
        endpoint,
        logicalKind,
        logicalCaller,
        logicalPhase,
      ]);
      const counts = logicalOrigins.get(key) ?? {
        logicalOrigin,
        endpoint,
        logicalKind,
        logicalCaller,
        logicalPhase,
        attempts: 0,
        queued: 0,
        rejected: 0,
      };
      counts.attempts++;
      counts.queued += Number(event.queued === true);
      counts.rejected += Number(event.outcome !== 'ok');
      logicalOrigins.set(key, counts);
    }
    const sampled = acquisitions.filter(
      (event) => event.callerStack !== undefined,
    );
    const callers = new Map<
      string,
      { caller: string; sampled: number; queued: number; rejected: number }
    >();
    for (const event of sampled) {
      const caller = event.callerStack?.[0];
      if (!caller) continue;
      const counts = callers.get(caller) ?? {
        caller,
        sampled: 0,
        queued: 0,
        rejected: 0,
      };
      counts.sampled++;
      counts.queued += Number(event.queued === true);
      counts.rejected += Number(event.outcome !== 'ok');
      callers.set(caller, counts);
    }
    const sql = worker.filter(
      (event) =>
        event.stage === 'pg.sql_ready' &&
        event.shortReadTransactionId !== undefined &&
        within(event),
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
        attempts: acquisitions.length,
        readerPools: Object.fromEntries(readerPools),
        logicalOrigins: [...logicalOrigins.values()].sort(
          (a, b) =>
            b.attempts - a.attempts ||
            a.logicalOrigin.localeCompare(b.logicalOrigin),
        ),
        withReadIdentity: acquisitions.filter(
          ({ shortReadId }) => shortReadId !== undefined,
        ).length,
        withRequestScope: requestScopes.filter(
          (owner) => typeof owner === 'string',
        ).length,
        ambiguousRequestScope: requestScopes.filter((owner) => owner === null)
          .length,
        withoutRequestInSession: acquisitions.filter(
          (event, i) => event.sessionKey && requestScopes[i] === undefined,
        ).length,
        withA4Writer: acquisitions.filter(
          ({ a4WriteId }) => a4WriteId !== undefined,
        ).length,
        withIdentityInQueue: acquisitions.filter(
          (event) => event.queued && event.shortReadId !== undefined,
        ).length,
        observedTransactions: new Set(sql.map(transactionKey)).size,
        sampledCallers: sampled.length,
        resolvedCallers: sampled.filter((event) => event.callerStack?.length)
          .length,
        topCallers: [...callers.values()]
          .sort(
            (a, b) => b.sampled - a.sampled || a.caller.localeCompare(b.caller),
          )
          .slice(0, 12),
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

function callScopes(event: WorkerEvent) {
  const { workerPid, nativeCallKey, referenceKey, referenceAttemptKey } = event;
  const keys = [];
  if (nativeCallKey) keys.push(workerPid + ':call:' + nativeCallKey);
  if (referenceKey) keys.push(workerPid + ':reference:' + referenceKey);
  if (referenceAttemptKey)
    keys.push(workerPid + ':attempt:' + referenceAttemptKey);
  return keys;
}

function requestScope(worker: WorkerEvent[]) {
  const owners = new Map<string, string | null>();
  for (const event of worker) {
    if (
      !event.requestKey ||
      (event.stage !== 'worker.native_call_bound' &&
        event.stage !== 'worker.reference_issued')
    )
      continue;
    for (const scope of callScopes(event)) {
      const owner = owners.get(scope);
      owners.set(
        scope,
        owner === undefined || owner === event.requestKey
          ? event.requestKey
          : null,
      );
    }
  }
  return (event: WorkerEvent) => {
    if (event.requestKey !== undefined) return event.requestKey;
    let resolved: string | undefined;
    for (const scope of callScopes(event)) {
      const owner = owners.get(scope);
      if (owner === undefined) continue;
      if (owner === null || (resolved !== undefined && resolved !== owner))
        return null;
      resolved = owner;
    }
    return resolved;
  };
}

function transactionKey({ workerPid, shortReadTransactionId }: WorkerEvent) {
  return shortReadTransactionId === undefined
    ? undefined
    : workerPid + ':' + shortReadTransactionId;
}

function a4WriterKey({ workerPid, a4WriteId }: WorkerEvent) {
  return a4WriteId === undefined ? undefined : workerPid + ':' + a4WriteId;
}

function authorizationKey({ workerPid, authorizationId }: WorkerEvent) {
  return authorizationId === undefined
    ? undefined
    : workerPid + ':' + authorizationId;
}

type GuestTurnIdentity = {
  sessionKey?: string;
  requestKey?: string;
  turnKey?: string;
};

type GuestTurnMark = GuestTurnIdentity & {
  stage: 'guest.turn_read';
  command: GuestTurnRead;
  phase: 'start' | 'end' | 'error';
  readKey: string;
  atGuestMonoMs: number;
};

const guestSchedulePhases = [
  'tool.entry',
  'occurrence.start',
  'occurrence.error',
  'occurrence.rejected',
  'register.start',
  'register.end',
  'guard.deadline',
  'persist.check',
  'persist.guard',
  'native-execute.start',
  'native-execute.end',
  'receipt.join.start',
  'receipt.join.end',
  'receipt.join.unconfirmed',
  'error',
] as const;

type GuestScheduleMark = {
  stage: 'guest.schedule_write';
  phase: (typeof guestSchedulePhases)[number];
  sessionKey: string;
  operationKey: string;
  remainingMs?: number;
  atGuestMonoMs: number;
};

type GuestManagedAdoption = {
  stage: 'guest.managed_adoption';
  referenceKey: string;
  scopeKey: string;
  sessionKey: string;
  requestKey: string;
  turnKey: string;
  step: number;
  turn: number;
  sequence: number;
  atGuestMonoMs: number;
};

const guestPhaseKinds = [
  'preStep',
  'preStep-assembly',
  'skill-fifo-wait',
  'skill-fifo-next',
  'request-config',
  'prepareCall',
  'context-refresh',
  'event-append',
  'model-proof-history',
  'vocational-history',
  'vocational-receipt-history',
  'team-history',
] as const;
type GuestPhaseMark = GuestTurnIdentity & {
  stage: 'guest.phase';
  kind: (typeof guestPhaseKinds)[number];
  phase: 'start' | 'end' | 'error';
  phaseKey: string;
  atGuestMonoMs: number;
  turn?: number;
  step?: number;
  cursor?: number;
  eventKind?: string;
};

type GuestFollowFrame = {
  stage: 'guest.follow_frame';
  frameKey: string;
  sessionKey: string;
  terminal: boolean;
  snapshot?: true;
  terminalCursors?: number[];
  cursor?: number;
  turn?: number;
  atGuestMonoMs: number;
};

type GuestTurnState = {
  stage: 'guest.turn_state';
  phase: 'claim' | 'enter' | 'dispatch' | 'invocation-unavailable';
  atGuestMonoMs: number;
  sessionKey: string;
  requestKey?: string;
  scopeKey?: string;
  modelRoute: boolean;
  matched?: boolean;
  messageMatches?: boolean;
  callerMatches?: boolean;
  entered?: boolean;
};

type GuestEvent =
  | {
      stage: 'guest.stream_fetch' | 'guest.frame';
      kind?: 'text-delta' | 'tool-call-delta' | 'finish';
      referenceKey: string;
      atGuestMonoMs: number;
    }
  | ({
      stage: 'guest.reference_send' | 'guest.reference_recv';
      referenceRequestKey: string;
      atGuestMonoMs: number;
    } & GuestTurnIdentity)
  | GuestTurnMark
  | GuestManagedAdoption
  | GuestPhaseMark
  | {
      stage: 'guest.model_sync';
      phase: string;
      sessionKey: string;
      requestKey: string;
      scopeKey: string;
      remainingMs: number;
      atGuestMonoMs: number;
      count?: number;
    }
  | GuestFollowFrame
  | GuestTurnState
  | GuestScheduleMark;

const isTraceKey = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{24}$/u.test(value);

function readGuestTurnIdentity({
  sessionKey,
  requestKey,
  turnKey,
}: GuestTurnIdentity) {
  check(
    (sessionKey === undefined || isTraceKey(sessionKey)) &&
      ((requestKey === undefined && turnKey === undefined) ||
        (isTraceKey(sessionKey) &&
          isTraceKey(requestKey) &&
          isTraceKey(turnKey))),
    'guest-trace-invalid',
  );
  return {
    ...(sessionKey !== undefined && { sessionKey }),
    ...(requestKey !== undefined && { requestKey, turnKey }),
  };
}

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
        check(isTraceKey(row.referenceRequestKey), 'guest-trace-invalid');
        return {
          stage: row.stage,
          referenceRequestKey: row.referenceRequestKey,
          atGuestMonoMs: row.atGuestMonoMs,
          ...readGuestTurnIdentity(row),
        };
      }
      if (row.stage === 'guest.turn_read') {
        check(
          isTraceKey(row.readKey) &&
            isTraceKey(row.sessionKey) &&
            (row.command === 'read-turn-prep' ||
              row.command === 'read-turn-dispatch') &&
            (row.phase === 'start' ||
              row.phase === 'end' ||
              row.phase === 'error'),
          'guest-trace-invalid',
        );
        return {
          stage: row.stage,
          command: row.command,
          phase: row.phase,
          readKey: row.readKey,
          atGuestMonoMs: row.atGuestMonoMs,
          ...readGuestTurnIdentity(row),
        };
      }
      if (row.stage === 'guest.schedule_write') {
        check(
          isTraceKey(row.sessionKey) &&
            isTraceKey(row.operationKey) &&
            guestSchedulePhases.includes(row.phase) &&
            (row.remainingMs === undefined || Number.isFinite(row.remainingMs)),
          'guest-trace-invalid',
        );
        return row;
      }
      if (row.stage === 'guest.model_sync') {
        check(
          isTraceKey(row.sessionKey) &&
            isTraceKey(row.requestKey) &&
            isTraceKey(row.scopeKey) &&
            Number.isFinite(row.remainingMs) &&
            [
              'entered',
              'select.start',
              'select.end',
              'flush.start',
              'flush.end',
              'flush.error',
              'written',
              'unchanged',
              'deferred',
              'error',
              'sealed',
            ].includes(row.phase) &&
            (row.phase === 'sealed'
              ? Number.isSafeInteger(row.count)
              : row.count === undefined),
          'guest-trace-invalid',
        );
        return row;
      }
      if (row.stage === 'guest.managed_adoption') {
        readGuestTurnIdentity(row);
        check(
          isTraceKey(row.referenceKey) &&
            isTraceKey(row.scopeKey) &&
            isTraceKey(row.sessionKey) &&
            isTraceKey(row.requestKey) &&
            isTraceKey(row.turnKey) &&
            Number.isSafeInteger(row.step) &&
            row.step >= 0 &&
            Number.isSafeInteger(row.turn) &&
            row.turn > 0 &&
            Number.isSafeInteger(row.sequence) &&
            row.sequence >= 0,
          'guest-trace-invalid',
        );
        return row;
      }
      if (row.stage === 'guest.phase') {
        readGuestTurnIdentity(row);
        check(
          isTraceKey(row.sessionKey) &&
            isTraceKey(row.phaseKey) &&
            guestPhaseKinds.includes(row.kind) &&
            ['start', 'end', 'error'].includes(row.phase) &&
            [row.turn, row.step, row.cursor].every(
              (value) =>
                value === undefined ||
                (Number.isSafeInteger(value) && value >= 0),
            ),
          'guest-trace-invalid',
        );
        return row;
      }
      if (row.stage === 'guest.follow_frame') {
        check(
          isTraceKey(row.sessionKey) &&
            isTraceKey(row.frameKey) &&
            typeof row.terminal === 'boolean' &&
            (row.snapshot === undefined || row.snapshot === true) &&
            (row.terminalCursors === undefined ||
              (row.snapshot === true &&
                Array.isArray(row.terminalCursors) &&
                row.terminalCursors.every(
                  (cursor) => Number.isSafeInteger(cursor) && cursor >= 0,
                ))) &&
            [row.turn, row.cursor].every(
              (value) =>
                value === undefined ||
                (Number.isSafeInteger(value) && value >= 0),
            ),
          'guest-trace-invalid',
        );
        return row;
      }
      if (row.stage === 'guest.turn_state') {
        check(
          isTraceKey(row.sessionKey) &&
            typeof row.modelRoute === 'boolean' &&
            [
              row.matched,
              row.messageMatches,
              row.callerMatches,
              row.entered,
            ].every(
              (value) => value === undefined || typeof value === 'boolean',
            ) &&
            ['claim', 'enter', 'dispatch', 'invocation-unavailable'].includes(
              row.phase,
            ) &&
            ((row.requestKey === undefined && row.scopeKey === undefined) ||
              (isTraceKey(row.requestKey) && isTraceKey(row.scopeKey))),
          'guest-trace-invalid',
        );
        return row;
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

type WebPublicationMark = {
  stage: 'web.follow_frame';
  claimKey: string;
  phase: string;
  atMonoMs: number;
  webPid: number;
};

export function webPublicationEvents(output: string): WebPublicationMark[] {
  check(!output || output.endsWith('\n'), 'web-publication-trace-truncated');
  return output
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const row = JSON.parse(line) as WebPublicationMark;
      check(
        row?.stage === 'web.follow_frame' &&
          isTraceKey(row.claimKey) &&
          Number.isSafeInteger(row.webPid) &&
          row.webPid > 0 &&
          Number.isFinite(row.atMonoMs) &&
          row.atMonoMs >= 0 &&
          [
            'claim-sent',
            'pg-start',
            'pg-handoff',
            'pg-end',
            'socket-complete',
            'joined',
          ].includes(row.phase),
        'web-publication-trace-invalid',
      );
      return row;
    });
}

/** Match claimed routes to the Worker receipt and the Guest's sealed command. */
export function completeModelSyncTrace(
  worker: WorkerEvent[],
  guest: GuestEvent[],
) {
  const commandKey = (row: {
    requestKey?: string;
    sessionKey?: string;
    scopeKey?: string;
  }) =>
    isTraceKey(row.requestKey) &&
    isTraceKey(row.sessionKey) &&
    isTraceKey(row.scopeKey)
      ? [row.requestKey, row.sessionKey, row.scopeKey].join(':')
      : undefined;
  const workerMarks = worker.filter(
    ({ stage }) => stage === 'worker.model_sync',
  );
  const guestMarks = guest.filter(({ stage }) => stage === 'guest.model_sync');
  const workerKey = ({ claimKey, ...row }: WorkerEvent) =>
    commandKey({ ...row, scopeKey: claimKey });
  if (
    workerMarks.some((row) => !workerKey(row)) ||
    guestMarks.some((row) => !commandKey(row))
  )
    return false;
  const workers = index(workerMarks, workerKey);
  const guests = index(guestMarks, commandKey);
  const settledRoute = (key: string | undefined) =>
    workers(key).some(({ phase, ok }) => phase === 'settled' && ok === true);
  const adopted = new Set(
    guest
      .filter((row) => row.stage === 'guest.managed_adoption')
      .map(commandKey),
  );
  for (const stage of worker) {
    if (
      stage.stage === 'worker.turn_preparation' &&
      stage.ok &&
      stage.modelRoute &&
      adopted.has(workerKey(stage)) &&
      !settledRoute(workerKey(stage))
    )
      return false;
  }
  for (const turn of guest) {
    if (
      turn.stage === 'guest.turn_state' &&
      turn.modelRoute &&
      ((turn.phase === 'claim' && turn.matched) ||
        (turn.phase === 'enter' && turn.messageMatches && turn.callerMatches) ||
        (turn.phase === 'dispatch' && turn.entered && turn.callerMatches)) &&
      !settledRoute(commandKey(turn))
    )
      return false;
  }
  const written = [
    'entered',
    'select.start',
    'select.end',
    'flush.start',
    'flush.end',
  ];
  for (const mark of guestMarks.filter(({ phase }) => phase === 'sealed')) {
    const rows = guests(commandKey(mark));
    if (
      rows.at(-1) !== mark ||
      rows[0]?.phase !== 'entered' ||
      rows.length < 3 ||
      mark.count !== rows.length - 1 ||
      rows.some(
        (row, i) => i > 0 && row.atGuestMonoMs < rows[i - 1].atGuestMonoMs,
      )
    )
      return false;
  }
  for (const mark of guestMarks) {
    const rows = guests(commandKey(mark));
    if (
      rows.at(-1)?.phase !== 'sealed' ||
      !workers(commandKey(mark)).some(({ phase }) => phase === 'sent')
    )
      return false;
  }
  for (const start of workerMarks.filter(({ phase }) => phase === 'start')) {
    const key = workerKey(start);
    const rows = workers(key);
    const settled = one(rows, ({ phase }) => phase === 'settled');
    const sent = rows.filter(({ phase }) => phase === 'sent');
    if (
      rows[0] !== start ||
      rows.at(-1) !== settled ||
      !settled ||
      sent.length > 1 ||
      rows.length !== sent.length + 2 ||
      rows.some(
        (row, i) =>
          row.workerPid !== start.workerPid ||
          !Number.isFinite(row.atMonoMs) ||
          (i > 0 && row.atMonoMs < rows[i - 1]!.atMonoMs),
      ) ||
      ![start, ...sent].every(({ remainingMs }) =>
        Number.isFinite(remainingMs),
      ) ||
      typeof settled.joined !== 'boolean' ||
      typeof settled.ok !== 'boolean'
    )
      return false;
    if (
      settled.ok &&
      settled.outcome !== 'written' &&
      settled.outcome !== 'unchanged'
    )
      return false;
    const marks = guests(key);
    if (!settled.outcome) {
      if (sent.length || marks.length) return false;
      continue;
    }
    if (!settled.joined || sent.length !== 1) return false;
    if (settled.outcome === 'not-started') {
      // The join seals the slot before execution. A delayed RPC can still
      // reach the control handler and be recorded before that slot refuses it.
      const refused = ['entered', 'error', 'sealed'];
      if (
        settled.recovered !== true ||
        settled.ok ||
        (marks.length !== 0 &&
          (marks.length !== refused.length ||
            marks.some(({ phase }, i) => phase !== refused[i])))
      )
        return false;
      continue;
    }
    const expected =
      settled.outcome === 'written'
        ? [...written, 'written', 'sealed']
        : settled.outcome === 'deferred' && marks[1]?.phase === 'select.start'
          ? ['entered', 'select.start', 'deferred', 'sealed']
          : ['entered', settled.outcome, 'sealed'];
    if (
      marks.length !== expected.length ||
      marks.some(({ phase }, i) => phase !== expected[i])
    )
      return false;
  }
  return workerMarks.every(
    (row) => workers(workerKey(row))[0]?.phase === 'start',
  );
}

export function publicationBreakdown(
  samples: Sample[],
  guest: GuestEvent[],
  worker: WorkerEvent[],
  web: WebPublicationMark[],
) {
  const byFrame = index(
    worker.filter(
      (row) => row.stage === 'worker.follow_frame' && row.phase === 'claimed',
    ),
    (row) => row.frameKey,
  );
  const byClaim = index(
    worker.filter((row) => row.stage === 'worker.follow_frame'),
    (row) => row.claimKey,
  );
  const webClaim = index(web, (row) => row.claimKey);
  const bySessionCursor = index(samples, (sample) =>
    sample.engine === 'allrice' &&
    sample.sessionKey &&
    sample.browser?.nativeTerminalCursor !== undefined
      ? sample.sessionKey + ':' + sample.browser.nativeTerminalCursor
      : undefined,
  );
  const byAppend = index(
    guest.filter(
      (row) =>
        row.stage === 'guest.phase' &&
        row.kind === 'event-append' &&
        row.phase === 'end',
    ),
    (row) =>
      row.sessionKey && row.cursor !== undefined
        ? row.sessionKey + ':' + row.cursor
        : undefined,
  );
  return guest
    .filter((row) => row.stage === 'guest.follow_frame')
    .flatMap((frame) => {
      return byFrame(frame.frameKey).flatMap(
        ({ claimKey, workerPid, streamKey }) => {
          const workerStages = byClaim(claimKey).filter(
            (row) => row.workerPid === workerPid,
          );
          if (
            one(workerStages, (row) => row.phase === 'claimed')?.frameKey !==
            frame.frameKey
          )
            return [];
          const webStages = webClaim(claimKey);
          const workerAt = (phase: string) =>
            one(workerStages, (row) => row.phase === phase)?.atMonoMs;
          const webAt = (phase: string) =>
            one(webStages, (row) => row.phase === phase)?.atMonoMs;
          const handoff = one(
            workerStages,
            ({ phase }) => phase === 'pg-handoff' || phase === 'relay-handoff',
          );
          const workerHandoff = handoff?.atMonoMs;
          const workerPgHandoff =
            handoff?.phase === 'pg-handoff' ? workerHandoff : undefined;
          const delivery = {
            ...frame,
            claimKey,
            streamKey,
            workerClaimMs: difference(workerAt('offer'), workerAt('claimed')),
            workerRootFollow: workerAt('root-follow-eligible') !== undefined,
            workerPublication:
              handoff?.phase === 'relay-handoff'
                ? 'web-relay'
                : handoff && 'worker-pg',
            workerPgMs: difference(workerAt('pg-start'), workerPgHandoff),
            workerPgReleaseMs: difference(workerPgHandoff, workerAt('pg-end')),
            workerSendJoinMs: difference(workerHandoff, workerAt('joined')),
            workerSocketMs: difference(
              workerHandoff,
              workerAt('socket-complete'),
            ),
            workerToWebMs: difference(workerHandoff, webAt('pg-start')),
            webPgMs: difference(webAt('pg-start'), webAt('pg-handoff')),
            webPgReleaseMs: difference(webAt('pg-handoff'), webAt('pg-end')),
            webSocketMs: difference(
              webAt('pg-handoff'),
              webAt('socket-complete'),
            ),
            workerStages,
            webStages,
          };
          return (frame.terminalCursors ?? [frame.cursor]).map((cursor) => {
            const sessionCursor = frame.sessionKey + ':' + cursor;
            const sample =
              streamKey &&
              one(
                bySessionCursor(sessionCursor),
                ({ browser }) => browser?.nativeTerminalStreamKey === streamKey,
              );
            const append = one(byAppend(sessionCursor), () => true);
            const webHandoff = webAt('pg-handoff');
            const webToNativeTerminalMs =
              sample &&
              orderedDifference(workerHandoff, webHandoff) !== undefined
                ? orderedDifference(
                    webHandoff,
                    sample.browser?.nativeTerminalMonoMs,
                  )
                : undefined;
            return {
              ...delivery,
              cursor,
              requestKey:
                !sample || webToNativeTerminalMs === undefined
                  ? undefined
                  : sample.requestKey,
              appendToOfferMs: orderedDifference(
                append?.atGuestMonoMs,
                frame.atGuestMonoMs,
              ),
              webToNativeTerminalMs,
            };
          });
        },
      );
    });
}

export function guestTimingBreakdown(guest: GuestEvent[]) {
  const phases = guest.filter((row) => row.stage === 'guest.phase');
  const phaseEnds = index(
    phases.filter((row) => row.phase !== 'start'),
    (row) => row.phaseKey,
  );
  const nativeTurns = index(
    guest.filter((row) => row.stage === 'guest.managed_adoption'),
    (row) => row.sessionKey + ':' + row.turn,
  );
  const nativePhases = phases
    .filter((row) => row.phase === 'start')
    .map((row) => {
      const ended = one(phaseEnds(row.phaseKey), () => true);
      const adoption = nativeTurns(row.sessionKey + ':' + row.turn)[0];
      return {
        ...row,
        requestKey: row.requestKey ?? adoption?.requestKey,
        turnKey: row.turnKey ?? adoption?.turnKey,
        outcome: ended?.phase,
        cursor: ended?.cursor,
        durationMs: difference(row.atGuestMonoMs, ended?.atGuestMonoMs),
      };
    });
  const writes = guest.filter((row) => row.stage === 'guest.schedule_write');
  const operations = index(writes, (row) => row.operationKey);
  const boundaries = {
    'register.start': 'register.end',
    'native-execute.start': 'native-execute.end',
    'receipt.join.start': 'receipt.join.end',
  } as const;
  const schedulePhases = writes.flatMap((row) => {
    if (
      row.phase !== 'register.start' &&
      row.phase !== 'native-execute.start' &&
      row.phase !== 'receipt.join.start'
    )
      return [];
    const finalPhase = boundaries[row.phase];
    const ended = one(
      operations(row.operationKey),
      (mark) =>
        mark.phase === finalPhase ||
        (row.phase === 'receipt.join.start' &&
          mark.phase === 'receipt.join.unconfirmed'),
    );
    return [
      {
        ...row,
        outcome: ended?.phase,
        durationMs: difference(row.atGuestMonoMs, ended?.atGuestMonoMs),
      },
    ];
  });
  return [...nativePhases, ...schedulePhases];
}

export function managedLegEvidence(
  guest: GuestEvent[],
  worker: WorkerEvent[],
  wire: WireEvent[],
) {
  const staged = index(
    worker.filter(
      (row) =>
        row.stage === 'worker.turn_preparation' && row.ok && row.kind === 'v2',
    ),
    (row) => row.claimKey,
  );
  const calls = index(
    worker.filter(
      (row) =>
        row.stage === 'worker.reference_issued' &&
        row.modelProtocol === 'managed',
    ),
    (row) => row.referenceKey,
  );
  const writes = index(
    wire.filter((row) => row.stage === 'provider.first_body_write'),
    (row) => row.nativeCallKey,
  );
  const nativeCalls = index(
    worker.filter((row) => row.stage === 'worker.native_call_bound'),
    (row) => row.nativeCallKey,
  );
  const recipients = index(
    worker.filter((row) => row.stage === 'worker.reference_selected'),
    (row) => row.referenceAttemptKey,
  );
  const arrivals = index(
    worker.filter((row) => row.stage === 'worker.managed_arrived'),
    (row) => row.referenceAttemptKey,
  );
  const checkpoints = index(
    worker.filter((row) => row.stage === 'worker.managed_checkpoint'),
    (row) => row.referenceAttemptKey,
  );
  return guest
    .filter((row) => row.stage === 'guest.managed_adoption')
    .map((row) => {
      const ack = staged(row.scopeKey).filter(
        (ack) =>
          ack.requestKey === row.requestKey &&
          ack.sessionKey === row.sessionKey,
      );
      const bound = calls(row.referenceKey).filter(
        (issued) =>
          issued.requestKey === row.requestKey &&
          issued.sessionKey === row.sessionKey &&
          issued.nativeCallKey !== undefined,
      );
      const written = bound.flatMap((call) => writes(call.nativeCallKey));
      const nativeCallKey =
        bound.length === 1 ? bound[0]?.nativeCallKey : undefined;
      const nativeBound = nativeCalls(nativeCallKey).filter(
        (call) =>
          call.requestKey === row.requestKey &&
          call.sessionKey === row.sessionKey &&
          call.referenceAttemptKey !== undefined &&
          call.referenceAttemptKey === bound[0]?.referenceAttemptKey &&
          call.nativeAttemptKey !== undefined &&
          call.nativeAttemptKey === bound[0]?.nativeAttemptKey &&
          call.referenceKey === row.referenceKey &&
          call.workerPid === bound[0]?.workerPid,
      );
      const referenceAttemptKey =
        nativeBound.length === 1
          ? nativeBound[0]?.referenceAttemptKey
          : undefined;
      const selected = recipients(referenceAttemptKey).filter(
        (call) =>
          call.referenceKey === row.referenceKey &&
          call.sessionKey === row.sessionKey &&
          call.workerPid === bound[0]?.workerPid,
      );
      const nativeAttemptKey = nativeBound[0]?.nativeAttemptKey;
      const handleKey = bound[0]?.handleKey;
      const marks = checkpoints(referenceAttemptKey).filter(
        (mark) =>
          mark.workerPid === bound[0]?.workerPid &&
          mark.nativeCallKey === nativeCallKey &&
          mark.nativeAttemptKey === nativeAttemptKey &&
          mark.handleKey === handleKey &&
          mark.referenceKey === row.referenceKey &&
          mark.requestKey === row.requestKey &&
          mark.sessionKey === row.sessionKey,
      );
      const arrival = one(
        arrivals(referenceAttemptKey),
        (mark) =>
          mark.workerPid === bound[0]?.workerPid &&
          mark.referenceKey === row.referenceKey,
      );
      return {
        ...row,
        staged: ack.length,
        managed: bound.length,
        nativeBound: nativeBound.length,
        workerPid: bound[0]?.workerPid,
        nativeCallKey,
        nativeAttemptKey,
        handleKey,
        arrival: arrival !== undefined,
        joined:
          marks.length === 3 &&
          new Set(marks.map((mark) => mark.phase)).size === 3 &&
          marks.every(
            ({ phase }) =>
              phase === 'reserve' || phase === 'redeem' || phase === 'consume',
          ),
        joinedBeforeWrite:
          written.length === 1 &&
          written[0]?.workerPid === bound[0]?.workerPid &&
          marks.every((mark) => mark.atMonoMs < written[0]!.atMonoMs),
        referenceAttemptKey,
        recipientKey:
          selected.length === 1 ? selected[0]?.referenceRequestKey : undefined,
        firstWrites: written.length,
      };
    });
}

export function verifyManagedLegs(
  planned: readonly string[],
  stepsPerTurn: 1 | 2,
  samples: Sample[],
  legs: ReturnType<typeof managedLegEvidence>,
  guest: GuestEvent[],
  worker: WorkerEvent[],
  wire: WireEvent[],
) {
  const allrice = index(
    samples.filter((row) => row.engine === 'allrice'),
    (row) => row.trace,
  );
  const adopted = index(legs, (row) => row.requestKey);
  const writes = wire.filter(
    (event) =>
      event.engine === 'allrice' && event.stage === 'provider.first_body_write',
  );
  const byTrace = index(writes, (event) => event.trace);
  const guestFetch = index(
    guest.filter((event) => event.stage === 'guest.stream_fetch'),
    (event) => event.referenceKey,
  );
  const workerFetch = index(
    worker.filter((event) => event.stage === 'worker.stream_fetch'),
    (event) => event.referenceKey,
  );
  const legacy = index(
    guest.filter((event) => event.stage === 'guest.reference_send'),
    (event) => event.requestKey,
  );
  const claimedCalls = new Set<string>();
  const claimedReferences = new Set<string>();
  const claimedAttempts = new Set<string>();
  const claimedNativeAttempts = new Set<string>();
  const claimedHandles = new Set<string>();
  const claimedRecipients = new Set<string>();
  const failures: string[] = [];
  let verified = 0;
  for (const trace of planned) {
    const [sample, duplicate] = allrice(trace);
    const rows = adopted(sample?.requestKey).filter(
      (leg) => leg.sessionKey === sample?.sessionKey,
    );
    const bodies = byTrace(trace).sort((a, b) => a.atMonoMs - b.atMonoMs);
    if (
      !sample?.requestKey ||
      !sample.sessionKey ||
      duplicate ||
      rows.length !== stepsPerTurn ||
      bodies.length !== stepsPerTurn ||
      bodies.some((event) => !event.wire) ||
      bodies.some(
        (event, i) => i > 0 && event.atMonoMs <= bodies[i - 1]!.atMonoMs,
      ) ||
      new Set(bodies.map((event) => event.wire)).size !== stepsPerTurn ||
      legacy(sample.requestKey).some(
        (row) => row.sessionKey === sample.sessionKey,
      ) ||
      new Set(
        rows.map((leg) =>
          JSON.stringify([leg.scopeKey, leg.turnKey, leg.turn, leg.sequence]),
        ),
      ).size !== 1
    ) {
      failures.push(trace);
      continue;
    }
    const byStep = index(rows, (leg) => leg.step);
    for (let step = 1; step <= stepsPerTurn; step++) {
      const [leg, repeated] = byStep(step);
      if (
        !leg?.nativeCallKey ||
        !leg.referenceAttemptKey ||
        !leg.nativeAttemptKey ||
        !leg.handleKey ||
        !leg.recipientKey ||
        repeated ||
        leg.staged !== 1 ||
        leg.managed !== 1 ||
        leg.nativeBound !== 1 ||
        !leg.arrival ||
        !leg.joined ||
        !leg.joinedBeforeWrite ||
        leg.firstWrites !== 1 ||
        bodies[step - 1]?.nativeCallKey !== leg.nativeCallKey ||
        bodies[step - 1]?.workerPid !== leg.workerPid ||
        claimedCalls.has(leg.nativeCallKey) ||
        claimedReferences.has(leg.referenceKey) ||
        claimedAttempts.has(leg.referenceAttemptKey) ||
        claimedNativeAttempts.has(leg.nativeAttemptKey) ||
        claimedHandles.has(leg.handleKey) ||
        claimedRecipients.has(leg.recipientKey) ||
        bodies.filter((event) => event.nativeCallKey === leg.nativeCallKey)
          .length !== 1 ||
        guestFetch(leg.referenceKey).length !== 1 ||
        workerFetch(leg.referenceKey).filter(
          (event) =>
            event.sessionKey === sample.sessionKey &&
            event.nativeCallKey === leg.nativeCallKey &&
            event.nativeAttemptKey === leg.nativeAttemptKey &&
            event.handleKey === leg.handleKey &&
            event.referenceAttemptKey === leg.referenceAttemptKey,
        ).length !== 1
      ) {
        failures.push(trace);
        continue;
      }
      claimedCalls.add(leg.nativeCallKey);
      claimedReferences.add(leg.referenceKey);
      claimedAttempts.add(leg.referenceAttemptKey);
      claimedNativeAttempts.add(leg.nativeAttemptKey);
      claimedHandles.add(leg.handleKey);
      claimedRecipients.add(leg.recipientKey);
      verified++;
    }
  }
  const expected = planned.length * stepsPerTurn;
  const requests = new Set(
    samples
      .filter((sample) => sample.engine === 'allrice')
      .map((sample) => sample.requestKey)
      .filter((id) => id !== undefined),
  );
  const nativeBinds = worker.filter(
    (event) =>
      event.stage === 'worker.native_call_bound' &&
      event.requestKey &&
      requests.has(event.requestKey),
  );
  const issued = worker.filter(
    (event) =>
      event.stage === 'worker.reference_issued' &&
      event.modelProtocol === 'managed',
  );
  const orphaned =
    legs.length !== verified ||
    writes.length !== verified ||
    nativeBinds.length !== verified ||
    issued.length !== verified ||
    worker.filter((event) => event.stage === 'worker.managed_arrived')
      .length !== verified ||
    worker.filter((event) => event.stage === 'worker.managed_checkpoint')
      .length !==
      3 * verified;
  return {
    expected,
    verified,
    orphaned,
    failures: [...new Set(failures)],
    ok: verified === expected && !orphaned,
  };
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

function orderedDifference(start?: number, end?: number) {
  const span = difference(start, end);
  return span !== undefined && span >= 0 ? span : undefined;
}

function guestTurnReads(marks: GuestTurnMark[]) {
  const byRead = index(marks, (mark) => mark.readKey);
  return [...new Set(marks.map((mark) => mark.readKey))].map((readKey) => {
    const events = byRead(readKey);
    const start = one(events, (mark) => mark.phase === 'start');
    const end = one(events, (mark) => mark.phase !== 'start');
    const joined =
      start &&
      end &&
      start.command === end.command &&
      start.turnKey === end.turnKey;
    const durationMs = joined
      ? orderedDifference(start.atGuestMonoMs, end.atGuestMonoMs)
      : undefined;
    return {
      readKey,
      turnKey: events[0]?.turnKey,
      command: events[0]?.command,
      startedMonoMs: start?.atGuestMonoMs,
      endedMonoMs: end?.atGuestMonoMs,
      outcome: durationMs === undefined ? 'unconfirmed' : end?.phase,
      durationMs,
    };
  });
}

function guestPreparation(
  reads: ReturnType<typeof guestTurnReads>,
  turnKey: string,
  guestSend: number,
  ack: number | undefined,
  offset: { lower: number; upper: number } | undefined,
) {
  const candidates = reads.filter(
    (read) =>
      read.turnKey === turnKey &&
      (read.startedMonoMs === undefined || read.startedMonoMs <= guestSend),
  );
  const prep = one(candidates, (read) => read.command === 'read-turn-prep');
  const dispatch = one(
    candidates,
    (read) => read.command === 'read-turn-dispatch',
  );
  const prepToDispatchMs = orderedDifference(
    prep?.endedMonoMs,
    dispatch?.startedMonoMs,
  );
  const dispatchToReferenceSendMs = orderedDifference(
    dispatch?.endedMonoMs,
    guestSend,
  );
  if (
    prep?.outcome !== 'end' ||
    dispatch?.outcome !== 'end' ||
    prepToDispatchMs === undefined ||
    dispatchToReferenceSendMs === undefined
  )
    return;
  return {
    turnKey,
    prepReadKey: prep.readKey,
    dispatchReadKey: dispatch.readKey,
    ackToPrepMs:
      ack !== undefined && offset && prep.startedMonoMs !== undefined
        ? {
            lower: prep.startedMonoMs + offset.lower - ack,
            upper: prep.startedMonoMs + offset.upper - ack,
          }
        : undefined,
    prepMs: prep.durationMs,
    prepToDispatchMs,
    dispatchMs: dispatch.durationMs,
    dispatchToReferenceSendMs,
  };
}

function a4InboxOffers(
  events: WorkerEvent[],
  commits: NonNullable<Sample['a4']>['commits'],
  ack: number | undefined,
  bridge: ClockBridge | undefined,
) {
  const offerKey = (event: WorkerEvent) =>
    event.claimKey && event.workerPid + ':' + event.claimKey;
  const offers = index(events, offerKey);
  const marks = [...new Set(events.map(offerKey))].map((id) => {
    const events = offers(id);
    const claimKey = events[0]?.claimKey;
    const started = one(events, (event) => event.phase === 'start');
    const invoked = one(events, (event) => event.phase === 'invoke');
    const armed = claimKey
      ? one(
          commits,
          ({ stage, claim }) => stage === 'a4.arm_commit' && claim === claimKey,
        )
      : undefined;
    const armMonoMs =
      bridge && armed
        ? armed.atEpochMs - bridge.hostEpochMs + bridge.hostMonoMs
        : undefined;
    const center = difference(armMonoMs, started?.atMonoMs);
    const armUncertainty =
      armMonoMs === undefined ? undefined : bridge?.uncertaintyMs;
    const armToOfferBoundsMs =
      center !== undefined &&
      armUncertainty !== undefined &&
      center + armUncertainty >= 0
        ? {
            lower: Math.max(0, center - armUncertainty),
            upper: center + armUncertainty,
          }
        : undefined;
    return {
      workerPid: events[0]?.workerPid,
      claimKey,
      startedMonoMs: started?.atMonoMs,
      invokedMonoMs: invoked?.atMonoMs,
      startToInvokeMs: orderedDifference(started?.atMonoMs, invoked?.atMonoMs),
      armMonoMs,
      armToOfferMs: orderedDifference(armMonoMs, started?.atMonoMs),
      armClockUncertaintyMs: armUncertainty,
      armToOfferBoundsMs,
    };
  });
  const receipt = one(
    commits,
    ({ stage }) => stage === 'a4.native_receipt_commit',
  );
  const offer = receipt?.claim
    ? one(marks, (mark) => mark.claimKey === receipt.claim)
    : undefined;
  const split =
    offer?.startToInvokeMs !== undefined
      ? {
          claimKey: offer.claimKey,
          armMonoMs: offer.armMonoMs,
          armToOfferMs: offer.armToOfferMs,
          armClockUncertaintyMs: offer.armClockUncertaintyMs,
          armToOfferBoundsMs: offer.armToOfferBoundsMs,
          offerToInvokeMs: offer.startToInvokeMs,
          invokeToAckMs: orderedDifference(offer.invokedMonoMs, ack),
        }
      : undefined;
  return { marks, split };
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
  const requestOwner = requestScope(worker);
  const byWire = index(wire, (event) => event.wire);
  const byWireTrace = index(
    wire,
    (event) => event.trace && event.engine + ':' + event.trace,
  );
  const wireByCall = index(wire, (event) => event.nativeCallKey);
  const byRequest = index(worker, (event) => event.requestKey);
  const a4Starts = index(
    worker.filter(({ stage }) => stage === 'a4.write_started'),
    a4WriterKey,
  );
  const firstWritesByWire = index(
    worker.filter(({ stage }) => stage === 'gateway.first_write_authorization'),
    (event) => event.wire,
  );
  const byRoot = index(worker, (event) => event.sessionKey);
  const byCall = index(worker, (event) => event.nativeCallKey);
  const streamByReference = index(
    worker.filter((event) => !event.nativeCallKey),
    (event) => event.referenceKey,
  );
  const byReference = index(guest, (event) =>
    'referenceKey' in event ? event.referenceKey : undefined,
  );
  const referenceRequests = guest.filter(
    (event) => 'referenceRequestKey' in event,
  );
  const byReferenceRequest = index(
    referenceRequests,
    (event) => event.referenceRequestKey,
  );
  const firstSendsByTurn = index(
    referenceRequests.filter((event) => event.stage === 'guest.reference_send'),
    (event) => event.turnKey,
  );
  const guestReadsByRequest = index(
    guest.filter((event) => event.stage === 'guest.turn_read'),
    (event) => event.requestKey,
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
    const offers = a4InboxOffers(
      byRequest(scopedRequest).filter(
        (event) =>
          event.stage === 'a4.inbox_offer' &&
          event.sessionKey === scopedSession,
      ),
      sample.a4?.commits ?? [],
      ack,
      clocks.get('run'),
    );
    const turnReads = guestTurnReads(
      guestReadsByRequest(scopedRequest).filter(
        (event) => event.sessionKey === scopedSession,
      ),
    );
    const writers = new Set(
      byRequest(scopedRequest)
        .filter(
          ({ stage }) =>
            stage === 'a4.write_task' || stage === 'a4.write_started',
        )
        .map(a4WriterKey),
    );
    const a4WriterWait = [...writers].flatMap((id) => {
      const started = one(a4Starts(id), () => true);
      const waitMs = difference(started?.enqueuedMonoMs, started?.atMonoMs);
      if (!started || waitMs === undefined) return [];
      return [
        {
          workerPid: started.workerPid,
          a4WriteId: started.a4WriteId,
          kind: started.kind,
          hostKey: started.hostKey,
          enqueuedMonoMs: started.enqueuedMonoMs,
          startedMonoMs: started.atMonoMs,
          waitMs,
        },
      ];
    });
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
      const modelProtocol = issued?.modelProtocol;
      const referenceKey = issued?.referenceKey;
      const managedIdentity =
        modelProtocol === 'managed' &&
        referenceKey !== undefined &&
        call.referenceKey === referenceKey;
      const streamResolve = managedIdentity
        ? one(events, (event) => event.stage === 'worker.stream_resolving')
        : undefined;
      const streamResolveMonoMs =
        streamResolve?.referenceKey === referenceKey
          ? streamResolve?.atMonoMs
          : undefined;
      const referenceRequestKey = selected?.referenceRequestKey;
      const guestRequest =
        modelProtocol === 'managed'
          ? []
          : byReferenceRequest(referenceRequestKey);
      const send = one(
        guestRequest,
        (event) => event.stage === 'guest.reference_send',
      );
      const guestSend = send?.atGuestMonoMs;
      const guestRecv = one(
        guestRequest,
        (event) => event.stage === 'guest.reference_recv',
      )?.atGuestMonoMs;
      const entered = enter?.atMonoMs;
      const selectedAt =
        modelProtocol === 'managed' &&
        (!managedIdentity || selected?.referenceKey !== referenceKey)
          ? undefined
          : selected?.atMonoMs;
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
      const prep =
        send?.turnKey &&
        send.requestKey === scopedRequest &&
        send.sessionKey === scopedSession &&
        firstSendsByTurn(send.turnKey).every(
          (event) => event === send || event.atGuestMonoMs > send.atGuestMonoMs,
        )
          ? guestPreparation(
              turnReads,
              send.turnKey,
              send.atGuestMonoMs,
              ack,
              clockBounds?.guestToHostOffsetMs,
            )
          : undefined;
      return {
        modelProtocol,
        referenceRequestKey,
        referenceAttemptKey: call.referenceAttemptKey,
        nativeCallKey: call.nativeCallKey,
        workerPid: call.workerPid,
        referenceKey,
        guestSendMonoMs: guestSend,
        guestRecvMonoMs: guestRecv,
        hostEnterMonoMs: entered,
        streamResolveMonoMs,
        selectionMonoMs: selectedAt,
        issuedMonoMs: issuedAt,
        ackToSelectionMs: difference(ack, selectedAt),
        hostEnterToSelectionMs: difference(entered, selectedAt),
        guestRoundTripMs: difference(guestSend, guestRecv),
        clockBounds,
        guestPreparation: prep,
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
      ...bound.flatMap((call) =>
        [
          ...byCall(call.nativeCallKey),
          ...attempts(call.referenceAttemptKey),
        ].filter(
          (event) =>
            event.workerPid === call.workerPid &&
            (event.nativeCallKey === undefined ||
              event.nativeCallKey === call.nativeCallKey) &&
            (event.referenceAttemptKey === undefined ||
              call.referenceAttemptKey === undefined ||
              event.referenceAttemptKey === call.referenceAttemptKey) &&
            requestOwner(event) === scopedRequest,
        ),
      ),
      ...byRequest(scopedRequest)
        .filter((event) => event.stage === 'worker.reference_issued')
        .flatMap((issued) =>
          streamByReference(issued.referenceKey).filter(
            (event) =>
              event.workerPid === issued.workerPid &&
              requestOwner(event) === scopedRequest,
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
      const headers = one(
        events,
        (event) => event.stage === 'provider.headers_ready',
      );
      const socketBound = one(
        events,
        (event) => event.stage === 'provider.socket_bound',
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
            event.workerPid === bind.workerPid &&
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
        headers,
        socketBound,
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
      ({
        id,
        receipt,
        fetch,
        write,
        headers,
        socketBound,
        rejected,
        bind,
        issued,
        linked,
      }) => {
        // Fixture receipt order is fixed even when another wire is incomplete.
        const leg =
          linked && receipt ? sample.provider.indexOf(receipt) + 1 : undefined;
        const callWires = responseWiresByCall(issued?.nativeCallKey);
        const call =
          linked && issued && callWires.length === 1 && callWires[0]?.id === id
            ? byCall(issued.nativeCallKey).filter(
                (event) =>
                  event.workerPid === issued.workerPid &&
                  event.referenceKey === issued.referenceKey,
              )
            : [];
        const provider = linked ? receipt : undefined;
        const fetchAt = linked ? fetch?.atMonoMs : undefined;
        const writeAt = linked ? write?.atMonoMs : undefined;
        const onWire = (event: WireEvent | undefined) =>
          linked &&
          event &&
          event.nativeCallKey === fetch?.nativeCallKey &&
          event.wireAttemptId === fetch?.wireAttemptId
            ? event
            : undefined;
        const headerEvent = onWire(headers);
        const headersAt = headerEvent?.atMonoMs;
        const socketEvent = onWire(socketBound) ?? headerEvent;
        const newSocket = provider?.reused === false;
        const acceptedAt = newSocket ? provider.tcpAcceptedMonoMs : undefined;
        const tlsAt = newSocket ? provider.tlsReadyMonoMs : undefined;
        const clientTlsAt = socketEvent?.tlsReadyMonoMs;
        const clientReused = socketEvent?.clientReused;
        const authorizations = firstWritesByWire(id).filter(
          (event) =>
            issued &&
            fetch?.wireAttemptId !== undefined &&
            event.workerPid === issued.workerPid &&
            event.nativeCallKey === issued.nativeCallKey &&
            event.wireAttemptId === fetch.wireAttemptId &&
            event.authorizationId !== undefined,
        );
        const byAuthorization = index(authorizations, authorizationKey);
        const authorizationIds = new Set(authorizations.map(authorizationKey));
        const firstWriteAuthorization = [...authorizationIds].map((key) => {
          const events = byAuthorization(key);
          const start = one(events, ({ phase }) => phase === 'start');
          const release = one(events, ({ phase }) => phase === 'release');
          const guard = one(
            events,
            ({ phase }) => phase === 'guard' || phase === 'guard-error',
          );
          const end = one(
            events,
            ({ phase }) => phase === 'end' || phase === 'error',
          );
          const retry = one(events, ({ phase }) => phase === 'retry');
          const inWindow =
            linked &&
            start &&
            fetchAt !== undefined &&
            start.atMonoMs >= fetchAt &&
            (headersAt === undefined || start.atMonoMs >= headersAt);
          const confirmed =
            inWindow &&
            release &&
            guard?.phase === 'guard' &&
            writeAt !== undefined &&
            release.atMonoMs <= writeAt &&
            writeAt <= guard.atMonoMs;
          const guardOutcome = confirmed
            ? 'passed'
            : guard?.phase === 'guard-error'
              ? 'error'
              : 'unconfirmed';
          const outcome =
            end?.phase === 'error'
              ? 'error'
              : end?.phase === 'end' &&
                  confirmed &&
                  guard.atMonoMs <= end.atMonoMs
                ? 'end'
                : 'unconfirmed';
          return {
            authorizationId: events[0]?.authorizationId,
            startedMonoMs: start?.atMonoMs,
            releasedMonoMs: release?.atMonoMs,
            guardMonoMs: guard?.atMonoMs,
            endedMonoMs: end?.atMonoMs,
            outcome,
            guardOutcome,
            code: end?.code,
            errorType: end?.errorType,
            causeCode: end?.causeCode,
            innerReason:
              end?.innerReason ?? guard?.innerReason ?? retry?.innerReason,
            guardCode: guard?.code,
            guardCauseCode: guard?.causeCode,
            proofInvalidation:
              end?.proofInvalidation ?? guard?.proofInvalidation,
            retryReason: retry?.retryReason,
            retryCode: retry?.code,
            retryCauseCode: retry?.causeCode,
            retryMonoMs: retry?.atMonoMs,
            authorizationToReleaseMs: inWindow
              ? difference(start?.atMonoMs, release?.atMonoMs)
              : undefined,
            releaseToGuardMs: confirmed
              ? difference(release.atMonoMs, guard.atMonoMs)
              : undefined,
            guardToSettlementMs: confirmed
              ? difference(guard.atMonoMs, end?.atMonoMs)
              : undefined,
            durationMs: inWindow
              ? difference(start?.atMonoMs, end?.atMonoMs)
              : undefined,
          };
        });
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
            attempt.workerPid === issued?.workerPid &&
            attempt.referenceKey === issued?.referenceKey,
        );
        const resolutionObserved =
          reference?.modelProtocol === 'managed'
            ? orderedDifference(
                reference.streamResolveMonoMs,
                reference.selectionMonoMs,
              ) !== undefined &&
              orderedDifference(
                reference.selectionMonoMs,
                reference.issuedMonoMs,
              ) !== undefined &&
              orderedDifference(
                reference.issuedMonoMs,
                workerFetch?.atMonoMs,
              ) !== undefined
            : reference?.clockBounds !== undefined;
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
          reference?.streamResolveMonoMs ?? workerFetch?.atMonoMs,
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
          headersReadyMonoMs: headersAt,
          socket:
            provider || socketEvent
              ? {
                  connection: provider?.connection,
                  reused: provider?.reused,
                  resumedTls: provider?.resumedTls,
                  tcpAcceptedMonoMs: provider?.tcpAcceptedMonoMs,
                  tlsReadyMonoMs: provider?.tlsReadyMonoMs,
                  clientTlsReadyMonoMs: clientTlsAt,
                  clientReused,
                  peerKey: socketEvent?.peerKey ?? provider?.peerKey,
                  fetchToTcpMs: difference(fetchAt, acceptedAt),
                  tcpToTlsMs: difference(acceptedAt, tlsAt),
                  fetchToClientTlsMs:
                    clientReused === false
                      ? difference(fetchAt, clientTlsAt)
                      : undefined,
                  clientTlsToHeadersMs:
                    clientReused === false &&
                    difference(fetchAt, clientTlsAt) !== undefined
                      ? difference(clientTlsAt, headersAt)
                      : undefined,
                }
              : undefined,
          firstWriteAuthorization,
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
                resolutionObserved &&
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
      a4WriterWait,
      a4InboxOffers: offers.marks,
      a4InboxOfferSplit: offers.split,
      guestTurnReads: turnReads,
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
        shortReads: new Set(
          [...stages].flatMap((event) =>
            event.shortReadId === undefined
              ? []
              : [event.workerPid + ':' + event.shortReadId],
          ),
        ).size,
        shortReadsSessionOnly: new Set(
          byRoot(scopedSession).flatMap((event) =>
            !stages.has(event) &&
            requestOwner(event) === undefined &&
            event.shortReadId !== undefined
              ? [event.workerPid + ':' + event.shortReadId]
              : [],
          ),
        ).size,
        shortReadTransactions: new Set(
          sql.flatMap((event) => transactionKey(event) ?? []),
        ).size,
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
  const allriceStats = (values: number[]) => {
    const stats = distribution(values);
    return stats.n + ' · ' + fmt(stats.p50) + ' / ' + fmt(stats.p95);
  };
  type Authorization = Timeline['firstWriteAuthorization'][number];
  const authorizationMetrics: [
    string,
    (row: Authorization) => number | undefined,
  ][] = [
    [
      'Gateway 首写授权开始 → 放行正文（含写入凭证）',
      (row) =>
        row.guardOutcome === 'passed'
          ? row.authorizationToReleaseMs
          : undefined,
    ],
    ['放行正文 → socket 写入凭证', (row) => row.releaseToGuardMs],
    ['socket 写入凭证 → 外层结算', (row) => row.guardToSettlementMs],
  ];
  const authorizations = measured.flatMap((row) =>
    row.timelines.flatMap((timeline) => timeline.firstWriteAuthorization),
  );
  const firstWriteFailures = new Map<string, number>();
  for (const authorization of authorizations) {
    if (authorization.outcome !== 'error') continue;
    const fields = [
      authorization.retryReason ?? '—',
      authorization.proofInvalidation ?? '—',
      authorization.code ?? authorization.errorType ?? 'unknown',
      authorization.innerReason ?? '—',
      authorization.causeCode ??
        authorization.guardCauseCode ??
        authorization.guardCode ??
        '—',
    ].join(' | ');
    firstWriteFailures.set(fields, (firstWriteFailures.get(fields) ?? 0) + 1);
  }
  const metrics: [string, (row: Timeline) => number | undefined][] = [
    ['ACK → 首次可核对 fetch', (row) => row.ackToFetchMs],
    ['fetch → 首写', (row) => row.fetchToFirstBodyWriteMs],
    ['fetch → TCP 接入（新连接）', (row) => row.socket?.fetchToTcpMs],
    ['TCP 接入 → TLS 完成（新连接）', (row) => row.socket?.tcpToTlsMs],
    [
      'fetch → 客户端 TLS 就绪（新连接）',
      (row) => row.socket?.fetchToClientTlsMs,
    ],
    [
      '客户端 TLS 就绪 → 请求头就绪（新连接）',
      (row) => row.socket?.clientTlsToHeadersMs,
    ],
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
      'ACK → Guest prep 开始下界',
      (attempt) => attempt.guestPreparation?.ackToPrepMs?.lower,
    ],
    [
      'ACK → Guest prep 开始上界',
      (attempt) => attempt.guestPreparation?.ackToPrepMs?.upper,
    ],
    ['Guest read-turn-prep', (attempt) => attempt.guestPreparation?.prepMs],
    [
      'Guest prep 完成 → dispatch 开始',
      (attempt) => attempt.guestPreparation?.prepToDispatchMs,
    ],
    [
      'Guest read-turn-dispatch',
      (attempt) => attempt.guestPreparation?.dispatchMs,
    ],
    [
      'Guest dispatch 完成 → 发起引用请求',
      (attempt) => attempt.guestPreparation?.dispatchToReferenceSendMs,
    ],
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
  const offerMarks = measured.flatMap(({ a4InboxOffers }) => a4InboxOffers);
  const offers = measured.flatMap(
    ({ a4InboxOfferSplit }) => a4InboxOfferSplit ?? [],
  );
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
    '| A4 串行写入排队 → 开始 | ' +
      reportValues((engine) =>
        measured
          .filter((row) => row.engine === engine)
          .flatMap((row) => row.a4WriterWait.map(({ waitMs }) => waitMs)),
      ) +
      ' |',
    ...authorizationMetrics.map(
      ([name, read]) =>
        '| ' +
        name +
        ' | ' +
        reportValues((engine) =>
          measured
            .filter((row) => row.engine === engine)
            .flatMap((row) =>
              row.timelines.flatMap(({ firstWriteAuthorization }) =>
                firstWriteAuthorization.flatMap((row) => read(row) ?? []),
              ),
            ),
        ) +
        ' |',
    ),
    '',
    '表中聚合测量样本。定时工具调用和确认调用各占一条原始 wire，最后一条关联浏览器原生终帧。逐笔时标和失败检查点见 trace-segments.jsonl。',
    'A4 记录串行写入协程的排队时间，含派发、回执结算和终态写入，任务入库到领取另计。首写授权分别记录正文放行、写入凭证和外层结算。客户端先于请求头绑定连接，未送出请求头的 wire 可用 peerKey 和连接存活窗口核对 provider-connections.jsonl。',
    '',
    '| 首写重试决策 | 证明失效 | 原始错误 | 内层原因 | 内层错误 | 失败尝试 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...[...firstWriteFailures.entries()].map(
      ([fields, count]) => '| ' + fields + ' | ' + count + ' |',
    ),
    '',
    '| A4 分段 | AllRice N · P50 / P95（ms） |',
    '| --- | --- |',
    '| arm commit → inbox-offer 下界 | ' +
      allriceStats(
        offerMarks.flatMap((offer) => offer.armToOfferBoundsMs?.lower ?? []),
      ) +
      ' |',
    '| arm commit → inbox-offer 上界 | ' +
      allriceStats(
        offerMarks.flatMap((offer) => offer.armToOfferBoundsMs?.upper ?? []),
      ) +
      ' |',
    '| inbox-offer → invoke | ' +
      allriceStats(offerMarks.flatMap((offer) => offer.startToInvokeMs ?? [])) +
      ' |',
    '| invoke → ACK | ' +
      allriceStats(offers.flatMap((offer) => offer.invokeToAckMs ?? [])) +
      ' |',
    '',
    'Guest 使用独立单调时钟。转发段使用相同 reference 的发送和接收顺序给出上下界。Worker 事件循环窗口与测量重叠时列出，窗口统计由同一 Worker 共享。PG 锁日志仅按唯一 backend PID 与 SQL 在途区间归属，歧义单列。',
    '',
    '## Guest 引用请求',
    '',
    'Host 入口和 selection 走同一单调时钟。Guest 的发送与响应头回执为两个时钟提供因果上下界。两段跨时钟区间共用同一个偏移，逐笔闭合核对见 trace-segments.jsonl。',
    '同一原生轮次和唯一请求关联 prep、dispatch 与首个引用 POST。时间上下界为有符号差值。逐次读回执及未闭合时标保存在 trace-segments.jsonl 和 trace-guest.jsonl。',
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
    ...(postgres.length
      ? [
          '## 短读取槽逻辑来源',
          '',
          '| 并发 / 宽度 | 来源 | Endpoint | 类别 | 调用方 | 阶段 | 取槽 / 窗口总数 | 排队 | 拒绝 |',
          '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
          ...postgres
            .filter(({ phase }) => phase === 'measure')
            .flatMap(({ concurrency, width, shortRead }) =>
              shortRead.logicalOrigins.map(
                (group) =>
                  '| ' +
                  [
                    concurrency + ' / ' + width,
                    group.logicalOrigin,
                    group.endpoint ?? '—',
                    group.logicalKind ?? '—',
                    group.logicalCaller ?? '—',
                    group.logicalPhase ?? '—',
                    group.attempts + ' / ' + shortRead.attempts,
                    group.queued,
                    group.rejected,
                  ].join(' | ') +
                  ' |',
              ),
            ),
          '',
        ]
      : []),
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
          '## 短读池调用点',
          '',
          '每 64 次读取随机选一次采调用栈。读与事务 ID 在 Worker 内唯一，请求作用域仅来自实有身份。无请求作用域的读取仍可用读 ID 串起取槽及 SQL。',
          '',
          '| 并发 / 宽度 | 读取身份 / 取槽尝试 | 唯一请求 | 请求归属冲突 | 仅会话 | 事务 | 解析 / 采样 |',
          '| --- | --- | --- | --- | --- | --- | --- |',
          ...postgres
            .filter(({ phase }) => phase === 'measure')
            .map(
              ({ concurrency, width, shortRead }) =>
                '| ' +
                [
                  concurrency + ' / ' + width,
                  shortRead.withReadIdentity + ' / ' + shortRead.attempts,
                  shortRead.withRequestScope,
                  shortRead.ambiguousRequestScope,
                  shortRead.withoutRequestInSession,
                  shortRead.observedTransactions,
                  shortRead.resolvedCallers + ' / ' + shortRead.sampledCallers,
                ].join(' | ') +
                ' |',
            ),
          '',
          '| 并发 / 宽度 | 调用点 | 采样 | 排队 | 拒绝 |',
          '| --- | --- | --- | --- | --- |',
          ...postgres
            .filter(({ phase }) => phase === 'measure')
            .flatMap(({ concurrency, width, shortRead }) =>
              shortRead.topCallers.map(
                ({ caller, sampled, queued, rejected }) =>
                  '| ' +
                  [
                    concurrency + ' / ' + width,
                    '`' + caller + '`',
                    sampled,
                    queued,
                    rejected,
                  ].join(' | ') +
                  ' |',
              ),
            ),
          '',
        ]
      : []),
  ].join('\n');
}
