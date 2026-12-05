import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { subscribe } from 'node:diagnostics_channel';
import { registerHooks } from 'node:module';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import {
  monitorEventLoopDelay,
  performance,
  PerformanceObserver,
} from 'node:perf_hooks';
import { clearInterval, setInterval } from 'node:timers';
import { pathToFileURL } from 'node:url';
import { getCallSites } from 'node:util';
import { createTraceWriter } from './trace-writer.mjs';

const symbol = Symbol.for('allrice.bench-42.trace');
const use = "globalThis[Symbol.for('allrice.bench-42.trace')]";
const now = () => Number(process.hrtime.bigint()) / 1_000_000;
const key = (value) =>
  typeof value === 'string' && value.length > 0
    ? createHash('sha256').update(value).digest('hex').slice(0, 24)
    : undefined;
const identifier = (value) =>
  typeof value === 'string' && /^[a-z0-9_-]{1,96}$/iu.test(value)
    ? value
    : undefined;

export function replaceObservation(source, anchor, replacement, label) {
  if (source.split(anchor).length !== 2)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED ' + label);
  return source.replace(anchor, () => replacement);
}

function executionSource(source) {
  const entry = 'async resolve(request, binding, signal) {';
  const resolveEnd = 'return await run(signal, resolve);';
  const failure = 'logModelReferenceFailure(stage, error, signal);';
  const dispatch = 'async dispatch(response, current) {';
  const dispatchEnd = "signal.removeEventListener('abort', abort);";
  const ready = 'const wanted = await readSelection(request, active);';
  const bind = 'const call = attributed?.call ?? proposedCall;';
  const issue = 'response.end(JSON.stringify({ reference }));';
  const egress = 'onAuthorizationFailure(error, current) {';
  let result = replaceObservation(
    source,
    entry,
    entry + '\nreturn ' + use + '.withinReference(request, async () => {',
    'reference-start',
  );
  // Close the injected scope around the existing resolve try/catch.
  const index = result.indexOf(resolveEnd);
  const marker = result.indexOf('}));', index);
  const end = result.lastIndexOf('},', marker);
  if (
    index < 0 ||
    marker < index ||
    end < index ||
    result.indexOf(resolveEnd, index + 1) !== -1
  )
    throw Error('BENCH_TRACE_ANCHOR_CHANGED reference-end');
  result = result.slice(0, end) + '});\n' + result.slice(end);
  for (const [anchor, change, label] of [
    [
      ready,
      ready + use + '.select(wanted.sessionId, wanted.recipient);',
      'reference-selection',
    ],
    [
      bind,
      bind +
        use +
        '.bind(call.native.callId, accountAdmission?.requestId ?? scope.requestId);',
      'reference-call-binding',
    ],
    [
      egress,
      egress + use + ".fault('egress_authorization', error, current, request);",
      'reference-egress-failure',
    ],
    [
      dispatch,
      dispatch + '\nreturn ' + use + '.withinReference(request, async () => {',
      'reference-dispatch-start',
    ],
    [issue, use + '.issue(reference);\n' + issue, 'reference-issue'],
    [
      'logModelReferenceFailure(dispatchStage, error, current);',
      use +
        '.fault(dispatchStage, error, current);\nlogModelReferenceFailure(dispatchStage, error, current);',
      'reference-dispatch-failure',
    ],
    [
      failure,
      use + '.fault(stage, error, signal);\n' + failure,
      'reference-resolution-failure',
    ],
  ])
    result = replaceObservation(result, anchor, change, label);
  // Only the method after the existing finally is closed, not the try scope.
  const cleanup = result.indexOf(dispatchEnd, result.indexOf(dispatch));
  const methodEnd = result.indexOf('},', cleanup);
  if (
    cleanup < 0 ||
    methodEnd < 0 ||
    result.indexOf('}', cleanup) === methodEnd
  )
    throw Error('BENCH_TRACE_ANCHOR_CHANGED reference-dispatch-end');
  return result.slice(0, methodEnd) + '});\n' + result.slice(methodEnd);
}

export function gatewaySource(source) {
  if (source.includes('reader.prepareSeal(')) {
    const branch = /if \(prepared\)\s+return prepared;/u.exec(source)?.[0];
    if (!branch)
      throw Error('BENCH_TRACE_ANCHOR_CHANGED gateway-seal-prepared');
    source = replaceObservation(
      source,
      branch,
      'if (prepared) { ' +
        use +
        ".sealBranch(binding.native.callId, 'prepared'); return prepared; }",
      'gateway-seal-prepared',
    );
    const fallback =
      "return () => reader.call(options, binding, signal, 'seal');";
    source = replaceObservation(
      source,
      fallback,
      use + ".sealBranch(binding.native.callId, 'fallback');\n" + fallback,
      'gateway-seal-fallback',
    );
  }
  const entry =
    'return async function handle(request, response, bindingInput, hostSignal) {';
  const end = 'active.delete(entry);';
  const fault = 'diagnosed = true;';
  const join = "requestStage = 'terminal-delivery';";
  const result = replaceObservation(
    replaceObservation(
      replaceObservation(
        source,
        entry,
        entry +
          '\nreturn ' +
          use +
          '.stream(request, bindingInput, response, async () => {',
        'gateway-start',
      ),
      fault,
      fault +
        use +
        '.fault(stage, error, undefined, undefined, diagnosticCode(error), diagnosticErrorName(error));',
      'gateway-failure',
    ),
    join,
    join + use + ".event('worker.terminal_join');",
    'gateway-terminal-join',
  );
  const tail = result.indexOf('};', result.indexOf(end));
  if (!result.includes(end) || tail < 0)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED gateway-end');
  return result.slice(0, tail) + '});\n' + result.slice(tail);
}

