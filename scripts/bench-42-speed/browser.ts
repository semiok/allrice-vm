import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { addAbortListener } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type {
  Browser,
  BrowserContext,
  BrowserType,
  CDPSession,
  ChromiumBrowser,
  Page,
  Request as BrowserRequest,
  Response as BrowserResponse,
} from '../../apps/web/node_modules/playwright-core';
import {
  BenchError,
  browserSettings,
  check,
  failureCode,
  idPattern,
  loopbackOrigin,
  schedule,
} from './contracts.ts';
import type { Engine } from './contracts.ts';
import {
  scheduleReceipt,
  verifyScheduleList,
  type ScheduleRead,
  type ScheduleReceipt,
} from './schedule.ts';
import type { BrowserMarks, PreparationEvidence } from './bench-42-report.ts';
import { restartStep } from './owner.ts';
import type { RestartObserver, Target } from './owner.ts';
import { monoMs } from './bench-42-provider-fixture.ts';
import { cleanEnv, launch } from './sandbox.ts';

const requireWeb = createRequire(
  new URL('../../apps/web/package.json', import.meta.url),
);
export const { chromium } = requireWeb('playwright-core') as {
  chromium: BrowserType<ChromiumBrowser>;
};

async function closeBefore(
  close: () => Promise<void>,
  timeoutMs: number,
  failure: string,
) {
  const timer = new AbortController();
  try {
    await Promise.race([
      close(),
      delay(timeoutMs, undefined, { signal: timer.signal }).then(() => {
        throw new BenchError(failure);
      }),
    ]);
  } finally {
    timer.abort();
  }
}

export async function launchBenchmarkBrowser(
  root: string,
  evidence: string,
  network: BrowserNetwork,
  executablePath: string | undefined,
  engine: Engine,
) {
  const profile = join(root, 'chromium-' + engine);
  const artifactsDir = join(root, 'chromium-artifacts-' + engine);
  await mkdir(profile, { mode: 0o700 });
  await mkdir(artifactsDir, { mode: 0o700 });
  const proxy = network.proxy();
  const child = await launch(
    executablePath ?? chromium.executablePath(),
    [
      '--headless=new',
      '--user-data-dir=' + profile,
      '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=0',
      '--proxy-server=' + proxy.server,
      '--proxy-bypass-list=' + proxy.bypass,
      '--no-first-run',
      '--no-default-browser-check',
      '--no-sandbox',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--disable-quic',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      'about:blank',
    ],
    {
      cwd: root,
      env: await cleanEnv(root),
      logPath: join(evidence, 'chromium-' + engine + '.log'),
      processGroup: true,
    },
  );
  return {
    async connect(signal: AbortSignal) {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
      for (;;) {
        deadline.throwIfAborted();
        check(child.alive(), 'browser-process-exited');
        const activePort = await readFile(
          join(profile, 'DevToolsActivePort'),
          'utf8',
        ).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return '';
          throw error;
        });
        const [port, path] = activePort.trim().split(/\r?\n/u);
        if (
          /^[1-9]\d{0,4}$/u.test(port ?? '') &&
          Number(port) <= 65_535 &&
          /^\/devtools\/browser\/[a-f0-9-]+$/u.test(path ?? '')
        ) {
          return withBrowserDeadline(
            () => {},
            deadline,
            () =>
              chromium.connectOverCDP('ws://127.0.0.1:' + port + path, {
                artifactsDir,
                timeout: 30_000,
              }),
          );
        }
        await delay(35, undefined, { signal: deadline });
      }
    },
    close: () =>
      closeBefore(
        async () => {
          await child.close(5_000);
        },
        15_000,
        'browser-exit-unconfirmed',
      ),
  };
}

const routes = {
  'native-dsh': { rpc: '/api/session/prompt', mux: '/api/remote.mux' },
  allrice: {
    rpc: '/api/v1/d-entry/account/rpc',
    mux: '/api/v1/d-entry/account-mux',
  },
};
const editable = '[data-composer-input][contenteditable="true"]';

