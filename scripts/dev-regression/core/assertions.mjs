const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export class RegressionAssertionError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'RegressionAssertionError';
    this.expected = details.expected ?? null;
    this.actual = details.actual ?? null;
    this.sourceRefs = Array.isArray(details.sourceRefs)
      ? details.sourceRefs
      : [];
  }
}

export class CaseSkippedError extends Error {
  constructor(reason, details = {}) {
    super(reason);
    this.name = 'CaseSkippedError';
    this.reason = reason;
    this.gated = Boolean(details.gated);
    this.gateName = details.gateName ?? null;
  }
}

export function failAssertion(message, expected, actual, sourceRefs = []) {
  throw new RegressionAssertionError(message, {
    expected,
    actual,
    sourceRefs,
  });
}

export function assertOk(condition, message, expected = 'truthy', actual = '') {
  if (!condition) {
    failAssertion(message, String(expected), String(actual));
  }
}

export function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    failAssertion(
      message ??
        `Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
      JSON.stringify(expected),
      JSON.stringify(actual),
    );
  }
}

export function assertIncludes(haystack, needle, message) {
  const source = String(haystack ?? '');
  if (!source.includes(needle)) {
    failAssertion(
      message ?? `Expected text to include ${JSON.stringify(needle)}`,
      `includes(${JSON.stringify(needle)})`,
      source.slice(0, 240),
    );
  }
}

export function assertMatch(value, regex, message) {
  const text = String(value ?? '');
  if (!regex.test(text)) {
    failAssertion(
      message ?? `Expected value to match ${String(regex)}`,
      String(regex),
      text.slice(0, 240),
    );
  }
}

export function assertLessThanOrEqual(actual, max, message) {
  if (typeof actual !== 'number' || Number.isNaN(actual) || actual > max) {
    failAssertion(
      message ?? `Expected ${actual} <= ${max}`,
      `<= ${max}`,
      String(actual),
    );
  }
}

export function assertGreaterThanOrEqual(actual, min, message) {
  if (typeof actual !== 'number' || Number.isNaN(actual) || actual < min) {
    failAssertion(
      message ?? `Expected ${actual} >= ${min}`,
      `>= ${min}`,
      String(actual),
    );
  }
}

export function assertNoHorizontalOverflow(metrics, maxWidth, label = 'page') {
  const scrollWidth = Number(metrics?.scrollWidth);
  const clientWidth = Number(metrics?.clientWidth ?? maxWidth);
  const limit = Number(maxWidth ?? clientWidth);
  if (
    !Number.isFinite(scrollWidth) ||
    !Number.isFinite(limit) ||
    scrollWidth > limit
  ) {
    failAssertion(
      `${label}: horizontal overflow detected`,
      `scrollWidth <= ${limit}`,
      `scrollWidth === ${scrollWidth} (clientWidth === ${clientWidth})`,
    );
  }
}

export function assertStickyTopZero(rect, tolerancePx = 1, label = 'header') {
  const top = Number(rect?.top);
  if (!Number.isFinite(top) || Math.abs(top) > tolerancePx) {
    failAssertion(
      `${label}: expected pinned sticky top === 0 (±${tolerancePx}px)`,
      `top === 0 (±${tolerancePx}px)`,
      `top === ${top}px`,
    );
  }
}

export function assertHeaderDivider(borderBottomWidth, label = 'header') {
  const value = String(borderBottomWidth ?? '').trim();
  const px = Number.parseFloat(value);
  if (!Number.isFinite(px) || Math.abs(px - 1) > 0.25) {
    failAssertion(
      `${label}: expected 1px bottom divider`,
      `borderBottomWidth === "1px"`,
      `borderBottomWidth === ${JSON.stringify(value)}`,
    );
  }
}

export function assertHeroNotClipped(
  heroTop,
  headerBottom,
  tolerancePx = 1,
  label = 'hero',
) {
  const hTop = Number(heroTop);
  const bBottom = Number(headerBottom);
  if (
    !Number.isFinite(hTop) ||
    !Number.isFinite(bBottom) ||
    hTop < bBottom - tolerancePx
  ) {
    failAssertion(
      `${label}: top of hero greeting clipped under header`,
      `heroTop >= headerBottom - ${tolerancePx} (headerBottom=${bBottom})`,
      `heroTop === ${hTop} (delta=${hTop - bBottom}px)`,
    );
  }
}

export function assertZeroLayoutShift(
  beforeRect,
  afterRect,
  tolerancePx = 0.5,
  label = 'row',
) {
  const dx = Math.abs(
    Number(afterRect?.left ?? 0) - Number(beforeRect?.left ?? 0),
  );
  const dy = Math.abs(
    Number(afterRect?.top ?? 0) - Number(beforeRect?.top ?? 0),
  );
  const dh = Math.abs(
    Number(afterRect?.height ?? 0) - Number(beforeRect?.height ?? 0),
  );
  if (dx > tolerancePx || dy > tolerancePx || dh > tolerancePx) {
    failAssertion(
      `${label}: unexpected layout shift detected`,
      `dx/dy/dh <= ${tolerancePx}px`,
      `dx=${dx.toFixed(2)}px, dy=${dy.toFixed(2)}px, dh=${dh.toFixed(2)}px`,
    );
  }
}

export function assertNoTransformCacheControl(headers, label = 'response') {
  const getHeader = (name) => {
    if (!headers) return '';
    if (typeof headers.get === 'function') return headers.get(name) ?? '';
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === name.toLowerCase()) return String(v ?? '');
    }
    return '';
  };
  const cacheControl = getHeader('cache-control').toLowerCase();
  const directives = cacheControl
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  for (const required of ['private', 'no-store', 'no-transform']) {
    if (!directives.includes(required)) {
      failAssertion(
        `${label}: Cache-Control missing "${required}" (guards #338/#356 chunked DB amplification)`,
        'Cache-Control includes private, no-store, no-transform',
        `Cache-Control: ${cacheControl || '(missing)'}`,
      );
    }
  }
  const encoding = getHeader('content-encoding').toLowerCase();
  if (encoding.includes('gzip') || encoding.includes('br')) {
    failAssertion(
      `${label}: unexpected compressed encoding on deliverable stream`,
      'no gzip/br Content-Encoding on private no-transform deliverable',
      `Content-Encoding: ${encoding}`,
    );
  }
}

