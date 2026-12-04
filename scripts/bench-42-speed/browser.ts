import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { addAbortListener } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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
  idPattern,
  loopbackOrigin,
} from './contracts.ts';
import type { Engine } from './contracts.ts';
import type { BrowserMarks, PreparationEvidence } from './bench-42-report.ts';
import type { Target } from './owner.ts';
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
>;
type DomState = {
  arm(button: Element, config: { session: string; expected: string }): void;
  read(turn?: number): Paint | undefined;
  stop(): void;
};

declare global {
  interface Window {
    __bench42Paint: DomState;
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
  type: string;
  data?: {
    turn?: number;
    source?: { kind: string; rpcId?: string };
    reason?: { kind: string };
    interrupted?: boolean;
    message?: { content?: { type: string; text?: string }[] };
  };
};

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
  endedEpochMs?: number;
  turn?: number;
  error?: string;
  assistant: boolean;
};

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
  type Subscription = { root: string; started?: number; confirmed: boolean };
  const sockets = new Map<
    string,
    {
      streams: Map<string, Subscription>;
      epochOffsetMs?: number;
    }
  >();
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
      sockets.set(requestId, { streams: new Map() });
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
    const streams = sockets.get(requestId)?.streams;
    if (!streams) return;
    const frame = decode(response);
    if (!frame?.streamId) return;
    if (frame.type === 'cancel' || frame.type === 'end')
      drop(streams, frame.streamId);
    const address = frame.payload?.args?.request?.address;
    if (
      frame.type === 'open' &&
      frame.endpoint === 'session/follow' &&
      address?.kind === 'session'
    )
      streams.set(frame.streamId, {
        root: address.sessionId,
        confirmed: false,
      });
  });
  cdp.on(
    'Network.webSocketFrameReceived',
    ({ requestId, response, timestamp }) => {
      const socket = sockets.get(requestId);
      if (!socket) return;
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
          if (!Number.isSafeInteger(turn)) run.error = 'unbound-native-turn';
          else run.turn = turn;
        }
        if (run.turn === undefined || data.turn !== run.turn) continue;
        if (event.type === 'tool/call') run.error = 'unexpected-tool-call';
        if (event.type === 'assistant/message' && !data.interrupted) {
          const text = data.message?.content
            ?.filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('');
          if (text === run.output) run.assistant = true;
        }
        if (event.type === 'turn/end') {
          if (data.reason?.kind !== 'completed' || !run.assistant)
            run.error = 'native-turn-unconfirmed';
          run.endedMonoMs = monoMs();
          if (epochOffsetMs !== undefined)
            run.endedEpochMs = epochOffsetMs + timestamp * 1000;
        }
      }
    },
  );
  cdp.on('Network.webSocketClosed', ({ requestId }) => {
    const socket = sockets.get(requestId);
    if (!socket) return;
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
      if (run) run.error ??= 'browser-prompt-scope-mismatch';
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
      run.error = 'browser-prompt-scope-mismatch';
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
          run.error = 'native-ack-unconfirmed';
        else run.ackConfirmed = true;
      },
      () => {
        run.error = 'native-ack-unreadable';
      },
    );
  });
  page.on('requestfailed', (request) => {
    if (active && active.request === request)
      active.error = 'native-prompt-disconnected';
  });
  return {
    ready: (session: string) => (followed.get(session) ?? 0) > 0,
    begin(session: string, prompt: string, output: string) {
      check(!active, 'browser-attempt-already-active');
      const run: Attempt = { session, prompt, output, assistant: false };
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
) {
  const origin = loopbackOrigin(target.origin);
  const creation = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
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
    const startup = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
    const { page, wire } = await withBrowserDeadline(
      cancel,
      startup,
      async () => {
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
      },
    );
    check(new URL(page.url()).origin === origin, 'browser-origin-mismatch');
    const input = page.locator(editable + ':visible');
    await input.waitFor({ state: 'visible', timeout: 240_000 });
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
      const connected = AbortSignal.any([signal, AbortSignal.timeout(35_000)]);
      for (;;) {
        connected.throwIfAborted();
        const id = await withBrowserDeadline(cancel, connected, currentSession);
        if (id && id !== previous && idPattern.test(id) && wire.ready(id))
          return id;
        await delay(35, undefined, { signal: connected });
      }
    }
    let session = await followedSession();
    let used = false;
    return {
      page,
      context,
      close,
      get session() {
        return session;
      },
      target,
      async prepare(
        prompt: string,
        expected: string,
        createRoot: boolean,
        evidence: PreparationEvidence,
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
              await send.click({ trial: true });
              evidence.draftMatches = (await editor.textContent()) === prompt;
              if (evidence.draftMatches) break;
            }
            await delay(75, undefined, { signal: prepared });
          }
          await send.evaluate(
            (button, config) => window.__bench42Paint.arm(button, config),
            { session: bound, expected },
          );
        });
        const attempt = wire.begin(bound, prompt, expected);
        const marks = async (
          deadline: AbortSignal,
        ): Promise<BrowserMarks | undefined> => {
          const turn = attempt.turn;
          const dom = await withBrowserDeadline(cancel, deadline, () =>
            page.evaluate((turn) => window.__bench42Paint.read(turn), turn),
          );
          if (!dom) return;
          const terminal =
            attempt.endedEpochMs === undefined
              ? undefined
              : attempt.endedEpochMs - dom.actionEpochMs;
          const ack = attempt.ackReceipt;
          const sent = attempt.promptSent;
          return {
            ...dom,
            promptEpochMs:
              sent && sent.requestId === attempt.requestId
                ? sent.epochMs
                : undefined,
            nativeTurnBound: turn !== undefined,
            nativeTerminalMonoMs: attempt.endedMonoMs,
            nativeTerminalElapsedMs: terminal,
            finishedMs:
              attempt.error ||
              dom.finishedPaintMs === undefined ||
              terminal === undefined
                ? undefined
                : Math.max(dom.finishedPaintMs, terminal),
            ackMs:
              attempt.ackConfirmed && ack && ack.requestId === attempt.requestId
                ? ack.epochMs - dom.actionEpochMs
                : undefined,
          };
        };
        return {
          attempt,
          session: bound,
          marks,
          click: (timeoutMs: number) => send.click({ timeout: timeoutMs }),
          async end() {
            wire.end();
            await withBrowserDeadline(cancel, AbortSignal.timeout(2_000), () =>
              page.evaluate(() => window.__bench42Paint.stop()),
            ).catch(() => {});
            await closing;
          },
        };
      },
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

export type Lane = Awaited<ReturnType<typeof openLane>>;
