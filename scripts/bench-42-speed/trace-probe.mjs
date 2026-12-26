import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { subscribe } from 'node:diagnostics_channel';
import { appendFile } from 'node:fs/promises';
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
import { installGuestPhases } from './guest-phase-probe.mjs';

const symbol = Symbol.for('allrice.bench-42.trace');
const use = "globalThis[Symbol.for('allrice.bench-42.trace')]";
const now = () => Number(process.hrtime.bigint()) / 1_000_000;
const shortReadSampleEvery = 64;
const managedSelectionHeader = 'x-allrice-managed-model-selection';
export const shutdownTraceFile = 'worker-shutdown-check.jsonl';
const key = (value) =>
  typeof value === 'string' && value.length > 0
    ? createHash('sha256').update(value).digest('hex').slice(0, 24)
    : undefined;
const identifier = (value) =>
  typeof value === 'string' && /^[a-z0-9_-]{1,96}$/iu.test(value)
    ? value
    : undefined;

// Hash the same wire value on the Guest and Worker. The managed selection
// already carries a fresh recipient, so tracing needs no extra decoding.
function streamIdentity(reference, managedSelection) {
  if (managedSelection === undefined) return reference;
  if (
    reference === undefined &&
    typeof managedSelection === 'string' &&
    managedSelection.length > 0 &&
    managedSelection.length <= 2048
  )
    return 'managed:' + managedSelection;
}

function streamReferenceKey({ headers }) {
  return key(
    streamIdentity(
      headers['x-allrice-model-call-reference'],
      headers[managedSelectionHeader],
    ),
  );
}

export function replaceObservation(source, anchor, replacement, label) {
  if (source.split(anchor).length !== 2)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED ' + label);
  return source.replace(anchor, () => replacement);
}

export function firstWriteSource(source) {
  const send = 'sending = send({ ...dispatchInit, signal: connecting, body });';
  const authorize =
    /for \(let retried = false;\s*;\s*retried = true\) \{\s+wireSignal\.throwIfAborted\(\);\s+retryBudget\?\.assertCurrent\(\);/u.exec(
      source,
    )?.[0];
  const allow = 'bodyController.enqueue(first);';
  const accepted =
    /if \(!wire\.wroteBody\)\s+throw new ModelGatewayError\('AUTHORIZATION_DENIED'\);\s+dispatched = true;/u.exec(
      source,
    )?.[0];
  const socketProof =
    /await waitForWire\(\s*options.requireCompleteBody\s*\? wire.bodyCompleted\s*:\s*wire.bodyWritten,\s*deadline.signal,\s*sending,?\s*\);/u.exec(
      source,
    )?.[0];
  const proofFailure =
    /catch \(error\) \{\s+(?:\/\/[^\n]*\n\s*)*const denial =/u.exec(
      source,
    )?.[0];
  const retry =
    /catch \(error\) \{\s+(?:\/\/[^\n]*\n\s*)*if \(authorized \|\|\s*wire\.wroteBody \|\|/u.exec(
      source,
    )?.[0];
  const writable =
    /if \(options\.canDispatchModel\?\.\(\) === false\)\s+throw proofPending;/u.exec(
      source,
    )?.[0];
  const retryDecision = /if \(!retry\)\s+throw error;/u.exec(source)?.[0];
  const reconnect =
    /wire\.dispose\(\);\s+wireLifetime\.dispose\(\);\s+reconnectOwned = wire\.owned;/u.exec(
      source,
    )?.[0];
  const fail =
    /catch \(error\) \{\s+stopWire.abort\(error\);\s+releaseBody\(\);/u.exec(
      source,
    )?.[0];
  if (
    !authorize ||
    !accepted ||
    !socketProof ||
    !proofFailure ||
    !retry ||
    !writable ||
    !retryDecision ||
    !reconnect ||
    !fail
  )
    throw Error('BENCH_TRACE_ANCHOR_CHANGED first-write');
  for (const [anchor, replacement, label] of [
    ['let sending;', 'let sending;\nlet benchFirstWrite;', 'scope'],
    [
      send,
      'const benchWire = ' +
        use +
        '.newWireAttempt();\n' +
        'sending = ' +
        use +
        '.withinWireAttempt(benchWire, () => ' +
        'send({ ...dispatchInit, signal: connecting, body }));',
      'send',
    ],
    [
      authorize,
      authorize + '\nbenchFirstWrite = ' + use + '.firstWriteStart(benchWire);',
      'start',
    ],
    [
      writable,
      'if (' +
        use +
        '.observeWriteProof(benchFirstWrite, () => options.canDispatchModel?.()) === false) throw proofPending;',
      'writable',
    ],
    [allow, use + '.firstWriteRelease(benchFirstWrite);\n' + allow, 'release'],
    [
      socketProof,
      socketProof + '\n' + use + '.firstWriteGuard(benchFirstWrite);',
      'socket-proof',
    ],
    [
      proofFailure,
      proofFailure.replace(
        '{',
        '{\n' +
          use +
          '.firstWriteGuard(benchFirstWrite, error, true, wireProofPending && wire.rejectedBeforeFlush);',
      ),
      'socket-failure',
    ],
    [
      accepted,
      accepted + '\n' + use + '.firstWriteEnd(benchFirstWrite);',
      'dispatch-settled',
    ],
    ...[retry, fail].map((anchor, index) => [
      anchor,
      anchor.replace(
        '{',
        '{\n' + use + '.firstWriteEnd(benchFirstWrite, error, true);',
      ),
      index === 0 ? 'retry' : 'failed',
    ]),
    [
      retryDecision,
      retryDecision +
        '\n' +
        use +
        '.firstWriteRetry(benchFirstWrite, error, error === proofPending ? "delivery-proof-pending" : typeof retry === "object" ? "authority-retry-budget" : "transient-authority");',
      'retry-decision',
    ],
    [
      reconnect,
      use +
        '.firstWriteRetry(benchFirstWrite, error, "socket-proof-pending");\n' +
        reconnect,
      'retry-socket',
    ],
  ]) {
    source = replaceObservation(
      source,
      anchor,
      replacement,
      'first-write-' + label,
    );
  }
  if (source.includes('const joinsPendingProof =')) {
    const join = 'if (error === proofPending && joinsPendingProof) {';
    source = replaceObservation(
      source,
      join,
      join +
        '\n' +
        use +
        '.firstWriteRetry(benchFirstWrite, error, "join-pending-delivery-proof");',
      'first-write-join-pending-proof',
    );
  }
  return source;
}

export function ownedSocketSource(source) {
  const create = 'const dispatcher = {';
  const connect = 'onConnect(abortRequest) {';
  return replaceObservation(
    replaceObservation(
      source,
      create,
      'const benchSocketAttempt = ' + use + '.wireAttempt();\n' + create,
      'owned-socket-context',
    ),
    connect,
    connect +
      "\n Reflect.get(globalThis, Symbol.for('allrice.bench-42.owned-socket'))?.(benchSocketAttempt, lane.connection?.secure);",
    'owned-socket-connect',
  );
}

export function a4WriterSource(source) {
  const entry = 'function write(operation) {';
  const finish = 'write(() => dispatcher.finish(...args))';
  const benchWrite =
    'const benchWrite = ' +
    use +
    '.a4Enqueued(input.host.instanceId, benchKind, benchRequestId);\n';
  source = replaceObservation(
    source,
    entry,
    'function write(operation, benchKind, benchRequestId) {',
    'a4-writer-entry',
  );
  source = replaceObservation(
    source,
    finish,
    'write(() => dispatcher.finish(...args), "finish", args[0].requestId)',
    'a4-writer-finish',
  );
  const split = 'const current = writes.then(operation);';
  if (source.includes(split)) {
    const delegate =
      /return commit\(\(\) => \{\s+lifetime\.throwIfAborted\(\);\s+return operation\(\);\s+\}\);/u.exec(
        source,
      )?.[0];
    if (!delegate) throw Error('BENCH_TRACE_ANCHOR_CHANGED a4-writer-delegate');
    source = replaceObservation(
      source,
      'function commit(operation) {',
      'function commit(operation, benchKind, benchRequestId, benchLifetime) {',
      'a4-commit-entry',
    );
    source = replaceObservation(
      source,
      delegate,
      'return commit(operation, benchKind, benchRequestId, lifetime);',
      'a4-writer-delegate',
    );
    source = replaceObservation(
      source,
      '.then(offer)',
      '.then((value) => ' + use + '.withoutA4Writer(() => offer(value)))',
      'a4-detached-offer',
    );
    // The split commit lane may settle after lifetime cancellation. Its
    // guarded write delegate still performs the original abort check.
    return replaceObservation(
      source,
      split,
      benchWrite +
        'const current = writes.then(() => ' +
        use +
        '.a4Run(benchWrite, benchLifetime, operation));',
      'a4-commit-queue',
    );
  }
  const enqueue = 'const current = writes.then(() => {';
  const start = /lifetime.throwIfAborted\(\);\s+return operation\(\);/u.exec(
    source,
  )?.[0];
  if (!start) throw Error('BENCH_TRACE_ANCHOR_CHANGED a4-writer-start');
  source = replaceObservation(
    source,
    enqueue,
    benchWrite + enqueue,
    'a4-writer-enqueue',
  );
  return replaceObservation(
    source,
    start,
    'return ' + use + '.a4Run(benchWrite, lifetime, operation);',
    'a4-writer-start',
  );
}

export function a4DispatcherSource(source) {
  source = replaceObservation(
    source,
    'commit(apply)',
    'commit(apply, "observation", task.requestId)',
    'a4-observation-binding',
  );
  // In the split lane, rejected and failed offers rejoin the writer after
  // the native send. The armed claim identifies both settlements.
  if (source.includes('const commit = lane?.commit ?? commitInline;')) {
    for (const [operation, kind] of [
      ['disposeRejection(armed, receipt)', 'offer-rejected'],
      [
        'settleDispatchFailure(armed, signal, invoked, checkpoint, error)',
        'offer-failed',
      ],
    ]) {
      const call = 'commit(() => ' + operation + ')';
      source = replaceObservation(
        source,
        call,
        call.slice(0, -1) + ', "' + kind + '", armed.requestId)',
        'a4-' + kind,
      );
    }
  }
  for (const [anchor, task] of [
    ['const scan = await queue.prepareDispatch(host);', 'scan?.task'],
    ['const recovered = await queue.recoverNext(host);', 'recovered?.task'],
  ])
    source = replaceObservation(
      source,
      anchor,
      anchor + '\n' + use + '.a4Task(' + task + '?.requestId);',
      'a4-dispatcher-binding',
    );
  const observe = 'async function observe(task, active) {';
  const settle =
    'await (commit ? commit(apply, "observation", task.requestId) : apply());';
  source = replaceObservation(
    source,
    observe,
    observe + '\nreturn ' + use + '.withinTask(task.requestId, async () => {',
    'a4-observe-scope',
  );
  source = replaceObservation(
    source,
    settle,
    settle + '\n}, "observation");',
    'a4-observe-scope-end',
  );
  return source;
}

export function shutdownEntrySource(source) {
  const precheck =
    'await result.host.assertWorkerShutdownSafe(AbortSignal.timeout(5000));';
  return replaceObservation(
    source,
    precheck,
    'await ' +
      use +
      '.withinShutdownAttempt(attempt.attemptId, signal, () => ' +
      'result.host.assertWorkerShutdownSafe(AbortSignal.timeout(5000)));',
    'worker-stop-attempt',
  );
}

export function hostShutdownSource(source) {
  const entry = 'async assertWorkerShutdownSafe(signal, drainExpiresAt) {';
  const begin = source.indexOf(entry);
  const end = /\n\s*\},\s*close,\s*recoverModelOwner,/u.exec(
    source.slice(begin),
  )?.index;
  if (begin < 0 || end === undefined)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED host-shutdown');
  let method = source.slice(begin, begin + end);
  const wake = 'await assertNoCommittedWake(signal);';
  const steps = method.split(wake);
  if (steps.length !== 4)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED shutdown-committed-wake');
  method = steps.reduce(
    (body, step, index) =>
      index === 0
        ? step
        : body +
          'await ' +
          use +
          '.shutdownStep("committed-wake-' +
          index +
          '", () => assertNoCommittedWake(signal));' +
          step,
    '',
  );
  for (const [call, step] of [
    ['scheduledWake?.pause(signal)', 'scheduled-wake-pause'],
    ['pauseAccountDiskPool(signal)', 'account-disk-pool-pause'],
    ['vm.settleRetainedStartupMounts(signal)', 'retained-startup-mounts'],
    [
      'admission.recoverJoinedPermits(binding.personId, signal)',
      'recover-joined-permits',
    ],
    ['vm.recoverStoppedEntryWork(binding, signal)', 'recover-stopped-entry'],
    ['vm.assertWorkerShutdownSafe(binding, signal)', 'owned-vm-shutdown-check'],
  ]) {
    method = replaceObservation(
      method,
      'await ' + call + ';',
      'await ' + use + '.shutdownStep("' + step + '", () => ' + call + ');',
      'shutdown-' + step,
    );
  }
  const idle =
    /if \(inspectingIdle.size \|\| accountWorkbench\?\.stoppingIdle\(\)\)\s+throw new PersonVmError\('ACTIVITY_UNKNOWN'\);/u.exec(
      method,
    )?.[0];
  if (!idle) throw Error('BENCH_TRACE_ANCHOR_CHANGED shutdown-idle');
  method = replaceObservation(
    method,
    idle,
    'if (inspectingIdle.size || accountWorkbench?.stoppingIdle()) {\n' +
      use +
      '.shutdownMarker(inspectingIdle.size ? "idle-inspection-in-flight" : "account-idle-stop-in-flight");\n' +
      "throw new PersonVmError('ACTIVITY_UNKNOWN'); }",
    'shutdown-idle',
  );
  return (
    source.slice(0, begin) +
    method.replace(
      entry,
      entry + '\nreturn ' + use + '.shutdownCheck(signal, async () => {',
    ) +
    '\n});' +
    source.slice(begin + end)
  );
}

export function vmShutdownSource(source) {
  const entry = 'async assertWorkerShutdownSafe(binding, signal) {';
  const begin = source.indexOf(entry);
  const end = source.indexOf('async shutdownOwned(', begin);
  if (begin < 0 || end < begin)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED vm-shutdown');
  let method = source.slice(begin, end);
  const transaction =
    /await admission\.transaction\(binding\.personId, signal, async \(tx\) => \{[\s\S]*?\}, true\);/u.exec(
      method,
    )?.[0];
  if (!transaction)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED shutdown-admission-transaction');
  method = replaceObservation(
    method,
    transaction,
    'await ' +
      use +
      '.shutdownStep("vm-admission-transaction", () => ' +
      transaction.slice('await '.length, -1) +
      ');',
    'shutdown-admission-transaction',
  );
  const bindingReads = [
    'this.readPhysicalStopSnapshot(binding.personId, signal)',
    'this.options.store.read(binding.personId)',
  ].filter((call) => method.includes('await ' + call));
  if (bindingReads.length !== 1)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED shutdown-vm-binding');
  for (const [call, step] of [
    [bindingReads[0], 'vm-binding'],
    ['this.options.native.status(binding, signal)', 'vm-native-status'],
    ['store.idleStopReceipt(binding)', 'vm-idle-stop-receipt'],
    ['store.hasUnjoinedIdleStop(binding)', 'vm-unjoined-idle-stop'],
  ])
    method = replaceObservation(
      method,
      'await ' + call,
      'await ' + use + '.shutdownStep("' + step + '", () => ' + call + ')',
      'shutdown-' + step,
    );
  method = replaceObservation(
    method,
    'await admission.counts(tx, participant)',
    'await ' +
      use +
      '.shutdownStep("vm-admission-counts-" + participant, () => admission.counts(tx, participant))',
    'shutdown-admission-counts',
  );
  const status =
    /if \(state !== 'stopped' && state !== 'absent'\)\s+throw new PersonVmError\('ACTIVITY_UNKNOWN'\);/u.exec(
      method,
    )?.[0];
  if (!status) throw Error('BENCH_TRACE_ANCHOR_CHANGED shutdown-native-status');
  method = replaceObservation(
    method,
    status,
    "if (state !== 'stopped' && state !== 'absent') {\n" +
      use +
      '.shutdownMarker("vm-drain-proof-missing", state);\n' +
      "throw new PersonVmError('ACTIVITY_UNKNOWN'); }",
    'shutdown-native-status',
  );
  return source.slice(0, begin) + method + source.slice(end);
}

function executionSource(source) {
  source = observeLeaseRetry(
    source,
    /if \(!\(await lockAccountSchedule\(tx, call\.vm, call\.native\.sessionId, id\)\)\)\s+throw new AccountAuthorityLeaseBusy\(\);/gu,
    '"schedule-lock-unavailable"',
  );
  source = observeLeaseRetry(
    source,
    /if \(scheduleWriteCurrent\?\.\(\) === false\)\s+throw new AccountAuthorityLeaseBusy\(\);/gu,
    '"schedule-write-guard-invalid"',
    { count: 2 },
  );
  const run = 'return await run(signal, resolve);';
  const failure = 'logModelReferenceFailure(stage, error, signal);';
  const dispatch = 'async dispatch(response, current) {';
  const dispatchEnd =
    /signal\.removeEventListener\('abort', abort\);\s+\}\s+(?=\},\s+\};)/u.exec(
      source,
    )?.[0];
  const ready =
    /const wanted = managed\s+\? \{ \.\.\.managed, managed: managed\.locator \}\s+: await readSelection\(request, active\);/u.exec(
      source,
    )?.[0];
  if (!ready) throw Error('BENCH_TRACE_ANCHOR_CHANGED reference-selection');
  if (!dispatchEnd)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED reference-dispatch-end');
  const bind = 'const call = attributed?.call ?? proposedCall;';
  const issue = 'response.end(JSON.stringify({ reference }));';
  const egress = 'onAuthorizationFailure(error, current) {';
  for (const [anchor, change, label] of [
    [
      run,
      'return await ' +
        use +
        '.withinReference(request, () => run(signal, resolve));',
      'reference-run',
    ],
    [
      ready,
      ready + '\n' + use + '.select(wanted.sessionId, wanted.recipient);',
      'reference-selection',
    ],
    [
      bind,
      bind +
        use +
        '.bind(call.native, accountAdmission?.requestId ?? scope.requestId);',
      'reference-call-binding',
    ],
    [
      'if (readAttempt) {',
      use +
        '.modelEvidence("checkpoint", Boolean(readAttempt), Boolean(transaction), Boolean(projection), Boolean(pinned));\nif (readAttempt) {',
      'model-evidence-checkpoint',
    ],
    [
      'if (evidence && author) {',
      'if (managed) ' +
        use +
        '.managedCheckpoint(request, "reserve", call.native);\nif (evidence && author) {',
      'managed-reserve',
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
    [dispatchEnd, dispatchEnd + '});\n', 'reference-dispatch-end'],
    [issue, use + '.issue(reference);\n' + issue, 'reference-issue'],
    [
      'logModelReferenceFailure(dispatchStage, error, current);',
      use +
        '.fault(dispatchStage, error, current);\nlogModelReferenceFailure(dispatchStage, error, current);',
      'reference-dispatch-failure',
    ],
    [
      failure,
      use + '.fault(stage, error, signal, request);\n' + failure,
      'reference-resolution-failure',
    ],
  ])
    source = replaceObservation(source, anchor, change, label);
  return source;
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
  const method = 'async resolve(request, binding, signal) {';
  const dispatch = 'async dispatch(response, active) {';
  const redeem = 'await input.redeemManaged(call, active);';
  const issue = 'handles.set(handle, { request, signal, stream, expires });';
  const consume =
    'return { prepare: owned.stream.prepare, wake: owned.stream.wake };';
  const ends = [
    ...source.matchAll(
      /managed\?\.close\(\);\s+(?:diagnose\(error\);\s+)?throw error;\s+\}\s+(?=\},\s+\};)/gu,
    ),
  ];
  if (ends.length !== 1)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED stream-admission-end');
  const [[end]] = ends;
  for (const [anchor, change, label] of [
    [
      method,
      method +
        '\nreturn ' +
        use +
        '.streamAdmission(request, signal, async () => {',
      'stream-admission',
    ],
    [end, end + '});\n', 'stream-admission-end'],
    [
      dispatch,
      'onAuthorizationFailure(error, active) { ' +
        use +
        '.streamAdmissionFailure(request, "egress_authorization", error, active); },\n' +
        dispatch,
      'stream-egress-failure',
    ],
    [
      redeem,
      'await ' +
        use +
        '.withinReference(request, () => input.redeemManaged(call, active));\n' +
        use +
        '.managedCheckpoint(request, "redeem", call.native);',
      'stream-redeem',
    ],
    [
      issue,
      issue + '\n' + use + '.issueManaged(request, handle);',
      'stream-managed-issue',
    ],
    [
      consume,
      use +
        '.managedCheckpoint(actual, "consume", owned.stream.call.native, handle);\n' +
        consume,
      'stream-managed-consume',
    ],
  ])
    source = replaceObservation(source, anchor, change, label);
  return source;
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
  const admission = 'const admission = (async () => {';
  const admissionEnd = /\}\)\(\);\s+if \(resolved\?\.deadline\) \{/u.exec(
    handler,
  )?.[0];
  if (!admissionEnd) throw Error('BENCH_TRACE_ANCHOR_CHANGED egress-admission');
  const fail =
    'await withLinkedAbortSignal([disconnect.signal, state.controller.signal],';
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
  handler = replaceObservation(
    handler,
    admission,
    'const admission = ' +
      use +
      '.withServiceAdmission(req, service.id, async () => {',
    'egress-admission-start',
  );
  handler = replaceObservation(
    handler,
    admissionEnd,
    admissionEnd.replace('})();', '});'),
    'egress-admission-end',
  );
  return source.slice(0, start) + handler + source.slice(end);
}

