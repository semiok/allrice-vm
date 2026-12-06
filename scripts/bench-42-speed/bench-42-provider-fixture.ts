import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TLSSocket } from 'node:tls';
import type { Duplex } from 'node:stream';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { zstdDecompressSync } from 'node:zlib';
import {
  check,
  engines,
  failureCode,
  route,
  schedule,
  scheduleReply,
  tracePattern,
} from './contracts.ts';
import type { Case, Engine } from './contracts.ts';
import { cleanEnv, exec } from './sandbox.ts';
import { scheduleProviderInput, type ScheduleReceipt } from './schedule.ts';

export const monoMs = () => Number(process.hrtime.bigint()) / 1_000_000;

const script = {
  firstDeltaDelayMs: 120,
  intervalMs: 110,
  inputTokens: 128,
  reasoningTokens: 0,
  cases: {
    'chat-short': {
      outputTokens: 32,
      chunks: [
        '先写明会议目标和参与人。',
        '再记录已确认的结论、责任人和截止时间。',
        '最后列出待确认的问题。',
      ],
    },
    'chat-normal': {
      outputTokens: 128,
      chunks: [
        '先记录会议的时间、参与人和讨论目标。按议题整理发言，区分已经确认的事实、存在分歧的判断和还需要补充的信息。每一项只保留理解结论所需的背景。',
        '\n\n把结论与后续行动放在一起。每条行动写清负责人、计划完成日期和交付物。收到纪要的人要能直接看出自己负责什么，以及需要找谁确认依赖。',
        '\n\n最后列出下次会议需要核对的事项，包括已经延迟的工作和没有定论的问题。写明核对依据，并把负责准备材料的人记到对应条目中。',
      ],
    },
  },
};

export const outputFor = (
  scenario: Case,
  delaySeconds: number = schedule.delaySeconds,
) =>
  scenario === 'schedule-create'
    ? scheduleReply(delaySeconds)
    : script.cases[scenario].chunks.join('');

export type ProviderAttempt = {
  wire: string;
  connection: number;
  reused: boolean;
  resumedTls: boolean;
  alpn: string;
  tcpAcceptedMonoMs?: number;
  tlsReadyMonoMs?: number;
  peerKey?: string;
  status: 'started' | 'completed' | 'rejected' | 'interrupted';
  rejection?: string;
  model?: string;
  effort?: string;
  historyDigest?: string;
  historyBytes?: number;
  historyMessages?: number;
  userSources?: string[];
  projections?: { kind: string; bytes: number; sha256: string }[];
  wireBytes?: number;
  decodedBytes?: number;
  contentLength?: number;
  contentEncoding?: string;
  transferEncoding?: string;
  outputBytes?: number;
  receivedBodyMonoMs?: number;
  firstBodyWriteMonoMs?: number;
  firstResponseBodyMonoMs?: number;
  firstDeltaMonoMs?: number;
  deltaKind?: 'tool';
  eofMonoMs?: number;
  scheduleReceipt?: ScheduleReceipt;
  scheduleCall?: { callId: string; itemId: string };
};

export type ProviderReceipt = { engine: Engine; wire: string; trace?: string };

type ProviderConnection = {
  id: number;
  peerKey?: string;
  openedMonoMs: number;
  closedMonoMs?: number;
  tls?: { alpn: string; resumed: boolean; readyMonoMs: number };
  engine?: Engine;
  requests: number;
};

export function connectionSummary(connections: ProviderConnection[]) {
  const totals = (rows: ProviderConnection[]) => ({
    physicalTcpConnections: rows.length,
    tlsHandshakes: rows.filter(({ tls }) => tls !== undefined).length,
    resumedTlsHandshakes: rows.filter(({ tls }) => tls?.resumed === true)
      .length,
    requests: rows.reduce((count, { requests }) => count + requests, 0),
    withoutRequest: rows.filter(({ requests }) => requests === 0).length,
    stillOpen: rows.filter(({ closedMonoMs }) => closedMonoMs === undefined)
      .length,
  });
  return {
    all: totals(connections),
    nativeDsh: totals(
      connections.filter(({ engine }) => engine === 'native-dsh'),
    ),
    allrice: totals(connections.filter(({ engine }) => engine === 'allrice')),
    unattributed: totals(
      connections.filter(({ engine }) => engine === undefined),
    ),
  };
}