function streamAdmissionSource(source) {
  const first = 'const modelService = {';
  const start = source.indexOf(first);
  const end = source.indexOf('const vmCleanupTimeoutMs =', start);
  if (
    start < 0 ||
    end < start ||
    source.indexOf(first, start + first.length) !== -1
  )
    throw Error('BENCH_TRACE_ANCHOR_CHANGED stream-service');
  const method = 'async resolve(request, binding, signal) {';
  const dispatch = 'modelOwner.handle(request, response, call, active),';
  let service = source.slice(start, end);
  service = replaceObservation(
    service,
    method,
    method +
      '\nreturn ' +
      use +
      '.streamAdmission(request, signal, async () => {',
    'stream-admission',
  );
  service = replaceObservation(
    service,
    dispatch,
    dispatch +
      '\nonAuthorizationFailure(error, active) { ' +
      use +
      '.streamAdmissionFailure(request, "egress_authorization", error, active); },',
    'stream-egress-failure',
  );
  const close = service.indexOf('};', service.indexOf(dispatch));
  const boundary = service.indexOf('},', close + 2);
  if (close < 0 || boundary < close)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED stream-admission-end');
  return (
    source.slice(0, start) +
    service.slice(0, boundary) +
    '});\n' +
    service.slice(boundary) +
    source.slice(end)
  );
}

function egressSource(source) {
  const entry = "state.server.on('request', (req, res) => {";
  const start = source.indexOf(entry);
  const end = source.indexOf("state.server.on('checkContinue',", start);
  if (start < 0 || end < start)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED egress-service');
  let handler = source.slice(start, end);
  handler = replaceObservation(
    handler,
    entry,
    entry + '\n' + use + '.referenceEnter(req);',
    'reference-http-entry',
  );
  const live = 'if (!state.active) {';
  const route = 'const service = services.find(';
  const resolved = 'if (service) {';
  const fail =
    'await sendError(res, error, AbortSignal.any([disconnect.signal, state.controller.signal]));';
  handler = replaceObservation(
    handler,
    fail,
    'if (observedStage) ' +
      use +
      '.earlyStreamFailure(req, observedStage, error, requestSignal);\n' +
      fail,
    'egress-failure',
  );
  const begin = 'const disconnect = new AbortController();';
  const auth = "const rawAuth = req.headers.authorization ?? '';";
  handler = replaceObservation(
    handler,
    begin,
    begin + '\nlet observedStage = "stream_request";',
    'egress-request',
  );
  handler = replaceObservation(
    handler,
    auth,
    'observedStage = "stream_identity";\n' + auth,
    'egress-authentication',
  );
  handler = replaceObservation(
    handler,
    live,
    'observedStage = "stream_binding_active";\n' + live,
    'egress-host',
  );
  handler = replaceObservation(
    handler,
    route,
    'observedStage = "stream_route";\n' + route,
    'egress-route',
  );
  handler = replaceObservation(
    handler,
    resolved,
    resolved + '\nobservedStage = undefined;',
    'egress-service-resolve',
  );
  return source.slice(0, start) + handler + source.slice(end);
}

export function guestSource(source, runId) {
  if (!/^[a-f0-9]{32}$/u.test(runId)) throw Error('BENCH_GUEST_RUN_ID');
  const request = 'const response = await fetch(this.endpoint, {';
  const frame = 'yield chunk;';
  const result = replaceObservation(
    replaceObservation(
      source,
      request,
      'const observe = bench42Guest(reference);\nobserve("guest.stream_fetch");\n' +
        request,
      'guest-stream-fetch',
    ),
    frame,
    'observe("guest.frame", chunk);\n' + frame,
    'guest-frames',
  );
  return (
    `import { appendFileSync as bench42Append } from 'node:fs';
import { createHash as bench42Hash } from 'node:crypto';
function bench42Guest(reference) {
  if (typeof reference !== 'string') return () => {};
  const referenceKey = bench42Hash('sha256').update(reference).digest('hex').slice(0, 24);
  const seen = new Set();
  return (stage, chunk) => {
    const kind = chunk?.type;
    if (kind && !['text-delta', 'tool-call-delta', 'finish'].includes(kind)) return;
    if (kind === 'tool-call-delta' && !chunk.argumentsDelta) return;
    if (kind === 'text-delta' && !chunk.text) return;
    if (seen.has(stage + kind)) return;
    seen.add(stage + kind);
    const atGuestMonoMs = Number(process.hrtime.bigint()) / 1e6;
    try {
      bench42Append('/tmp/allrice-b42-${runId}.jsonl',
        JSON.stringify({ stage, kind, referenceKey, atGuestMonoMs }) + '\\n', { mode: 0o600 });
    } catch { /* The host report requires the observed stages. */ }
  };
}
` + result
  );
}