function accountDirectorySource(source) {
  const directoryRead =
    /withDatabaseShortRead\(\s*signal,\s*async \(tx, active\) => \{\s*await native\.assertCurrent\(context, active, tx\);[\s\S]*?\},\s*getDatabase\(\),\s*\{\s*repeatableRead: true,?\s*\},?\s*\)/u.exec(
      source,
    )?.[0];
  if (!directoryRead)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED account-directory-snapshot');
  return replaceObservation(
    source,
    directoryRead,
    `${use}.withReadCaller("current-document", "directory", "snapshot", () => ${directoryRead})`,
    'account-directory-snapshot',
  );
}

function accountMuxSource(source) {
  const start = 'const joined = (async () => {';
  const close =
    /\}\)\(\)(\s+\.catch\(async \(error\) => \{\s+if \(!child\.aborted)/u.exec(
      source,
    );
  if (!close) throw Error('BENCH_TRACE_ANCHOR_CHANGED account-mux-close');
  const open = 'const native = await openNativeDocument(input);';
  source = replaceObservation(
    source,
    open,
    'const native = await ' +
      use +
      '.logicalDocument(input.context.requestId, () => openNativeDocument(input));',
    'account-document-open',
  );
  source = replaceObservation(
    source,
    start,
    'const benchMux = ' +
      use +
      '.captureReadOwner(' +
      use +
      '.logicalMux(streamEndpoints.has(endpoint) || isAccountTerminalEndpoint(endpoint) || endpoint === "job/list" ? endpoint : undefined));\nconst joined = ' +
      use +
      '.readUnderOwner(benchMux, "stream", async () => {',
    'account-mux-open',
  );
  source = replaceObservation(
    source,
    close[0],
    '})' + close[1],
    'account-mux-close',
  );
  source = replaceObservation(
    source,
    '.then(run)',
    '.then(() => ' + use + '.readUnderOwner(benchMux, "refresh", run))',
    'account-mux-refresh',
  );

  // Scope each item after iteration yields. Wrap the whole item so its
  // delivery and title projection retain the same endpoint across awaits.
  const itemEnd =
    /\}(\s+\}\s+finally \{\s+scheduleObservers\.delete\(notifySchedule\);)/u.exec(
      source,
    );
  if (!itemEnd) throw Error('BENCH_TRACE_ANCHOR_CHANGED account-mux-item');
  const last = itemEnd.index;
  const item = [
    ...source
      .slice(0, last)
      .matchAll(
        /for await \(const item of stream\) \{\s+if \(item\.scopeId !== scopeId \|\|\s+!isRemoteJsonValue\(item\.value\)\)\s+throw denied\(\);/gu,
      ),
  ].at(-1);
  if (!item) throw Error('BENCH_TRACE_ANCHOR_CHANGED account-mux-item');
  const itemBody = source.slice(item.index, last);
  const modelOnly = /if \(!rest\.length\)\s+continue;/u.exec(itemBody)?.[0];
  if (!modelOnly)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED account-mux-model-only');
  let tracedItem = replaceObservation(
    itemBody,
    modelOnly,
    modelOnly.replace('continue;', 'return;'),
    'account-mux-model-only',
  );
  const revokeOnly =
    /await revokeAccess\(\(\) => ids, \(\) => !active\.aborted\);\s+continue;/u.exec(
      itemBody,
    )?.[0];
  if (revokeOnly)
    tracedItem = replaceObservation(
      tracedItem,
      revokeOnly,
      revokeOnly.replace('continue;', 'return;'),
      'account-mux-revoke-only',
    );
  if (tracedItem.includes('continue;'))
    throw Error('BENCH_TRACE_ANCHOR_CHANGED account-mux-item-continue');
  return replaceObservation(
    source,
    itemBody + itemEnd[0],
    tracedItem.replace(
      'for await (const item of stream) {',
      'for await (const item of stream) {\nawait ' +
        use +
        '.readUnderOwner(benchMux, "item", async () => {',
    ) +
      '\n});\n}' +
      itemEnd[1],
    'account-mux-item',
  );
}

function accountDocumentSource(source) {
  const bound = 'const check = AsyncResource.bind(admission.current);';
  return replaceObservation(
    source,
    bound,
    'const benchCurrent = AsyncResource.bind((owner, ...args) => ' +
      use +
      '.readUnderOwner(owner, undefined, () => admission.current(...args)));\n' +
      'const check = (...args) => benchCurrent(' +
      use +
      '.captureReadOwner(), ...args);',
    'account-document-bound-current',
  );
}

function documentOwnerSource(source) {
  const entry = 'async function assertCurrent(next, signal, observe, read) {';
  const start = source.indexOf(entry);
  const tail = /\n\s*\}(\s+let revision = 0;\s+let selectionOrder = 0;)/u.exec(
    source.slice(start),
  );
  if (start < 0 || !tail)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED account-document-proof-end');
  source = replaceObservation(
    source,
    tail[0],
    '\n});\n}' + tail[1],
    'account-document-proof-end',
  );
  return replaceObservation(
    source,
    entry,
    entry +
      '\nreturn ' +
      use +
      '.logicalDocument(next.requestId, async () => {',
    'account-document-proof-start',
  );
}

function nativeDocumentSource(source) {
  const current =
    /assertCarrier\(entry, owner, checking, \{\s*shortRead: true,\s*transaction,?\s*\}\)/u.exec(
      source,
    )?.[0];
  if (!current)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED account-document-current');
  return replaceObservation(
    source,
    current,
    use + '.logicalDocument(context.requestId, () => ' + current + ')',
    'account-document-current',
  );
}

function followAuthoritySource(source) {
  const renew =
    /await verify\(signal\);\s+await observation\.observeThroughCommit\(signal\);/u.exec(
      source,
    )?.[0];
  const ready =
    /return \(!pending &&\s+!changePending &&\s+validUntil !== Infinity &&\s+performance\.now\(\) < validUntil\);/u.exec(
      source,
    )?.[0];
  if (!renew || !ready)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED follow-authority');
  const schedule = 'function scheduleCheck() {';
  source = replaceObservation(
    source,
    schedule,
    'const benchAuthority = ' +
      use +
      '.captureReadOwner();\nlet benchVerified = false;\n' +
      schedule,
    'follow-authority-scope',
  );
  source = replaceObservation(
    source,
    renew,
    'const benchCheck = ' +
      use +
      '.readOperation(benchAuthority, benchVerified ? "renewal" : "initial");\nbenchVerified = true;\n' +
      'await ' +
      use +
      '.readUnderOwner(benchCheck, undefined, () => verify(signal));\n' +
      'await ' +
      use +
      '.readUnderOwner(benchCheck, undefined, () => observation.observeThroughCommit(signal));',
    'follow-authority-renewal',
  );
  return replaceObservation(
    source,
    ready,
    'return ' +
      use +
      '.writeProofResult(' +
      ready.slice(7, -1) +
      ', () => changePending ? "proof-changed" : pending ? "proof-renewing" : validUntil === Infinity ? "proof-unestablished" : "proof-expired");',
    'follow-authority-writable',
  );
}

function guestControlHostSource(source) {
  const begin = 'const job = entry.job;';
  const requestReady = 'transferred = true;';
  const verify =
    'waitsForReadAuthority || shortProjection ? assertAttached : verify';
  const end = /grantBudget\?\.dispose\(\);\s+\}(\s+\},\s+\};)/u.exec(source);
  const dispatch = 'return dispatchCapability({';
  const dispatchEnd = '}, response, active);';
  if (!end) throw Error('BENCH_TRACE_ANCHOR_CHANGED guest-control-end');
  for (const [anchor, replacement, label] of [
    [
      begin,
      'const benchControl = ' +
        use +
        '.logicalScope("guest-control", body.command, "request");\n' +
        use +
        '.rememberServiceAdmission(request, benchControl);\n' +
        'return ' +
        use +
        '.logicalRun(benchControl, async () => {\n' +
        begin,
      'start',
    ],
    [
      requestReady,
      'benchControl.logicalRequestKey = ' +
        use +
        '.hashIdentity(context.requestId);\n' +
        requestReady,
      'request',
    ],
    [
      'assertCurrent: ' + verify + ',',
      'assertCurrent: (...args) => ' +
        use +
        '.logicalPhase(benchControl, "admission", () => (' +
        verify +
        ')(...args)),',
      'admission',
    ],
    [
      dispatch,
      'return ' +
        use +
        '.logicalPhase(benchControl, "dispatch", () => dispatchCapability({',
      'dispatch',
    ],
    [dispatchEnd, '}, response, active));', 'dispatch-end'],
    [end[0], end[0].slice(0, -end[1].length) + '\n});' + end[1], 'end'],
  ])
    source = replaceObservation(
      source,
      anchor,
      replacement,
      'guest-control-' + label,
    );
  return source;
}