type Item = {
  role?: string;
  content?: string | { type?: string; text?: string }[];
  type?: string;
};

function textOf(item: Item) {
  if (typeof item.content === 'string') return item.content;
  check(
    Array.isArray(item.content) &&
      item.content.length > 0 &&
      item.content.every(
        ({ type, text }) => type === 'input_text' && typeof text === 'string',
      ),
    'provider-user-content-not-text',
  );
  return item.content.map(({ text }) => text).join('');
}

const promptMarker = /B42-[0-9a-f]{32}/u;
const runtimeInputs = new Set([
  'runtime-context',
  'time-context',
  'working-directory',
  'skill-catalog',
  'allrice-context',
]);

export function requestShape(
  bytes: Buffer,
  witness: unknown,
  scheduled = false,
) {
  const body = JSON.parse(bytes.toString('utf8')) as {
    model?: string;
    stream?: boolean;
    input?: Item[];
    reasoning?: { effort?: string };
  };
  check(
    body.stream &&
      body.model === route.model &&
      body.reasoning?.effort === route.effort &&
      Array.isArray(body.input),
    'provider-route-drift',
  );
  check(
    !body.input.some(
      ({ role, type }) =>
        role === 'assistant' ||
        (!scheduled &&
          (type === 'function_call' || type === 'function_call_output')),
    ),
    'provider-dialog-has-prior-turn',
  );
  const users = body.input.filter(({ role }) => role === 'user').map(textOf);
  check(
    Array.isArray(witness) && witness.length === users.length,
    'provider-native-source-count',
  );
  // The wire format drops DSH source.kind. Check every actual user-role entry
  // against the ordered source witness before classifying runtime projections.
  const dialog: string[] = [];
  const projections = [];
  const userSources: string[] = [];
  const unexpectedSources: string[] = [];
  for (const [index, value] of users.entries()) {
    const source: unknown = witness[index];
    const sha256 = createHash('sha256').update(value).digest('hex');
    check(
      Array.isArray(source) &&
        source.length === 2 &&
        typeof source[0] === 'string' &&
        /^[a-z][a-z0-9-]{0,63}$/u.test(source[0]) &&
        source[1] === sha256,
      'provider-native-source-drift',
    );
    const kind: string = source[0];
    userSources.push(kind);
    if (runtimeInputs.has(kind) && !promptMarker.test(value))
      projections.push({ kind, bytes: Buffer.byteLength(value), sha256 });
    else {
      if (kind !== 'user') unexpectedSources.push(kind);
      dialog.push(value);
    }
  }
  const latest = dialog.find((value) => promptMarker.test(value));
  check(latest, 'provider-dialog-prompt-missing');
  return {
    latest,
    model: body.model,
    effort: body.reasoning.effort,
    decodedBytes: bytes.length,
    historyBytes: dialog.reduce(
      (size, value) => size + Buffer.byteLength(value),
      0,
    ),
    historyMessages: dialog.length,
    userSources,
    unexpectedSources,
    projections,
    historyDigest: createHash('sha256')
      .update(JSON.stringify(dialog))
      .digest('hex'),
  };
}