export function guestReferenceSource(source, runId) {
  if (!/^[a-f0-9]{32}$/u.test(runId)) throw Error('BENCH_GUEST_RUN_ID');
  const entry =
    'async function resolveCallReference(selection, active, purpose) {';
  const start = source.indexOf(entry);
  const end = source.indexOf('const groups = new Map(', start);
  if (
    start < 0 ||
    end < start ||
    source.indexOf(entry, start + entry.length) !== -1
  )
    throw Error('BENCH_TRACE_ANCHOR_CHANGED guest-reference-owner');
  const body = replaceObservation(
    source.slice(start, end),
    'const response = await globalThis.fetch(endpoint, {',
    'const response = await bench42ReferenceFetch(owned.recipient, endpoint, {',
    'guest-reference-fetch',
  );
  return (
    `import { appendFile as bench42ReferenceAppend } from 'node:fs';
import { createHash as bench42ReferenceHash } from 'node:crypto';
async function bench42ReferenceFetch(recipient, endpoint, options) {
  const referenceRequestKey = bench42ReferenceHash('sha256')
    .update(recipient).digest('hex').slice(0, 24);
  const note = (stage) => {
    const atGuestMonoMs = Number(process.hrtime.bigint()) / 1e6;
    bench42ReferenceAppend('/tmp/allrice-b42-${runId}.jsonl',
      JSON.stringify({ stage, atGuestMonoMs, referenceRequestKey }) + '\\n',
      { mode: 0o600 }, () => {});
  };
  note('guest.reference_send');
  const response = await globalThis.fetch(endpoint, options);
  note('guest.reference_recv');
  return response;
}
` +
    source.slice(0, start) +
    body +
    source.slice(end)
  );
}

function postgresSource(source, connection) {
  if (connection) {
    const execute = 'build(q)\n      return write(toBuffer(q))';
    const ready = 'function ReadyForQuery(x) {';
    const backend = 'backend.pid = x.readUInt32BE(5)';
    const closed = 'async function closed(hadError) {';
    const connectionEnd = 'function end() {';
    const terminate = 'function terminate() {';
    const connecting = 'async function connect() {';
    const requested = 'connect(query) {';
    for (const [anchor, replacement, label] of [
      [
        'let socket = null',
        'let observedDial, observedConnection, observedClose;\n  let socket = null',
        'connection',
      ],
      [
        requested,
        requested +
          '\n      observedDial = ' +
          use +
          '.pgDial(options, query);',
        'connect-request',
      ],
      [
        connecting,
        connecting +
          '\n    observedDial ??= ' +
          use +
          '.pgDial(options, initial);',
        'dial',
      ],
      [
        backend,
        backend +
          '\n    observedConnection = ' +
          use +
          '.pgOpen(options, observedDial, backend.pid);',
        'backend-key',
      ],
      [
        'timer(end, options.idle_timeout)',
        "timer(() => end('idle-timeout'), options.idle_timeout)",
        'idle-timer',
      ],
      [
        'timer(end, options.max_lifetime)',
        "timer(() => end('max-lifetime'), options.max_lifetime)",
        'life-timer',
      ],
      [
        connectionEnd,
        "function end(reason = 'client-end') {\n    observedClose ??= reason;",
        'end',
      ],
      [
        terminate,
        terminate + "\n    observedClose ??= 'client-terminate';",
        'terminate',
      ],
      [
        closed,
        closed +
          '\n    ' +
          use +
          ".pgClosed(observedConnection, options, observedClose ?? (hadError ? 'socket-error' : 'peer-close'));" +
          '\n    observedDial = observedConnection = observedClose = undefined;',
        'closed',
      ],
      [
        execute,
        use + '.pgSend(q, backend.pid, observedConnection);\n      ' + execute,
        'send',
      ],
      [
        ready,
        ready +
          '\n    ' +
          use +
          '.pgReady(query, backend.pid, errorResponse?.code);',
        'ready',
      ],
    ])
      source = replaceObservation(
        source,
        anchor,
        replacement,
        'postgres-' + label,
      );
    return source;
  }
  const factory = 'const connections = [...Array(options.max)]';
  const handler = 'function handler(query) {';
  const unsafe = 'function unsafe(string, args = [], options = {}) {';
  const unsafeStart = source.indexOf(unsafe);
  const unsafeEnd = source.indexOf('return query', unsafeStart);
  if (unsafeStart < 0 || unsafeEnd < unsafeStart)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED postgres-unsafe-origin');
  const unsafeEntry = source.slice(unsafeStart, unsafeEnd);
  const pooled = '\n  const sql = Sql(handler)\n';
  const sqlFactory = 'function Sql(handler) {';
  const reserved = 'function handler(q) {\n      c.queue === full';
  const transaction = 'function handler(q) {\n        q.catch';
  const checkout = 'async function reserve() {';
  const reserveQuery = 'const query = { reserve: resolve, reject }';
  const acquired = 'move(c, reserved)\n    c.reserved = () => queue.length';
  const begin = "const started = sql.unsafe('begin '";
  const beginAcquired = 'function onexecute(c) {\n      connection = c';
  // `onexecute` is invoked by the driver even when the socket finishes
  // connecting on a different async chain. Capture the originating lease.
  const beginEntry = /async function begin\([^)]*\) \{/u.exec(source)?.[0];
  if (!beginEntry) throw Error('BENCH_TRACE_ANCHOR_CHANGED postgres-begin');
  for (const [anchor, change, label] of [
    [factory, use + '.pgFactory(options);\n  ' + factory, 'postgres-factory'],
    [
      reserveQuery,
      reserveQuery + '\n        ' + use + '.pgQueryOrigin(query)',
      'postgres-reserve-origin',
    ],
    [pooled, '\n  const sql = Sql(handler, true)\n', 'postgres-pooled-sql'],
    [
      sqlFactory,
      'function Sql(handler, mayDial = false) {',
      'postgres-sql-factory',
    ],
    [
      unsafeEntry,
      unsafeEntry + 'if (mayDial) ' + use + '.pgQueryOrigin(query);\n      ',
      'postgres-unsafe-origin',
    ],
    [handler, handler + '\n    ' + use + '.pgQueue(query);', 'postgres-queue'],
    [
      reserved,
      reserved.replace('c.queue', use + '.pgQueue(q);\n      c.queue'),
      'postgres-reserved-queue',
    ],
    [
      transaction,
      transaction.replace('q.catch', use + '.pgQueue(q);\n        q.catch'),
      'postgres-transaction-queue',
    ],
    [beginEntry, beginEntry + '\n    let observedBegin;', 'postgres-begin'],
    [
      begin,
      'observedBegin = ' + use + '.pgCheckout();\n      ' + begin,
      'postgres-begin-queue',
    ],
    [
      beginAcquired,
      beginAcquired.replace(
        'connection = c',
        use + '.pgAcquired(observedBegin);\n      connection = c',
      ),
      'postgres-begin-acquire',
    ],
    [
      checkout,
      checkout + '\n    const observedCheckout = ' + use + '.pgCheckout();',
      'postgres-checkout',
    ],
    [
      acquired,
      use + '.pgAcquired(observedCheckout);\n    ' + acquired,
      'postgres-acquired',
    ],
  ])
    source = replaceObservation(source, anchor, change, label);
  return source;
}