function idleReadSource(source) {
  for (const [call, kind] of [
    ['withLinkedAbortSignal([lifetime], inspect, { timeoutMs })', 'inspection'],
    ['store.listJoinedIdleStopCandidates(active)', 'recovery-inventory'],
  ])
    source = replaceObservation(
      source,
      call,
      use +
        '.logicalRun(' +
        use +
        '.logicalScope("idle-background", undefined, "' +
        kind +
        '"), () => ' +
        call +
        ')',
      'idle-' + kind,
    );
  return source;
}

function readCaller(source, anchor, origin, caller, phase) {
  return replaceObservation(
    source,
    anchor,
    use +
      '.withReadCaller(' +
      JSON.stringify(origin) +
      ', ' +
      JSON.stringify(caller) +
      ', ' +
      JSON.stringify(phase) +
      ', () => ' +
      anchor +
      ')',
    'read-caller-' + caller + '-' + phase,
  );
}

function accountWatchSource(source) {
  const anchor = 'async currentVm() {';
  const tail = /return binding;\s*\},\s*intervalMs: 1_000,/u.exec(source)?.[0];
  if (!tail) throw Error('BENCH_TRACE_ANCHOR_CHANGED watch-account');
  source = replaceObservation(
    source,
    anchor,
    'currentVm() { return ' +
      use +
      '.withReadCaller("idle-background", "watchAccount", "currentVm", async () => {',
    'watch-account-start',
  );
  return replaceObservation(
    source,
    tail,
    'return binding; }); }, intervalMs: 1_000,',
    'watch-account-end',
  );
}

function nativeOwnerReadSource(source) {
  const startup = 'function stage(next) {';
  source = replaceObservation(
    source,
    startup,
    startup + '\n' + use + '.nativeOwnerStartup(input.scope.binding, next);',
    'native-owner-startup',
  );
  const start = source.indexOf(
    'async function readCurrent(requestSignal, assertCurrent, read) {',
  );
  const end = source.indexOf('function assertVmForRead(', start);
  if (start < 0 || end < start)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED native-owner-read');
  const section = source.slice(start, end);
  const anchor = 'await assertCurrent(current);';
  const parts = section.split(anchor);
  if (parts.length !== 3)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED native-owner-proof');
  return (
    source.slice(0, start) +
    parts[0] +
    'await ' +
    use +
    '.withReadCaller("native-owner", "readCurrent", "before", () => assertCurrent(current));' +
    parts[1] +
    'await ' +
    use +
    '.withReadCaller("native-owner", "readCurrent", "after", () => assertCurrent(current));' +
    parts[2] +
    source.slice(end)
  );
}

function observeLeaseRetry(
  source,
  site,
  reason,
  { cause = 'undefined', count = 1 } = {},
) {
  if ([...source.matchAll(site)].length !== count)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED lease-retry ' + reason);
  return source.replace(site, (branch) =>
    branch.replace(
      /throw (new AccountAuthorityLeaseBusy\([^;\n]*\));/u,
      (_, error) =>
        'throw ' +
        use +
        '.firstWriteCause(' +
        error +
        ', ' +
        reason +
        ', ' +
        cause +
        ');',
    ),
  );
}

export function accountModelRetrySource(source, part = 'account-model') {
  const frozen = [
    /if \(error instanceof DEntryA2WriteFrozenError\)\s+throw new AccountAuthorityLeaseBusy\(\);/gu,
    '"a2-write-frozen"',
    { cause: 'error', count: part === 'account-model' ? 2 : 1 },
  ];
  const sites = {
    'account-model': [
      [
        /if \(error instanceof DEntryA2WriteFrozenError \|\|\s+error instanceof NativePromptReprepare\)\s+throw new AccountAuthorityLeaseBusy\(\);/gu,
        'error instanceof NativePromptReprepare ? "native-prompt-reprepare" : "a2-write-frozen"',
        { cause: 'error' },
      ],
      frozen,
    ],
    'account-model-history': [frozen],
    'account-model-subagent': [
      [
        /registerModelDispatchRetryBudget\(subagentGrantRetry\);\s+subagentGrantRetry\.assertCurrent\(\);\s+throw new AccountAuthorityLeaseBusy\(subagentGrantRetry\);/gu,
        '"subagent-plugin-read-busy"',
        { cause: 'error' },
      ],
    ],
    'account-model-first-write': [
      [
        /if \(raw === null\)\s+throw new AccountAuthorityLeaseBusy\(\);/gu,
        '"team-preference-not-ready"',
        { count: 2 },
      ],
    ],
  };
  if (!Object.hasOwn(sites, part))
    throw Error('BENCH_TRACE_ANCHOR_CHANGED ' + part);
  for (const [site, reason, options] of sites[part])
    source = observeLeaseRetry(source, site, reason, options);
  return source;
}

function scheduledRetrySource(source) {
  const moved =
    /if \(!isDeepStrictEqual\(heads, deliveryHeads\(current, messages\)\)\)\s+throw new AccountAuthorityLeaseBusy\(\);/gu;
  const stale =
    /if \(!prepared\.history\.size \|\|\s+!isDeepStrictEqual\(prepared\.heads, deliveryHeads\(current, messages\)\)\)\s+throw new AccountAuthorityLeaseBusy\(\);/gu;
  source = observeLeaseRetry(source, moved, '"schedule-delivery-head-changed"');
  return observeLeaseRetry(source, stale, '"schedule-preparation-stale"');
}

function nativeOwnerRetrySource(source) {
  return observeLeaseRetry(
    source,
    /if \(accepted === '"busy"'\)\s+throw new AccountAuthorityLeaseBusy\(\);/gu,
    '"guest-team-preference-lock-busy"',
  );
}

function hostLeaseRetrySource(source, vm) {
  const lease =
    vm === 'row'
      ? /Date\.parse\(row\.leaseExpiresAt\) > Date\.now\(\)\)\s+throw new AccountAuthorityLeaseBusy\(\);/gu
      : /Date\.parse\(vm\.leaseExpiresAt\) > Date\.now\(\)\)\s+throw new AccountAuthorityLeaseBusy\(\);/gu;
  source = observeLeaseRetry(source, lease, '"physical-lease-busy"');
  const stopping = 'throw busy ?? new AccountAuthorityLeaseBusy();';
  return replaceObservation(
    source,
    stopping,
    'throw busy ?? ' +
      use +
      '.firstWriteCause(new AccountAuthorityLeaseBusy(), "idle-stop-in-progress");',
    'lease-retry-idle-stop',
  );
}

export function guestTracePath(runId) {
  if (!/^[a-f0-9]{32}$/u.test(runId)) throw Error('BENCH_GUEST_RUN_ID');
  return '/tmp/allrice-b42-' + runId + '.jsonl';
}

function guestSkillFifoSource(source) {
  const start = source.indexOf('const viewer = agent ? nativeAgent(agent)');
  const end = source.indexOf('const read = (request, signal)', start);
  const run =
    /const run = async \(\w+, signal, next, \w+ = false, agent, loads = (?:\/\* @__PURE__ \*\/ )?new Map\(\)\) => \{/u.exec(
      source.slice(Math.max(0, start - 160), start),
    )?.[0];
  if (!run || start < 0 || end < 0)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED guest-skill-fifo');
  let body = source.slice(start, end);
  if (
    body.split('await Promise.all(previous);').length !== 2 ||
    body.split('await Promise.race(readers);').length !== 2
  )
    throw Error('BENCH_TRACE_ANCHOR_CHANGED guest-skill-fifo-wait');
  for (const [anchor, edit] of [
    [
      'const previous = viewer',
      'let benchQueued = bench42SkillPhase(benchStep, "skill-fifo-wait"); const previous = viewer',
    ],
    [
      'try {\n            return await current.run(claim, next);\n          } finally {',
      'benchQueued?.("end"); benchQueued = undefined; const benchHeld = bench42SkillPhase(benchStep, "skill-fifo-next"); try {\n            return await current.run(claim, next);\n          } finally { benchHeld?.("end");',
    ],
    [
      '} finally {\n      try {\n        if (readers.delete(joined)',
      '} finally {\n      benchQueued?.("end");\n      try {\n        if (readers.delete(joined)',
    ],
  ])
    body = replaceObservation(body, anchor, edit, 'guest-skill-fifo');
  source = source.slice(0, start) + body + source.slice(end);
  source = replaceObservation(
    source,
    run,
    run.replace(') => {', ', benchStep) => {'),
    'guest-skill-fifo-run',
  );
  source = replaceObservation(
    source,
    '({ agent: routedAgent, messages, turn, signal }, next) => {',
    '({ agent: routedAgent, messages, turn, step, signal }, next) => {',
    'guest-skill-fifo-step',
  );
  const callStart = source.indexOf(
    'return run(\n          claimed?.turn === turn ? claimed.scope : void 0,',
  );
  const callEnd = source.indexOf(
    '\n      },\n      { prepend: true }',
    callStart,
  );
  const preStep = source.slice(callStart, callEnd);
  const call = /false,\s*agent,\s*loads\s*\);/u.exec(preStep)?.[0];
  if (!call) throw Error('BENCH_TRACE_ANCHOR_CHANGED guest-skill-fifo-call');
  return (
    source.slice(0, callStart) +
    replaceObservation(
      preStep,
      call,
      'false, agent, loads, { sessionId: agent.session.id, turn, step });',
      'guest-skill-fifo-call',
    ) +
    source.slice(callEnd)
  );
}

