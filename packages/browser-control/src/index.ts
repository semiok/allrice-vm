import { createHash, randomUUID } from 'node:crypto';
export { verifyStaticBrowser } from './static-verification.ts';
import type {
  Browser,
  BrowserContext,
  CDPSession,
  ElementHandle,
  Request,
} from 'playwright-core';
import {
  BrowserObservationSchema,
  browserObservationLifetimeMs,
  reservedLocalPreviewUrl,
  runtimeContractEqual,
  StaticBrowserDocumentSchema,
  staticBrowserDocumentUrl,
  reservedStaticBrowserUrl,
  type StaticBrowserDocument,
  type BrowserAction,
  type BrowserObservation,
  type BrowserProfile,
  type SidebarBrowserInput,
} from '@allrice/contracts';
const hash = (value: string | Buffer) =>
  `sha256:${createHash('sha256').update(value).digest('hex')}`;
export const browserObservationUrl = (value: string) => {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || u.protocol === 'http:'
      ? u.origin + u.pathname
      : 'about:blank';
  } catch {
    return 'about:blank';
  }
};
const safeUrl = browserObservationUrl;
export type BrowserRequestEffect = {
  url: string;
  urlDigest: string;
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  bodyDigest: string;
  bodyBytes: number;
};
export type BrowserDriverOptions = {
  profileId: string;
  profile: BrowserProfile;
  /** Trusted target adapter only, never model/UI supplied. */
  authorizeUrl: (url: string) => boolean | Promise<boolean>;
  /** Called immediately before every request, including all redirects/subresources. */
  assertCurrent: () => Promise<void>;
  requestApproval: (
    effect: BrowserRequestEffect,
  ) => Promise<{ complete: (confirmed: boolean) => Promise<void> }>;
  requestSent: () => void;
  /** Synchronous ownership reservation before any asynchronous request checks. */
  requestStarted: () => () => void;
  /** Trusted, authenticated immutable artifact adapter. This context has no
   * network, cookies, uploads/downloads, live service or user filesystem. */
  staticDocument?: StaticBrowserDocument;
  /** Trusted live owner. Returns only while the exact human fence is current. */
  assertHuman?: () => Promise<void>;
  assertModelObservation?: (fence: number) => void;
  onAgentPoint?: (point: { x: number; y: number }) => void;
  /** P23 trusted process adapter only. Reserved origins NEVER fall back to
   * normal network/DNS, and this hook runs after the same current-authority
   * and exact write-request approval gates as ordinary browser traffic. */
  localPreviewRelay?: (request: {
    url: string;
    method: string;
    headers: Record<string, string>;
    body: Buffer;
  }) => Promise<{
    status: number;
    headers: Record<string, string>;
    body: Buffer;
  }>;
};
export type BrowserDriver = {
  observe: (
    fence: number,
  ) => Promise<{ observation: BrowserObservation; screenshot: Buffer }>;
  perform: (
    action: BrowserAction,
    observation: BrowserObservation | null,
    input?: Buffer,
  ) => Promise<{
    download?: { bytes: Buffer; name: string; mediaType: string };
  }>;
  close: () => Promise<void>;
};

export type BrowserScreencastFrame = {
  data: Buffer;
  timestamp: number;
  viewportWidth: number;
  viewportHeight: number;
};

export type LiveBrowserDriver = BrowserDriver & {
  observeText: (fence: number) => Promise<BrowserObservation>;
  startScreencast: (
    onFrame: (frame: BrowserScreencastFrame) => void,
  ) => Promise<void>;
  stopScreencast: () => Promise<void>;
  needsLogin: () => Promise<boolean>;
  input: (event: SidebarBrowserInput) => Promise<void>;
  clearInput: () => Promise<void>;
  prepareForReturn: () => Promise<void>;
  address: () => string;
  siteOrigin: () => string | null;
  loginCookies: (
    origin: string,
  ) => Promise<Awaited<ReturnType<BrowserContext['cookies']>>>;
};

