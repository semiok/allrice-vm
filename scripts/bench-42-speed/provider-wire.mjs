import { appendFileSync, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

// Explicit test preload. The isolated process keeps its SDK, dispatcher and
// stream body. Only the destination and test correlation headers change.
const config = JSON.parse(readFileSync(process.env.ALLRICE_BENCH_WIRE, 'utf8'));
const target = new URL(config.origin);
const upstream = 'https://chatgpt.com/backend-api/codex/responses';
if (
  target.origin !== config.origin ||
  target.protocol !== 'https:' ||
  target.hostname !== '127.0.0.1' ||
  !target.port ||
  !['allrice', 'native-dsh'].includes(config.engine) ||
  !Array.isArray(config.serviceOrigins) ||
  typeof config.adapterModule !== 'string' ||
  !/^[0-9a-f]{64}$/u.test(config.token)
)
  throw Error('BENCH_WIRE_CONFIGURATION');
const serviceOrigins = new Set(config.serviceOrigins);
for (const origin of serviceOrigins) {
  const service = new URL(origin);
  if (
    service.origin !== origin ||
    !['http:', 'https:'].includes(service.protocol) ||
    !['127.0.0.1', 'localhost'].includes(service.hostname) ||
    !service.port
  )
    throw Error('BENCH_WIRE_SERVICE_ORIGIN');
}

const inputScope = new AsyncLocalStorage();
const inputSymbol = Symbol.for('allrice.bench-42.user-message-provenance');
globalThis[inputSymbol] = (messages, run) => inputScope.run(messages, run);

function inputTrace(messages) {
  const traces = new Set();
  if (Array.isArray(messages))
    for (const message of messages) {
      if (
        message?.role !== 'user' ||
        message.source?.kind !== 'user' ||
        !Array.isArray(message.content)
      )
        continue;
      const humanText = message.content
        .filter(
          (part) => part?.type === 'text' && typeof part.text === 'string',
        )
        .map(({ text }) => text)
        .join('');
      const match = /^B42-([0-9a-f]{32}) /u.exec(humanText)?.[1];
      if (match) traces.add(match);
    }
  return traces.size === 1 ? [...traces][0] : undefined;
}

function inputWitness(messages) {
  if (!Array.isArray(messages))
    throw Error('BENCH_NATIVE_MESSAGE_SOURCE_MISSING');
  const users = messages
    .filter(({ role }) => role === 'user')
    .map(({ content, source }) => {
      if (
        !/^[a-z][a-z0-9-]{0,63}$/u.test(source?.kind ?? '') ||
        !Array.isArray(content) ||
        content.some(
          ({ type, text }) => type !== 'text' || typeof text !== 'string',
        )
      )
        throw Error('BENCH_NATIVE_MESSAGE_SOURCE_INVALID');
      const text = content.map((part) => part.text).join('');
      return [source.kind, createHash('sha256').update(text).digest('hex')];
    });
  if (users.length > 32) throw Error('BENCH_NATIVE_MESSAGE_SOURCE_LIMIT');
  return Buffer.from(JSON.stringify(users)).toString('base64url');
}

const socketWriters = new WeakMap();
const tlsReady = new WeakMap();
const providerCalls = new Map();
const now = () => Number(process.hrtime.bigint()) / 1_000_000;
const trace = Symbol.for('allrice.bench-42.trace');
const record = (event) => {
  const worker = globalThis[trace];
  if (worker) worker.wire(event);
  else
    appendFileSync(config.log, JSON.stringify(event) + '\n', { mode: 0o600 });
};
channel('undici:client:connected').subscribe(({ connectParams, socket }) => {
  if (
    connectParams.protocol === target.protocol &&
    connectParams.hostname === target.hostname &&
    connectParams.port === target.port
  )
    tlsReady.set(socket, {
      atMonoMs: now(),
      peerKey: createHash('sha256')
        .update(target.port + ':' + socket.localPort)
        .digest('hex')
        .slice(0, 24),
    });
});
function socketEvidence(socket, wire) {
  const connected = tlsReady.get(socket);
  if (!connected) return undefined;
  if (connected.wire !== wire) {
    connected.clientReused = connected.wire !== undefined;
    connected.wire = wire;
  }
  return {
    peerKey: connected.peerKey,
    tlsReadyMonoMs: connected.atMonoMs,
    clientReused: connected.clientReused,
  };
}
globalThis[Symbol.for('allrice.bench-42.owned-socket')] = (attempt, socket) => {
  const identity =
    attempt && !attempt.ambiguous && providerCalls.get(attempt.wire);
  if (!identity || !socket) return;
  const evidence = socketEvidence(socket, identity.wire);
  if (evidence)
    record({
      stage: 'provider.socket_bound',
      ...identity,
      ...evidence,
      atMonoMs: now(),
    });
};
channel('undici:client:sendHeaders').subscribe(
  ({ request, headers, socket }) => {
    if (request.origin !== target.origin) return;
    const wire = /(?:^|\r\n)x-bench-wire: ([0-9a-f]{32})\r\n/iu.exec(
      headers,
    )?.[1];
    if (!wire) return;
    const trace = /(?:^|\r\n)x-bench-trace: ([0-9a-f]{32})\r\n/iu.exec(
      headers,
    )?.[1];
    let writer = socketWriters.get(socket);
    if (!writer) {
      const write = socket.write;
      writer = { pending: undefined };
      socketWriters.set(socket, writer);
      socket.write = function (chunk, ...args) {
        // With the locked HTTP/1 writer, framing is written as strings and the
        // Fetch request body uses byte chunks. Node's bundled Undici 6 lacks
        // the newer per-body-chunk diagnostics event.
        const pending = writer.pending;
        if (!pending || !ArrayBuffer.isView(chunk) || !chunk.byteLength)
          return write.call(this, chunk, ...args);
        writer.pending = undefined;
        const atMonoMs = now();
        const written = write.call(this, chunk, ...args);
        record({ stage: 'provider.first_body_write', ...pending, atMonoMs });
        return written;
      };
    }
    writer.pending = providerCalls.get(wire) ?? { wire, trace };
    record({
      stage: 'provider.headers_ready',
      ...writer.pending,
      ...socketEvidence(socket, wire),
      atMonoMs: now(),
    });
  },
);

const fetch = globalThis.fetch;
globalThis.fetch = (input, options) => {
  const original = input instanceof globalThis.Request ? input : undefined;
  const url = new URL(original ? original.url : input);
  if (url.href === upstream) {
    const messages = inputScope.getStore();
    const trace = inputTrace(messages);
    const wire = randomUUID().replaceAll('-', '');
    const worker = globalThis[Symbol.for('allrice.bench-42.trace')];
    const identity = {
      wire,
      trace,
      nativeCallKey: worker?.nativeCallKey(),
      wireAttemptId: worker?.bindProviderWire(wire),
    };
    record({ stage: 'provider.fetch_started', ...identity, atMonoMs: now() });
    let sourceHeader;
    try {
      sourceHeader = inputWitness(messages);
    } catch (error) {
      record({
        stage: 'provider.fetch_rejected',
        ...identity,
        atMonoMs: now(),
      });
      throw error;
    }
    const headers = new globalThis.Headers(
      options?.headers ?? original?.headers,
    );
    headers.set('x-bench-wire', wire);
    headers.set('x-bench-engine', config.engine);
    headers.set('x-bench-token', config.token);
    headers.set('x-bench-native-input', sourceHeader);
    headers.delete('x-bench-trace');
    if (trace) headers.set('x-bench-trace', trace);
    // Keep the SDK's string/byte body unboxed so Undici keeps its real length.
    if (worker) providerCalls.set(wire, identity);
    const response = fetch(new URL(url.pathname, target), {
      ...(original
        ? {
            method: original.method,
            body: original.body,
            duplex: original.duplex,
            signal: original.signal,
          }
        : {}),
      ...options,
      headers,
      redirect: 'error',
    });
    return response.then(
      (result) => {
        providerCalls.delete(wire);
        return result;
      },
      (error) => {
        providerCalls.delete(wire);
        record({
          stage: 'provider.fetch_rejected',
          ...identity,
          atMonoMs: now(),
        });
        throw error;
      },
    );
  }
  if (!serviceOrigins.has(url.origin))
    throw Error('BENCH_EXTERNAL_FETCH_BLOCKED');
  return fetch(input, { ...options, redirect: 'error' });
};

if (config.ackModule && config.engine !== 'allrice')
  throw Error('BENCH_ACK_CONFIGURATION');
const ack = Symbol.for('allrice.bench-42.inbox-ack');
globalThis[ack] = (requestId) => {
  if (/^[\w-]{1,160}$/u.test(requestId))
    record({ stage: 'guest.inbox.accepted', requestId, atMonoMs: now() });
};
const expected = config.ackModule && pathToFileURL(config.ackModule).href;
const guestLaunch = expected && new URL('../launch.js', expected).href;
const adapter = pathToFileURL(config.adapterModule).href;
const scopeCall =
  "globalThis[Symbol.for('allrice.bench-42.user-message-provenance')]";

function replaceAnchor(source, anchor, replacement, label) {
  const matches = source.split(anchor).length - 1;
  if (matches !== 1)
    throw Error(
      `BENCH_OBSERVATION_ANCHOR_CHANGED ${label} (${matches} matches)`,
    );
  return source.replace(anchor, () => replacement);
}

// The test witnesses native sources before the SDK discards them. Scope both
// stream construction and iteration, so even deferred fetches carry the same
// message origins when several streams share a process.
registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (url === adapter) {
      let source = Buffer.from(result.source).toString('utf8');
      const stream = 'snapshot.models.streamSimple(model, context, {';
      const end = '}), model.contextWindow, options.signal, model.id)';
      source = replaceAnchor(
        source,
        stream,
        scopeCall + '(options.messages, () => ' + stream,
        'adapter-stream',
      );
      source = replaceAnchor(source, end, '})' + end.slice(1), 'adapter-end');
      const step = 'await watchdog.next(iterator)';
      source = replaceAnchor(
        source,
        step,
        'await ' +
          scopeCall +
          '(options.messages, () => watchdog.next(iterator))',
        'adapter-next',
      );
      return { ...result, source };
    }
    if (url !== expected && url !== guestLaunch) return result;
    const source = Buffer.from(result.source).toString('utf8');
    if (url === expected) {
      // Measure the direct native ACK after the guarded offer finishes.
      // Reconciled receipts take separate branches before this boundary.
      const anchor = 'markInboxAccepted();\n                        })();';
      const witness =
        "globalThis[Symbol.for('allrice.bench-42.inbox-ack')](task.requestId);\n";
      return {
        ...result,
        source: replaceAnchor(source, anchor, witness + anchor, 'inbox-ack'),
      };
    }
    const anchor = "{ id: 'session-log-deepseek', disabled: true },";
    const witness = "{ id: 'session-title-llm', disabled: true },\n";
    return {
      ...result,
      source: replaceAnchor(source, anchor, witness + anchor, 'guest-launch'),
    };
  },
});
