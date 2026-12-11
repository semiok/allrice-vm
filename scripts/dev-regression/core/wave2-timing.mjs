/**
 * Wave 2 cold-start telemetry parser & collector (PR6 #383 + PR7 #382).
 * Captures:
 * - Zero-PII Server-Timing header segments from /chatflow/4.0/account:
 *   auth / prepare / bootstrap / assets / appearance / ssr
 * - Client [d-entry.client-timing] breakdown:
 *   workbench-init / ws-admitted / composer-editable / postNavToEditable
 * - PR6 OCI cache receipt outcome: hit / fallback-full + reason
 */

export const REQUIRED_SERVER_TIMING_METRICS = Object.freeze([
  'auth',
  'prepare',
  'bootstrap',
  'assets',
  'appearance',
  'ssr',
]);

const PII_IN_HEADER_PATTERNS = [
  /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i,
  /\b(?:password|cookie|token|secret|authorization)=/i,
  /\/Users\/[^\s,;]+/,
  /\/home\/[^\s,;]+/,
];

export function parseServerTimingHeader(headerValue) {
  const raw = String(headerValue ?? '').trim();
  if (!raw) return { raw: '', metrics: {}, hasPii: false, piiMatches: [] };

  const piiMatches = [];
  for (const pattern of PII_IN_HEADER_PATTERNS) {
    if (pattern.test(raw)) piiMatches.push(String(pattern));
  }

  const metrics = {};
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(';').map((p) => p.trim());
    const name = parts[0];
    if (!name) continue;
    let dur = null;
    let desc = null;
    for (const param of parts.slice(1)) {
      const eq = param.indexOf('=');
      if (eq === -1) continue;
      const key = param.slice(0, eq).trim().toLowerCase();
      const val = param
        .slice(eq + 1)
        .trim()
        .replace(/^"|"$/g, '');
      if (key === 'dur') {
        const parsed = Number.parseFloat(val);
        if (Number.isFinite(parsed)) dur = parsed;
      } else if (key === 'desc') {
        desc = val;
      }
    }
    metrics[name] = { durMs: dur, desc };
  }

  return {
    raw,
    metrics,
    hasPii: piiMatches.length > 0,
    piiMatches,
  };
}

export function parseClientTimingConsoleLine(line) {
  const text = String(line ?? '');
  if (!text.includes('[d-entry.client-timing]')) return null;

  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      if (parsed && typeof parsed === 'object') {
        return parsed;
      }
    } catch {
      // Fall through to key=value extraction.
    }
  }

  const record = {};
  for (const match of text.matchAll(
    /([a-zA-Z0-9_.-]+)\s*=\s*([a-zA-Z0-9_.:-]+)/g,
  )) {
    const num = Number(match[2]);
    record[match[1]] = Number.isFinite(num) && match[2] !== '' ? num : match[2];
  }
  return Object.keys(record).length > 0 ? record : { raw: text };
}

export function createWave2TimingCollector() {
  const serverTimingSamples = [];
  const clientTimingEvents = [];
  const coldStartSamples = [];
  const cacheReceipts = { hit: 0, fallbackFull: 0, reasons: [] };

  function recordServerTiming(url, headerValue) {
    const parsed = parseServerTimingHeader(headerValue);
    serverTimingSamples.push({
      url,
      capturedAt: new Date().toISOString(),
      ...parsed,
    });
    return parsed;
  }

  function recordConsoleLine(line) {
    const parsed = parseClientTimingConsoleLine(line);
    if (!parsed) return null;
    clientTimingEvents.push({
      capturedAt: new Date().toISOString(),
      ...parsed,
    });
    if (parsed.cacheReceipt === 'hit') {
      cacheReceipts.hit += 1;
    } else if (parsed.cacheReceipt === 'fallback-full') {
      cacheReceipts.fallbackFull += 1;
      if (parsed.reason) cacheReceipts.reasons.push(String(parsed.reason));
    }
    return parsed;
  }

  function recordColdStartSample(sample) {
    coldStartSamples.push({
      capturedAt: new Date().toISOString(),
      ...sample,
    });
    if (sample?.cacheReceipt === 'hit') {
      cacheReceipts.hit += 1;
    } else if (sample?.cacheReceipt === 'fallback-full') {
      cacheReceipts.fallbackFull += 1;
      if (sample.cacheFallbackReason) {
        cacheReceipts.reasons.push(String(sample.cacheFallbackReason));
      }
    }
  }

  function summarize() {
    const latestServer = serverTimingSamples.at(-1) ?? null;
    const latestCold = coldStartSamples.at(-1) ?? null;
    return {
      schemaVersion: 1,
      serverTimingCount: serverTimingSamples.length,
      clientTimingCount: clientTimingEvents.length,
      coldStartCount: coldStartSamples.length,
      latestServerTiming: latestServer?.metrics ?? null,
      latestColdStart: latestCold,
      cacheReceipts: {
        hit: cacheReceipts.hit,
        fallbackFull: cacheReceipts.fallbackFull,
        reasons: [...cacheReceipts.reasons],
      },
      serverTimingSamples,
      clientTimingEvents,
      coldStartSamples,
    };
  }

  return {
    recordServerTiming,
    recordConsoleLine,
    recordColdStartSample,
    summarize,
  };
}