export async function startBrowserNetwork() {
  // Chromium resolves proxy bypass itself, so authorized traffic stays direct.
  const deny = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    deny.once('error', reject).listen(0, '127.0.0.1', resolve);
  });
  const address = deny.address();
  check(address && typeof address === 'object', 'browser-network-unbound');
  const server = 'http://127.0.0.1:' + address.port;
  return {
    proxy(origin?: string) {
      const allowed = origin ? ',' + new URL(loopbackOrigin(origin)).host : '';
      return { server, bypass: '<-loopback>' + allowed };
    },
    close: () =>
      new Promise<void>((resolve, reject) =>
        deny.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

type BrowserNetwork = Awaited<ReturnType<typeof startBrowserNetwork>>;

async function withBrowserDeadline<T>(
  cancel: () => void,
  deadline: AbortSignal,
  operation: () => Promise<T>,
) {
  deadline.throwIfAborted();
  const expired = Promise.withResolvers<never>();
  const listener = addAbortListener(deadline, () => {
    expired.reject(deadline.reason);
    cancel();
  });
  try {
    return await Promise.race([operation(), expired.promise]);
  } finally {
    listener[Symbol.dispose]();
  }
}

type Paint = Pick<
  BrowserMarks,
  | 'actionEpochMs'
  | 'foreground'
  | 'firstTextMs'
  | 'finishedPaintMs'
  | 'observedElapsedMs'
> & { schedulePaintedMs?: number };
type DomState = {
  arm(
    button: Element,
    config: { session: string; expected: string; schedule?: string },
  ): void;
  read(turn?: number): Paint | undefined;
  stop(): void;
};
type BrowserScheduleRead = ScheduleRead & {
  rows?: unknown;
  endedEpochMs: number;
};
type ScheduleBrowserMark =
  | { kind: 'dispatch'; starts: number[]; throughEpochMs: number }
  | {
      kind: 'failure';
      index: number;
      read: Pick<ScheduleRead, 'startedEpochMs' | 'failedEpochMs' | 'failure'>;
    }
  | { kind: 'settled'; index: number; read: BrowserScheduleRead };

export type LaneObservation = (
  stage: string,
  fields?: Record<string, unknown>,
) => void;

function clickFailure(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  return {
    failure: failureCode(error),
    actionability: [
      ['disabled', 'element is not enabled'],
      ['detached', 'element was detached'],
      ['hidden', 'element is not visible'],
      ['intercepted', 'intercepts pointer events'],
      ['moving', 'element is not stable'],
      ['outside-viewport', 'element is outside of the viewport'],
      ['closed', 'Target page, context or browser has been closed'],
      ['no-element', 'waiting for locator'],
    ].flatMap(([code, fragment]) =>
      message.includes(fragment!) ? [code] : [],
    ),
  };
}

declare global {
  interface Window {
    __bench42Paint: DomState;
    __bench42TrialButton?: Element;
    __bench42Action?: {
      atEpochMs: number;
      sameNode: boolean;
      inRoot: boolean;
    };
    __bench42ActionListener?: AbortController;
    __bench42ScheduleRead(
      batchId: string,
      mark: ScheduleBrowserMark,
    ): Promise<void>;
  }
}

function json<T>(raw: string | Buffer | null | undefined): T | undefined {
  try {
    return raw ? (JSON.parse(String(raw)) as T) : undefined;
  } catch {
    return;
  }
}

type Invocation = {
  method?: string;
  rpcId?: string;
  payload?: {
    args?: {
      request?: {
        sessionId?: string;
        requestId?: string;
        content?: { type: string; text?: string }[];
        address?: { kind: string; sessionId: string };
      };
    };
  };
};

type NativeEvent = {
  seq?: number;
  type: string;
  data?: {
    turn?: number;
    source?: { kind: string; rpcId?: string };
    reason?: { kind: string };
    interrupted?: boolean;
    name?: string;
    callId?: string;
    message?: {
      content?: { type: string; text?: string }[];
      isError?: boolean;
      toolCallId?: string;
    };
  };
};

export function observeNativeFollowEvent(
  events: Map<number, NativeEvent>,
  event: NativeEvent,
) {
  if (event.seq === undefined) return 'new';
  const prior = events.get(event.seq);
  if (prior) return isDeepStrictEqual(prior, event) ? 'replay' : 'conflict';
  events.set(event.seq, event);
  return 'new';
}

type WireFrame = Invocation & {
  type?: string;
  endpoint?: string;
  streamId?: string;
  value?: {
    type?: string;
    event?: NativeEvent;
    records?: { event?: NativeEvent }[];
  };
};

type FollowBinding = { peerKey: string; streamKey: string };

type Attempt = {
  session: string;
  prompt: string;
  output: string;
  request?: BrowserRequest;
  requestId?: string;
  promptSent?: { requestId: string; epochMs: number };
  rpcId?: string;
  ackConfirmed?: boolean;
  ackReceipt?: { requestId: string; epochMs: number };
  endedMonoMs?: number;
  endedCursor?: number;
  endedStreamKey?: string;
  endedEpochMs?: number;
  turn?: number;
  error?: string;
  errorAtMonoMs?: number;
  requestFailure?: string;
  promptFollows?: FollowBinding[];
  adoptedFollow?: FollowBinding & { requestKey: string };
  followedEvents: Map<number, NativeEvent>;
  assistant: boolean;
  schedule?: {
    delaySeconds: number;
    callId?: string;
    receipt?: ScheduleReceipt;
    epochMs?: number;
  };
};

function recordAttemptError(run: Attempt, code: string) {
  if (run.error !== undefined) return;
  run.error = code;
  run.errorAtMonoMs = monoMs();
}

function watchWire(
  page: Page,
  cdp: CDPSession,
  engine: Engine,
  origin: string,
  onUnexpectedPrompt: () => void,
) {
  const paths = routes[engine];
  const matchesRpc = (address: string) => {
    const url = new URL(address);
    return url.origin === origin && url.pathname === paths.rpc;
  };
  let active: Attempt | undefined;
  const followed = new Map<string, number>();
  const pageKey = randomUUID();
  const traceKey = (id: string) =>
    createHash('sha256').update(id).digest('hex').slice(0, 24);
  const wireClosures: {
    session: string;
    closeCode?: number;
    atMonoMs: number;
    peerKey: string;
    streamKeys: string[];
  }[] = [];
  type Subscription = { root: string; started?: number; confirmed: boolean };
  const sockets = new Map<
    string,
    {
      streams: Map<string, Subscription>;
      roots: Map<string, Set<string>>;
      peerKey: string;
      epochOffsetMs?: number;
      closeCode?: number;
      url: URL;
    }
  >();
  const activeFollows = (session: string) =>
    [...sockets.values()].flatMap(({ streams, peerKey }) =>
      [...streams].flatMap(([id, state]) =>
        state.root === session && state.confirmed
          ? [{ peerKey, streamKey: traceKey(id) }]
          : [],
      ),
    );
  const drop = (streams: Map<string, Subscription>, key: string) => {
    const stream = streams.get(key);
    if (stream?.confirmed)
      followed.set(stream.root, (followed.get(stream.root) ?? 1) - 1);
    streams.delete(key);
  };
  const decode = (frame: { opcode: number; payloadData: string }) =>
    json<WireFrame>(
      frame.opcode === 2
        ? Buffer.from(frame.payloadData, 'base64')
        : frame.payloadData,
    );

  cdp.on('Network.webSocketCreated', ({ requestId, url: address }) => {
    const url = new URL(address);
    if (url.host === new URL(origin).host && url.pathname === paths.mux)
      sockets.set(requestId, {
        streams: new Map(),
        roots: new Map(),
        peerKey: traceKey(pageKey + ':' + requestId),
        url,
      });
  });
  cdp.on(
    'Network.webSocketWillSendHandshakeRequest',
    ({ requestId, timestamp, wallTime }) => {
      const socket = sockets.get(requestId);
      // Chromium supplies epoch and monotonic clocks for this same socket.
      if (socket) socket.epochOffsetMs = (wallTime - timestamp) * 1000;
    },
  );
  cdp.on('Network.webSocketFrameSent', ({ requestId, response }) => {
    const socket = sockets.get(requestId);
    if (!socket) return;
    const { streams } = socket;
    const frame = decode(response);
    if (!frame?.streamId) return;
    if (frame.type === 'cancel' || frame.type === 'end')
      drop(streams, frame.streamId);
    const address = frame.payload?.args?.request?.address;
    if (
      frame.type === 'open' &&
      frame.endpoint === 'session/follow' &&
      address?.kind === 'session'
    ) {
      streams.set(frame.streamId, {
        root: address.sessionId,
        confirmed: false,
      });
      const streamsForRoot = socket.roots.get(address.sessionId) ?? new Set();
      streamsForRoot.add(traceKey(frame.streamId));
      socket.roots.set(address.sessionId, streamsForRoot);
    }
  });
  cdp.on(
    'Network.webSocketFrameReceived',
    ({ requestId, response, timestamp }) => {
      const socket = sockets.get(requestId);
      if (!socket) return;
      if (response.opcode === 8) {
        const payload = Buffer.from(response.payloadData, 'base64');
        if (payload.length >= 2) socket.closeCode = payload.readUInt16BE();
        return;
      }
      const { streams, epochOffsetMs } = socket;
      const frame = decode(response);
      if (!frame?.streamId) return;
      const stream = streams.get(frame.streamId);
      if (!stream) return;
      if (frame.type === 'error' || frame.type === 'end')
        drop(streams, frame.streamId);
      if (frame.type !== 'item') return;
      if (!stream.confirmed) {
        followed.set(stream.root, (followed.get(stream.root) ?? 0) + 1);
        stream.confirmed = true;
      }
      const events =
        frame.value?.type === 'snapshot'
          ? (frame.value.records ?? []).map(({ event }) => event)
          : [frame.value?.event];
      for (const event of events) {
        const data = event?.data;
        if (!event || !data) continue;
        if (event.type === 'turn/start') stream.started = data.turn;
        const run = active;
        if (
          !run?.requestId ||
          run.session !== stream.root ||
          run.endedMonoMs !== undefined
        )
          continue;
        if (
          event.type === 'user/message' &&
          data.source?.kind === 'user' &&
          data.source.rpcId === run.requestId
        ) {
          const turn = data.turn ?? stream.started;
          if (!Number.isSafeInteger(turn))
            recordAttemptError(run, 'unbound-native-turn');
          else if (run.turn !== undefined && run.turn !== turn)
            recordAttemptError(run, 'native-follow-replay-mismatch');
          else {
            run.turn = turn;
            run.adoptedFollow ??= {
              peerKey: socket.peerKey,
              streamKey: traceKey(frame.streamId),
              requestKey: traceKey(run.requestId),
            };
          }
        }
        if (run.turn === undefined || data.turn !== run.turn) continue;
        const observed = observeNativeFollowEvent(run.followedEvents, event);
        if (observed === 'conflict')
          recordAttemptError(run, 'native-follow-replay-mismatch');
        if (observed !== 'new') continue;
        if (event.type === 'tool/call') {
          if (
            !run.schedule ||
            data.name !== schedule.tool ||
            !/^[\w-]{1,128}(?:\|[\w-]{1,128})?$/u.test(data.callId ?? '') ||
            run.schedule.callId
          )
            recordAttemptError(run, 'unexpected-tool-call');
          else run.schedule.callId = data.callId;
        }
        if (event.type === 'tool/result' && run.schedule?.callId) {
          const message = data.message;
          const receipt = scheduleReceipt(
            message?.content,
            run.session,
            run.schedule.delaySeconds,
          );
          if (
            message?.toolCallId !== run.schedule.callId ||
            message.isError ||
            !receipt ||
            run.schedule.receipt ||
            epochOffsetMs === undefined
          )
            recordAttemptError(run, 'schedule-tool-receipt-unconfirmed');
          else {
            run.schedule.receipt = receipt;
            run.schedule.epochMs = epochOffsetMs + timestamp * 1000;
          }
        }
        if (event.type === 'assistant/message' && !data.interrupted) {
          const text = data.message?.content
            ?.filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('');
          if (text === run.output) run.assistant = true;
        }
        if (event.type === 'turn/end') {
          if (data.reason?.kind !== 'completed' || !run.assistant)
            recordAttemptError(run, 'native-turn-unconfirmed');
          run.endedMonoMs = monoMs();
          run.endedCursor = event.seq;
          run.endedStreamKey = createHash('sha256')
            .update(frame.streamId)
            .digest('hex')
            .slice(0, 24);
          if (epochOffsetMs !== undefined)
            run.endedEpochMs = epochOffsetMs + timestamp * 1000;
        }
      }
    },
  );
  cdp.on('Network.webSocketClosed', ({ requestId }) => {
    const socket = sockets.get(requestId);
    if (!socket) return;
    for (const [session, streams] of socket.roots) {
      wireClosures.push({
        session,
        closeCode: socket.closeCode,
        atMonoMs: monoMs(),
        peerKey: socket.peerKey,
        streamKeys: [...streams],
      });
    }
    if (wireClosures.length > 32)
      wireClosures.splice(0, wireClosures.length - 32);
    for (const key of socket.streams.keys()) drop(socket.streams, key);
    sockets.delete(requestId);
  });
  const promptFrame = (body: string | null | undefined) => {
    const outer = json<Invocation & { envelope?: string }>(body);
    const frame =
      engine === 'allrice' ? json<Invocation>(outer?.envelope) : outer;
    return frame?.method === 'session/prompt' ? frame : undefined;
  };
  const promptClocks = new Map<
    string,
    { run: Attempt; requestId: string; offset: number }
  >();
  cdp.on(
    'Network.requestWillBeSent',
    ({ requestId, request, timestamp, wallTime }) => {
      const run = active;
      if (!run || request.method !== 'POST' || !matchesRpc(request.url)) return;
      const prompt = promptFrame(request.postData)?.payload?.args?.request;
      if (prompt?.sessionId === run.session && prompt.requestId) {
        run.promptFollows ??= activeFollows(run.session);
        run.promptSent ??= {
          requestId: prompt.requestId,
          epochMs: wallTime * 1000,
        };
        promptClocks.set(requestId, {
          run,
          requestId: prompt.requestId,
          offset: (wallTime - timestamp) * 1000,
        });
      }
    },
  );
  cdp.on('Network.loadingFinished', ({ requestId, timestamp }) => {
    const clock = promptClocks.get(requestId);
    if (!clock) return;
    promptClocks.delete(requestId);
    if (!clock.run.ackReceipt)
      clock.run.ackReceipt = {
        requestId: clock.requestId,
        epochMs: clock.offset + timestamp * 1000,
      };
  });
  cdp.on('Network.loadingFailed', ({ requestId }) =>
    promptClocks.delete(requestId),
  );
  page.on('request', (request) => {
    const run = active;
    if (request.method() !== 'POST' || !matchesRpc(request.url())) return;
    const frame = promptFrame(request.postData());
    if (!frame && engine === 'allrice') return;
    const prompt = frame?.payload?.args?.request;
    if (
      !run ||
      run.request ||
      prompt?.sessionId !== run.session ||
      !idPattern.test(prompt.requestId ?? '') ||
      !frame?.rpcId
    ) {
      onUnexpectedPrompt();
      if (run) recordAttemptError(run, 'browser-prompt-scope-mismatch');
      return;
    }
    run.request = request;
    run.requestId = prompt.requestId;
    run.rpcId = frame.rpcId;
    if (
      prompt.content?.length !== 1 ||
      prompt.content[0]?.type !== 'text' ||
      prompt.content[0].text !== run.prompt
    ) {
      onUnexpectedPrompt();
      recordAttemptError(run, 'browser-prompt-scope-mismatch');
    }
  });
  page.on('response', (response: BrowserResponse) => {
    const run = active;
    if (!run || run.request !== response.request()) return;
    void response.json().then(
      (payload: {
        type?: string;
        rpcId?: string;
        result?: { ok?: boolean; value?: { accepted?: boolean } };
      }) => {
        if (
          !response.ok() ||
          payload.type !== 'server-response' ||
          payload.rpcId !== run.rpcId ||
          payload.result?.ok !== true ||
          payload.result.value?.accepted !== true
        )
          recordAttemptError(run, 'native-ack-unconfirmed');
        else run.ackConfirmed = true;
      },
      () => {
        recordAttemptError(run, 'native-ack-unreadable');
      },
    );
  });
  page.on('requestfailed', (request) => {
    if (active && active.request === request) {
      const code = request.failure()?.errorText;
      if (code && /^net::ERR_[A-Z_]+$/u.test(code))
        active.requestFailure = code;
      recordAttemptError(active, 'native-prompt-disconnected');
    }
  });
  return {
    ready: (session: string) => (followed.get(session) ?? 0) > 0,
    evidence(session: string) {
      return {
        followed: this.ready(session),
        follows: activeFollows(session),
        promptFollows:
          active?.session === session ? active.promptFollows : undefined,
        adoptedFollow:
          active?.session === session ? active.adoptedFollow : undefined,
        closed: wireClosures
          .filter((entry) => entry.session === session)
          .map(({ closeCode, atMonoMs, peerKey, streamKeys }) => ({
            closeCode,
            atMonoMs,
            peerKey,
            streamKeys,
          })),
      };
    },
    account(session: string) {
      return [...sockets.values()].find(({ streams }) =>
        [...streams.values()].some(
          ({ root, confirmed }) => root === session && confirmed,
        ),
      )?.url.searchParams;
    },
    begin(
      session: string,
      prompt: string,
      output: string,
      delaySeconds?: number,
    ) {
      check(!active, 'browser-attempt-already-active');
      const run: Attempt = {
        session,
        prompt,
        output,
        followedEvents: new Map(),
        assistant: false,
        ...(delaySeconds !== undefined && { schedule: { delaySeconds } }),
      };
      active = run;
      return run;
    },
    end() {
      active = undefined;
    },
  };
}

export async function openLane(
  browser: Browser,
  network: BrowserNetwork,
  engine: Engine,
  target: Target,
  paintProbe: string,
  signal: AbortSignal,
  onUnexpectedPrompt: () => void,
  openingSignal: AbortSignal = signal,
  observeRestart?: RestartObserver,
) {
  const origin = loopbackOrigin(target.origin);
  const creation = AbortSignal.any([
    openingSignal,
    AbortSignal.timeout(15_000),
  ]);
  const context = await withBrowserDeadline(
    () => {},
    creation,
    () =>
      browser.newContext({ ...browserSettings, proxy: network.proxy(origin) }),
  );
  let closing: ReturnType<BrowserContext['close']> | undefined;
  const close = () =>
    (closing ??= closeBefore(
      () => context.close(),
      5_000,
      'browser-context-close-unconfirmed',
    ));
  const cancel = () => void close().catch(() => {});
  signal.addEventListener('abort', cancel, { once: true });
  context.once('close', () => signal.removeEventListener('abort', cancel));
  try {
    const startup = AbortSignal.any([
      openingSignal,
      AbortSignal.timeout(120_000),
    ]);
    const { page, wire } = await restartStep(
      observeRestart,
      'browser-navigation',
      () =>
        withBrowserDeadline(cancel, startup, async () => {
          await context.addInitScript({ content: paintProbe });
          const page = await context.newPage();
          page.setDefaultTimeout(15_000);
          page.setDefaultNavigationTimeout(90_000);
          const cdp = await context.newCDPSession(page);
          const wire = watchWire(page, cdp, engine, origin, onUnexpectedPrompt);
          await cdp.send('Network.enable', { maxPostDataSize: 16_384 });
          await page.bringToFront();
          await target.open(page, startup);
          return { page, wire };
        }),
    );
    check(new URL(page.url()).origin === origin, 'browser-origin-mismatch');
    const input = page.locator(editable + ':visible');
    await restartStep(observeRestart, 'browser-editor', () =>
      withBrowserDeadline(cancel, openingSignal, () =>
        input.waitFor({ state: 'visible', timeout: 240_000 }),
      ),
    );
    const currentSession = async () => {
      const sessions = await input.evaluateAll((nodes) =>
        nodes.map((node) =>
          node
            .closest('[data-conversation-session]')
            ?.getAttribute('data-conversation-session'),
        ),
      );
      return sessions.length === 1 ? sessions[0] : undefined;
    };
    async function followedSession(previous?: string) {
      const connected = AbortSignal.any([
        openingSignal,
        AbortSignal.timeout(35_000),
      ]);
      for (;;) {
        connected.throwIfAborted();
        const id = await withBrowserDeadline(cancel, connected, currentSession);
        if (id && id !== previous && idPattern.test(id) && wire.ready(id))
          return id;
        await delay(35, undefined, { signal: connected });
      }
    }
    let session = await restartStep(
      observeRestart,
      'browser-ws',
      followedSession,
    );
    let used = false;
    let scheduleBinding: ReturnType<Page['exposeBinding']> | undefined;
    let scheduleBatch:
      | { id: string; receive(mark: ScheduleBrowserMark): void | Promise<void> }
      | undefined;
    return {
      page,
      context,
      close,
      get session() {
        return session;
      },
      target,
      async retireSchedules(
        requests: readonly { session: string; receipt: ScheduleReceipt }[],
        deadline: AbortSignal,
      ) {
        const scope = wire.account(session);
        const accountId = scope?.get('accountId');
        const organizationId = scope?.get('organizationId');
        const workspaceId = scope?.get('workspaceId');
        const personId = target.personId;
        check(
          engine === 'allrice' &&
            accountId &&
            organizationId &&
            workspaceId &&
            personId &&
            requests.every(
              ({ session, receipt }) =>
                idPattern.test(session) && idPattern.test(receipt.id),
            ),
          'schedule-cleanup-scope-unconfirmed',
        );
        for (const { session, receipt } of requests) {
          const result = await withBrowserDeadline(cancel, deadline, () =>
            page.evaluate(
              async ({
                origin,
                accountId,
                organizationId,
                workspaceId,
                personId,
                sessionId,
                id,
              }) => {
                if (location.origin !== origin)
                  throw Error('BENCH_SCHEDULE_ORIGIN');
                async function invoke(
                  method: 'schedule/list' | 'schedule/delete',
                  request: object,
                ) {
                  const rpcId = crypto.randomUUID();
                  const response = await fetch('/api/v1/d-entry/account/rpc', {
                    method: 'POST',
                    redirect: 'error',
                    cache: 'no-store',
                    credentials: 'same-origin',
                    signal: AbortSignal.timeout(10_000),
                    headers: {
                      'content-type': 'application/json',
                      'x-allrice-organization-id': organizationId,
                      'x-allrice-workspace-id': workspaceId,
                      'x-allrice-expected-viewer-id': personId,
                    },
                    body: JSON.stringify({
                      accountId,
                      endpoint: method,
                      envelope: JSON.stringify({
                        type: 'client-request',
                        method,
                        rpcId,
                        payload: { args: { request } },
                      }),
                    }),
                  });
                  if (!response.ok) {
                    await response.arrayBuffer();
                    throw Error('BENCH_SCHEDULE_CLEANUP_HTTP');
                  }
                  const frame = await response.json();
                  if (
                    frame?.type !== 'server-response' ||
                    frame.rpcId !== rpcId ||
                    frame.result?.ok !== true
                  )
                    throw Error('BENCH_SCHEDULE_CLEANUP_RECEIPT');
                  return frame.result.value;
                }
                const before = await invoke('schedule/list', { sessionId });
                if (
                  !Array.isArray(before) ||
                  before.filter(
                    (task) => task?.id === id && task.sessionId === sessionId,
                  ).length !== 1
                )
                  return false;
                const removed = await invoke('schedule/delete', {
                  sessionId,
                  id,
                });
                if (removed?.deleted !== true) return false;
                const after = await invoke('schedule/list', { sessionId });
                return (
                  Array.isArray(after) && after.every((task) => task?.id !== id)
                );
              },
              {
                origin,
                accountId,
                organizationId,
                workspaceId,
                personId,
                sessionId: session,
                id: receipt.id,
              },
            ),
          );
          check(result, 'schedule-cleanup-readback-unconfirmed');
        }
      },
      async readSchedules(
        requests: readonly { session: string; receipt?: ScheduleReceipt }[],
        timeoutMs: number,
        observeFirstDispatch?: (startedEpochMs: number) => Promise<void>,
      ) {
        const scope = wire.account(session);
        const accountId = scope?.get('accountId');
        const organizationId = scope?.get('organizationId');
        const workspaceId = scope?.get('workspaceId');
        check(
          requests.every((request) => idPattern.test(request.session)) &&
            (engine === 'native-dsh' ||
              (accountId && organizationId && workspaceId && target.personId)),
          'schedule-read-scope-unconfirmed',
        );
        check(!scheduleBatch, 'schedule-read-already-active');
        check(!closing, 'schedule-read-context-closing');
        const id = randomUUID();
        let dispatch:
          Extract<ScheduleBrowserMark, { kind: 'dispatch' }> | undefined;
        const settled = new Map<number, BrowserScheduleRead>();
        const errors = new Map<
          number,
          Extract<ScheduleBrowserMark, { kind: 'failure' }>['read']
        >();
        scheduleBatch = {
          id,
          receive(mark) {
            if (mark.kind === 'dispatch') {
              dispatch = mark;
              if (mark.starts[0] !== undefined)
                return observeFirstDispatch?.(mark.starts[0]);
            } else if (mark.kind === 'failure')
              errors.set(mark.index, mark.read);
            else settled.set(mark.index, mark.read);
          },
        };
        let interrupted: string | undefined;
        let interruptedAt: number | undefined;
        let closeUnconfirmed = false;
        try {
          await withBrowserDeadline(
            cancel,
            AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
            () =>
              (scheduleBinding ??= page.exposeBinding(
                '__bench42ScheduleRead',
                ({ frame }, batchId: string, mark: ScheduleBrowserMark) => {
                  if (
                    frame === page.mainFrame() &&
                    scheduleBatch?.id === batchId
                  )
                    return scheduleBatch.receive(mark);
                },
              )),
          );
          const cutoff = AbortSignal.any([
            signal,
            AbortSignal.timeout(timeoutMs + 2000),
          ]);
          await withBrowserDeadline(cancel, cutoff, () =>
            page.evaluate(
              async ({
                origin,
                engine,
                roots,
                accountId,
                organizationId,
                workspaceId,
                personId,
                timeoutMs,
                id,
              }) => {
                if (location.origin !== origin)
                  throw Error('BENCH_SCHEDULE_ORIGIN');
                const method = 'schedule/list';
                const starts: number[] = [];
                const pending = roots.map(async (root, index) => {
                  const rpcId = crypto.randomUUID();
                  const envelope = JSON.stringify({
                    type: 'client-request',
                    method,
                    rpcId,
                    payload: { args: { request: { sessionId: root } } },
                  });
                  const allrice = engine === 'allrice';
                  const deadline = AbortSignal.timeout(timeoutMs);
                  const started = performance.now();
                  const startedEpochMs = performance.timeOrigin + started;
                  starts.push(startedEpochMs);
                  let failure: string | undefined;
                  let failedEpochMs: number | undefined;
                  let rows: unknown;
                  try {
                    const response = await fetch(
                      allrice
                        ? '/api/v1/d-entry/account/rpc'
                        : '/api/' + method,
                      {
                        method: 'POST',
                        redirect: 'error',
                        cache: 'no-store',
                        credentials: 'same-origin',
                        signal: deadline,
                        headers: {
                          'content-type': 'application/json',
                          ...(allrice && {
                            'x-allrice-organization-id': organizationId!,
                            'x-allrice-workspace-id': workspaceId!,
                            'x-allrice-expected-viewer-id': personId!,
                          }),
                        },
                        body: allrice
                          ? JSON.stringify({
                              accountId,
                              endpoint: method,
                              envelope,
                            })
                          : envelope,
                      },
                    );
                    if (!response.ok) {
                      failure = 'schedule-read-http-' + response.status;
                      failedEpochMs =
                        performance.timeOrigin + performance.now();
                      await window.__bench42ScheduleRead(id, {
                        kind: 'failure',
                        index,
                        read: {
                          failure,
                          failedEpochMs,
                          startedEpochMs,
                        },
                      });
                      await response.arrayBuffer();
                    } else {
                      const frame = await response.json();
                      if (
                        frame?.type === 'server-response' &&
                        frame.rpcId === rpcId &&
                        frame.result?.ok === true
                      )
                        rows = frame.result.value;
                      else failure = 'schedule-read-rpc-unconfirmed';
                    }
                  } catch {
                    failure ??= deadline.aborted
                      ? 'timeout'
                      : 'schedule-read-transport-unconfirmed';
                  }
                  const elapsedMs = performance.now() - started;
                  const endedEpochMs = startedEpochMs + elapsedMs;
                  await window.__bench42ScheduleRead(id, {
                    kind: 'settled',
                    index,
                    read: {
                      rows,
                      failure,
                      failedEpochMs: failure
                        ? (failedEpochMs ?? endedEpochMs)
                        : undefined,
                      elapsedMs,
                      startedEpochMs,
                      endedEpochMs,
                    },
                  });
                });
                // All fetches begin in this one task, before any response continuation.
                await window.__bench42ScheduleRead(id, {
                  kind: 'dispatch',
                  starts,
                  throughEpochMs: performance.timeOrigin + performance.now(),
                });
                await Promise.all(pending);
              },
              {
                origin,
                engine,
                roots: requests.map((request) => request.session),
                accountId,
                organizationId,
                workspaceId,
                personId: target.personId,
                timeoutMs,
                id,
              },
            ),
          );
        } catch (error) {
          interrupted = failureCode(error);
          interruptedAt = Date.now();
          try {
            await close();
          } catch {
            closeUnconfirmed = true;
          }
        } finally {
          scheduleBatch = undefined;
        }
        const reads = requests.map(
          ({ session, receipt }, index): ScheduleRead | undefined => {
            const read = settled.get(index);
            if (!read) {
              const reported = errors.get(index);
              const startedEpochMs =
                reported?.startedEpochMs ?? dispatch?.starts[index];
              return startedEpochMs === undefined
                ? undefined
                : {
                    startedEpochMs,
                    activeThroughEpochMs: dispatch?.throughEpochMs,
                    failure:
                      reported?.failure ??
                      interrupted ??
                      'schedule-read-observation-incomplete',
                    failedEpochMs:
                      reported?.failedEpochMs ?? interruptedAt ?? Date.now(),
                  };
            }
            const { rows, ...interval } = read;
            if (interval.failure) return interval;
            let failure: string;
            if (!receipt) failure = 'schedule-receipt-binding-unconfirmed';
            else if (Date.parse(receipt.scheduledAt) <= interval.endedEpochMs)
              failure = 'schedule-due-before-verification';
            else {
              try {
                return {
                  ...interval,
                  count: verifyScheduleList(rows, session, receipt),
                };
              } catch (error) {
                failure = failureCode(error);
              }
            }
            return {
              ...interval,
              failure,
              failedEpochMs: interval.endedEpochMs,
            };
          },
        );
        return { reads, interruption: interrupted, closeUnconfirmed };
      },
      async prepare(
        prompt: string,
        expected: string,
        createRoot: boolean,
        evidence: PreparationEvidence,
        delaySeconds?: number,
        observe?: LaneObservation,
      ) {
        await withBrowserDeadline(
          cancel,
          AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
          () => page.bringToFront(),
        );
        if (createRoot || used) {
          const before = session;
          const name =
            engine === 'allrice' ? /^和 .+ 开新会话$/u : /^新建会话$/u;
          await page
            .getByRole('button', { name })
            .filter({ visible: true })
            .first()
            .click();
          session = await followedSession(before);
        }
        used = true;
        const bound = session;
        const root = page.locator(
          '[data-conversation-session="' + bound + '"]',
        );
        const editor = root.locator(editable + ':visible');
        const send = root.getByRole('button', {
          name: '发送消息',
          exact: true,
        });
        const sessionKey = createHash('sha256')
          .update(bound)
          .digest('hex')
          .slice(0, 24);
        const prepared = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
        await withBrowserDeadline(cancel, prepared, async () => {
          await editor.click();
          for (;;) {
            prepared.throwIfAborted();
            evidence.draftMatches = (await editor.textContent()) === prompt;
            if (!evidence.draftMatches) {
              await editor.press('ControlOrMeta+a');
              await page.keyboard.type(prompt);
              evidence.draftMatches = (await editor.textContent()) === prompt;
            }
            evidence.sendEnabled = await send.isEnabled();
            if (evidence.draftMatches && evidence.sendEnabled) {
              observe?.('trial.start', {
                sessionKey,
                ...evidence,
                ...wire.evidence(bound),
              });
              try {
                const button = await send.elementHandle();
                try {
                  if (observe)
                    await button.evaluate((node) => {
                      window.__bench42TrialButton = node;
                    });
                  await button.click({ trial: true });
                } finally {
                  await button.dispose();
                }
              } catch (error) {
                observe?.('trial.error', {
                  sessionKey,
                  ...clickFailure(error),
                  ...wire.evidence(bound),
                });
                throw error;
              }
              evidence.draftMatches = (await editor.textContent()) === prompt;
              observe?.('trial.return', {
                sessionKey,
                ...evidence,
                ...wire.evidence(bound),
              });
              if (evidence.draftMatches) break;
            }
            await delay(75, undefined, { signal: prepared });
          }
          await send.evaluate(
            (button, config) => {
              if (config.observe) {
                const trial = window.__bench42TrialButton;
                window.__bench42Action = undefined;
                window.__bench42ActionListener?.abort();
                const listener = new AbortController();
                window.__bench42ActionListener = listener;
                document.addEventListener(
                  'click',
                  (event) => {
                    const target =
                      event.target instanceof Element
                        ? event.target.closest('button')
                        : null;
                    if (!event.isTrusted || !target || window.__bench42Action)
                      return;
                    if (
                      target
                        .closest('[data-conversation-session]')
                        ?.getAttribute('data-conversation-session') !==
                      config.session
                    )
                      return;
                    if (
                      target !== button &&
                      target.getAttribute('aria-label') !== '发送消息' &&
                      target.textContent?.trim() !== '发送消息'
                    )
                      return;
                    window.__bench42Action = {
                      atEpochMs: performance.timeOrigin + performance.now(),
                      sameNode: target === trial,
                      inRoot: true,
                    };
                  },
                  { capture: true, signal: listener.signal },
                );
              }
              window.__bench42Paint.arm(button, config);
            },
            {
              session: bound,
              expected,
              observe: observe !== undefined,
              ...(delaySeconds !== undefined && { schedule: schedule.title }),
            },
          );
        });
        const attempt = wire.begin(bound, prompt, expected, delaySeconds);
        const inspect = () =>
          root
            .evaluateAll(
              (roots, { editable, prompt }) => {
                const root = roots[0];
                const editor = root?.querySelector(editable);
                const composer = root?.querySelector('[data-composer-input]');
                const button = [
                  ...(root?.querySelectorAll('button') ?? []),
                ].find(
                  (node) =>
                    node === window.__bench42TrialButton ||
                    node.getAttribute('aria-label') === '发送消息' ||
                    node.textContent?.trim() === '发送消息',
                );
                return {
                  rootCount: roots.length,
                  editorPresent: !!editor,
                  composerPresent: !!composer,
                  workspaceTrigger:
                    composer?.getAttribute('aria-haspopup') === 'menu',
                  composerDisabled:
                    composer?.getAttribute('aria-disabled') === 'true',
                  composerPhase: composer?.getAttribute('data-phase'),
                  composerOpening:
                    composer?.getAttribute('data-placeholder') ===
                    '正在打开会话…',
                  draftMatches: editor?.textContent === prompt,
                  buttonPresent: !!button,
                  trialButtonConnected:
                    window.__bench42TrialButton?.isConnected,
                  replaced: !!button && button !== window.__bench42TrialButton,
                  disabled:
                    button?.disabled ||
                    button?.getAttribute('aria-disabled') === 'true',
                  trustedClick: window.__bench42Action,
                };
              },
              { editable, prompt },
            )
            .catch(() => ({ pageStateUnavailable: true }));
        let lastPaint: Paint | undefined;
        let paintTurn: number | undefined;
        const snapshot = (): BrowserMarks | undefined => {
          if (!lastPaint) return;
          const dom = lastPaint;
          const paintBound =
            paintTurn !== undefined && paintTurn === attempt.turn;
          const painted = paintBound ? dom.finishedPaintMs : undefined;
          const terminal =
            attempt.endedEpochMs === undefined
              ? undefined
              : attempt.endedEpochMs - dom.actionEpochMs;
          const ack = attempt.ackReceipt;
          const sent = attempt.promptSent;
          return {
            ...dom,
            firstTextMs: paintBound ? dom.firstTextMs : undefined,
            finishedPaintMs: painted,
            ...(attempt.schedule && {
              schedule: {
                ...(attempt.schedule.receipt &&
                  attempt.schedule.epochMs !== undefined && {
                    receipt: {
                      ...attempt.schedule.receipt,
                      toolCallId: attempt.schedule.callId!,
                      elapsedMs: attempt.schedule.epochMs - dom.actionEpochMs,
                    },
                  }),
                paintedMs: paintBound ? dom.schedulePaintedMs : undefined,
              },
            }),
            promptEpochMs:
              sent && sent.requestId === attempt.requestId
                ? sent.epochMs
                : undefined,
            nativeTurnBound: attempt.turn !== undefined,
            nativeTerminalMonoMs: attempt.endedMonoMs,
            nativeTerminalCursor: attempt.endedCursor,
            nativeTerminalStreamKey: attempt.endedStreamKey,
            nativeTerminalElapsedMs: terminal,
            finishedMs:
              attempt.error || painted === undefined || terminal === undefined
                ? undefined
                : Math.max(painted, terminal),
            ackMs:
              attempt.ackConfirmed && ack && ack.requestId === attempt.requestId
                ? ack.epochMs - dom.actionEpochMs
                : undefined,
          };
        };
        const marks = async (deadline: AbortSignal) => {
          const turn = attempt.turn;
          const dom = await withBrowserDeadline(cancel, deadline, () =>
            page.evaluate((turn) => window.__bench42Paint.read(turn), turn),
          );
          if (dom) {
            lastPaint = dom;
            paintTurn = turn;
          }
          return snapshot();
        };
        return {
          attempt,
          session: bound,
          marks,
          snapshot,
          wireEvidence: () => wire.evidence(bound),
          async click(timeoutMs: number) {
            if (!observe) return send.click({ timeout: timeoutMs });
            const before = inspect();
            observe('click.begin', { sessionKey, ...wire.evidence(bound) });
            try {
              await send.click({ timeout: timeoutMs });
            } catch (error) {
              observe('click.error', {
                sessionKey,
                ...clickFailure(error),
                before: await before,
                after: await inspect(),
                ...wire.evidence(bound),
              });
              throw error;
            }
            observe('click.return', {
              sessionKey,
              before: await before,
              after: await inspect(),
              ...wire.evidence(bound),
            });
          },
          async end() {
            wire.end();
            await withBrowserDeadline(cancel, AbortSignal.timeout(2_000), () =>
              page.evaluate(() => {
                window.__bench42ActionListener?.abort();
                window.__bench42Paint.stop();
              }),
            ).catch(() => {});
            await closing;
          },
        };
      },
    };
  } catch (error) {
    try {
      await observeRestart?.('browser-open', 'error', {
        failure: failureCode(error),
      });
    } finally {
      await close().catch(() => {});
    }
    throw error;
  }
}

export type Lane = Awaited<ReturnType<typeof openLane>>;