function shortReadSource(source) {
  const dedicated =
    /return postgres\(\{[\s\S]+?serializers: \{ \.\.\.options.serializers \},\s*\}\);/u.exec(
      source,
    )?.[0];
  if (!dedicated) throw Error('BENCH_TRACE_ANCHOR_CHANGED postgres-dedicated');
  source = replaceObservation(
    source,
    dedicated,
    'return ' + use + '.pgDedicated(' + dedicated.slice(7, -1) + ');',
    'postgres-dedicated',
  );
  const acquire = 'async function acquire(signal) {';
  const immediate = /if \(slot\)\s+return slot;/u.exec(source)?.[0];
  const full =
    /if \(waiting.size >= shortReadQueueLimit\)\s+throw shortReadPoolBusy\(\);/u.exec(
      source,
    )?.[0];
  const assign =
    /signal.removeEventListener\('abort', abort\);\s+resolve\(slot\);/u.exec(
      source,
    )?.[0];
  if (!immediate || !full || !assign)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED short-read-acquire');
  const retire = 'slot.ending ??= slot.connection.close(graceful);';
  const opened = 'async function closeSocket() {';
  for (const [anchor, replacement, label] of [
    [
      acquire,
      acquire +
        '\n        const queuedAt = ' +
        use +
        '.pgShortQueue(waiting.size);',
      'acquire',
    ],
    [
      immediate,
      'if (slot) { ' +
        use +
        ".pgShortAcquire(queuedAt, false, 'ok'); return slot; }",
      'immediate',
    ],
    [
      full,
      'if (waiting.size >= shortReadQueueLimit) { ' +
        use +
        ".pgShortAcquire(queuedAt, false, 'queue-full'); throw shortReadPoolBusy(); }",
      'full',
    ],
    [
      'waiting.delete(assign);',
      'waiting.delete(assign);\n' +
        use +
        ".pgShortAcquire(queuedAt, true, 'aborted');",
      'abort',
    ],
    [
      assign,
      use + ".pgShortAcquire(queuedAt, true, 'ok');\n" + assign,
      'assigned',
    ],
    [
      retire,
      'if (!slot.ending) ' + use + '.pgShortRetire(slot, graceful);\n' + retire,
      'retire',
    ],
    [opened, use + '.pgShortConnection(sql.options);\n' + opened, 'connection'],
  ])
    source = replaceObservation(
      source,
      anchor,
      replacement,
      'short-read-' + label,
    );
  return source;
}

function supervisorSource(source) {
  const fence =
    /store.confirmStopped\(\{\s*kind: 'launch-fenced',[^}]+\}\)/u.exec(
      source,
    )?.[0];
  if (!fence)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED supervisor-confirm-fence');
  for (const [call, step, subject] of [
    ['port.observe(current, signal)', 'observe', 'current.key'],
    ['port.observe(record, checking)', 'observe', 'record.key'],
    ['port.observe(row, checking)', 'observe', 'row.key'],
    [
      'store.confirmStopped(native.proof)',
      'confirmStopped',
      'native.proof.host',
    ],
    [
      'store.confirmStopped(result.proof)',
      'confirmStopped',
      'result.proof.host',
    ],
    [fence, 'confirmStopped', 'record.key'],
    ['port.canRelaunch(vm, checking)', 'canRelaunch', 'vm'],
    ['store.reserve(vm)', 'reserve', 'vm'],
    ['port.launch(record.key, lifetime, firstAccount)', 'launch', 'record.key'],
    ['port.launch(record.key, lifetime)', 'launch', 'record.key'],
    ['store.publishReady(key)', 'publishReady', 'key'],
  ])
    source = replaceObservation(
      source,
      call,
      use +
        '.supervisor(' +
        JSON.stringify(step) +
        ', ' +
        subject +
        ', () => ' +
        call +
        ')',
      'supervisor-' + step,
    );
  const entry =
    'async function acquire(vm, signal, retryAfterStop = true, firstAccount) {';
  source = replaceObservation(
    source,
    entry,
    entry + '\nreturn ' + use + ".supervisor('acquire', vm, async () => {",
    'supervisor-acquire',
  );
  const end = source.lastIndexOf(
    '}',
    source.indexOf('async function stopIdle('),
  );
  if (end < source.indexOf(entry))
    throw Error('BENCH_TRACE_ANCHOR_CHANGED supervisor-acquire-end');
  return source.slice(0, end) + '});\n' + source.slice(end);
}

