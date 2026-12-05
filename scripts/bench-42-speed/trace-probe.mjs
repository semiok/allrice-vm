import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { join } from 'node:path';
import { setInterval } from 'node:timers';
import { pathToFileURL } from 'node:url';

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
    [ready, ready + use + '.select(wanted.sessionId);', 'reference-selection'],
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

function gatewaySource(source) {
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
  const start = source.indexOf("state.server.on('request', (req, res) => {");
  const end = source.indexOf("state.server.on('checkContinue',", start);
  if (start < 0 || end < start)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED egress-service');
  let handler = source.slice(start, end);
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

function postgresSource(source, connection) {
  if (connection) {
    const execute = 'build(q)\n      return write(toBuffer(q))';
    const ready = 'function ReadyForQuery(x) {';
    return replaceObservation(
      replaceObservation(
        source,
        execute,
        use + '.pgSend(q, backend.pid);\n      ' + execute,
        'postgres-send',
      ),
      ready,
      ready +
        '\n    ' +
        use +
        '.pgReady(query, backend.pid, errorResponse?.code);',
      'postgres-ready',
    );
  }
  const handler = 'function handler(query) {';
  const reserved = 'function handler(q) {\n      c.queue === full';
  const transaction = 'function handler(q) {\n        q.catch';
  const checkout = 'async function reserve() {';
  const acquired = 'move(c, reserved)\n    c.reserved = () => queue.length';
  const begin = "const started = sql.unsafe('begin '";
  const beginAcquired = 'function onexecute(c) {\n      connection = c';
  // `onexecute` is invoked by the driver even when the socket finishes
  // connecting on a different async chain. Capture the originating lease.
  const beginEntry = /async function begin\([^)]*\) \{/u.exec(source)?.[0];
  if (!beginEntry) throw Error('BENCH_TRACE_ANCHOR_CHANGED postgres-begin');
  for (const [anchor, change, label] of [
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

export function installWorkerTrace({ checkout, runId, root, probe }) {
  if (!/^[a-f0-9]{32}$/u.test(runId) || !['heavy', 'light'].includes(probe))
    throw Error('BENCH_TRACE_CONFIGURATION');
  const log = join(root, 'worker-trace.jsonl');
  const clock = new AsyncLocalStorage();
  const requests = new WeakMap();
  const queries = new WeakMap();
  const queue = [];
  const record = (stage, data = {}, context = clock.getStore()) => {
    queue.push({
      ...context?.keys,
      stage,
      ...data,
      atMonoMs: now(),
      workerPid: process.pid,
    });
  };
  const flush = () => {
    if (queue.length)
      appendFileSync(
        log,
        queue
          .splice(0)
          .map((event) => JSON.stringify(event))
          .join('\n') + '\n',
        { mode: 0o600 },
      );
  };
  // Flush batches instead of adding synchronous I/O to each redirect or SQL.
  setInterval(flush, 500).unref();
  process.once('exit', flush);
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  let windowStart = now();
  setInterval(() => {
    record('worker.event_loop', {
      windowStart,
      p95Ms: loop.count ? loop.percentile(95) / 1e6 : undefined,
      maxMs: loop.count ? loop.max / 1e6 : undefined,
      count: loop.count,
    });
    loop.reset();
    windowStart = now();
  }, 1000).unref();
  record('worker.trace_started', { probe });
  globalThis[symbol] = {
    withinReference(request, callback) {
      let context = requests.get(request);
      if (!context) {
        context = { keys: { referenceAttemptKey: key(randomUUID()) } };
        requests.set(request, context);
      }
      return clock.run(context, callback);
    },
    select(sessionId) {
      clock.getStore().keys.sessionKey = key(sessionId);
      record('worker.reference_selected');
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
    pgSend(query, backendPid) {
      const entry = queries.get(query);
      if (entry) Object.assign(entry, { backendPid, startedMonoMs: now() });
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
        url.startsWith(modules) &&
        /\/node_modules\/postgres\/src\/(index|connection)\.js$/u.test(url);
      if (
        ![
          execution,
          host,
          egress,
          gateway,
          gatewayWire,
          launch,
          tasks,
        ].includes(url) &&
        !pg
      )
        return result;
      let source = Buffer.from(result.source).toString('utf8');
      if (url === execution) source = executionSource(source);
      else if (url === host) source = streamAdmissionSource(source);
      else if (url === egress) source = egressSource(source);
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
      } else source = postgresSource(source, url.endsWith('/connection.js'));
      return { ...result, source };
    },
  });
}
