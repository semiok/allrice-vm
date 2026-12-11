import { setTimeout, clearTimeout } from 'node:timers';

const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const SHORT_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;

export async function readHealthIdentity(url, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 8000;
  const controller = new globalThis.AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    const body = await response.json().catch(() => null);
    const ready = response.ok && body?.status === 'ready';
    return {
      ok: ready,
      httpStatus: response.status,
      status: body?.status ?? `http_${response.status}`,
      sourceSha: String(body?.identity?.sourceSha ?? '').toLowerCase(),
      bootId: String(body?.identity?.bootId ?? ''),
      error: ready
        ? null
        : `service not ready (${body?.status ?? response.status})`,
    };
  } catch (error) {
    return {
      ok: false,
      httpStatus: 0,
      status: 'unreachable',
      sourceSha: '',
      bootId: '',
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function captureVersionSnapshot(env, options = {}) {
  const webBase = String(env.webUrl ?? '').replace(/\/$/, '');
  const workerBase = String(env.workerUrl ?? '').replace(/\/$/, '');
  const web = await readHealthIdentity(`${webBase}/api/health/ready`, options);
  const worker = workerBase
    ? await readHealthIdentity(`${workerBase}/health/ready`, options)
    : {
        ok: true,
        skipped: true,
        httpStatus: 0,
        status: 'not_checked',
        sourceSha: web.sourceSha,
        bootId: '',
        error: null,
      };
  return {
    capturedAt: new Date().toISOString(),
    web,
    worker,
  };
}

export function evaluateVersionLock(start, end, expectSha = null) {
  const reasons = [];
  if (!start?.web?.ok)
    reasons.push(
      `web start not ready: ${start?.web?.error ?? start?.web?.status}`,
    );
  if (!end?.web?.ok)
    reasons.push(`web end not ready: ${end?.web?.error ?? end?.web?.status}`);

  const checkWorker = !start?.worker?.skipped && !end?.worker?.skipped;
  if (checkWorker) {
    if (!start?.worker?.ok) {
      reasons.push(
        `worker start not ready: ${start?.worker?.error ?? start?.worker?.status}`,
      );
    }
    if (!end?.worker?.ok) {
      reasons.push(
        `worker end not ready: ${end?.worker?.error ?? end?.worker?.status}`,
      );
    }
  }

  const shas = [start?.web?.sourceSha, end?.web?.sourceSha];
  if (checkWorker) shas.push(start?.worker?.sourceSha, end?.worker?.sourceSha);
  const primarySha = shas[0] ?? '';

  if (!FULL_SHA_PATTERN.test(primarySha)) {
    reasons.push(`invalid primary sourceSha "${primarySha || '(empty)'}"`);
  }

  const shaMismatch = shas.some((s) => s !== primarySha);
  if (shaMismatch) {
    reasons.push(
      `VERSION_DRIFT: web ${start?.web?.sourceSha || '?'} -> ${end?.web?.sourceSha || '?'}` +
        (checkWorker
          ? `, worker ${start?.worker?.sourceSha || '?'} -> ${end?.worker?.sourceSha || '?'}`
          : ''),
    );
  }

  if (
    start?.web?.bootId &&
    end?.web?.bootId &&
    start.web.bootId !== end.web.bootId
  ) {
    reasons.push(
      `VERSION_DRIFT: web bootId changed (${start.web.bootId} -> ${end.web.bootId})`,
    );
  }
  if (
    checkWorker &&
    start?.worker?.bootId &&
    end?.worker?.bootId &&
    start.worker.bootId !== end.worker.bootId
  ) {
    reasons.push(
      `VERSION_DRIFT: worker bootId changed (${start.worker.bootId} -> ${end.worker.bootId})`,
    );
  }

  if (
    expectSha !== null &&
    expectSha !== undefined &&
    String(expectSha).trim() !== ''
  ) {
    const normalizedExpected = String(expectSha).trim().toLowerCase();
    if (!SHORT_SHA_PATTERN.test(normalizedExpected)) {
      reasons.push(`invalid --expect-sha "${normalizedExpected}"`);
    } else if (!primarySha.startsWith(normalizedExpected)) {
      reasons.push(
        `expected SHA prefix ${normalizedExpected}, running ${primarySha || '?'}`,
      );
    }
  }

  const drifted = reasons.some((r) => r.startsWith('VERSION_DRIFT'));
  return {
    ok: reasons.length === 0,
    code:
      reasons.length === 0
        ? 'SHA_LOCKED'
        : drifted
          ? 'VERSION_DRIFT'
          : 'VERSION_ERROR',
    sha: primarySha || null,
    shortSha: primarySha ? primarySha.slice(0, 9) : null,
    expectedSha: expectSha ? String(expectSha).trim().toLowerCase() : null,
    start,
    end,
    reasons,
  };
}