function notificationsSource(source) {
  const entry = 'let ending;';
  const end = 'await Promise.all([client.end(), closed]);';
  const listen = 'await client.query(`LISTEN ${escapeIdentifier(channel)}`);';
  for (const [anchor, replacement, label] of [
    [
      entry,
      'const observedPgListen = ' +
        use +
        '.pgListen(socket, client);\n' +
        entry,
      'start',
    ],
    [end, 'await Promise.all([observedPgListen.end(), closed]);', 'end'],
    [
      listen,
      'await observedPgListen.query(() => client.query(`LISTEN ${escapeIdentifier(channel)}`));',
      'query',
    ],
  ])
    source = replaceObservation(
      source,
      anchor,
      replacement,
      'postgres-notification-' + label,
    );
  return source;
}

const sealStages = new Set(['seal-pre', 'seal-reader', 'seal-post']);
const gatewayStages = new Set([
  ...sealStages,
  'capacity-listen',
  'attempt-authorization',
  'register-attempt',
  'capacity-wait',
  'post-intent-authorization',
  'activate',
  'post-activate-authorization',
  'credential-authorization',
  'pre-connect-observation',
]);

function sourceStack(checkout) {
  return getCallSites(18)
    .flatMap(({ scriptName, lineNumber, columnNumber }) => {
      const path = scriptName.startsWith('file://')
        ? scriptName.slice(7)
        : scriptName;
      if (!path.startsWith(checkout)) return [];
      const relative = path.slice(checkout.length);
      if (
        !/^(?:apps\/worker|packages\/[a-z0-9-]+)\/(?:src|dist)\/[a-z0-9_./-]+\.(?:ts|js)$/iu.test(
          relative,
        )
      )
        return [];
      return relative + ':' + lineNumber + ':' + columnNumber;
    })
    .slice(0, 8);
}

function stackLocations(stack, checkout) {
  if (typeof stack !== 'string') return [];
  return stack.split('\n').flatMap((line) => {
    const start = line.lastIndexOf(checkout);
    if (start < 0) return [];
    const path = line.slice(start + checkout.length).replace(/\)$/u, '');
    return /^(?:apps\/worker|packages\/[a-z0-9-]+)\/(?:src|dist)\/[a-z0-9_./-]+\.(?:ts|js):\d+:\d+$/iu.test(
      path,
    )
      ? [path]
      : [];
  });
}

function startWorkerHeartbeat(root) {
  let socket;
  const timer = setInterval(() => {
    if (!socket) {
      const next = createConnection(join(root, 'worker-heartbeat.sock'));
      socket = next;
      next.unref();
      next.on('error', () => next.destroy());
      next.once('close', () => {
        socket = undefined;
      });
    } else if (socket.readyState === 'open' && socket.writableLength === 0) {
      socket.write(process.pid + ' ' + now() + '\n');
    }
  }, 400).unref();
  process.once('exit', () => {
    clearInterval(timer);
    socket?.destroy();
  });
}

const referencePaths = new Set([
  '/v1/reference',
  '/v1/reference/compaction',
  '/v1/reference/session-title',
]);