export function assertZeroRunSubmitted(counts, label = 'draft backfill') {
  const submitCount = Number(counts?.submitCount ?? 0);
  const runCount = Number(counts?.runCount ?? 0);
  if (submitCount !== 0 || runCount !== 0) {
    failAssertion(
      `${label}: example/backfill unexpectedly auto-submitted`,
      'submitCount === 0 && runCount === 0',
      `submitCount === ${submitCount}, runCount === ${runCount}`,
    );
  }
}

export function assertNoHostPathOrSecretLeak(text, label = 'payload') {
  const value = String(text ?? '');
  const forbiddenPatterns = [
    { name: 'macOS home path', pattern: /\/Users\/[^\s"'`]+/ },
    { name: 'Linux home path', pattern: /\/home\/[^\s"'`]+/ },
    { name: 'M5 host env prefix', pattern: /\/opt\/allrice\/science\// },
    { name: 'Bearer token', pattern: /\bBearer\s+[A-Za-z0-9._-]{16,}/i },
    { name: 'Cookie session token', pattern: /allrice_session=[^;\s]{8,}/i },
    { name: 'Private key PEM', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  ];
  for (const { name, pattern } of forbiddenPatterns) {
    if (pattern.test(value)) {
      failAssertion(
        `${label}: detected leaked ${name}`,
        `no ${name} in payload`,
        `matched ${String(pattern)}`,
      );
    }
  }
}

/**
 * Parses first-paint inline scripts in <body> before the first visible element.
 * Mirrors scripts/appearance-http-smoke.mjs firstPaint() contract.
 */
export function parseFirstPaintScripts(html) {
  const bodyIndex = html.indexOf('<body');
  if (bodyIndex === -1) {
    return { defaultFirst: false, workspace: null, hasWorkspaceScript: false };
  }
  const scripts = [];
  let hiddenDepth = 0;
  for (const tag of html
    .slice(bodyIndex)
    .matchAll(
      /<script\b[^>]*>([\s\S]*?)<\/script>|<(\/?)([a-z][a-z0-9:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/gi,
    )) {
    if (tag[1] !== undefined) {
      if (!hiddenDepth) scripts.push(tag[1]);
    } else if (tag[2]) {
      if (hiddenDepth) hiddenDepth -= 1;
    } else if (tag[3].toLowerCase() !== 'body') {
      const hidden = [
        ...tag[4].matchAll(
          /([^\s=/>]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/g,
        ),
      ].some((attribute) => attribute[1].toLowerCase() === 'hidden');
      if (!hiddenDepth && !hidden) break;
      if (
        !/^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i.test(
          tag[3],
        )
      ) {
        hiddenDepth += 1;
      }
    }
  }
  const workspaceScript = /,(\{"choice":[^}]*\})\)$/;
  const workspace = scripts
    .map((script) => script.match(workspaceScript)?.[1])
    .find(Boolean);
  return {
    defaultFirst: /,null\)$/.test(scripts[0] ?? ''),
    workspace: workspace ? JSON.parse(workspace) : null,
    hasWorkspaceScript: [
      ...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi),
    ].some((script) => workspaceScript.test(script[1])),
  };
}

/**
 * Validates raw PNG signature and IHDR chunk dimensions without external deps.
 */
export function validatePngBytes(buffer, label = 'png') {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    failAssertion(
      `${label}: invalid PNG signature`,
      'PNG magic bytes (89 50 4E 47 0D 0A 1A 0A) and >= 24 bytes',
      `length=${buf.length}`,
    );
  }
  const chunkType = buf.subarray(12, 16).toString('ascii');
  if (chunkType !== 'IHDR') {
    failAssertion(`${label}: PNG missing IHDR header chunk`, 'IHDR', chunkType);
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width <= 0 || height <= 0) {
    failAssertion(
      `${label}: invalid PNG dimensions`,
      'width > 0 && height > 0',
      `${width}x${height}`,
    );
  }
  return { width, height, bytes: buf.length };
}

export const assertions = Object.freeze({
  fail: failAssertion,
  ok: assertOk,
  equal: assertEqual,
  includes: assertIncludes,
  match: assertMatch,
  lte: assertLessThanOrEqual,
  gte: assertGreaterThanOrEqual,
  noHorizontalOverflow: assertNoHorizontalOverflow,
  stickyTopZero: assertStickyTopZero,
  headerDivider: assertHeaderDivider,
  heroNotClipped: assertHeroNotClipped,
  zeroLayoutShift: assertZeroLayoutShift,
  noTransformHeader: assertNoTransformCacheControl,
  zeroRunSubmitted: assertZeroRunSubmitted,
  noHostPathOrSecretLeak: assertNoHostPathOrSecretLeak,
  parseFirstPaintScripts,
  validatePngBytes,
});