/** Pure renderer: no DB, no browser attachment, no network-policy defaults. */
export async function createControlledBrowserRenderer(
  context: BrowserContext,
  browser: Browser,
  options: BrowserDriverOptions,
  closeProxy: () => Promise<void>,
): Promise<LiveBrowserDriver> {
  const staticDocument = options.staticDocument
    ? StaticBrowserDocumentSchema.parse(options.staticDocument)
    : null;
  const staticBytes = staticDocument
    ? Buffer.from(staticDocument.contentBase64, 'base64')
    : null;
  const staticUrl = staticDocument
    ? staticBrowserDocumentUrl(staticDocument.target)
    : null;
  if (
    staticDocument &&
    staticBytes &&
    (staticBytes.toString('base64') !== staticDocument.contentBase64 ||
      staticBytes.length !== staticDocument.target.sizeBytes ||
      hash(staticBytes) !== staticDocument.target.checksum ||
      options.profile.allowHumanCredentials ||
      options.profile.allowUploads ||
      options.profile.allowDownloads)
  )
    throw Error('STATIC_BROWSER_DOCUMENT_INVALID');
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.setDefaultNavigationTimeout(15000);
  let closed = false,
    revision = 0,
    requestCount = 0,
    observedDomDigest = '';
  let closing: Promise<void> | undefined;
  let stream: symbol | undefined;
  let streamTransition = Promise.resolve();
  let cdp: CDPSession | undefined;
  let imeActive = false;
  let loginSubmission: { url: string; expires: number } | undefined;
  let submissionRequest: Request | undefined;
  const transientRedactions: string[] = [];
  let privateDraft = '';
  let privateDraftLongest = '';
  let privateInputOverflow = false;
  let privateInputPattern: RegExp | undefined;
  const redact = (value: string) =>
    privateInputPattern
      ? value.replace(privateInputPattern, '[private input]')
      : value;
  function siteOrigin() {
    const url = new URL(page.url());
    return url.protocol === 'https:' ? url.origin : null;
  }
  function address() {
    const url = safeUrl(page.url());
    if (!options.assertHuman) return redact(url);
    if (
      (!privateDraftLongest &&
        !transientRedactions.length &&
        !privateInputOverflow) ||
      url === 'about:blank'
    )
      return url;
    // A private submission may put encoded credentials in its path. Retain
    // the site identity for login consent and omit the path after private input.
    return new URL(url).origin;
  }
  function recordPrivateValues(values: string[]) {
    for (const value of values) {
      if (!value || transientRedactions.includes(value)) continue;
      if (value.length > 4096 || transientRedactions.length >= 128) {
        privateInputOverflow = true;
        break;
      }
      transientRedactions.push(value);
      privateInputPattern = undefined;
    }
    if (!privateInputPattern && transientRedactions.length) {
      transientRedactions.sort((left, right) => right.length - left.length);
      privateInputPattern = new RegExp(
        transientRedactions
          .map((value) => value.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'))
          .join('|'),
        'g',
      );
    }
  }
  const elements = new Map<string, ElementHandle<HTMLElement | SVGElement>>();
  let currentObservation: BrowserObservation | null = null;
  const networkSettlers = new WeakMap<
    Request,
    (confirmed: boolean) => Promise<void>
  >();
  const completedRequests = new WeakSet<Request>();
  context.on('requestfinished', (request) => {
    if (submissionRequest === request) submissionRequest = undefined;
    completedRequests.add(request);
    void networkSettlers.get(request)?.(true);
    networkSettlers.delete(request);
  });
  context.on('requestfailed', (request) => {
    if (submissionRequest === request) submissionRequest = undefined;
    completedRequests.add(request);
    void networkSettlers.get(request)?.(false);
    networkSettlers.delete(request);
  });
  context.on('page', (p) => {
    if (p !== page) void p.close().catch(() => undefined);
  });
  await context.routeWebSocket(/.*/, (ws) =>
    ws.close({ code: 1008, reason: 'Browser control websocket denied' }),
  );
  const authorized = new WeakSet<Request>();
  await context.route('**/*', async (route) => {
    const request = route.request();
    const release = !['GET', 'HEAD', 'OPTIONS'].includes(request.method())
      ? options.requestStarted()
      : () => {};
    try {
      // No request, redirect, subresource, write or reserved-origin fallback
      // escapes a saved-document context. Authority is checked before bytes.
      if (staticDocument) {
        if (
          closed ||
          ++requestCount > 200 ||
          request.url() !== staticUrl ||
          request.method() !== 'GET' ||
          request.resourceType() !== 'document' ||
          request.redirectedFrom()
        )
          throw Error('STATIC_BROWSER_NETWORK_DENIED');
        await options.assertCurrent();
        await route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          headers: {
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
            'Content-Security-Policy':
              "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; frame-src 'none'; base-uri 'none'",
          },
          body: staticBytes!,
        });
        return;
      }
      if (reservedStaticBrowserUrl(request.url()))
        throw Error('STATIC_BROWSER_TARGET_REQUIRED');
      if (
        closed ||
        ++requestCount > 200 ||
        !(await options.authorizeUrl(request.url()))
      )
        throw Error();
      // A redirect never inherits a previous body's approval, even if origins match.
      if (
        request.redirectedFrom() &&
        request.method() !== 'GET' &&
        request.method() !== 'HEAD'
      )
        throw Error();
      await options.assertCurrent();
      if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) {
        if (
          !['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method()) ||
          authorized.has(request)
        )
          throw Error();
        if (
          options.assertHuman &&
          options.profile.allowHumanCredentials &&
          loginSubmission &&
          loginSubmission.url === request.url() &&
          loginSubmission.expires > Date.now() &&
          request.method() === 'POST' &&
          (request.postDataBuffer()?.byteLength ?? 0) <= 65536 &&
          request.frame() === page.mainFrame()
        ) {
          // Only the exact HTTPS destination selected by the user's form
          // submission is eligible. No credential body enters this adapter.
          loginSubmission = undefined;
          submissionRequest = request;
          await options.assertHuman();
          if (closed || completedRequests.has(request)) throw Error();
          await route.fallback();
          return;
        }
        const declared = request.headers()['content-length'];
        if (
          declared !== undefined &&
          (!/^\d+$/.test(declared) || Number(declared) > 2500000)
        )
          throw Error();
        // Playwright returns its cached Buffer, not caller-owned storage. Wipe
        // only our copy: the original still supplies the approved network body.
        const bytes = Buffer.from(request.postDataBuffer() ?? Buffer.alloc(0));
        try {
          if (bytes.length > 2500000) throw Error();
          // Query strings may contain login material: bind exact bytes by digest,
          // but only disclose origin/path to the model and durable audit.
          const permission = await options.requestApproval({
            url: safeUrl(request.url()),
            urlDigest: hash(request.url()),
            method: request.method() as BrowserRequestEffect['method'],
            bodyDigest: hash(bytes),
            bodyBytes: bytes.length,
          });
          // A close/failure can occur while authority approval is in flight.
          // Its event has already passed: do not orphan a newly returned permit
          // in the WeakMap, and never send the canceled request after approval.
          if (closed || completedRequests.has(request)) {
            await permission.complete(false);
            throw Error('BROWSER_REQUEST_ALREADY_STOPPED');
          }
          networkSettlers.set(request, permission.complete);
        } finally {
          bytes.fill(0);
        }
        await options.assertCurrent();
        authorized.add(request);
        options.requestSent();
      }
      if (reservedLocalPreviewUrl(request.url())) {
        if (!options.localPreviewRelay) throw Error();
        // Relay ownership is independent of Playwright's cached request body.
        const body = Buffer.from(request.postDataBuffer() ?? Buffer.alloc(0));
        try {
          const result = await options.localPreviewRelay({
            url: request.url(),
            method: request.method(),
            headers: request.headers(),
            body,
          });
          try {
            await options.assertCurrent();
            await route.fulfill(result);
          } finally {
            result.body.fill(0);
          }
        } finally {
          body.fill(0);
        }
      } else await route.fallback();
    } catch {
      await route.abort('blockedbyclient').catch(() => undefined);
    } finally {
      release();
    }
  });
  async function pageSummary() {
    return page.evaluate((padding) => {
      const body = document.body;
      let text = '';
      if (body) {
        const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
        let node: Node | null;
        let visited = 0;
        while (
          (node = walker.nextNode()) &&
          visited++ < 10000 &&
          text.length < 12000 + padding
        ) {
          if (
            node.parentElement?.closest(
              'script,style,textarea,input,[hidden],[aria-hidden="true"],[data-private]',
            )
          )
            continue;
          text += (node.nodeValue ?? '').slice(
            0,
            12000 + padding - text.length,
          );
        }
      }
      return { title: document.title.slice(0, 200 + padding), text };
    }, transientRedactions[0]?.length ?? 0);
  }
  async function describe(
    handle: ElementHandle<HTMLElement | SVGElement>,
    id: string,
  ) {
    const description = await handle.evaluate(
      (el, { id, padding }) => {
        const tag = el.tagName.toLowerCase() as
          'a' | 'button' | 'input' | 'textarea' | 'select';
        const inputType = (el.getAttribute('type') ?? '')
          .toLowerCase()
          .slice(0, 40);
        const hint = [
          el.getAttribute('name'),
          el.getAttribute('autocomplete'),
          el.getAttribute('aria-label'),
        ].join(' ');
        const sensitive =
          inputType === 'password' ||
          /password|passwd|secret|token|otp|one.time|verification|credential/i.test(
            hint,
          );
        // Use the document's accessible control names, including ordinary HTML
        // labels. Do not make models rewrite correct forms with extra aria-labels.
        // A label/reference can contain private descendants or input initial text.
        // Apply the page summary's exclusions before exposing it as a control name.
        const safeText = (element: Element | null) => {
          if (!element) return '';
          const walker = element.ownerDocument.createTreeWalker(
            element,
            NodeFilter.SHOW_TEXT,
          );
          let text = '',
            visited = 0,
            node: Node | null;
          while (
            (node = walker.nextNode()) &&
            visited++ < 10000 &&
            text.length < 200 + padding
          ) {
            if (
              node.parentElement?.closest(
                'script,style,textarea,input,[hidden],[aria-hidden="true"],[data-private]',
              )
            )
              continue;
            let visible = true;
            for (let p = node.parentElement; p; p = p.parentElement) {
              const style = getComputedStyle(p);
              if (style.display === 'none' || style.visibility === 'hidden') {
                visible = false;
                break;
              }
            }
            if (visible)
              text += (node.nodeValue ?? '').slice(
                0,
                200 + padding - text.length,
              );
          }
          return text.trim();
        };
        const labelledBy = (el.getAttribute('aria-labelledby') ?? '')
          .split(/\s+/)
          .filter(Boolean)
          .map((id) => safeText(el.ownerDocument.getElementById(id)))
          .filter(Boolean)
          .join(' ');
        const labels =
          'labels' in el
            ? Array.from((el as HTMLInputElement).labels ?? [])
                .map((label) => safeText(label))
                .filter(Boolean)
                .join(' ')
            : '';
        return {
          id,
          tag,
          inputType,
          sensitive,
          label: (
            labelledBy ||
            el.getAttribute('aria-label') ||
            labels ||
            el.getAttribute('placeholder') ||
            (tag === 'input' ? '' : safeText(el)) ||
            tag
          ).slice(0, 200 + padding),
        };
      },
      { id, padding: transientRedactions[0]?.length ?? 0 },
    );
    return { ...description, label: redact(description.label).slice(0, 200) };
  }
  async function domDigest() {
    // Values/URLs are hashed only in the owned process, never in page observations.
    const state = await page.evaluate(() =>
      Array.from(document.querySelectorAll('a,button,input,textarea,select'))
        .slice(0, 1001)
        .map((el) => ({
          tag: el.tagName,
          attrs: [
            'href',
            'type',
            'name',
            'formaction',
            'formmethod',
            'disabled',
          ].map((key) => el.getAttribute(key)),
          value: ('value' in el ? String(el.value) : '').slice(0, 8192),
          form: el.closest('form')?.getAttribute('action'),
          method: el.closest('form')?.getAttribute('method'),
        })),
    );
    return hash(JSON.stringify(state));
  }
  async function observeOnce<T>(fence: number, capture: () => Promise<T>) {
    await options.assertCurrent();
    const beforeUrl = page.url(),
      beforeDom = await domDigest();
    for (const h of elements.values()) await h.dispose();
    elements.clear();
    const locator = page.locator('a,button,input,textarea,select');
    const handles: ElementHandle<HTMLElement | SVGElement>[] = [];
    const count = await locator.count();
    if (count > 1000) throw Error('BROWSER_PAGE_TOO_COMPLEX');
    for (let i = 0; i < count; i++) {
      const h = await locator.nth(i).elementHandle();
      if (h) handles.push(h as ElementHandle<HTMLElement | SVGElement>);
    }
    const descriptions = [];
    for (let i = 0; i < handles.length; i++) {
      const handle = handles[i]!;
      if (descriptions.length >= 200 || !(await handle.isVisible())) {
        await handle.dispose();
        continue;
      }
      const id: string = `e${descriptions.length + 1}`;
      elements.set(id, handle);
      descriptions.push(await describe(handle, id));
    }
    const rawSummary = await pageSummary(),
      summary = {
        title: redact(rawSummary.title).slice(0, 200),
        text: redact(rawSummary.text).slice(0, 12000),
      },
      url = address().slice(0, 2048);
    observedDomDigest = await domDigest();
    const capturedAt = new Date(),
      expiresAt = new Date(capturedAt.getTime() + browserObservationLifetimeMs);
    const observation = BrowserObservationSchema.parse({
      version: 1,
      id: randomUUID(),
      profileId: options.profileId,
      fence,
      revision: ++revision,
      capturedAt: capturedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      url,
      ...summary,
      pageDigest: hash(
        JSON.stringify({ url, ...summary, elements: descriptions }),
      ),
      elements: descriptions,
      screenshotObjectId: null,
    });
    const snapshot = await capture();
    if (page.url() !== beforeUrl || (await domDigest()) !== beforeDom)
      throw Error('BROWSER_OBSERVATION_CHANGED');
    for (const handle of elements.values())
      if (!(await handle.evaluate((el) => el.isConnected)))
        throw Error('BROWSER_OBSERVATION_CHANGED');
    currentObservation = observation;
    return { observation, snapshot };
  }
  async function captureScreenshot() {
    const screenshot = await page.screenshot({
      type: 'png',
      fullPage: false,
      animations: 'disabled',
      caret: 'hide',
      scale: 'css',
      mask: [
        page.locator('input,textarea,[data-private]'),
        ...transientRedactions.map((value) =>
          page.getByText(value, { exact: false }),
        ),
      ],
    });
    if (screenshot.length > 5000000)
      throw Error('BROWSER_SCREENSHOT_TOO_LARGE');
    return screenshot;
  }
  async function captureObservation<T>(
    fence: number,
    capture: () => Promise<T>,
  ) {
    for (let retry = 0; retry < 3; retry++) {
      try {
        return await observeOnce(fence, capture);
      } catch (error) {
        const navigationChanged =
          error instanceof Error &&
          (error.message === 'BROWSER_OBSERVATION_CHANGED' ||
            error.message.startsWith(
              'page.evaluate: Execution context was destroyed',
            ));
        if (!navigationChanged || retry === 2) throw error;
        // Read-only capture retry after a concurrent navigation, never replays input.
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    throw Error('BROWSER_OBSERVATION_CHANGED');
  }
  async function currentElement(
    action: Extract<BrowserAction, { elementId: string }>,
    observation: BrowserObservation | null,
  ) {
    if (
      !observation ||
      !currentObservation ||
      observation.id !== currentObservation.id ||
      Date.parse(observation.expiresAt) <= Date.now()
    )
      throw Error('BROWSER_OBSERVATION_STALE');
    const h = elements.get(action.elementId),
      expected = observation.elements.find((e) => e.id === action.elementId);
    if (
      !h ||
      !expected ||
      !(await h.isVisible()) ||
      !(await h.evaluate((el) => el.isConnected)) ||
      !runtimeContractEqual(await describe(h, action.elementId), expected)
    )
      throw Error('BROWSER_ELEMENT_CHANGED');
    if ((await domDigest()) !== observedDomDigest)
      throw Error('BROWSER_PAGE_CHANGED');
    const rawSummary = await pageSummary(),
      summary = {
        title: redact(rawSummary.title).slice(0, 200),
        text: redact(rawSummary.text).slice(0, 12000),
      };
    const descriptions = [];
    for (const [id, handle] of elements) {
      if (!(await handle.evaluate((el) => el.isConnected)))
        throw Error('BROWSER_PAGE_CHANGED');
      descriptions.push(await describe(handle, id));
    }
    if (
      hash(
        JSON.stringify({
          url: address().slice(0, 2048),
          ...summary,
          elements: descriptions,
        }),
      ) !== observation.pageDigest
    )
      throw Error('BROWSER_PAGE_CHANGED');
    return { h, expected };
  }
  async function perform(
    action: BrowserAction,
    observation: BrowserObservation | null,
    input?: Buffer,
  ) {
    await options.assertCurrent();
    if (action.type === 'observe') return {};
    if (action.type === 'request') throw Error('BROWSER_REQUEST_SOURCE_DENIED');
    if (action.type === 'navigate') {
      if (!(await options.authorizeUrl(action.url)))
        throw Error('BROWSER_ORIGIN_DENIED');
      await page.goto(action.url, { waitUntil: 'domcontentloaded' });
      return {};
    }
    const { h, expected } = await currentElement(action, observation);
    if (action.type === 'fill') {
      if (expected.sensitive || !['input', 'textarea'].includes(expected.tag))
        throw Error('BROWSER_SENSITIVE_INPUT_DENIED');
      await h.fill(action.value);
      return {};
    }
    if (action.type === 'sensitive_fill') {
      if (
        !expected.sensitive ||
        !input ||
        !options.profile.allowHumanCredentials
      )
        throw Error('BROWSER_SENSITIVE_INPUT_DENIED');
      if (transientRedactions.length >= 10) throw Error('BROWSER_INPUT_LIMIT');
      const value = input.toString('utf8');
      recordPrivateValues([value]);
      try {
        await h.fill(value);
      } finally {
        input.fill(0);
      }
      return {};
    }
    if (action.type === 'upload') {
      if (
        !options.profile.allowUploads ||
        expected.inputType !== 'file' ||
        !input ||
        input.length > options.profile.maximumFileBytes ||
        hash(input) !== action.checksum
      )
        throw Error('BROWSER_UPLOAD_DENIED');
      await h.setInputFiles({
        name: action.fileName,
        mimeType: 'application/octet-stream',
        buffer: input,
      });
      return {};
    }
    if (action.type === 'download') {
      if (!options.profile.allowDownloads || expected.tag !== 'a')
        throw Error('BROWSER_DOWNLOAD_DENIED');
      const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 15000 }),
        h.click(),
      ]);
      try {
        if (!(await options.authorizeUrl(download.url())))
          throw Error('BROWSER_DOWNLOAD_DENIED');
        const stream = await download.createReadStream();
        if (!stream) throw Error('BROWSER_DOWNLOAD_FAILED');
        const parts: Buffer[] = [];
        let size = 0;
        for await (const chunk of stream) {
          const part = Buffer.from(chunk);
          size += part.length;
          if (size > options.profile.maximumFileBytes) {
            stream.destroy();
            throw Error('BROWSER_DOWNLOAD_TOO_LARGE');
          }
          parts.push(part);
        }
        return {
          download: {
            bytes: Buffer.concat(parts),
            name:
              download
                .suggestedFilename()
                .replace(/[^A-Za-z0-9._-]/g, '_')
                .slice(0, 100) || 'download.bin',
            mediaType: 'application/octet-stream',
          },
        };
      } finally {
        await download.delete().catch(() => undefined);
      }
    }
    if (expected.inputType === 'file') throw Error('BROWSER_UPLOAD_REQUIRED');
    if (options.onAgentPoint) {
      const viewport = page.viewportSize();
      const rect = await h.boundingBox();
      if (viewport && rect) {
        options.onAgentPoint({
          x: (rect.x + rect.width / 2) / viewport.width,
          y: (rect.y + rect.height / 2) / viewport.height,
        });
      }
    }
    await options.assertCurrent();
    // Retain the browser's causal navigation barrier. Returning after only the
    // mouse event can precede its intercepted form POST and incorrectly hand
    // control back to observation. Approval may outlive the normal 5s element
    // timeout, but never this cap or the controller's earlier lease/close.
    await h.click({ noWaitAfter: false, timeout: 120000 });
    return {};
  }
  const secretFields =
    'input[type="password"],input[autocomplete="one-time-code"]';
  async function needsLogin() {
    return page.evaluate(
      (selector) =>
        Array.from(
          document.querySelectorAll(
            `${selector},img[alt*="扫码"],img[alt*="QR code" i],[role="img"][aria-label*="扫码"]`,
          ),
        ).some(
          (el) =>
            el.getClientRects().length > 0 &&
            getComputedStyle(el).visibility === 'visible',
        ),
      secretFields,
    );
  }
  async function rememberPrivateInput() {
    const value = await page.evaluate(() => {
      const element = document.activeElement;
      return element instanceof HTMLInputElement ||
        element instanceof HTMLTextAreaElement
        ? element.value.slice(0, 4097)
        : element instanceof HTMLElement && element.isContentEditable
          ? element.innerText.slice(0, 4097)
          : '';
    });
    // Consecutive insertions and deletions share one draft, including edits
    // inside existing text. Archive a replaced draft before starting another.
    const [shorter, longer] =
      value.length < privateDraft.length
        ? [value, privateDraft]
        : [privateDraft, value];
    let prefix = 0;
    while (prefix < shorter.length && shorter[prefix] === longer[prefix])
      prefix++;
    // After a deletion, typing can replace the longest value even when the
    // field only grows from its shorter state. Preserve that earlier value.
    const writingAfterDeletion =
      privateDraft !== privateDraftLongest &&
      value.length > privateDraft.length;
    if (writingAfterDeletion || !longer.endsWith(shorter.slice(prefix)))
      retainPrivateDraft();
    if (value.length >= privateDraftLongest.length) privateDraftLongest = value;
    privateDraft = value;
  }
  function retainPrivateDraft() {
    recordPrivateValues([privateDraftLongest, privateDraft]);
    privateDraftLongest = privateDraft = '';
  }
  async function armLoginSubmission(point?: { x: number; y: number }) {
    if (!options.profile.allowHumanCredentials) return;
    const target = await page.evaluate(
      ({ point, selector }) => {
        const active = point
          ? document.elementFromPoint(point.x, point.y)
          : document.activeElement;
        const submit = active?.closest('button,input');
        if (
          point &&
          (!(
            submit instanceof HTMLButtonElement ||
            submit instanceof HTMLInputElement
          ) ||
            submit.type !== 'submit')
        )
          return null;
        const form = active?.closest('form');
        if (
          !form ||
          !Array.from(form.querySelectorAll(selector)).some(
            (el) => el.getClientRects().length > 0,
          )
        )
          return null;
        const override = submit?.getAttribute('formaction');
        const url = new URL(override ?? form.action, location.href);
        if (url.protocol !== 'https:' || url.origin !== location.origin)
          return null;
        const fields = Array.from(form.elements).filter(
          (el): el is HTMLInputElement | HTMLTextAreaElement =>
            (el instanceof HTMLInputElement && el.type !== 'hidden') ||
            el instanceof HTMLTextAreaElement,
        );
        return {
          url: url.href,
          values: fields
            .slice(0, 128)
            .map((field) => field.value.slice(0, 4097)),
          overflow: fields.length > 128,
        };
      },
      { point, selector: secretFields },
    );
    if (target) {
      privateInputOverflow ||= target.overflow;
      recordPrivateValues(target.values);
      loginSubmission = { url: target.url, expires: Date.now() + 2000 };
    }
  }
  async function clearInput() {
    loginSubmission = undefined;
    retainPrivateDraft();
    if (imeActive) {
      imeActive = false;
      await cdp?.send('Input.imeSetComposition', {
        text: '',
        selectionStart: 0,
        selectionEnd: 0,
      });
    }
  }
  async function prepareForReturn() {
    await clearInput();
    if (privateInputOverflow) throw Error('BROWSER_PRIVATE_INPUT_LIMIT');
    if (submissionRequest || (await needsLogin()))
      throw Error('BROWSER_LOGIN_REQUIRED');
  }
  async function input(event: SidebarBrowserInput) {
    if (!options.assertHuman || staticDocument || closed)
      throw Error('BROWSER_INPUT_DENIED');
    await options.assertHuman();
    const viewport = page.viewportSize();
    currentObservation = null;
    if (
      event.type === 'move' ||
      event.type === 'click' ||
      event.type === 'wheel'
    ) {
      if (!viewport) throw Error('BROWSER_INPUT_DENIED');
      const point = {
        x: event.x * (viewport.width - 1),
        y: event.y * (viewport.height - 1),
      };
      if (event.type === 'click') {
        if (imeActive) await rememberPrivateInput();
        retainPrivateDraft();
        await armLoginSubmission(point);
        await options.assertHuman();
        await page.mouse.click(point.x, point.y);
      } else {
        await page.mouse.move(point.x, point.y);
        if (event.type === 'wheel') {
          await options.assertHuman();
          await page.mouse.wheel(event.dx, event.dy);
        }
      }
      return;
    }
    if (event.type === 'key') {
      if (
        event.key === 'Tab' ||
        event.key === 'Shift+Tab' ||
        event.key === 'Enter' ||
        event.key === 'ControlOrMeta+a'
      )
        retainPrivateDraft();
      if (event.key === 'Enter') await armLoginSubmission();
      await options.assertHuman();
      await page.keyboard.press(event.key);
      if (event.key === 'Backspace' || event.key === 'Delete')
        await rememberPrivateInput();
      return;
    }
    if (event.type === 'blur') {
      await clearInput();
      return;
    }
    if (event.type === 'refresh') {
      await clearInput();
      await options.assertHuman();
      await page.reload({ waitUntil: 'domcontentloaded' });
      return;
    }
    cdp ??= await context.newCDPSession(page);
    if (event.type === 'zoom') {
      await options.assertHuman();
      await cdp.send('Emulation.setPageScaleFactor', {
        pageScaleFactor: event.scale,
      });
      return;
    }
    if (!options.profile.allowHumanCredentials && (await needsLogin()))
      throw Error('BROWSER_INPUT_DENIED');
    await options.assertHuman();
    if (event.type === 'composition') {
      imeActive = Boolean(event.text);
      await cdp.send('Input.imeSetComposition', {
        text: event.text,
        selectionStart: event.text.length,
        selectionEnd: event.text.length,
      });
      return;
    }
    imeActive = false;
    if (event.text) await cdp.send('Input.insertText', { text: event.text });
    else
      await cdp.send('Input.imeSetComposition', {
        text: '',
        selectionStart: 0,
        selectionEnd: 0,
      });
    await rememberPrivateInput();
  }
  function stopScreencast() {
    if (!stream) return streamTransition;
    // Revoke delivery immediately, including callbacks from a pending start.
    stream = undefined;
    streamTransition = streamTransition
      .catch(() => undefined)
      .then(() => page.screencast.stop())
      .catch(() => {
        if (!page.isClosed()) throw Error('BROWSER_SCREENCAST_STOP_FAILED');
      });
    return streamTransition;
  }
  async function closeOwnedResources() {
    let confirmed = true;
    // A Playwright browser shutdown also disposes its contexts and streams.
    // Stop delivery synchronously and close the context before killing Chromium.
    stream = undefined;
    currentObservation = null;
    transientRedactions.length = 0;
    privateDraftLongest = privateDraft = '';
    privateInputPattern = undefined;
    for (const close of [
      () => context.close(),
      () => browser.close(),
      closeProxy,
    ]) {
      try {
        await close();
      } catch {
        confirmed = false;
      }
    }
    await streamTransition.catch(() => undefined);
    if (!confirmed) throw Error('BROWSER_STOP_UNCONFIRMED');
  }
  return {
    observe: async (fence) => {
      if (options.assertModelObservation)
        throw Error('BROWSER_LIVE_PNG_DISABLED');
      if (privateInputOverflow) throw Error('BROWSER_PRIVATE_INPUT_LIMIT');
      const { observation, snapshot } = await captureObservation(
        fence,
        captureScreenshot,
      );
      return { observation, screenshot: snapshot };
    },
    observeText: async (fence) => {
      options.assertModelObservation?.(fence);
      if (privateInputOverflow) throw Error('BROWSER_PRIVATE_INPUT_LIMIT');
      const failOnLogin = async () => {
        if (options.assertHuman && (submissionRequest || (await needsLogin())))
          throw Error('BROWSER_LOGIN_REQUIRED');
      };
      await failOnLogin();
      const { observation } = await captureObservation(fence, failOnLogin);
      await failOnLogin();
      await options.assertCurrent();
      options.assertModelObservation?.(fence);
      return observation;
    },
    startScreencast(onFrame) {
      if (closed || staticDocument || stream)
        return Promise.reject(Error('BROWSER_SCREENCAST_UNAVAILABLE'));
      const token = Symbol();
      stream = token;
      streamTransition = streamTransition
        .catch(() => undefined)
        .then(async () => {
          if (stream !== token || closed) return;
          await page.screencast.start({
            size: { width: 960, height: 540 },
            quality: 76,
            onFrame: (frame) => {
              if (stream === token && !closed) onFrame(frame);
            },
          });
        })
        .catch(() => {
          if (stream === token) stream = undefined;
          throw Error('BROWSER_SCREENCAST_START_FAILED');
        });
      return streamTransition;
    },
    stopScreencast,
    needsLogin,
    input,
    clearInput,
    prepareForReturn,
    address,
    siteOrigin,
    async loginCookies(origin) {
      if (
        !options.assertHuman ||
        !options.profile.allowHumanCredentials ||
        siteOrigin() !== origin
      )
        throw Error('BROWSER_LOGIN_STATE_UNAVAILABLE');
      const host = new URL(origin).hostname;
      return (await context.cookies()).filter(
        (cookie) =>
          cookie.secure &&
          cookie.httpOnly &&
          cookie.domain === host &&
          !cookie.partitionKey,
      );
    },
    perform,
    close: () => {
      closed = true;
      return (closing ??= closeOwnedResources());
    },
  };
}