export function installWorkerTrace({ checkout, runId, root, probe }) {
  if (!/^[a-f0-9]{32}$/u.test(runId) || !['heavy', 'light'].includes(probe))
    throw Error('BENCH_TRACE_CONFIGURATION');
  const writer = createTraceWriter({ root, runId, wire: true });
  const clock = new AsyncLocalStorage();
  const requests = new WeakMap();
  const queries = new WeakMap();
  const queryOrigins = new WeakMap();
  const factories = new WeakMap();
  const localRoot = checkout.endsWith('/') ? checkout : checkout + '/';
  let physicalId = 0;
  const record = (stage, data = {}, context = clock.getStore(), at = now()) => {
    writer.record({
      ...context?.keys,
      stage,
      ...data,
      atMonoMs: at,
      workerPid: process.pid,
    });
  };
  let gc;
  if (process.env.ALLRICE_BENCH_WATCHDOG === '1') {
    startWorkerHeartbeat(root);
    const origin = now() - performance.now();
    gc = new PerformanceObserver((list) => {
      for (const entry of list.getEntries())
        record(
          'worker.gc',
          {
            startedMonoMs: origin + entry.startTime,
            durationMs: entry.duration,
            gcKind: entry.detail.kind,
            gcFlags: entry.detail.flags,
          },
          null,
        );
    });
    gc.observe({ entryTypes: ['gc'] });
  }
  const resolution = 20;
  const loop = monitorEventLoopDelay({ resolution });
  loop.enable();
  let windowStart = now();
  const loopWindow = (partial) => {
    const elapsedMs = now() - windowStart;
    const timerDriftMs = Math.max(0, elapsedMs - 1000);
    const expectedSamples = Math.floor(elapsedMs / resolution);
    record(
      'worker.event_loop',
      {
        windowStart,
        elapsedMs,
        expectedSamples,
        missedSamples: Math.max(0, expectedSamples - loop.count),
        missedWindows: Math.floor(timerDriftMs / 1000),
        timerDriftMs,
        partial,
        p95Ms: loop.count ? loop.percentile(95) / 1e6 : undefined,
        maxMs: Math.max(loop.count ? loop.max / 1e6 : 0, timerDriftMs),
        count: loop.count,
        writer: writer.stats(),
      },
      null,
    );
    loop.reset();
    windowStart += elapsedMs;
  };
  const loopTimer = setInterval(() => loopWindow(false), 1000).unref();
  let sealed = false;
  const seal = (boundary) => {
    if (sealed) return;
    sealed = true;
    gc?.disconnect();
    clearInterval(loopTimer);
    loopWindow(true);
    loop.disable();
    record('worker.trace_sealed', { boundary });
    writer.seal(boundary);
  };
  process.once('SIGUSR2', () => seal('fixture-stop'));
  process.once('exit', () => {
    seal('process-exit');
    writer.joinOnExit();
  });
  subscribe('allrice:model-gateway:timing', (event) => {
    if (
      !event ||
      !gatewayStages.has(event.stage) ||
      typeof event.nativeCallId !== 'string' ||
      !event.nativeCallId ||
      !Number.isFinite(event.durationMs) ||
      event.durationMs < 0 ||
      typeof event.ok !== 'boolean'
    )
      return;
    record('gateway.timing', {
      nativeCallKey: key(event.nativeCallId),
      kind: event.stage,
      durationMs: event.durationMs,
      ok: event.ok,
    });
  });
  record('worker.trace_started', { probe });
  globalThis[symbol] = {
    wire(event) {
      writer.record(
        {
          stage: 'worker.wire',
          kind: event.stage,
          requestKey: key(event.requestId),
          nativeCallKey: event.nativeCallKey,
          atMonoMs: event.atMonoMs,
          workerPid: process.pid,
        },
        event,
      );
    },
    referenceEnter(request) {
      const entered = now();
      if (request.method !== 'POST' || !referencePaths.has(request.url)) return;
      const context = { keys: { referenceAttemptKey: key(randomUUID()) } };
      requests.set(request, context);
      record('host.reference_enter', {}, context, entered);
    },
    withinReference(request, callback) {
      let context = requests.get(request);
      if (!context) {
        context = { keys: { referenceAttemptKey: key(randomUUID()) } };
        requests.set(request, context);
      }
      return clock.run(context, callback);
    },
    select(sessionId, recipient) {
      clock.getStore().keys.sessionKey = key(sessionId);
      record('worker.reference_selected', {
        referenceRequestKey: key(recipient),
      });
    },
    bind(nativeCallId, requestId) {
      Object.assign(clock.getStore().keys, {
        nativeCallKey: key(nativeCallId),
        requestKey: key(requestId),
      });
      record('worker.native_call_bound');
    },
    issue(reference) {
      clock.getStore().keys.referenceKey = key(reference);
      record('worker.reference_issued');
    },
    stream(request, binding, response, callback) {
      const keys = {
        sessionKey: key(binding?.native?.sessionId),
        nativeCallKey: key(binding?.native?.callId),
        referenceKey: key(request.headers['x-allrice-model-call-reference']),
      };
      const context = { keys, frames: new Set() };
      return clock.run(context, () => {
        record('worker.stream_fetch');
        response.once('finish', () =>
          record('worker.stream_end', { status: response.statusCode }, context),
        );
        return callback();
      });
    },
    async streamAdmission(request, signal, callback) {
      const context = {
        keys: {
          referenceKey: key(request.headers['x-allrice-model-call-reference']),
        },
      };
      requests.set(request, context);
      return clock.run(context, async () => {
        record('worker.stream_resolving');
        try {
          return await callback();
        } catch (error) {
          globalThis[symbol].fault('stream_reference', error, signal, request);
          throw error;
        }
      });
    },
    streamAdmissionFailure(request, checkpoint, error, signal) {
      globalThis[symbol].fault(checkpoint, error, signal, request);
    },
    earlyStreamFailure(request, checkpoint, error, signal) {
      if (request.url !== '/v1/stream' || request.method !== 'POST') return;
      const referenceKey = key(
        request.headers['x-allrice-model-call-reference'],
      );
      if (!referenceKey) return;
      requests.set(request, { keys: { referenceKey } });
      globalThis[symbol].fault(checkpoint, error, signal, request);
    },
    nativeCallKey: () => clock.getStore()?.keys.nativeCallKey,
    event: record,
    workerFrame(chunk) {
      const kind = chunk.type;
      const frames = clock.getStore()?.frames;
      if (
        !frames ||
        frames.has(kind) ||
        !['text-delta', 'tool-call-delta', 'finish'].includes(kind)
      )
        return;
      if (kind === 'tool-call-delta' && !chunk.argumentsDelta) return;
      if (kind === 'text-delta' && !chunk.text) return;
      frames.add(kind);
      record('worker.first_frame', { kind });
    },
    withinTask(requestId, callback) {
      return clock.run({ keys: { requestKey: key(requestId) } }, callback);
    },
    fault(checkpoint, error, signal, request, code, errorType) {
      record(
        'worker.failure',
        {
          checkpoint: identifier(checkpoint),
          code: identifier(code ?? error?.code ?? signal?.reason?.code),
          errorType: identifier(
            errorType ?? error?.name ?? signal?.reason?.name,
          ),
        },
        request ? requests.get(request) : undefined,
      );
    },
    pgAccountProof(work) {
      const context = clock.getStore();
      return clock.run(
        { ...context, pgPurpose: 'account-host-default-proof' },
        work,
      );
    },
    pgFactory(options) {
      factories.set(options, {
        name: 'postgres',
        purpose: clock.getStore()?.pgPurpose,
      });
    },
    pgDedicated(sql) {
      const factory = factories.get(sql.options);
      if (factory) factory.name = 'createDedicatedPostgresClient';
      return sql;
    },
    pgShortConnection(options) {
      const factory = factories.get(options);
      if (factory) factory.purpose = 'short-read-pool';
    },
    pgQueryOrigin(query) {
      // V8 formats this stack only on access. A pooled query can open a
      // socket even after waiting behind one that disconnected. SQL bound
      // to an existing connection bypasses this origin capture.
      queryOrigins.set(query, new Error());
    },
    pgDial(options, query) {
      const factory = factories.get(options);
      const origin = queryOrigins.get(query);
      const callerStack = stackLocations(
        origin?.stack ?? (query?.tagged ? query.origin : undefined),
        localRoot,
      );
      const connectStack = sourceStack(localRoot);
      const purpose =
        factory?.purpose ??
        clock.getStore()?.pgPurpose ??
        (callerStack.some((frame) =>
          /\/person-vm\/(?:src|dist)\/store\.(?:ts|js):/u.test(frame),
        )
          ? 'person-vm-store'
          : 'database-client');
      return {
        factory: factory?.name,
        callerStack,
        connectStack,
        purpose,
        startedMonoMs: now(),
      };
    },
    pgOpen(options, dial, backendPid) {
      const connection = { connectionId: ++physicalId, backendPid };
      const factory = factories.get(options);
      if (factory) factory.lastConnection = connection;
      record('pg.physical_open', { ...dial, ...connection });
      return connection;
    },
    pgClosed(connection, options, reason) {
      if (connection)
        record('pg.physical_close', {
          ...connection,
          reason: factories.get(options)?.retired
            ? 'short-read-retire'
            : reason,
        });
    },
    pgListen(socket, client) {
      const dial = {
        factory: 'openPostgresNotifications',
        purpose: 'postgres-notifications',
        connectStack: sourceStack(localRoot),
        startedMonoMs: now(),
      };
      let connection;
      let ending = false;
      client.connection.once('backendKeyData', ({ processID }) => {
        if (Number.isSafeInteger(processID)) {
          connection = globalThis[symbol].pgOpen(undefined, dial, processID);
        }
      });
      socket.once('close', (hadError) => {
        globalThis[symbol].pgClosed(
          connection,
          undefined,
          hadError ? 'socket-error' : ending ? 'client-end' : 'peer-close',
        );
      });
      return {
        end() {
          ending = true;
          return client.end();
        },
        async query(work) {
          const startedMonoMs = now();
          const result = await work();
          if (connection)
            record('pg.sql_ready', {
              ...connection,
              startedMonoMs,
              enqueuedMonoMs: startedMonoMs,
            });
          return result;
        },
      };
    },
    pgShortQueue(depth) {
      return { depth, start: now(), context: clock.getStore() ?? null };
    },
    pgShortAcquire(lease, queued, outcome) {
      record(
        'pg.short_read_acquire',
        {
          startedMonoMs: lease.start,
          depth: lease.depth,
          queued,
          outcome,
        },
        lease.context,
      );
    },
    pgShortRetire(slot, graceful) {
      const factory = factories.get(slot.connection.sql.options);
      if (factory) factory.retired = true;
      record('pg.short_read_retire', {
        ...factory?.lastConnection,
        graceful,
        connected: slot.connection.connected,
        authenticated: slot.connection.authenticated,
        hold:
          slot.startupUnconfirmed !== undefined
            ? 'startup'
            : slot.fencedUntil !== undefined
              ? 'transaction'
              : 'none',
      });
    },
    sealBranch(nativeCallId, kind) {
      record('gateway.seal_branch', { nativeCallKey: key(nativeCallId), kind });
    },
    async supervisor(step, host, work) {
      const fields = {
        vmId: identifier(host.vmId),
        generation: identifier(host.generation),
      };
      record('supervisor.' + step, { ...fields, phase: 'start' });
      try {
        const result = await work();
        record('supervisor.' + step, {
          ...fields,
          phase: 'end',
          outcome:
            typeof result === 'boolean'
              ? String(result)
              : identifier(result?.kind),
          jobId: identifier(
            result?.jobId ?? result?.record?.jobId ?? result?.proof?.jobId,
          ),
          generation:
            identifier(
              result?.record?.key?.generation ?? result?.host?.generation,
            ) ?? fields.generation,
        });
        return result;
      } catch (error) {
        record('supervisor.' + step, {
          ...fields,
          phase: 'error',
          code: identifier(error?.code),
          errorType: identifier(error?.name),
        });
        throw error;
      }
    },
    pgCheckout() {
      const context = clock.getStore();
      return context && { context, start: now() };
    },
    pgAcquired(lease) {
      if (lease)
        record(
          'pg.pool_checkout',
          { startedMonoMs: lease.start },
          lease.context,
        );
    },
    pgQueue(query) {
      const context = clock.getStore() ?? null;
      queries.set(query, { context, enqueuedMonoMs: now() });
    },
    pgSend(query, backendPid, connection) {
      const entry = queries.get(query);
      if (entry)
        Object.assign(entry, {
          backendPid,
          connectionId: connection?.connectionId,
          startedMonoMs: now(),
        });
    },
    pgReady(query, backendPid, code) {
      const entry = queries.get(query);
      if (!entry?.startedMonoMs) return;
      queries.delete(query);
      const { context, ...timing } = entry;
      record(
        'pg.sql_ready',
        {
          ...timing,
          backendPid,
          code:
            typeof code === 'string' && /^[0-9A-Z]{5}$/u.test(code)
              ? code
              : undefined,
        },
        context,
      );
    },
  };
  const worker = pathToFileURL(join(checkout, 'apps/worker/dist/')).href;
  const execution = worker + 'person-vm/native-model-turn/execution.js';
  const host = worker + 'person-vm/production-host.js';
  const launch = worker + 'native-web/launch.js';
  const tasks = worker + 'native-web/account-host/tasks.js';
  const supervisor = worker + 'native-web/account-host-supervisor.js';
  const native = worker + 'native-web/account-host/native.js';
  const shortReads = pathToFileURL(
    join(checkout, 'packages/person-vm/dist/postgres-short-read.js'),
  ).href;
  const notifications = pathToFileURL(
    join(checkout, 'packages/database/dist/core/notification-client.js'),
  ).href;
  const gateway = pathToFileURL(
    join(checkout, 'packages/model-gateway/dist/turn/execute.js'),
  ).href;
  const gatewayWire = new URL('./wire.js', gateway).href;
  const egress = pathToFileURL(
    join(checkout, 'packages/egress-gateway/dist/gateway.js'),
  ).href;
  const modules = pathToFileURL(join(checkout, 'node_modules/.pnpm/')).href;
  registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      const pg =
        probe === 'heavy' &&
        (url === shortReads ||
          url === native ||
          url === notifications ||
          (url.startsWith(modules) &&
            /\/node_modules\/postgres\/src\/(index|connection)\.js$/u.test(
              url,
            )));
      if (
        ![
          execution,
          host,
          egress,
          gateway,
          gatewayWire,
          launch,
          tasks,
          supervisor,
        ].includes(url) &&
        !pg
      )
        return result;
      let source = Buffer.from(result.source).toString('utf8');
      if (url === execution) source = executionSource(source);
      else if (url === host) source = streamAdmissionSource(source);
      else if (url === supervisor) source = supervisorSource(source);
      else if (url === shortReads) source = shortReadSource(source);
      else if (url === notifications) source = notificationsSource(source);
      else if (url === native) {
        const proof = '(active) => assertExact(entry, active, true)';
        source = replaceObservation(
          source,
          proof,
          '(active) => ' +
            use +
            '.pgAccountProof(() => assertExact(entry, active, true))',
          'account-host-default-proof',
        );
      } else if (url === egress) source = egressSource(source);
      else if (url === gateway) source = gatewaySource(source);
      else if (url === gatewayWire) {
        const write = 'if (response.write(frame))';
        source = replaceObservation(
          source,
          write,
          use + '.workerFrame(chunk);\n' + write,
          'gateway-wire-frame',
        );
      } else if (url === tasks) {
        const send = 'async send(task, signal, authority) {';
        const end = 'observe: observeTask,';
        source = replaceObservation(
          source,
          send,
          send +
            '\nreturn ' +
            use +
            '.withinTask(task.requestId, async () => {',
          'task-scope-start',
        );
        const close = source.lastIndexOf('},', source.indexOf(end));
        if (close < 0 || close < source.indexOf(send))
          throw Error('BENCH_TRACE_ANCHOR_CHANGED task-scope-end');
        source = source.slice(0, close) + '});\n' + source.slice(close);
      } else if (url === launch) {
        const anchor = '...modelFiles,';
        const ownerFile =
          '{ path: plugin, contents: ownerSource, mode: 0o600 },';
        globalThis[symbol].guestReferenceSource = (source) =>
          guestReferenceSource(source, runId);
        globalThis[symbol].guestSource = (file) =>
          file.path.endsWith('/model-gateway/dsh-provider.js')
            ? { ...file, contents: guestSource(file.contents, runId) }
            : file;
        source = replaceObservation(
          source,
          anchor,
          '...modelFiles.map(' + use + '.guestSource),',
          'guest-staging',
        );
        source = replaceObservation(
          source,
          ownerFile,
          '{ path: plugin, contents: modelAdapter ? ' +
            use +
            '.guestReferenceSource(ownerSource) : ownerSource, mode: 0o600 },',
          'guest-reference-staging',
        );
      } else source = postgresSource(source, url.endsWith('/connection.js'));
      return { ...result, source };
    },
  });
  return writer;
}