async function reply(
  response: ServerResponse,
  attempt: ProviderAttempt,
  scenario: Case,
  signal: AbortSignal,
  createSchedule = false,
  delaySeconds: number = schedule.delaySeconds,
) {
  const responseId = 'resp_' + randomUUID();
  const itemId = 'msg_' + randomUUID();
  const outcome =
    scenario === 'schedule-create'
      ? { outputTokens: 16, chunks: [scheduleReply(delaySeconds)] }
      : script.cases[scenario];
  const part = { type: 'output_text', text: '', annotations: [] };
  const item = { id: itemId, type: 'message', role: 'assistant', content: [] };
  const emit = (type: string, data: object) => {
    signal.throwIfAborted();
    response.write(
      'event: ' +
        type +
        '\ndata: ' +
        JSON.stringify({ type, ...data }) +
        '\n\n',
    );
  };
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-store',
  });
  attempt.firstResponseBodyMonoMs = monoMs();
  emit('response.created', {
    response: { id: responseId, status: 'in_progress' },
  });
  if (createSchedule) {
    const tool = {
      type: 'function_call',
      id: 'fc_' + randomUUID(),
      call_id: 'call_' + randomUUID(),
      name: schedule.tool,
    };
    const args = JSON.stringify({
      title: schedule.title,
      prompt: schedule.prompt,
      after_seconds: delaySeconds,
    });
    attempt.scheduleCall = { callId: tool.call_id, itemId: tool.id };
    emit('response.output_item.added', {
      output_index: 0,
      item: { ...tool, arguments: '' },
    });
    await delay(script.firstDeltaDelayMs, undefined, { signal });
    attempt.firstDeltaMonoMs = monoMs();
    attempt.deltaKind = 'tool';
    emit('response.function_call_arguments.delta', {
      item_id: tool.id,
      output_index: 0,
      delta: args,
    });
    emit('response.function_call_arguments.done', {
      item_id: tool.id,
      output_index: 0,
      arguments: args,
    });
    const item = { ...tool, status: 'completed', arguments: args };
    emit('response.output_item.done', { output_index: 0, item });
    emit('response.done', {
      response: {
        id: responseId,
        status: 'completed',
        output: [item],
        usage: {
          input_tokens: 128,
          output_tokens: 32,
          total_tokens: 160,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    });
    attempt.outputBytes = Buffer.byteLength(args);
    return finish();
  }
  emit('response.output_item.added', { output_index: 0, item });
  emit('response.content_part.added', {
    output_index: 0,
    content_index: 0,
    part,
  });
  await delay(script.firstDeltaDelayMs, undefined, { signal });
  for (const delta of outcome.chunks) {
    attempt.firstDeltaMonoMs ??= monoMs();
    emit('response.output_text.delta', {
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      delta,
    });
    await delay(script.intervalMs, undefined, { signal });
  }
  const finalText = outcome.chunks.join('');
  const completed = {
    ...item,
    status: 'completed',
    content: [{ ...part, text: finalText }],
  };
  emit('response.output_item.done', { output_index: 0, item: completed });
  emit('response.done', {
    response: {
      id: responseId,
      status: 'completed',
      output: [completed],
      usage: {
        input_tokens: script.inputTokens,
        output_tokens: outcome.outputTokens,
        total_tokens: script.inputTokens + outcome.outputTokens,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: script.reasoningTokens },
      },
    },
  });
  attempt.outputBytes = Buffer.byteLength(finalText);
  await finish();

  async function finish() {
    attempt.eofMonoMs = monoMs();
    await new Promise<void>((resolve, reject) => {
      response.once('error', reject);
      response.end(resolve);
    });
    attempt.status = 'completed';
  }
}