export function guestFollowFrameSource(source, runId) {
  const path = guestTracePath(runId);
  const anchor =
    /return \{ value: \{ allriceFollowFrame: (id\d*) \}, claimed \};/u.exec(
      source,
    );
  if (!anchor)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED guest-publication-frame');
  const observed = replaceObservation(
    guestSkillFifoSource(source),
    anchor[0],
    'bench42FollowFrame(' +
      anchor[1] +
      ', publication.root, value);' +
      anchor[0],
    'guest-publication-frame',
  );
  return (
    `import { appendFile as benchFollowAppend } from 'node:fs';
import { createHash as benchFollowHash } from 'node:crypto';
let benchSkillSequence = 0;
function bench42SkillPhase(step, kind) {
  if (!step) return;
  const key = (value) => benchFollowHash('sha256').update(value).digest('hex').slice(0, 24);
  const sessionKey = key(step.sessionId);
  const phaseKey = key(kind + ':' + process.pid + ':' + ++benchSkillSequence);
  const mark = (phase) => benchFollowAppend('${path}', JSON.stringify({
    stage: 'guest.phase', kind, phase, phaseKey, sessionKey, turn: step.turn,
    step: step.step, atGuestMonoMs: Number(process.hrtime.bigint()) / 1e6,
  }) + '\\n', { mode: 0o600 }, () => {});
  mark('start');
  return mark;
}
function bench42FollowFrame(id, root, value) {
  const hash = (value) => benchFollowHash('sha256').update(value).digest('hex').slice(0, 24);
  const snapshot = value?.type === 'snapshot';
  const terminalCursors = snapshot && Array.isArray(value.records)
    ? value.records.flatMap((record) => {
        const event = record?.event;
        return event?.type === 'turn/end' && Number.isSafeInteger(event.seq) ? [event.seq] : [];
      })
    : [];
  benchFollowAppend('${path}', JSON.stringify({
    stage: 'guest.follow_frame', frameKey: hash(id), sessionKey: hash(root),
    cursor: value?.event?.seq, turn: value?.event?.data?.turn,
    terminal: value?.event?.type === 'turn/end' || terminalCursors.length > 0,
    ...(snapshot && { snapshot }),
    ...(terminalCursors.length && { terminalCursors }),
    atGuestMonoMs: Number(process.hrtime.bigint()) / 1e6,
  }) + '\\n', { mode: 0o600 }, () => {});
}
` + observed
  );
}

function followClaimSource(source) {
  const anchor = 'const claimPinned = async (signal) => {';
  return replaceObservation(
    source,
    anchor,
    anchor +
      use +
      '.trackFollowClaim(signal, pinned.allriceFollowFrame, streamId);',
    'follow-claim',
  );
}

function workerPublicationSource(source) {
  const start = source.indexOf(
    'async function claimFrame(delivery, claim, streamId) {',
  );
  const end = source.indexOf(
    'async function sendPinned(sources, caller, claim, streamId, mode) {',
    start,
  );
  if (start < 0 || end < start)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED worker-publication');
  let section = source.slice(start, end);
  const publish = 'await publishAccount(proof, token, pinned, enqueue).catch(';
  const eligible =
    'const relayToWeb = trustedWebPublication && rootFollowPublication;';
  section = replaceObservation(
    section,
    eligible,
    eligible +
      'if (rootFollowPublication) ' +
      use +
      '.publicationFrame("root-follow-eligible", pin?.id);',
    'worker-publication-root-follow',
  );
  for (const [anchor, insertion, after, phase] of [
    [
      'const id = randomUUID();',
      '.publicationFrame("offer", id);',
      true,
      'offer',
    ],
    [
      'return { id, ...held };',
      '.publicationFrame("claimed", id, checking);',
      false,
      'claim',
    ],
    [publish, '.publicationFrame("pg-start", pin?.id);', false, 'pg-start'],
    [
      `sent = send(wrapped.slice(0, -1) + ',"pin":' + receipt + '}');`,
      '.publicationFrame(relayToWeb ? "relay-handoff" : "pg-handoff", pin.id);',
      true,
      'handoff',
    ],
    ['await sent;', '.publicationFrame("joined", pin?.id);', true, 'joined'],
  ]) {
    section = replaceObservation(
      section,
      anchor,
      after ? anchor + use + insertion : use + insertion + anchor,
      'worker-publication-' + phase,
    );
  }
  section = replaceObservation(
    section,
    'await sent;',
    'if (!relayToWeb) ' +
      use +
      '.publicationFrame("pg-end", pin?.id);await sent;',
    'worker-publication-pg-end',
  );
  const socket = /void sent\.catch\(\(\) => \{\s*\}\);/u.exec(section)?.[0];
  if (!socket)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED worker-publication-socket');
  section = replaceObservation(
    section,
    socket,
    'void sent.then(() => ' +
      use +
      '.publicationFrame("socket-complete", pin?.id), () => {});',
    'worker-publication-socket',
  );
  return source.slice(0, start) + section + source.slice(end);
}

