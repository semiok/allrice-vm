import { createHash, randomUUID } from 'node:crypto';
import { snapshotControls } from './observation.ts';
import {
  delegatedLoginOrigin,
  inspectLoginPage,
  spaLoginEndpoint,
  type LoginGesture,
} from './login-page.ts';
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
  fitSidebarBrowserScreencast,
  sidebarBrowserScreencastMatches,
  sidebarBrowserViewport,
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
  type SidebarBrowserViewportSize,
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
const controlSelector = 'a,button,input,textarea,select';
const actionRequestLimit = 1200;
const workspaceRequestLimit = 10000;
const loginSubmissionMs = 4000;
const loginWorld = 'allrice-login-input';
const loginBinding = 'allriceLoginGesture';
type ControlHandle = ElementHandle<Node>;
type LoginSubmission = {
  contextId: number;
  gestureId: string;
  triggered: boolean;
  pageUrl: string;
  formUrl: string | null;
  allowSpa: boolean;
  expiresAt: number;
  reserved: boolean;
  expiry: ReturnType<typeof setTimeout>;
};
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

/** Chromium can deliver an old JPEG with new viewport metadata after a
 * resize. Check its actual header before assigning a paint generation. */
function jpegDimensions(bytes: Buffer) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset++] !== 0xff) return null;
    while (bytes[offset] === 0xff) offset++;
    if (offset + 3 > bytes.length) return null;
    const marker = bytes[offset++];
    if (marker === 0xda || marker === 0xd9) return null;
    const size = bytes.readUInt16BE(offset);
    if (size < 2 || offset + size > bytes.length) return null;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      return size >= 8
        ? {
            width: bytes.readUInt16BE(offset + 5),
            height: bytes.readUInt16BE(offset + 3),
          }
        : null;
    }
    offset += size;
  }
  return null;
}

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
  viewportSize: () => SidebarBrowserViewportSize;
  viewportZoom: () => Promise<number>;
  resizeViewport: (size: SidebarBrowserViewportSize) => Promise<void>;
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
    observedDomDigest = '';
  let actionRequests = 0;
  let workspaceRequests = 0;
  let staticRequests = 0;
  let closing: Promise<void> | undefined;
  let stream: symbol | undefined;
  let streamTransition = Promise.resolve();
  let cdp: CDPSession | undefined;
  let imeActive = false;
  let loginCdp: Promise<CDPSession> | undefined;
  let loginResponseGuard: CDPSession | undefined;
  let loginSubmission: LoginSubmission | undefined;
  let submissionRequest: Request | undefined;
  let loginRedirectNetworkId: string | undefined;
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
  const elements = new Map<string, ControlHandle>();
  let currentObservation: BrowserObservation | null = null;
  let visualZoom = false;
  const networkSettlers = new WeakMap<
    Request,
    (confirmed: boolean) => Promise<void>
  >();
  const completedRequests = new WeakSet<Request>();
  context.on('requestfinished', (request) => {
    if (submissionRequest === request && !loginRedirectNetworkId)
      finishLoginRequest();
    completedRequests.add(request);
    void networkSettlers.get(request)?.(true);
    networkSettlers.delete(request);
  });
  context.on('requestfailed', (request) => {
    if (submissionRequest === request && !loginRedirectNetworkId)
      finishLoginRequest();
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
  function assertWorkspaceBudget() {
    if (workspaceRequests > workspaceRequestLimit)
      throw Error('BROWSER_WORKSPACE_REQUEST_BUDGET_EXCEEDED');
  }
  function assertRequestBudget() {
    assertWorkspaceBudget();
    if (actionRequests > actionRequestLimit)
      throw Error('BROWSER_ACTION_REQUEST_BUDGET_EXCEEDED');
  }
  function reserveRequest() {
    // Background traffic remains charged to the last action until the next
    // actual input/navigation. Count even denied attempts before doing I/O.
    assertWorkspaceBudget();
    workspaceRequests++;
    if (actionRequests <= actionRequestLimit) actionRequests++;
    assertRequestBudget();
  }
  async function networkAction<T>(run: () => Promise<T>) {
    assertWorkspaceBudget();
    actionRequests = 0;
    try {
      return await run();
    } finally {
      assertRequestBudget();
    }
  }
  const authorized = new WeakSet<Request>();
  function currentLoginSubmission(grant: LoginSubmission) {
    return (
      loginSubmission === grant &&
      !closed &&
      grant.expiresAt > performance.now() &&
      grant.pageUrl === page.url()
    );
  }
  function clearLoginSubmission() {
    const grant = loginSubmission;
    loginSubmission = undefined;
    if (grant) clearTimeout(grant.expiry);
    stopLoginResponseGuard();
  }
  function stopLoginResponseGuard() {
    if (loginSubmission || submissionRequest || !loginResponseGuard) return;
    const session = loginResponseGuard;
    loginResponseGuard = undefined;
    void session.send('Fetch.disable').catch(() => undefined);
    void session.send('Network.disable').catch(() => undefined);
  }
  function finishLoginRequest() {
    submissionRequest = undefined;
    loginRedirectNetworkId = undefined;
    stopLoginResponseGuard();
  }
  async function loginRequestPermit(request: Request, grant: LoginSubmission) {
    const assertHuman = options.assertHuman;
    if (
      !assertHuman ||
      !options.profile.allowHumanCredentials ||
      grant.reserved ||
      submissionRequest ||
      !currentLoginSubmission(grant) ||
      request.method() !== 'POST' ||
      request.frame() !== page.mainFrame()
    )
      return false;

    const url = new URL(request.url());
    const isForm =
      request.resourceType() === 'document' && url.href === grant.formUrl;
    const isSpa =
      grant.allowSpa &&
      ['fetch', 'xhr'].includes(request.resourceType()) &&
      spaLoginEndpoint(new URL(grant.pageUrl).origin, url);
    const headers = request.headers();
    const declared = headers['content-length'];
    const body =
      request.postDataBuffer() ?? (declared === '0' ? Buffer.alloc(0) : null);
    if (
      (!isForm && !isSpa) ||
      // Binary form parts and uncaptured streams cannot prove a byte ceiling.
      /^multipart\//i.test(headers['content-type'] ?? '') ||
      !body ||
      (declared !== undefined &&
        (!/^\d+$/.test(declared) || Number(declared) !== body.byteLength)) ||
      body.byteLength > 65536
    )
      return false;

    grant.reserved = true;
    await assertHuman();
    if (!currentLoginSubmission(grant) || completedRequests.has(request))
      throw Error('BROWSER_LOGIN_SUBMISSION_REVOKED');
    return { grant, body };
  }
  await context.route('**/*', async (route) => {
    const request = route.request();
    // A suspended request cannot acquire authority from a later human gesture.
    const observedGrant = loginSubmission?.triggered
      ? loginSubmission
      : undefined;
    const release = !['GET', 'HEAD', 'OPTIONS'].includes(request.method())
      ? options.requestStarted()
      : () => {};
    try {
      // No request, redirect, subresource, write or reserved-origin fallback
      // escapes a saved-document context. Authority is checked before bytes.
      if (staticDocument) {
        if (
          closed ||
          ++staticRequests > 200 ||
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
      if (closed) throw Error();
      reserveRequest();
      if (!(await options.authorizeUrl(request.url()))) throw Error();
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
        const loginPermit =
          observedGrant && (await loginRequestPermit(request, observedGrant));
        if (loginPermit) {
          if (
            !currentLoginSubmission(loginPermit.grant) ||
            completedRequests.has(request)
          )
            throw Error('BROWSER_LOGIN_SUBMISSION_REVOKED');
          submissionRequest = request;
          clearLoginSubmission();
          // Send the measured bytes even when Chromium has a separate body
          // source. Playwright owns the cached buffer, so leave it intact.
          try {
            await route.fallback({ postData: loginPermit.body });
          } catch (error) {
            if (submissionRequest === request && !loginRedirectNetworkId)
              finishLoginRequest();
            throw error;
          }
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
        if (closed || completedRequests.has(request))
          throw Error('BROWSER_REQUEST_ALREADY_STOPPED');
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
  async function domState(handles: ControlHandle[] = []) {
    // Values/URLs are hashed only in the owned process, never in page observations.
    return page.evaluate(
      ({ selector, controls }) => {
        if (controls.some((el) => !el.isConnected)) return null;
        return Array.from(document.querySelectorAll(selector))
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
          }));
      },
      { selector: controlSelector, controls: handles },
    );
  }
  async function readPageSample(handles: ControlHandle[]) {
    const sample = await page.evaluate(snapshotControls, {
      controls: handles,
      limit: 200,
      padding: transientRedactions[0]?.length ?? 0,
    });
    if (!sample) return null;
    return {
      controls: sample.controls.map(({ index, ...description }) => ({
        index,
        description: {
          ...description,
          label: redact(description.label).slice(0, 200),
        },
      })),
      summary: {
        title: redact(sample.summary.title).slice(0, 200),
        text: redact(sample.summary.text).slice(0, 12000),
      },
    };
  }
  async function disposeHandles(handles: Iterable<ControlHandle>) {
    await Promise.allSettled(Array.from(handles, (handle) => handle.dispose()));
  }
  async function clearObservation() {
    currentObservation = null;
    observedDomDigest = '';
    const previous = [...elements.values()];
    elements.clear();
    await disposeHandles(previous);
  }
  async function observeOnce<T>(fence: number, capture: () => Promise<T>) {
    await options.assertCurrent();
    assertRequestBudget();
    currentObservation = null;
    const beforeUrl = page.url();
    const beforeDom = await domState();
    if (!beforeDom) throw Error('BROWSER_OBSERVATION_CHANGED');
    if (beforeDom.length > 1000) throw Error('BROWSER_PAGE_TOO_COMPLEX');
    const beforeDigest = hash(JSON.stringify(beforeDom));
    await clearObservation();

    // Unlike nth().elementHandle(), this never waits for an index that has
    // disappeared during a SPA redraw.
    const handles = await page.locator(controlSelector).elementHandles();
    const selected = new Map<string, ControlHandle>();
    let published = false;
    try {
      if (handles.length > 1000) throw Error('BROWSER_PAGE_TOO_COMPLEX');
      const sample = await readPageSample(handles);
      if (!sample) throw Error('BROWSER_OBSERVATION_CHANGED');
      const { controls, summary } = sample;
      const descriptions = controls.map(({ index, description }, i) => {
        const id = `e${i + 1}`;
        selected.set(id, handles[index]!);
        return { id, ...description };
      });
      const url = address().slice(0, 2048);
      const snapshot = await capture();
      const afterDom = await domState(handles);
      if (
        page.url() !== beforeUrl ||
        !afterDom ||
        hash(JSON.stringify(afterDom)) !== beforeDigest
      )
        throw Error('BROWSER_OBSERVATION_CHANGED');
      assertRequestBudget();

      const capturedAt = new Date();
      const expiresAt = new Date(
        capturedAt.getTime() + browserObservationLifetimeMs,
      );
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
      for (const [id, handle] of selected) elements.set(id, handle);
      currentObservation = observation;
      observedDomDigest = beforeDigest;
      published = true;
      return { observation, snapshot };
    } finally {
      const retained = new Set(selected.values());
      await disposeHandles(
        handles.filter((handle) => !published || !retained.has(handle)),
      );
    }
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
        const changed =
          error instanceof Error &&
          (error.message === 'BROWSER_OBSERVATION_CHANGED' ||
            /* r1-exempt(external-text): 归类 Playwright 固定错误文案并仅重试只读观察 */
            /Execution context was destroyed|Cannot find (?:context with specified id|object with given id)|JSHandles can be evaluated only in the context they were created/.test(
              error.message,
            ));
        if (!changed) throw error;
        if (retry === 2) throw Error('BROWSER_OBSERVATION_CHANGED');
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
    if (!h || !expected || !(await h.isVisible()))
      throw Error('BROWSER_ELEMENT_CHANGED');
    const retained = [...elements.entries()];
    const handles = retained.map(([, handle]) => handle);
    const dom = await domState(handles);
    if (!dom || hash(JSON.stringify(dom)) !== observedDomDigest)
      throw Error('BROWSER_PAGE_CHANGED');
    const sample = await readPageSample(handles);
    if (!sample) throw Error('BROWSER_PAGE_CHANGED');
    const { controls, summary } = sample;
    const descriptions = controls.map(({ index, description }) => ({
      id: retained[index]![0],
      ...description,
    }));
    if (
      !runtimeContractEqual(
        descriptions?.find(
          (description) => description.id === action.elementId,
        ),
        expected,
      )
    )
      throw Error('BROWSER_ELEMENT_CHANGED');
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
  async function performAction(
    action: Exclude<BrowserAction, { type: 'observe' | 'request' }>,
    observation: BrowserObservation | null,
    input?: Buffer,
  ) {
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
        const view = visualZoom
          ? await readVisualViewport()
          : { scale: 1, left: 0, top: 0 };
        const x =
          ((rect.x + rect.width / 2 - view.left) * view.scale) /
          Math.max(1, viewport.width - 1);
        const y =
          ((rect.y + rect.height / 2 - view.top) * view.scale) /
          Math.max(1, viewport.height - 1);
        if (x >= 0 && x <= 1 && y >= 0 && y <= 1)
          options.onAgentPoint({ x, y });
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
  async function needsLogin() {
    return (await page.evaluate(inspectLoginPage, null)).required;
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
  function loginSession() {
    return (loginCdp ??= context
      .newCDPSession(page)
      .then(async (session) => {
        session.on('Runtime.bindingCalled', (event) => {
          const grant = loginSubmission;
          if (
            event.name === loginBinding &&
            grant?.contextId === event.executionContextId &&
            grant.gestureId === event.payload &&
            !grant.triggered &&
            currentLoginSubmission(grant)
          ) {
            clearTimeout(grant.expiry);
            grant.triggered = true;
            grant.expiresAt = performance.now() + loginSubmissionMs;
            grant.expiry = setTimeout(
              clearLoginSubmission,
              loginSubmissionMs,
            ).unref();
          }
        });
        session.on(
          'Runtime.executionContextDestroyed',
          ({ executionContextId }) => {
            if (loginSubmission?.contextId === executionContextId)
              clearLoginSubmission();
          },
        );
        session.on('Runtime.executionContextsCleared', clearLoginSubmission);
        try {
          await session.send('Runtime.enable');
          await session.send('Runtime.addBinding', {
            name: loginBinding,
            executionContextName: loginWorld,
          });
        } catch (error) {
          await session.detach().catch(() => undefined);
          throw error;
        }
        function settleRedirectChain(event: { requestId: string }) {
          if (event.requestId === loginRedirectNetworkId) finishLoginRequest();
        }
        session.on('Network.loadingFinished', settleRedirectChain);
        session.on('Network.loadingFailed', settleRedirectChain);
        session.on('Fetch.requestPaused', async (event) => {
          const {
            requestId,
            networkId,
            responseStatusCode: status,
            request,
          } = event;
          try {
            const sent = submissionRequest;
            const original =
              request.method === 'POST' && sent?.url() === request.url;
            if (
              original ||
              (networkId && networkId === loginRedirectNetworkId)
            ) {
              if (original && (status === 307 || status === 308))
                throw Error('BROWSER_LOGIN_REDIRECT_DENIED');
              const location = event.responseHeaders?.find(
                ({ name }) => name.toLowerCase() === 'location',
              )?.value;
              if (
                location &&
                status !== undefined &&
                status >= 300 &&
                status < 400
              ) {
                const target = new URL(location, request.url);
                target.hash = '';
                reserveRequest();
                if (
                  !networkId ||
                  ![301, 302, 303, 307, 308].includes(status) ||
                  target.origin !== new URL(request.url).origin ||
                  !(await options.authorizeUrl(target.href))
                )
                  throw Error('BROWSER_LOGIN_REDIRECT_DENIED');
                await options.assertCurrent();
                if (closed || submissionRequest !== sent)
                  throw Error('BROWSER_LOGIN_REDIRECT_DENIED');
                // Playwright finishes the original request before reporting the
                // next hop. Chromium keeps the network ID until the whole chain ends.
                loginRedirectNetworkId = networkId;
              }
            }
            await session.send('Fetch.continueResponse', { requestId });
          } catch {
            await session
              .send('Fetch.failRequest', {
                requestId,
                errorReason: 'BlockedByClient',
              })
              .catch(() => undefined);
          }
        });
        return session;
      })
      .catch((error) => {
        loginCdp = undefined;
        throw error;
      }));
  }
  async function armLoginSubmission(gesture: LoginGesture) {
    clearLoginSubmission();
    if (
      !options.assertHuman ||
      !options.profile.allowHumanCredentials ||
      !siteOrigin() ||
      submissionRequest
    )
      return;
    const session = await loginSession();
    const { frameTree } = await session.send('Page.getFrameTree');
    const { executionContextId } = await session.send(
      'Page.createIsolatedWorld',
      {
        frameId: frameTree.frame.id,
        worldName: loginWorld,
      },
    );
    const gestureId = randomUUID();
    const evaluated = await session.send('Runtime.evaluate', {
      contextId: executionContextId,
      expression: `(${inspectLoginPage.toString()})(${JSON.stringify(gesture)}, () => globalThis[${JSON.stringify(loginBinding)}](${JSON.stringify(gestureId)}))`,
      returnByValue: true,
    });
    if (evaluated.exceptionDetails)
      throw Error('BROWSER_LOGIN_INSPECTION_FAILED');
    const { target } = evaluated.result.value as ReturnType<
      typeof inspectLoginPage
    >;
    if (!target || target.pageUrl !== page.url()) return;
    // Playwright bypasses routes on redirects. Arm Chromium's response
    // interception before dispatch so a 307/308 cannot replay credentials.
    const origin = new URL(target.pageUrl).origin;
    await session.send('Network.enable', { maxPostDataSize: 0 });
    loginResponseGuard = session;
    const patterns = [origin];
    const delegated = delegatedLoginOrigin(origin);
    if (delegated) patterns.push(delegated);
    await session.send('Fetch.enable', {
      patterns: patterns.map((targetOrigin) => ({
        urlPattern: targetOrigin + '/*',
        requestStage: 'Response' as const,
      })),
    });
    privateInputOverflow ||= target.overflow;
    recordPrivateValues(target.values);
    loginSubmission = {
      contextId: executionContextId,
      gestureId,
      triggered: false,
      pageUrl: target.pageUrl,
      formUrl: target.formUrl,
      allowSpa: target.allowSpa,
      expiresAt: performance.now() + loginSubmissionMs,
      reserved: false,
      expiry: setTimeout(clearLoginSubmission, loginSubmissionMs).unref(),
    };
  }
  async function clearInput() {
    clearLoginSubmission();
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
    assertRequestBudget();
    if (submissionRequest || (await needsLogin()))
      throw Error('BROWSER_LOGIN_REQUIRED');
  }
  async function readVisualViewport() {
    cdp ??= await context.newCDPSession(page);
    const { cssVisualViewport } = await cdp.send('Page.getLayoutMetrics');
    return {
      scale: cssVisualViewport.scale,
      left: cssVisualViewport.offsetX,
      top: cssVisualViewport.offsetY,
    };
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
      const view = visualZoom
        ? await readVisualViewport()
        : { scale: 1, left: 0, top: 0 };
      const point = {
        x: view.left + (event.x * (viewport.width - 1)) / view.scale,
        y: view.top + (event.y * (viewport.height - 1)) / view.scale,
      };
      if (visualZoom) await options.assertHuman();
      if (event.type === 'click') {
        if (imeActive) await rememberPrivateInput();
        retainPrivateDraft();
        try {
          await armLoginSubmission({ type: 'click', ...point });
          await options.assertHuman();
          await page.mouse.click(point.x, point.y);
        } catch (error) {
          clearLoginSubmission();
          throw error;
        }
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
      try {
        if (event.key === 'Enter') await armLoginSubmission({ type: 'enter' });
        else clearLoginSubmission();
        await options.assertHuman();
        await page.keyboard.press(event.key);
      } catch (error) {
        clearLoginSubmission();
        throw error;
      }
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
      await clearObservation();
      await options.assertHuman();
      await page.reload({ waitUntil: 'domcontentloaded' });
      return;
    }
    cdp ??= await context.newCDPSession(page);
    if (event.type === 'zoom') {
      await options.assertHuman();
      await clearObservation();
      await cdp.send('Emulation.setPageScaleFactor', {
        pageScaleFactor: event.scale,
      });
      visualZoom = event.scale !== 1;
      // Let Chromium present the geometry change before starting a new cast.
      const changed = await page.evaluate(() => performance.now());
      await page.waitForFunction(
        (at) => performance.now() - at >= 32,
        changed,
        { timeout: 2000 },
      );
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
    clearLoginSubmission();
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
  function viewportSize() {
    const size = page.viewportSize();
    if (!size) throw Error('BROWSER_VIEWPORT_UNAVAILABLE');
    return size;
  }
  async function resizeViewport(size: SidebarBrowserViewportSize) {
    if (closed || staticDocument) throw Error('BROWSER_VIEWPORT_UNAVAILABLE');
    sidebarBrowserViewport.parse({ ...size, viewportRevision: 1 });
    await options.assertCurrent();
    await stopScreencast();
    await clearInput();
    await clearObservation();
    await page.setViewportSize(size);
  }
  async function closeOwnedResources() {
    let confirmed = true;
    // A Playwright browser shutdown also disposes its contexts and streams.
    // Stop delivery synchronously and close the context before killing Chromium.
    stream = undefined;
    clearLoginSubmission();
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
          const viewport = viewportSize();
          await page.screencast.start({
            size: fitSidebarBrowserScreencast(viewport),
            quality: 76,
            onFrame: (frame) => {
              if (
                stream === token &&
                !closed &&
                frame.viewportWidth === viewport.width &&
                frame.viewportHeight === viewport.height
              ) {
                const image = jpegDimensions(frame.data);
                if (image && sidebarBrowserScreencastMatches(image, viewport))
                  onFrame(frame);
              }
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
    viewportSize,
    viewportZoom: async () =>
      visualZoom
        ? Math.min(1.5, Math.max(0.75, (await readVisualViewport()).scale))
        : 1,
    resizeViewport,
    needsLogin,
    input: (event) =>
      event.type === 'move' || event.type === 'blur'
        ? input(event)
        : networkAction(() => input(event)),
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
    async perform(action, observation, bytes) {
      await options.assertCurrent();
      if (action.type === 'observe') {
        assertRequestBudget();
        return {};
      }
      if (action.type === 'request')
        throw Error('BROWSER_REQUEST_SOURCE_DENIED');
      clearLoginSubmission();
      return networkAction(() => performAction(action, observation, bytes));
    },
    close: () => {
      closed = true;
      return (closing ??= closeOwnedResources());
    },
  };
}
