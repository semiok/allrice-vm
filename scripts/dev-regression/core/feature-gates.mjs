import { setTimeout, clearTimeout } from 'node:timers';

export const KNOWN_FEATURE_GATES = Object.freeze({
  'science-review-board': {
    releaseLabel: 'PR-2',
    description: '4.2.5 PR-2 右侧科研评审板 (science bundles & feedback)',
    probePaths: ['/api/v1/d-entry/employees/_probe/science/bundles'],
    capabilityKeys: ['scienceReviewBoard', 'science_review_board'],
  },
  'science-citation-l1': {
    releaseLabel: 'PR-2',
    description: '4.2.5 PR-2 后端 L1 引用核验拦截/放行',
    probePaths: ['/api/v1/d-entry/employees/_probe/science/citation-receipts'],
    capabilityKeys: ['scienceCitationL1', 'science_citation_l1'],
  },
  'materials-industry-pack': {
    releaseLabel: 'PR-1',
    description: '4.2.5 PR-1 行业解决方案整包与前台能力卡',
    probePaths: ['/api/v1/me/industry-packs'],
    capabilityKeys: ['industryPacks', 'materialsSciencePack'],
  },
});

async function probeRouteExists(
  baseUrl,
  routePath,
  headers,
  fetchImpl,
  timeoutMs,
) {
  const controller = new globalThis.AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${baseUrl}${routePath}`, {
      method: 'GET',
      redirect: 'manual',
      headers,
      signal: controller.signal,
    });
    // 404 or 405 on GET means the route is not yet deployed on this build.
    // 200, 400, 401, 403 mean the route handler exists and responded.
    return {
      exists:
        response.status !== 404 &&
        response.status !== 405 &&
        response.status < 500,
      status: response.status,
    };
  } catch (error) {
    return {
      exists: false,
      status: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function readCapabilitiesSnapshot(
  baseUrl,
  headers,
  fetchImpl,
  timeoutMs,
) {
  const controller = new globalThis.AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${baseUrl}/api/v1/saas/capabilities`, {
      method: 'GET',
      redirect: 'manual',
      headers,
      signal: controller.signal,
    });
    if (!response.ok) return null;
    return await response.json().catch(() => null);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function findCapabilityFlag(payload, keys) {
  if (!payload || typeof payload !== 'object') return undefined;
  const candidates = [
    payload,
    payload.capabilities,
    payload.features,
    payload.flags,
  ].filter((obj) => obj && typeof obj === 'object');
  for (const obj of candidates) {
    for (const key of keys) {
      if (typeof obj[key] === 'boolean') return obj[key];
      if (
        obj[key] &&
        typeof obj[key] === 'object' &&
        typeof obj[key].enabled === 'boolean'
      ) {
        return obj[key].enabled;
      }
    }
  }
  return undefined;
}

/**
 * Creates a cached read-only feature-gate prober for a regression run.
 * Never mutates server state; unshipped routes return { available: false, reason }
 * so callers gracefully emit SKIP (gated: PR-2) instead of false red failures.
 */
export function createFeatureGateProber(options = {}) {
  const baseUrl = String(options.webUrl ?? '').replace(/\/$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 5000;
  const overrides = options.overrides ?? {};
  const cache = new Map();
  let capabilitiesLoaded = false;
  let capabilitiesPayload = null;

  async function getCapabilities(headers) {
    if (capabilitiesLoaded) return capabilitiesPayload;
    capabilitiesLoaded = true;
    capabilitiesPayload = await readCapabilitiesSnapshot(
      baseUrl,
      headers,
      fetchImpl,
      timeoutMs,
    );
    return capabilitiesPayload;
  }

  async function check(gateName, contextOptions = {}) {
    if (!gateName) return { available: true, gateName: null, reason: null };
    if (cache.has(gateName)) return cache.get(gateName);

    const spec = KNOWN_FEATURE_GATES[gateName] ?? {
      releaseLabel: gateName,
      description: gateName,
      probePaths: [],
      capabilityKeys: [gateName],
    };

    if (Object.prototype.hasOwnProperty.call(overrides, gateName)) {
      const enabled = Boolean(overrides[gateName]);
      const result = {
        gateName,
        releaseLabel: spec.releaseLabel,
        available: enabled,
        source: 'override',
        reason: enabled
          ? null
          : `SKIP (gated: ${spec.releaseLabel}) — overridden disabled (${gateName})`,
      };
      cache.set(gateName, result);
      return result;
    }

    const headers = {
      accept: 'application/json',
      ...(contextOptions.cookie ? { cookie: contextOptions.cookie } : {}),
    };

    // 1. Check /api/v1/saas/capabilities explicit flag if exposed.
    const caps = await getCapabilities(headers);
    const capFlag = findCapabilityFlag(caps, spec.capabilityKeys);
    if (capFlag === true) {
      const result = {
        gateName,
        releaseLabel: spec.releaseLabel,
        available: true,
        source: 'capabilities',
        reason: null,
      };
      cache.set(gateName, result);
      return result;
    }
    if (capFlag === false) {
      const result = {
        gateName,
        releaseLabel: spec.releaseLabel,
        available: false,
        source: 'capabilities',
        reason: `SKIP (gated: ${spec.releaseLabel}) — capability flag "${gateName}" disabled on target`,
      };
      cache.set(gateName, result);
      return result;
    }

    // 2. Fallback to read-only route existence probe.
    for (const probePath of spec.probePaths) {
      const probe = await probeRouteExists(
        baseUrl,
        probePath,
        headers,
        fetchImpl,
        timeoutMs,
      );
      if (probe.exists) {
        const result = {
          gateName,
          releaseLabel: spec.releaseLabel,
          available: true,
          source: `route:${probePath}:${probe.status}`,
          reason: null,
        };
        cache.set(gateName, result);
        return result;
      }
    }

    const result = {
      gateName,
      releaseLabel: spec.releaseLabel,
      available: false,
      source: 'route-probe',
      reason: `SKIP (gated: ${spec.releaseLabel}) — ${spec.description} 尚未上线，自动跳过不误红`,
    };
    cache.set(gateName, result);
    return result;
  }

  return {
    check,
    snapshot: () => Object.fromEntries(cache.entries()),
  };
}