export function guestSource(source, runId) {
  const path = guestTracePath(runId);
  const request = 'const response = await fetch(this.endpoint, {';
  const frame = 'yield chunk;';
  const result = replaceObservation(
    replaceObservation(
      source,
      request,
      'const observe = bench42Guest(reference, managedSelection);\nobserve("guest.stream_fetch");\n' +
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
${streamIdentity.toString()}
function bench42Guest(reference, managedSelection) {
  const identity = streamIdentity(reference, managedSelection);
  if (typeof identity !== 'string' || !identity) return () => {};
  const referenceKey = bench42Hash('sha256').update(identity).digest('hex').slice(0, 24);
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
      bench42Append('${path}',
        JSON.stringify({ stage, kind, referenceKey, atGuestMonoMs }) + '\\n', { mode: 0o600 });
    } catch { /* The host report requires the observed stages. */ }
  };
}
` + result
  );
}

export function guestInputOriginSource(source) {
  const instrumented = replaceObservation(
    source,
    '    toolTurn,\n    automationInput(id) {',
    `    toolTurn,
    bench42Turn(id) {
      const agent = liveAgent(id);
      const state = agent && turns.get(original(agent.session));
      if (state?.firstInput !== 'prompt' || state.brandMediaBlocked ||
          state.directClaims.size !== 1) return;
      const [prompt] = state.directClaims.values();
      return {
        requestKey: bench42ReferenceKey(prompt.requestId),
        turnKey: bench42ReferenceKey(JSON.stringify([id, prompt.scopeId, prompt.turn, prompt.messageId])),
        sessionKey: bench42ReferenceKey(id),
      };
    },
    automationInput(id) {`,
    'guest-turn-claim',
  );
  return (
    `import { createHash as bench42TurnHash } from 'node:crypto';
function bench42ReferenceKey(value) {
  return bench42TurnHash('sha256').update(value).digest('hex').slice(0, 24);
}
` + instrumented
  );
}

export function guestReferenceSource(source, runId) {
  const path = guestTracePath(runId);
  source = replaceObservation(
    source,
    "      'llm',\n      'connection',",
    "      'llm',\n      'systemPrompt',\n      'connection',",
    'guest-phase-system-prompt-provider',
  );
  source = replaceObservation(
    source,
    '          delegations.toolTurn,',
    '          delegations.toolTurn,\n          delegations.bench42Turn,',
    'guest-turn-claim-bridge',
  );
  source = replaceObservation(
    source,
    'const removeAntProof = ctx',
    'const benchPhases = installGuestPhases(scope, original, delegations.bench42Turn, bench42ReferenceKey, bench42GuestMark);\nconst removeAntProof = ctx',
    'guest-phase-install',
  );
  for (const [pattern, kind] of [
    [
      /await observePromptOrigins\(\s*scope,\s*found\.session,\s*value\.cursor,\s*value\.turn,\s*value\.purpose,\s*delegations,\s*globalThis\.AbortSignal\.any/u,
      'model-proof-history',
    ],
    [
      /await observePromptOrigins\(\s*scope,\s*found\.session,\s*value\.cursor,\s*value\.turn,\s*value\.purpose,\s*delegations,\s*active,/u,
      'vocational-receipt-history',
    ],
    [
      /await observePromptOrigins\(\s*scope,\s*session,\s*cursor,\s*turn,\s*request\.purpose \?\? 'assistant',/u,
      'vocational-history',
    ],
    [
      /const origin = await observePromptOrigins\(\s*scope,\s*session,\s*session\.seq - 1,\s*turn,\s*'compaction',/u,
      'team-history',
    ],
  ]) {
    const anchor = pattern.exec(source)?.[0];
    if (!anchor) throw Error('BENCH_TRACE_ANCHOR_CHANGED guest-' + kind);
    source = replaceObservation(
      source,
      anchor,
      anchor.replace(
        'observePromptOrigins(',
        'benchPhases.history("' + kind + '", observePromptOrigins, ',
      ),
      'guest-' + kind,
    );
  }
  const entry =
    /async function resolveCallReference\(\s*selection,\s*active,\s*purpose,\s*invocation,?\s*(?:reasoningEffort,?\s*)?\) \{/u.exec(
      source,
    )?.[0];
  if (!entry) throw Error('BENCH_TRACE_ANCHOR_CHANGED guest-reference-owner');
  const start = source.indexOf(entry);
  const end = source.indexOf('const groups = new Map(', start);
  if (
    start < 0 ||
    end < start ||
    source.indexOf(entry, start + entry.length) !== -1
  )
    throw Error('BENCH_TRACE_ANCHOR_CHANGED guest-reference-owner');
  let body = replaceObservation(
    source.slice(start, end),
    'const response = await globalThis.fetch(endpoint, {',
    'const response = await bench42ReferenceFetch(owned.recipient, delegations.bench42Turn(selection.sessionId), { purpose: purpose ?? "assistant", offer: !!offer, invocation: !!invocation, teamGrant: !!selection.teamGrantEpoch, teamHistory: !!selection.teamHistorySubjects, teamReturns: !!selection.teamHistoryReturns, subagentGrant: !!selection.subagentGrantEpoch, brandMediaGrant: !!selection.brandMediaGrant }, endpoint, {',
    'guest-reference-fetch',
  );
  body = replaceObservation(
    body,
    "managedSelection: request.toString('base64url'),",
    'managedSelection: bench42ManagedAdoption(request, locator, opening.step),',
    'guest-managed-adoption',
  );
  return (
    `import { appendFile as bench42ReferenceAppend } from 'node:fs';
import { createHash as bench42ReferenceHash } from 'node:crypto';
${installGuestPhases.toString()}
function bench42GuestMark(mark) {
  bench42ReferenceAppend('${path}', JSON.stringify(mark) + '\\n', { mode: 0o600 }, () => {});
}
function bench42ReferenceKey(value) {
  return bench42ReferenceHash('sha256').update(value).digest('hex').slice(0, 24);
}
function bench42ManagedAdoption(bytes, locator, step) {
  const selection = bytes.toString('base64url');
  const { sessionId, scopeId, turn, messageId, requestId, sequence } = locator;
  bench42ReferenceAppend('${path}', JSON.stringify({
    stage: 'guest.managed_adoption', step, sequence, turn,
    referenceKey: bench42ReferenceKey('managed:' + selection),
    requestKey: bench42ReferenceKey(requestId),
    scopeKey: bench42ReferenceKey(scopeId), sessionKey: bench42ReferenceKey(sessionId),
    turnKey: bench42ReferenceKey(JSON.stringify([sessionId, scopeId, turn, messageId])),
    atGuestMonoMs: Number(process.hrtime.bigint()) / 1e6,
  }) + '\\n', { mode: 0o600 }, () => {});
  return selection;
}
async function bench42ReferenceFetch(recipient, turn, route, endpoint, options) {
  const referenceRequestKey = bench42ReferenceKey(recipient);
  const note = (stage) => {
    const atGuestMonoMs = Number(process.hrtime.bigint()) / 1e6;
    bench42ReferenceAppend('${path}',
      JSON.stringify({ stage, atGuestMonoMs, referenceRequestKey, ...turn, route }) + '\\n',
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

export function guestTurnControlSource(source, runId) {
  const path = guestTracePath(runId);
  for (const [anchor, replacement, label] of [
    ['let readToolTurn;', 'let readToolTurn, benchReadTurn;', 'scope'],
    [
      'setAntProof(read, busy, _children, _drain, brandMediaOrigin, toolTurn) {',
      'setAntProof(read, busy, _children, _drain, brandMediaOrigin, toolTurn, benchTurn) {',
      'binding',
    ],
    [
      'readToolTurn = toolTurn;',
      'readToolTurn = toolTurn; benchReadTurn = benchTurn;',
      'set',
    ],
    [
      'readToolTurn = undefined;',
      'readToolTurn = undefined; benchReadTurn = undefined;',
      'clear',
    ],
    [
      'readPrep: (id, signal, model, picker) => turnReader.readPrep(id, signal, false, model, picker),',
      'readPrep: (id, signal, ...options) => bench42TurnRead("read-turn-prep", id, benchReadTurn?.(id), () => turnReader.readPrep(id, signal, false, ...options)),',
      'prep',
    ],
    [
      'readDispatch: turnReader.readDispatch,',
      'readDispatch: (id, ...options) => bench42TurnRead("read-turn-dispatch", id, benchReadTurn?.(id), () => turnReader.readDispatch(id, ...options)),',
      'dispatch',
    ],
  ])
    source = replaceObservation(
      source,
      anchor,
      replacement,
      'guest-turn-' + label,
    );
  const first = source.indexOf("'sync-model-v5':");
  const last = source.indexOf('ctx.connection.fetch.register', first);
  if (first < 0 || last <= first)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED guest-model-sync-handler');
  let sync = source.slice(first, last);
  const reply =
    /signal\.throwIfAborted\(\);\s*return \{ \.\.\.operation, outcome \};/u.exec(
      sync,
    )?.[0];
  if (!reply) throw Error('BENCH_TRACE_ANCHOR_CHANGED guest-model-sync-reply');
  for (const [anchor, replacement, label] of [
    [
      'const deadline = z.number().finite().positive().parse(args.deadline);',
      'const deadline = z.number().finite().positive().parse(args.deadline); const observeSync = bench42GuestModelSync(args.id, operation, deadline); observeSync("entered"); try {',
      'model-sync-entered',
    ],
    [
      'const result = await ctx.sessionController.selectModel({',
      'observeSync("select.start"); const result = await ctx.sessionController.selectModel({',
      'model-sync-select-start',
    ],
    [
      'if (!isDeepStrictEqual(result.selected, selected) ||',
      'observeSync("select.end"); if (!isDeepStrictEqual(result.selected, selected) ||',
      'model-sync-select-end',
    ],
    [
      '!(await ctx.sessions.flush(live))',
      '!(await bench42GuestSyncFlush(observeSync, () => ctx.sessions.flush(live)))',
      'model-sync-flush',
    ],
    [
      reply,
      'observeSync.finish(outcome); ' +
        reply +
        ' } catch (error) { observeSync.finish("error"); throw error; }',
      'model-sync-outcome',
    ],
  ])
    sync = replaceObservation(sync, anchor, replacement, 'guest-' + label);
  source = source.slice(0, first) + sync + source.slice(last);
  return (
    `import { appendFile as bench42TurnAppend, appendFileSync as bench42ModelAppend } from 'node:fs';
import { createHash as bench42TurnHash, randomBytes as bench42TurnRandom } from 'node:crypto';
function bench42GuestModelSync(id, operation, deadline) {
  const hash = (value) => typeof value === 'string' ? bench42TurnHash('sha256').update(value).digest('hex').slice(0, 24) : undefined;
  const keys = { sessionKey: hash(id), requestKey: hash(operation.requestId), scopeKey: hash(operation.scopeId) };
  const marks = [];
  let sealed = false;
  const observe = (phase, fields) => {
    marks.push({
      stage: 'guest.model_sync', phase, ...keys, ...fields,
      remainingMs: deadline - performance.now(),
      atGuestMonoMs: Number(process.hrtime.bigint()) / 1e6,
    });
  };
  observe.finish = (outcome) => {
    if (sealed) return;
    sealed = true;
    observe(outcome);
    observe('sealed', { count: marks.length });
    try {
      bench42ModelAppend('${path}', marks.map((mark) => JSON.stringify(mark)).join('\\n') + '\\n', { mode: 0o600 });
    } catch {}
  };
  return observe;
}
async function bench42GuestSyncFlush(observe, flush) {
  observe('flush.start');
  try {
    const done = await flush();
    observe(done ? 'flush.end' : 'flush.error');
    return done;
  } catch (error) {
    observe('flush.error');
    throw error;
  }
}
async function bench42TurnRead(command, id, turn, read) {
  const readKey = bench42TurnRandom(12).toString('hex');
  const sessionKey = bench42TurnHash('sha256').update(id).digest('hex').slice(0, 24);
  const note = (phase) => {
    const atGuestMonoMs = Number(process.hrtime.bigint()) / 1e6;
    bench42TurnAppend('${path}',
      JSON.stringify({ stage: 'guest.turn_read', command, phase, readKey, sessionKey, ...turn, atGuestMonoMs }) + '\\n',
      { mode: 0o600 }, () => {});
  };
  note('start');
  try {
    const result = await read();
    note('end');
    return result;
  } catch (error) {
    note('error');
    throw error;
  }
}
` + source
  );
}

export function guestTurnStateSource(source, runId) {
  const path = guestTracePath(runId);
  const dispatch =
    /if \(prepared\s*&&\s*'authority' in prepared\.candidate\s*&&\s*!pushed\s*&&\s*input\.eligible\(agent\)\)/u.exec(
      source,
    )?.[0];
  if (!dispatch)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED guest-turn-state-dispatch');
  for (const [anchor, mark, label] of [
    [
      'const matching = pending && matchesOccurrence(pending, message);',
      'bench42TurnState("claim", agent.session.id, pending, { turn, matched: !!matching, priorTurn: prior?.turn });',
      'claim',
    ],
    [
      'const [message] = inputs;',
      'bench42TurnState("enter", agent.session.id, prep?.candidate, { turn, callerMatches: prep?.caller === caller, inputCount: inputs.length, sourceKinds: messages.map(({ source }) => source.kind).filter((kind) => /^[a-z-]{1,32}$/u.test(kind)), messageMatches: !!(message && prep && message.id === prep.messageId), claimTurn: claim?.turn });',
      'enter',
    ],
    [
      dispatch,
      'bench42TurnState("dispatch", agent.session.id, prepared?.candidate, { turn: position?.turn, step: position?.step, callerMatches: prepared?.caller === signal, entered: !!prepared?.entered, pushed: !!pushed, wantsModel });',
      'dispatch',
    ],
  ])
    source = replaceObservation(
      source,
      anchor,
      label === 'dispatch' ? mark + anchor : anchor + mark,
      'guest-turn-state-' + label,
    );
  const invocation =
    /if \(!prepared\s*\|\|\s*!\('authority' in prepared\.candidate\)\s*\|\|\s*!input\.eligible\(agent\)\)\s*return;/u.exec(
      source,
    )?.[0];
  if (!invocation)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED guest-turn-state-invocation');
  source = replaceObservation(
    source,
    invocation,
    invocation.replace(
      'return;',
      '{ bench42TurnState("invocation-unavailable", agent.session.id, prepared?.candidate, { turn: position?.turn, step: position?.step }); return; }',
    ),
    'guest-turn-state-invocation',
  );
  return (
    `import { appendFile as benchTurnStateAppend } from 'node:fs';
import { createHash as benchTurnStateHash } from 'node:crypto';
function bench42TurnState(phase, id, candidate, facts) {
  const hash = (value) => benchTurnStateHash('sha256').update(value).digest('hex').slice(0, 24);
  benchTurnStateAppend('${path}', JSON.stringify({
    stage: 'guest.turn_state', phase, sessionKey: hash(id),
    requestKey: candidate && hash(candidate.locator.requestId),
    scopeKey: candidate && hash(candidate.locator.scopeId),
    version: candidate ? ('authority' in candidate ? 2 : 1) : undefined,
    modelRoute: !!candidate?.preparation.modelRoute,
    atGuestMonoMs: Number(process.hrtime.bigint()) / 1e6,
    ...facts,
  }) + '\\n', { mode: 0o600 }, () => {});
}
` + source
  );
}

export function guestScheduleMutationSource(source, runId) {
  const path = guestTracePath(runId);
  const head = 'async function runAccountScheduleMutation(input) {';
  const tail = 'export function installAccountScheduleToolAuthority(';
  const start = source.indexOf(head);
  const end = source.indexOf(tail, start);
  if (start < 0 || end < start)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED guest-schedule-mutation');
  let section = source.slice(start, end);
  let entry = source.slice(end);
  entry = replaceObservation(
    entry,
    'const callCursor = turn?.calls.get(exec.callId);',
    `const callCursor = turn?.calls.get(exec.callId);
    if (name === 'schedule_create')
      bench42ScheduleNote('tool.entry', agent.id, String(exec.callId), {
        hasTurn: !!turn, hasSource: !!source, hasCursor: callCursor != null,
        sameAgent: exec.agent === agent, hasParent: exec.parent !== undefined,
      });`,
    'guest-schedule-tool-entry',
  );
  const occurrenceGuard =
    /if \(turns\.get\(agent\.session\) !== turn[\s\S]*?ctx\.tools\.get\(name, agent\) !== definition\)\s+throw Error\(unavailable\);/u.exec(
      entry,
    )?.[0];
  if (!occurrenceGuard)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED guest-schedule-tool-occurrence');
  entry = replaceObservation(
    entry,
    occurrenceGuard,
    `const rejection =
      turns.get(agent.session) !== turn ? 'turn-replaced' :
      turn.mixed ? 'mixed-input' :
      turn.calls.get(exec.callId) !== callCursor ? 'call-cursor' :
      readToolTurn?.(agent.id) !== source.kind ? 'turn-kind' :
      ctx.agents.get(agent.id) !== agent ? 'agent-replaced' :
      agent.status !== 'running' ? 'agent-not-running' :
      admitted().get(name) !== native ? 'tool-not-admitted' :
      ctx.tools.get(name, agent) !== definition ? 'tool-replaced' : null;
    if (rejection) {
      if (name === 'schedule_create')
        bench42ScheduleNote('occurrence.rejected', agent.id, String(exec.callId), { rejection });
      throw Error(unavailable);
    }`,
    'guest-schedule-tool-occurrence',
  );
  for (const [anchor, replacement, name] of [
    [
      'const operationId = randomUUID();',
      `const operationId = randomUUID();
      const note = (phase, fields = {}) => {
        if (input.name !== 'schedule_create') return;
        bench42ScheduleNote(phase, nativeSessionId, operationId, fields);
      };
      let attempted = 'occurrence';
      note('occurrence.start');`,
      'operation',
    ],
    [
      'input.assertOccurrence();\n    signal.throwIfAborted();',
      `try {
        input.assertOccurrence();
        signal.throwIfAborted();
      } catch (error) {
        note('occurrence.error', { aborted: signal.aborted });
        throw error;
      }`,
      'occurrence',
    ],
    [
      'const deadline = await writes.registerSchedule(',
      'attempted = "register"; note("register.start"); const deadline = await writes.registerSchedule(',
      'register',
    ],
    [
      'const guarded = AbortSignal.any([signal]);',
      'note("register.end", { remainingMs: deadline - performance.now() }); const guarded = AbortSignal.any([signal]);',
      'registered',
    ],
    [
      'const assertStart = () => {',
      'const assertStart = () => { attempted = "guard-occurrence";',
      'guard',
    ],
    [
      'throw Error(unavailable);',
      '  { attempted = "guard-deadline"; note("guard.deadline", { remainingMs: deadline - performance.now() }); throw Error(unavailable); }',
      'deadline',
    ],
    [
      'assertStart();\n                reachedWrite = true;',
      'note("persist.check", { remainingMs: deadline - performance.now() }); assertStart();\n                reachedWrite = true;',
      'persist',
    ],
    [
      'value = await input.execute(guarded);',
      'attempted = "native-execute"; note("native-execute.start"); value = await input.execute(guarded); note("native-execute.end", { reachedWrite, committed: !!committedScheduleId(value, input.name, input.expectedScheduleId), nativeRejection: value && typeof value === "object" && nativeScheduleRejections.has(value.code) ? value.code : undefined });',
      'execute',
    ],
    [
      'await writes.finish(nativeSessionId, operationId).catch(() => {',
      'let confirmed = true; note("receipt.join.start"); await writes.finish(nativeSessionId, operationId).catch(() => {',
      'receipt',
    ],
    [
      "console.warn('[d-entry-a2] schedule write receipt delivery unconfirmed');",
      'confirmed = false; note("receipt.join.unconfirmed"); console.warn(\'[d-entry-a2] schedule write receipt delivery unconfirmed\');',
      'receipt-error',
    ],
    [
      '}\n    else if (!reachedWrite) {',
      'if (confirmed) note("receipt.join.end"); }\n    else if (!reachedWrite) {',
      'receipt-end',
    ],
    [
      'if (!reachedWrite)\n            await discard();',
      'note("error", { attempted, reachedWrite, aborted: signal.aborted, errorName: error instanceof Error ? error.name : undefined }); if (!reachedWrite)\n            await discard();',
      'error',
    ],
  ]) {
    if (name === 'error' || name === 'occurrence' || name === 'persist') {
      const normalized =
        name === 'error'
          ? /if \(!reachedWrite\)\s+await discard\(\);/u.exec(section)?.[0]
          : name === 'persist'
            ? /assertStart\(\);\s+reachedWrite = true;/u.exec(section)?.[0]
            : /input\.assertOccurrence\(\);\s+signal\.throwIfAborted\(\);/u.exec(
                section,
              )?.[0];
      if (!normalized)
        throw Error('BENCH_TRACE_ANCHOR_CHANGED guest-schedule-' + name);
      section = replaceObservation(
        section,
        normalized,
        replacement,
        'guest-schedule-' + name,
      );
    } else
      section = replaceObservation(
        section,
        anchor,
        replacement,
        'guest-schedule-' + name,
      );
  }
  return (
    `import { appendFile as bench42ScheduleAppend } from 'node:fs';
import { createHash as bench42ScheduleHash } from 'node:crypto';
const bench42ScheduleKey = (value) => bench42ScheduleHash('sha256').update(value).digest('hex').slice(0, 24);
function bench42ScheduleNote(phase, session, operation, fields) {
  bench42ScheduleAppend('${path}', JSON.stringify({
    stage: 'guest.schedule_write', phase,
    sessionKey: bench42ScheduleKey(session), operationKey: bench42ScheduleKey(operation),
    atGuestMonoMs: Number(process.hrtime.bigint()) / 1e6, ...fields,
  }) + '\\n', { mode: 0o600 }, () => {});
}
` +
    source.slice(0, start) +
    section +
    entry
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

export function shortReadSource(source, probe = 'heavy') {
  const ownedRead = 'run(active, operation, config, phase)';
  const ownedAssignment = `const owned = ${ownedRead};`;
  // Scope the work the pool owns, including startup that outlives a borrower.
  const read = source.includes(ownedAssignment)
    ? ownedAssignment
    : /withShortReadDeadline\(\[signal, stopped.signal\], \(active\) => run\(active, (?:read, config, request|operation, config)\)\)/u.exec(
        source,
      )?.[0];
  if (!read) throw Error('BENCH_TRACE_ANCHOR_CHANGED short-read-read-scope');
  const transaction =
    /connection\.sql\.begin\(mode, (async )?\(tx\) => \{/u.exec(source);
  if (probe === 'heavy' && !transaction)
    throw Error('BENCH_TRACE_ANCHOR_CHANGED short-read-transaction-scope');
  for (const [anchor, replacement, label] of [
    [
      read,
      read === ownedAssignment
        ? `const owned = ${use}.withinShortRead(() => ${ownedRead});`
        : `${use}.withinShortRead(() => ${read})`,
      'read-scope',
    ],
    ...(probe === 'heavy'
      ? [
          [
            transaction[0],
            use +
              '.shortReadBegin(connection.sql, mode, ' +
              (transaction[1] ?? '') +
              '(tx) => {',
            'transaction-scope',
          ],
        ]
      : []),
  ])
    source = replaceObservation(
      source,
      anchor,
      replacement,
      'short-read-' + label,
    );
  if (probe === 'heavy') {
    const dedicated =
      /return postgres\(\{[\s\S]+?serializers: \{ \.\.\.options.serializers \},\s*\}\);/u.exec(
        source,
      )?.[0];
    if (!dedicated)
      throw Error('BENCH_TRACE_ANCHOR_CHANGED postgres-dedicated');
    source = replaceObservation(
      source,
      dedicated,
      'return ' + use + '.pgDedicated(' + dedicated.slice(7, -1) + ');',
      'postgres-dedicated',
    );
  }
  const acquire = 'async function acquire(signal) {';
  const immediate =
    /if \(slot\)\s*(?:\{\s*stopIdleTimer\(slot\);\s*return slot;\s*\}|return slot;)/u.exec(
      source,
    )?.[0];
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
        '.pgShortQueue(waiting.size, typeof purpose === "undefined" ? "short-read" : purpose);',
      'acquire',
    ],
    [
      immediate,
      'if (slot) { ' +
        (immediate.includes('stopIdleTimer') ? 'stopIdleTimer(slot); ' : '') +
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
    ...(probe === 'heavy'
      ? [
          [
            retire,
            'if (!slot.ending) ' +
              use +
              '.pgShortRetire(slot, graceful);\n' +
              retire,
            'retire',
          ],
          [
            opened,
            use + '.pgShortConnection(sql.options);\n' + opened,
            'connection',
          ],
        ]
      : []),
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
  source = source.slice(0, end) + '});\n' + source.slice(end);
  return replaceObservation(
    source,
    'return await stopIdle(row, checking);',
    'return await ' +
      use +
      '.logicalRun(' +
      use +
      '.logicalScope("idle-background", undefined, "account-idle-fence"), () => stopIdle(row, checking));',
    'supervisor-idle-fence',
  );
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

const firstWriteCodes = new Map([
  ['D_ENTRY_FOLLOW_AUTHORITY_PENDING', 'D_ENTRY_FOLLOW_AUTHORITY_PENDING'],
  ['D_ENTRY_FOLLOW_AUTHORITY_EXPIRED', 'D_ENTRY_FOLLOW_AUTHORITY_EXPIRED'],
  ['DATABASE_SHORT_READ_POOL_BUSY', 'DATABASE_SHORT_READ_POOL_BUSY'],
  ['Connection terminated unexpectedly', 'CONNECTION_TERMINATED'],
  ['timeout expired', 'TIMEOUT'],
  ['Query read timeout', 'QUERY_READ_TIMEOUT'],
]);

function firstWriteFailure(error) {
  const code = (value) =>
    identifier(value?.code) ??
    firstWriteCodes.get(value?.message) ??
    (value?.name === 'TimeoutError' ? 'TIMEOUT' : undefined);
  try {
    return {
      code: code(error),
      errorType: identifier(error?.name),
      causeCode: code(error?.cause),
    };
  } catch {
    // Opaque errors do not change the transport's original outcome.
    return {};
  }
}

export function firstWriteFailures() {
  const conversions = new WeakMap();
  return {
    firstWriteCause(error, innerReason, cause) {
      conversions.set(error, { innerReason, ...firstWriteFailure(cause) });
      return error;
    },
    describe(error) {
      const failure = firstWriteFailure(error);
      const inner = conversions.get(error);
      return inner
        ? {
            ...failure,
            innerReason: inner.innerReason,
            causeCode: inner.code ?? inner.causeCode ?? failure.causeCode,
          }
        : failure;
    },
  };
}

function knownReadOrigin(context) {
  if (context?.keys?.referenceAttemptKey && !context.managedStream)
    return { logicalOrigin: 'model-reference' };
  if (context?.keys?.referenceKey) return { logicalOrigin: 'model-stream' };
  if (
    context?.keys?.requestKey ||
    context?.observation?.a4WriteId !== undefined
  )
    return { logicalOrigin: 'a4-task' };
}

export function logicalReadScopes(clock = new AsyncLocalStorage()) {
  const store = new AsyncLocalStorage();
  let nextScopeId = 0;
  let nextOperationId = 0;
  const scope = (logicalOrigin, endpoint, logicalKind) => ({
    logicalOrigin,
    endpoint,
    logicalKind,
    logicalScopeId: ++nextScopeId,
  });
  const operation = (current, logicalKind) =>
    current && {
      ...current,
      logicalKind,
      logicalOperationId: ++nextOperationId,
    };
  return {
    logicalScope: scope,
    logicalCurrent: () => store.getStore(),
    logicalRun: (current, callback) => store.run(current, callback),
    withReadCaller(origin, logicalCaller, logicalPhase, callback) {
      const current = store.getStore() ?? knownReadOrigin(clock.getStore());
      return store.run(
        {
          ...(current ?? scope(origin, undefined, logicalPhase)),
          logicalCaller,
          logicalPhase,
        },
        callback,
      );
    },
    logicalPhase: (current, logicalKind, callback) =>
      store.run(operation(current, logicalKind), callback),
    logicalMux: (endpoint) =>
      scope(
        endpoint === '$events' || endpoint === 'session/follow'
          ? endpoint
          : 'account-mux',
        endpoint,
        'stream',
      ),
    logicalDocument: (requestId, callback) =>
      store.run(
        {
          ...(store.getStore() ??
            scope('current-document', undefined, 'proof')),
          logicalRequestKey: key(requestId),
        },
        callback,
      ),
    captureReadOwner(current) {
      const context = clock.getStore();
      return {
        context,
        scope: current ?? store.getStore() ?? knownReadOrigin(context),
      };
    },
    readOperation: (owner, logicalKind) => ({
      context: owner.context,
      scope: operation(owner.scope, logicalKind),
    }),
    readUnderOwner({ context, scope }, logicalKind, callback) {
      return clock.run(context, () =>
        store.run(
          logicalKind === undefined ? scope : operation(scope, logicalKind),
          callback,
        ),
      );
    },
  };
}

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

function shortReadCallerStack(checkout) {
  return sourceStack(checkout).filter(
    (frame) =>
      !frame.includes('/postgres-short-read.') &&
      !frame.includes('/linked-abort-signal.') &&
      !/^packages\/database\/(?:src|dist)\/core\/client\./u.test(frame),
  );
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

export function configureFixtureWebPublication(env) {
  const runId = /^qa-bench-maintenance-([a-f0-9]{32})@example\.invalid$/u.exec(
    env.ALLRICE_PLATFORM_ADMIN_EMAILS ?? '',
  )?.[1];
  const seed = env.ALLRICE_PORTAL_SESSION_SECRET;
  if (
    env.ALLRICE_D_ENTRY_WEB_PUBLICATION_SECRET !== undefined ||
    !runId ||
    !/^\/(?:private\/)?tmp\/ar42\.[a-zA-Z0-9]+\/allrice-wire\.json$/u.test(
      env.ALLRICE_BENCH_WIRE ?? '',
    ) ||
    !seed ||
    !/^[a-f0-9]{64}$/u.test(seed)
  )
    return;

  // The M1 fixture already creates a random portal key for this run and
  // starts both services with it. Derive a separate key for this protocol.
  env.ALLRICE_D_ENTRY_WEB_PUBLICATION_SECRET = createHmac('sha256', seed)
    .update('allrice-bench-42-speed/web-publication/v1:' + runId)
    .digest('hex');
}

export function installWorkerTrace({ checkout, runId, root, probe }) {
  if (!/^[a-f0-9]{32}$/u.test(runId) || !['heavy', 'light'].includes(probe))
    throw Error('BENCH_TRACE_CONFIGURATION');
  configureFixtureWebPublication(process.env);
  const writer = createTraceWriter({ root, runId, wire: true });
  const clock = new AsyncLocalStorage();
  const logical = logicalReadScopes(clock);
  const failures = firstWriteFailures();
  const requests = new WeakMap();
  const queries = new WeakMap();
  const queryOrigins = new WeakMap();
  const factories = new WeakMap();
  const localRoot = checkout.endsWith('/') ? checkout : checkout + '/';
  let physicalId = 0;
  let nextWriteId = 0;
  let nextReadId = 0;
  let nextReadTransaction = 0;
  let sampleOffset = 0;
  let nextWireId = 0;
  let nextAuthorizationId = 0;
  let nextShutdownId = 0;
  let nextShutdownStep = 0;
  let shutdownWrites = Promise.resolve();
  const shutdownFile = join(root, shutdownTraceFile);
  const record = (stage, data = {}, context = clock.getStore(), at = now()) => {
    writer.record({
      ...context?.keys,
      ...context?.observation,
      stage,
      ...data,
      atMonoMs: at,
      workerPid: process.pid,
    });
  };
  const shutdown = (checkId, step, phase, fields = {}) => {
    const line =
      JSON.stringify({
        runId,
        workerPid: process.pid,
        ...clock.getStore()?.shutdownAttempt,
        atMonoMs: now(),
        checkId,
        step,
        phase,
        ...fields,
      }) + '\n';
    // The measurement writer is already sealed. A separate low-volume
    // journal must not delay or determine whether the product can stop.
    shutdownWrites = shutdownWrites
      .then(() => appendFile(shutdownFile, line, { mode: 0o600 }))
      .catch(() => {});
  };
  const shutdownError = (error, signal) => ({
    code: identifier(error?.code ?? signal?.reason?.code),
    errorType: identifier(error?.name ?? signal?.reason?.name),
    aborted: signal?.aborted,
  });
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
  const followClaims = new WeakMap();
  const serviceAdmissions = new WeakMap();
  globalThis[symbol] = {
    ...logical,
    firstWriteCause: failures.firstWriteCause,
    hashIdentity: key,
    guestOwnerFile: (file) =>
      file.path.endsWith('/native-model-request.mjs')
        ? { ...file, contents: guestReferenceSource(file.contents, runId) }
        : file.path.endsWith('/native-input-origin.mjs')
          ? { ...file, contents: guestInputOriginSource(file.contents) }
          : file,
    guestFollowFrameSource: (source) => guestFollowFrameSource(source, runId),
    trackFollowClaim(signal, frame, stream) {
      followClaims.set(signal, {
        frameKey: key(frame),
        streamKey: key(stream),
      });
    },
    publicationFrame(phase, claim, signal) {
      if (!claim) return;
      record('worker.follow_frame', {
        phase,
        claimKey: key(claim),
        ...(signal && followClaims.get(signal)),
      });
    },
    rememberServiceAdmission(request, scope) {
      serviceAdmissions.set(request, logical.captureReadOwner(scope));
    },
    withServiceAdmission(request, service, callback) {
      const caller = serviceAdmissions.get(request);
      if (caller)
        return logical.readUnderOwner(caller, 'egress-admission', callback);
      const reference = requests.get(request);
      if (reference)
        return clock.run(reference, () =>
          logical.withReadCaller(
            'egress-service',
            'authorizeService',
            'egress-admission',
            callback,
          ),
        );
      const scope = logical.logicalScope(
        'egress-service',
        identifier(service),
        'egress-admission',
      );
      return logical.logicalRun(scope, callback);
    },
    guestAccountFile: (file) =>
      file.path.endsWith('/account-guest-control.js')
        ? { ...file, contents: guestTurnControlSource(file.contents, runId) }
        : file.path.endsWith('/account-capabilities/turn-context.js')
          ? { ...file, contents: guestTurnStateSource(file.contents, runId) }
          : file.path.endsWith('/account-capabilities/schedule-policy.js')
            ? {
                ...file,
                contents: guestScheduleMutationSource(file.contents, runId),
              }
            : file,
    guestSource: (file) =>
      file.path.endsWith('/model-gateway/dsh-provider.js')
        ? { ...file, contents: guestSource(file.contents, runId) }
        : file,
    turnPreparation(staged, locator, candidate) {
      record('worker.turn_preparation', {
        requestKey: key(locator.requestId),
        claimKey: key(locator.scopeId),
        sessionKey: key(locator.sessionId),
        ok: staged.staged && staged.scopeId === locator.scopeId,
        kind: 'authority' in candidate ? 'v2' : 'v1',
        modelRoute: Boolean(candidate.preparation.modelRoute),
      });
    },
    wire(event) {
      writer.record(
        {
          stage: 'worker.wire',
          kind: event.stage,
          requestKey: key(event.requestId),
          nativeCallKey: event.nativeCallKey,
          wire: event.wire,
          peerKey: event.peerKey,
          tlsReadyMonoMs: event.tlsReadyMonoMs,
          atMonoMs: event.atMonoMs,
          workerPid: process.pid,
        },
        { ...event, workerPid: process.pid },
      );
    },
    referenceEnter(request) {
      const entered = now();
      if (request.method !== 'POST') return;
      if (
        request.url === '/v1/stream' &&
        request.headers[managedSelectionHeader] !== undefined
      ) {
        const context = {
          keys: {
            referenceKey: streamReferenceKey(request),
            referenceAttemptKey: key(randomUUID()),
          },
          managedStream: true,
        };
        requests.set(request, context);
        record('worker.managed_arrived', {}, context, entered);
        return;
      }
      if (!referencePaths.has(request.url)) return;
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
    bind(native, requestId) {
      Object.assign(clock.getStore().keys, {
        nativeCallKey: key(native.callId),
        nativeAttemptKey: key(native.attemptId),
        requestKey: key(requestId),
      });
      record('worker.native_call_bound');
    },
    issue(reference) {
      clock.getStore().keys.referenceKey = key(reference);
      record('worker.reference_issued');
    },
    issueManaged(request, handle) {
      const context = requests.get(request);
      context.keys.handleKey = key(handle);
      record('worker.reference_issued', { modelProtocol: 'managed' }, context);
    },
    managedCheckpoint(request, phase, native, handle) {
      const context = requests.get(request);
      if (!context?.managedStream) return;
      record(
        'worker.managed_checkpoint',
        {
          phase,
          nativeCallKey: key(native.callId),
          nativeAttemptKey: key(native.attemptId),
          ...(handle && { handleKey: key(handle) }),
        },
        context,
      );
    },
    stream(request, binding, response, callback) {
      const admission = requests.get(request);
      const keys = {
        ...admission?.keys,
        sessionKey: key(binding?.native?.sessionId),
        nativeCallKey: key(binding?.native?.callId),
        nativeAttemptKey: key(binding?.native?.attemptId),
        referenceKey:
          admission?.keys.referenceKey ?? streamReferenceKey(request),
      };
      const context = {
        keys,
        managedStream: admission?.managedStream,
        frames: new Set(),
      };
      return clock.run(context, () => {
        record('worker.stream_fetch');
        response.once('finish', () =>
          record('worker.stream_end', { status: response.statusCode }, context),
        );
        return callback();
      });
    },
    async streamAdmission(request, signal, callback) {
      const managedStream =
        request.headers[managedSelectionHeader] !== undefined;
      const context = requests.get(request) ?? {
        keys: {
          referenceKey: streamReferenceKey(request),
          referenceAttemptKey: managedStream ? key(randomUUID()) : undefined,
        },
        managedStream,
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
      const referenceKey = streamReferenceKey(request);
      if (!referenceKey) return;
      if (!requests.has(request))
        requests.set(request, { keys: { referenceKey } });
      globalThis[symbol].fault(checkpoint, error, signal, request);
    },
    nativeCallKey: () => clock.getStore()?.keys?.nativeCallKey,
    event: record,
    newWireAttempt() {
      return { id: ++nextWireId, context: clock.getStore() };
    },
    wireAttempt() {
      return clock.getStore()?.wireAttempt;
    },
    withinWireAttempt(attempt, callback) {
      return clock.run({ ...attempt.context, wireAttempt: attempt }, callback);
    },
    bindProviderWire(wire) {
      const attempt = clock.getStore()?.wireAttempt;
      if (!attempt) return undefined;
      if (attempt.wire && attempt.wire !== wire) attempt.ambiguous = true;
      else attempt.wire = wire;
      return attempt.id;
    },
    firstWriteStart(attempt) {
      const startedMonoMs = now();
      const event = {
        wireAttemptId: attempt.id,
        wire: attempt.ambiguous ? undefined : attempt.wire,
        authorizationId: ++nextAuthorizationId,
        startedMonoMs,
      };
      record(
        'gateway.first_write_authorization',
        { ...event, phase: 'start' },
        attempt.context,
        startedMonoMs,
      );
      return { event, context: attempt.context, finished: false };
    },
    firstWriteRelease(authorization) {
      if (authorization)
        record(
          'gateway.first_write_authorization',
          { ...authorization.event, phase: 'release' },
          authorization.context,
        );
    },
    firstWriteGuard(
      authorization,
      error,
      failed = false,
      socketProofPending = false,
    ) {
      if (authorization)
        record(
          'gateway.first_write_authorization',
          {
            ...authorization.event,
            phase: failed ? 'guard-error' : 'guard',
            ...failures.describe(error),
            proofInvalidation: socketProofPending
              ? 'socket-delivery-proof-pending'
              : undefined,
          },
          authorization.context,
        );
    },
    firstWriteEnd(authorization, error, failed = false) {
      if (!authorization || authorization.finished) return;
      authorization.finished = true;
      record(
        'gateway.first_write_authorization',
        {
          ...authorization.event,
          phase: failed ? 'error' : 'end',
          ...failures.describe(error),
          proofInvalidation: authorization.proofInvalidation,
        },
        authorization.context,
      );
    },
    firstWriteRetry(authorization, error, retryReason) {
      if (authorization)
        record(
          'gateway.first_write_authorization',
          {
            ...authorization.event,
            phase: 'retry',
            retryReason,
            ...failures.describe(error),
          },
          authorization.context,
        );
    },
    observeWriteProof(authorization, callback) {
      return clock.run(
        { ...clock.getStore(), writeProof: authorization },
        callback,
      );
    },
    writeProofResult(ready, reason) {
      const authorization = clock.getStore()?.writeProof;
      if (!ready && authorization) authorization.proofInvalidation = reason();
      return ready;
    },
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
    withinTask(requestId, callback, logicalKind = 'send') {
      const parent = clock.getStore();
      return logical.logicalRun(
        logical.logicalScope('a4-task', undefined, logicalKind),
        () =>
          clock.run(
            {
              observation:
                parent?.observation?.a4WriteId === undefined
                  ? undefined
                  : { a4WriteId: parent.observation.a4WriteId },
              keys: { requestKey: key(requestId) },
            },
            callback,
          ),
      );
    },
    a4Enqueued(instanceId, kind = 'scan', requestId) {
      const enqueuedMonoMs = now();
      const context = {
        keys: { requestKey: key(requestId) },
        observation: { a4WriteId: ++nextWriteId },
      };
      const hostKey = key(instanceId);
      record('a4.write_enqueued', { hostKey, kind }, context, enqueuedMonoMs);
      return { context, enqueuedMonoMs, hostKey, kind };
    },
    a4Run(mark, lifetime, callback) {
      if (lifetime?.aborted)
        record('a4.write_cancelled', { hostKey: mark.hostKey }, mark.context);
      lifetime?.throwIfAborted();
      record(
        'a4.write_started',
        {
          enqueuedMonoMs: mark.enqueuedMonoMs,
          hostKey: mark.hostKey,
          kind: mark.kind,
        },
        mark.context,
      );
      return clock.run(mark.context, callback);
    },
    withoutA4Writer(callback) {
      const context = clock.getStore();
      return clock.run({ ...context, observation: undefined }, callback);
    },
    a4Task(requestId) {
      const context = clock.getStore();
      const requestKey = key(requestId);
      if (!requestKey || context?.observation?.a4WriteId === undefined) return;
      context.keys = { requestKey };
      record('a4.write_task');
    },
    a4InboxOffer(phase, attemptId, sessionId) {
      record('a4.inbox_offer', {
        phase,
        claimKey: key(attemptId)?.slice(0, 16),
        sessionKey: key(sessionId),
      });
    },
    a4ModelSync(phase, operation, sessionId, remainingMs, error, result) {
      record('worker.model_sync', {
        phase,
        requestKey: key(operation.requestId),
        claimKey: key(operation.scopeId),
        sessionKey: key(sessionId),
        remainingMs,
        ...result,
        ...failures.describe(error),
      });
    },
    withinShutdownAttempt(attemptId, initiator, callback) {
      return clock.run(
        {
          ...clock.getStore(),
          shutdownAttempt: {
            stopAttemptKey: key(attemptId),
            initiator: identifier(initiator),
          },
        },
        callback,
      );
    },
    shutdownCheck(signal, callback) {
      const parent = clock.getStore();
      if (!parent?.shutdownAttempt) return callback();
      const checkId = ++nextShutdownId;
      const context = { ...parent, shutdownCheckId: checkId };
      return clock.run(context, async () => {
        shutdown(checkId, 'shutdown-precheck', 'start');
        try {
          const result = await callback();
          shutdown(checkId, 'shutdown-precheck', 'end');
          return result;
        } catch (error) {
          shutdown(
            checkId,
            'shutdown-precheck',
            'error',
            shutdownError(error, signal),
          );
          throw error;
        }
      });
    },
    async shutdownStep(step, callback) {
      const checkId = clock.getStore()?.shutdownCheckId;
      if (checkId === undefined) return callback();
      const stepId = ++nextShutdownStep;
      shutdown(checkId, step, 'start', { stepId });
      try {
        const value = await callback();
        shutdown(checkId, step, 'end', { stepId });
        return value;
      } catch (error) {
        shutdown(checkId, step, 'error', { stepId, ...shutdownError(error) });
        throw error;
      }
    },
    shutdownMarker(step, nativeState) {
      const checkId = clock.getStore()?.shutdownCheckId;
      if (checkId !== undefined)
        shutdown(checkId, step, 'decision', {
          nativeState: identifier(nativeState),
        });
    },
    fault(checkpoint, error, signal, request, code, errorType) {
      const cause = error instanceof Error ? error.cause : undefined;
      record(
        'worker.failure',
        {
          checkpoint: identifier(checkpoint),
          code: identifier(code ?? error?.code ?? signal?.reason?.code),
          errorType: identifier(
            errorType ?? error?.name ?? signal?.reason?.name,
          ),
          causeCode: firstWriteFailure(cause).code,
          ...(cause instanceof AggregateError && {
            causes: cause.errors.slice(0, 4).map(firstWriteFailure),
          }),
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
    withinShortRead(callback) {
      const shortReadId = ++nextReadId;
      const offset = (shortReadId - 1) % shortReadSampleEvery;
      // Draw one position per block so a repeated invocation pattern does not
      // put the same call site at every sample.
      if (probe === 'heavy' && offset === 0)
        sampleOffset = Math.floor(Math.random() * shortReadSampleEvery);
      const parent = clock.getStore();
      const captureCaller =
        probe === 'heavy' &&
        (offset === sampleOffset ||
          (!logical.logicalCurrent() && !knownReadOrigin(parent)));
      const observation = {
        ...(parent?.observation?.a4WriteId === undefined
          ? {}
          : { a4WriteId: parent.observation.a4WriteId }),
        shortReadId,
      };
      return clock.run(
        {
          ...parent,
          observation,
          shortReadCaller: captureCaller
            ? shortReadCallerStack(localRoot)
            : undefined,
        },
        callback,
      );
    },
    shortReadBegin(sql, mode, callback) {
      const context = clock.getStore();
      return clock.run(
        {
          ...context,
          observation: {
            ...context?.observation,
            shortReadTransactionId: ++nextReadTransaction,
          },
        },
        () => sql.begin(mode, callback),
      );
    },
    pgShortQueue(depth, readerPool) {
      const context = clock.getStore() ?? null;
      const scope = logical.logicalCurrent();
      const attribution = scope ??
        knownReadOrigin(context) ?? { logicalOrigin: 'unknown' };
      const stack =
        probe === 'heavy' &&
        attribution.logicalOrigin === 'unknown' &&
        !context?.shortReadCaller?.length
          ? shortReadCallerStack(localRoot)
          : undefined;
      return {
        depth,
        readerPool,
        start: now(),
        context,
        attribution: {
          ...attribution,
          logicalCaller:
            attribution.logicalCaller ??
            stack?.[0] ??
            context?.shortReadCaller?.[0],
        },
        stack,
      };
    },
    modelEvidence(phase, joined, transaction, projection, pinned) {
      record('worker.model_evidence', {
        phase,
        joined,
        transaction,
        projection,
        pinned,
      });
    },
    modelEvidenceRoute(ordinary, source, subagent, managed) {
      record('worker.model_evidence', {
        phase: 'route',
        ordinary,
        source,
        subagent,
        managed,
      });
    },
    pgShortAcquire(lease, queued, outcome) {
      record(
        'pg.short_read_acquire',
        {
          startedMonoMs: lease.start,
          depth: lease.depth,
          readerPool: lease.readerPool,
          queued,
          outcome,
          callerStack: lease.context?.shortReadCaller?.length
            ? lease.context.shortReadCaller
            : lease.stack,
          ...lease.attribution,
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
    nativeOwnerStartup(binding, phase) {
      record('worker.native_owner_startup', {
        hostKey: key(binding.vmId),
        phase,
      });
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
  registerHooks(workerTraceHooks(checkout, probe));
  return writer;
}

export function workerTraceHooks(checkout, probe) {
  const worker = pathToFileURL(join(checkout, 'apps/worker/dist/')).href;
  const workerEntry = worker + 'index.js';
  const execution = worker + 'person-vm/native-model-turn/execution.js';
  const managedStream =
    worker + 'person-vm/native-model-turn/managed-stream.js';
  const host = worker + 'person-vm/production-host.js';
  const launch = worker + 'native-web/launch.js';
  const lifecycle = worker + 'native-web/account-host/lifecycle.js';
  const tasks = worker + 'native-web/account-host/tasks.js';
  const a4Runtime = worker + 'native-web/account-task-runtime.js';
  const a4Dispatch = worker + 'native-web/employee-task-queue.js';
  const accountMux = worker + 'native-web/production-account-carrier.js';
  const accountDirectory =
    worker + 'native-web/account-carrier/session-reads.js';
  const accountDocument = worker + 'd-entry/account-workbench-http.js';
  const documentOwner = worker + 'd-entry/account-workbench-owner.js';
  const nativeDocument = worker + 'native-web/account-host/document.js';
  const accountModel =
    worker + 'person-vm/model-authorization/account-model.js';
  const accountModelPolicies = new Map(
    [
      'account-model-history',
      'account-model-subagent',
      'account-model-first-write',
    ].map((part) => [
      worker + 'person-vm/model-authorization/' + part + '.js',
      part,
    ]),
  );
  const scheduledModel = worker + 'person-vm/production-scheduled-model.js';
  const nativeOwner = worker + 'native-web/owner.js';
  const accountRuntime = worker + 'native-web/account-runtime.js';
  const accountReaders =
    worker + 'person-vm/host-lifecycle/account-upgrade-read.js';
  const subscription =
    worker + 'person-vm/model-authorization/codex-subscription.js';
  const authority = worker + 'd-entry/follow-authority.js';
  const guestControl = worker + 'native-web/account-host/reverse-envelope.js';
  const supervisor = worker + 'native-web/account-host-supervisor.js';
  const native = worker + 'native-web/account-host/native.js';
  const shortReads = pathToFileURL(
    join(checkout, 'packages/person-vm/dist/postgres-short-read.js'),
  ).href;
  const personVm = new URL('./person-vm.js', shortReads).href;
  const notifications = pathToFileURL(
    join(checkout, 'packages/database/dist/core/notification-client.js'),
  ).href;
  const gateway = pathToFileURL(
    join(checkout, 'packages/model-gateway/dist/turn/execute.js'),
  ).href;
  const gatewayWire = new URL('./wire.js', gateway).href;
  const transport = new URL('../transport.js', gateway).href;
  const ownedTransport = new URL('../owned-transport.js', gateway).href;
  const egress = pathToFileURL(
    join(checkout, 'packages/egress-gateway/dist/gateway.js'),
  ).href;
  const modules = pathToFileURL(join(checkout, 'node_modules/.pnpm/')).href;
  return {
    load(url, context, next) {
      const result = next(url, context);
      const pg =
        probe === 'heavy' &&
        (url === notifications ||
          (url.startsWith(modules) &&
            /\/node_modules\/postgres\/src\/(index|connection)\.js$/u.test(
              url,
            )));
      if (
        ![
          execution,
          managedStream,
          workerEntry,
          host,
          egress,
          gateway,
          gatewayWire,
          launch,
          lifecycle,
          tasks,
          a4Runtime,
          a4Dispatch,
          accountMux,
          accountDirectory,
          accountDocument,
          documentOwner,
          nativeDocument,
          accountModel,
          ...accountModelPolicies.keys(),
          scheduledModel,
          nativeOwner,
          accountRuntime,
          accountReaders,
          subscription,
          native,
          authority,
          guestControl,
          shortReads,
          personVm,
          transport,
          ownedTransport,
          supervisor,
        ].includes(url) &&
        !pg
      )
        return result;
      let source = Buffer.from(result.source).toString('utf8');
      if (url === execution) source = executionSource(source);
      else if (url === managedStream) source = streamAdmissionSource(source);
      else if (url === workerEntry) source = shutdownEntrySource(source);
      else if (url === host)
        source = idleReadSource(hostShutdownSource(source));
      else if (url === personVm) source = vmShutdownSource(source);
      else if (url === transport) source = firstWriteSource(source);
      else if (url === ownedTransport) source = ownedSocketSource(source);
      else if (url === a4Runtime) source = a4WriterSource(source);
      else if (url === a4Dispatch) source = a4DispatcherSource(source);
      else if (url === lifecycle) {
        const anchor = 'const staged = turnPreparationStaged.parse(reply);';
        source = replaceObservation(
          source,
          anchor,
          anchor + use + '.turnPreparation(staged, locator, candidate);',
          'turn-preparation-ack',
        );
      } else if (url === accountMux)
        source = followClaimSource(accountMuxSource(source));
      else if (url === accountDirectory)
        source = accountDirectorySource(source);
      else if (url === accountDocument) {
        source = workerPublicationSource(accountDocumentSource(source));
        source = readCaller(
          source,
          'observeAccountRead(signal, identify)',
          'login-renewal',
          'renewDocument',
          'observe',
        );
        const current =
          /read\(check, \(\) => context\(token, org, document\.scope\.workspaceId, check, options\)\)/u.exec(
            source,
          )?.[0];
        if (!current) throw Error('BENCH_TRACE_ANCHOR_CHANGED login-current');
        source = readCaller(
          source,
          current,
          'login-renewal',
          'current',
          'authenticate',
        );
      } else if (url === documentOwner) source = documentOwnerSource(source);
      else if (url === nativeDocument) source = nativeDocumentSource(source);
      else if (url === accountModel) {
        source = accountModelRetrySource(source);
        const admitted = 'const admitted = new WeakSet();';
        source = replaceObservation(
          source,
          admitted,
          use +
            '.modelEvidenceRoute(ordinaryHuman, request.source.kind, Boolean(wanted.subagentGrantEpoch), Boolean(wanted.managed));\n' +
            admitted,
          'model-ordinary-evidence-route',
        );
      } else if (accountModelPolicies.has(url))
        source = accountModelRetrySource(source, accountModelPolicies.get(url));
      else if (url === scheduledModel) source = scheduledRetrySource(source);
      else if (url === nativeOwner)
        source = nativeOwnerReadSource(nativeOwnerRetrySource(source));
      else if (url === accountRuntime) {
        source = readCaller(
          accountWatchSource(hostLeaseRetrySource(source, 'row')),
          'assertPhysical(binding, signal, { freezeOwner })',
          'native-owner',
          'assertPhysical',
          'physical-scope',
        );
        source = readCaller(
          source,
          'readRunningControl(binding, signal)',
          'account-reader',
          'readRunningControl',
          'control',
        );
        source = readCaller(
          source,
          'snapshot(signal, read)',
          'account-reader',
          'readRunningControl',
          'snapshot',
        );
      } else if (url === accountReaders) {
        source = readCaller(
          source,
          'vm.read(personId, signal)',
          'account-reader',
          'readVm',
          'ordinary',
        );
        source = readCaller(
          source,
          'account.read(personId)',
          'account-reader',
          'readHost',
          'ordinary',
        );
      } else if (url === subscription) {
        const selection =
          /withDatabaseShortRead\(signal, \(tx\) => readSubscription\(tx, connectionId\), database \?\? getDatabase\(\)\)/u.exec(
            source,
          )?.[0];
        if (!selection)
          throw Error('BENCH_TRACE_ANCHOR_CHANGED subscription-read');
        source = readCaller(
          source,
          selection,
          'codex-subscription',
          'readSelectedSubscription',
          'selection',
        );
      } else if (url === authority) source = followAuthoritySource(source);
      else if (url === guestControl) source = guestControlHostSource(source);
      else if (url === supervisor) source = supervisorSource(source);
      else if (url === shortReads) source = shortReadSource(source, probe);
      else if (url === notifications) source = notificationsSource(source);
      else if (url === native) {
        source = hostLeaseRetrySource(source, 'vm');
        source = readCaller(
          source,
          'snapshot(readSignal ?? signal, check)',
          'account-reader',
          'readExact',
          'snapshot',
        );
        if (probe === 'heavy') {
          const proof = '(active) => assertExact(entry, active, true)';
          source = replaceObservation(
            source,
            proof,
            '(active) => ' +
              use +
              '.pgAccountProof(() => assertExact(entry, active, true))',
            'account-host-default-proof',
          );
        }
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
        for (const [marker, phase, extra] of [
          [
            'modelSyncJoined = false;',
            'start',
            'hostDeadline - performance.now()',
          ],
          ['modelSyncSent = true;', 'sent', 'hostDeadline - performance.now()'],
          [
            'modelSyncJoined = result.joined;',
            'settled',
            'undefined, result.ok ? undefined : result.error, { ok: result.ok, joined: result.joined, outcome: result.outcome, recovered: result.recovered }',
          ],
        ]) {
          source = replaceObservation(
            source,
            marker,
            marker +
              use +
              `.a4ModelSync("${phase}", operation, binding.nativeSessionId, ${extra});`,
            'a4-model-sync-' + phase,
          );
        }
        const retire = 'const exit = await job.cancelAndWait(';
        source = replaceObservation(
          source,
          retire,
          use +
            '.a4ModelSync("retire", operation, binding.nativeSessionId);\n' +
            retire,
          'a4-model-sync-retire',
        );
        const invoke =
          /const finishSend = startInboxStage\('wire-send'\);\s+offered = true;/u.exec(
            source,
          )?.[0];
        if (!invoke)
          throw Error('BENCH_TRACE_ANCHOR_CHANGED a4-inbox-offer-invoke');
        for (const [marker, phase] of [
          ["stage = 'inbox-offer';", 'start'],
          [invoke, 'invoke'],
        ])
          source = replaceObservation(
            source,
            marker,
            marker +
              '\n' +
              use +
              '.a4InboxOffer("' +
              phase +
              '", attempt.attemptId, binding.nativeSessionId);',
            'a4-inbox-offer-' + phase,
          );
      } else if (url === launch) {
        const anchor = '...modelFiles,';
        const ownerModules =
          'await readNativeOwnerModules(directory, Boolean(modelAdapter))';
        source = replaceObservation(
          source,
          anchor,
          '...modelFiles.map(' + use + '.guestSource),',
          'guest-staging',
        );
        source = replaceObservation(
          source,
          ownerModules,
          '(' + ownerModules + ').map(' + use + '.guestOwnerFile)',
          'guest-reference-staging',
        );
        source = replaceObservation(
          source,
          '{ path: principalPlugin, contents: principalSource, mode: 0o600 },',
          '{ path: principalPlugin, contents: modelAdapter ? ' +
            use +
            '.guestFollowFrameSource(principalSource) : principalSource, mode: 0o600 },',
          'guest-follow-staging',
        );
        const account = 'await readStageAAccountGuestFiles(accountModules)';
        source = replaceObservation(
          source,
          account,
          '(' + account + ').map(' + use + '.guestAccountFile)',
          'guest-turn-staging',
        );
      } else source = postgresSource(source, url.endsWith('/connection.js'));
      return { ...result, source };
    },
  };
}