export async function startProvider(
  root: string,
  scenario: Case,
  delaySeconds: number = schedule.delaySeconds,
) {
  const folder = join(root, 'provider');
  await mkdir(folder, { mode: 0o700 });
  const key = join(folder, 'tls.key');
  const ca = join(folder, 'tls.crt');
  const config = join(folder, 'openssl.cnf');
  await writeFile(
    config,
    [
      '[req]',
      'distinguished_name=dn',
      'prompt=no',
      'x509_extensions=v3',
      '[dn]',
      'CN=bench-42-provider',
      '[v3]',
      'subjectAltName=IP:127.0.0.1',
      'basicConstraints=critical,CA:TRUE',
      '',
    ].join('\n'),
  );
  await exec(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-keyout',
      key,
      '-out',
      ca,
      '-config',
      config,
    ],
    { env: await cleanEnv(root), timeout: 15_000 },
  );
  const token = randomBytes(32).toString('hex');
  const expected = new Map<string, string>();
  const attempts = new Map<string, ProviderAttempt[]>();
  const receipts: ProviderReceipt[] = [];
  const sockets = new Map<TLSSocket, ProviderConnection>();
  const peerKey = (socket: Socket) =>
    socket.remoteAddress + ':' + socket.remotePort;
  const pendingPeers = new Map<string, ProviderConnection>();
  const connections: ProviderConnection[] = [];
  const closing = new Map<Duplex, Promise<void>>();
  const active = new Set<Promise<void>>();
  let serial = 0;
  const receive = async (
    request: IncomingMessage,
    response: ServerResponse,
  ) => {
    const cancel = new AbortController();
    response.once('close', () => cancel.abort());
    let attempt: ProviderAttempt | undefined;
    try {
      const engine = request.headers['x-bench-engine'] as Engine;
      const wire = request.headers['x-bench-wire'];
      const socket = request.socket as TLSSocket;
      const identity = sockets.get(socket);
      check(identity, 'provider-socket-unconfirmed');
      const reused = identity.requests++ > 0;
      check(
        request.method === 'POST' &&
          request.url === new URL(route.upstream).pathname &&
          engines.includes(engine) &&
          typeof wire === 'string' &&
          tracePattern.test(wire) &&
          request.headers['x-bench-token'] === token,
        'provider-isolation',
      );
      const receipt: ProviderReceipt = { engine, wire };
      receipts.push(receipt);
      identity.engine ??= engine;
      check(identity.engine === engine, 'provider-socket-engine-drift');
      let size = 0;
      const chunks: Buffer[] = [];
      let receivedBodyMonoMs: number | undefined;
      for await (const chunk of request) {
        receivedBodyMonoMs ??= monoMs();
        size += chunk.length;
        check(size <= 2 * 1024 * 1024, 'provider-input-too-large');
        chunks.push(chunk);
      }
      const data = Buffer.concat(chunks);
      const encoding = request.headers['content-encoding'];
      check(!encoding || encoding === 'zstd', 'provider-encoding-unknown');
      const bytes =
        encoding === 'zstd'
          ? zstdDecompressSync(data, { maxOutputLength: 2 * 1024 * 1024 })
          : data;
      // Bind failures as well as successful Responses requests to their pair.
      const trace = [
        ...bytes.toString('utf8').matchAll(/B42-([0-9a-f]{32})/gu),
      ].at(-1)?.[1];
      let shape: ReturnType<typeof requestShape> | undefined;
      let shapeFailure: unknown;
      try {
        const provenance = request.headers['x-bench-native-input'];
        check(
          typeof provenance === 'string' &&
            provenance.length <= 6500 &&
            /^[a-zA-Z0-9_-]+$/u.test(provenance),
          'provider-native-source-missing',
        );
        shape = requestShape(
          bytes,
          JSON.parse(Buffer.from(provenance, 'base64url').toString('utf8')),
          scenario === 'schedule-create',
        );
      } catch (error) {
        shapeFailure = error;
      }
      const latestTrace = /^B42-([0-9a-f]{32}) /u.exec(
        shape?.latest ?? '',
      )?.[1];
      const match = latestTrace ?? trace;
      check(match && expected.has(match), 'unexpected-provider-request');
      receipt.trace = match;
      const key = engine + ':' + match;
      const list = attempts.get(key) ?? [];
      attempt = {
        wire,
        connection: identity.id,
        reused,
        resumedTls: socket.isSessionReused(),
        alpn: socket.alpnProtocol || 'http/1.1',
        tcpAcceptedMonoMs: identity.openedMonoMs,
        tlsReadyMonoMs: identity.tls?.readyMonoMs,
        peerKey: identity.peerKey,
        status: 'started',
        receivedBodyMonoMs,
        wireBytes: size,
        contentLength:
          request.headers['content-length'] === undefined
            ? undefined
            : Number(request.headers['content-length']),
        contentEncoding: encoding,
        transferEncoding: request.headers['transfer-encoding'],
      };
      list.push(attempt);
      attempts.set(key, list);
      if (shapeFailure) throw shapeFailure;
      check(shape, 'provider-shape-missing');
      const {
        model,
        effort,
        historyBytes,
        historyMessages,
        userSources,
        projections,
        historyDigest,
        decodedBytes,
      } = shape;
      Object.assign(attempt, {
        model,
        effort,
        historyBytes,
        historyMessages,
        userSources,
        projections,
        historyDigest,
        decodedBytes,
      });
      check(!shape.unexpectedSources.length, 'provider-unexpected-user-source');
      check(
        shape.historyMessages === 1 && expected.get(match) === shape.latest,
        'provider-input-mismatch',
      );
      if (scenario === 'schedule-create') {
        const { input, tools } = JSON.parse(bytes.toString('utf8'));
        attempt.scheduleReceipt = scheduleProviderInput(
          input,
          tools,
          list.length,
          list[0]?.scheduleCall,
          delaySeconds,
        );
      }
      await reply(
        response,
        attempt,
        scenario,
        cancel.signal,
        scenario === 'schedule-create' && list.length === 1,
        delaySeconds,
      );
    } catch (error) {
      if (attempt) {
        attempt.status = cancel.signal.aborted ? 'interrupted' : 'rejected';
        attempt.rejection = failureCode(error);
      }
      if (!response.headersSent) response.writeHead(422).end();
      else response.destroy();
    }
  };
  const server = createServer(
    {
      key: await readFile(key),
      cert: await readFile(ca),
      ALPNProtocols: ['http/1.1'],
    },
    (request, response) => {
      const pending = receive(request, response);
      active.add(pending);
      void pending.finally(() => active.delete(pending));
    },
  );
  server.keepAliveTimeout = 5000;
  server.on('connection', (socket) => {
    const tcp = socket as Socket;
    const peer = peerKey(tcp);
    const event = {
      id: ++serial,
      peerKey: createHash('sha256')
        .update(tcp.localPort + ':' + tcp.remotePort)
        .digest('hex')
        .slice(0, 24),
      openedMonoMs: monoMs(),
      requests: 0,
    } as ProviderConnection;
    pendingPeers.set(peer, event);
    connections.push(event);
    const close = new Promise<void>((resolve) =>
      socket.once('close', () => {
        event.closedMonoMs = monoMs();
        if (pendingPeers.get(peer) === event) pendingPeers.delete(peer);
        closing.delete(socket);
        resolve();
      }),
    );
    closing.set(socket, close);
  });
  server.on('secureConnection', (socket) => {
    const readyMonoMs = monoMs();
    const event = pendingPeers.get(peerKey(socket));
    if (!event) return;
    event.tls = {
      alpn: socket.alpnProtocol || 'http/1.1',
      resumed: socket.isSessionReused(),
      readyMonoMs,
    };
    sockets.set(socket, event);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) =>
    server.once('error', reject).listen(0, '127.0.0.1', resolve),
  );
  const address = server.address();
  check(address && typeof address === 'object', 'provider-listen-failed');
  const origin = 'https://127.0.0.1:' + address.port;
  async function disconnect() {
    const opened = [...closing];
    for (const [socket] of opened) socket.destroy();
    await Promise.all(opened.map(([, closed]) => closed));
    return monoMs();
  }
  return {
    origin,
    ca,
    token,
    script:
      scenario === 'schedule-create'
        ? {
            ...script,
            schedule: {
              attempts: 2,
              delaySeconds,
              reply: scheduleReply(delaySeconds),
            },
          }
        : script,
    disconnect,
    connections: () => connections.map((connection) => ({ ...connection })),
    receipts: () => receipts.slice(),
    openedAfter: (id: number, time: number) =>
      connections.some(
        (connection) => connection.id === id && connection.openedMonoMs >= time,
      ),
    expect(trace: string, prompt: string) {
      check(!expected.has(trace), 'provider-trace-reused');
      expected.set(trace, prompt);
    },
    read(engine: Engine, trace: string) {
      return [...(attempts.get(engine + ':' + trace) ?? [])].map((attempt) => ({
        ...attempt,
      }));
    },
    async close() {
      const joined = new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await disconnect();
      await joined;
      await Promise.all(active);
      check(closing.size === 0, 'provider-sockets-unjoined');
    },
  };
}

export type ProviderFixture = Awaited<ReturnType<typeof startProvider>>;
