import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { redactTrajectoryText } from '../native-web/account-capabilities/thread-diagnostics/redact.js';
import {
  ThreadDiagnosticId,
  ThreadTrajectory,
} from '@allrice/contracts/thread-diagnostics';
import {
  authenticatePlatformSession,
  closeDiagnosticsDatabase,
  DataAccessError,
  getDiagnosticsDatabase,
  readAuthenticatedSession,
  requireCurrentPlatformAdmin,
  withQueuedDatabaseRead,
} from '@allrice/database';
import {
  readThreadDiagnosticTarget,
  type ThreadDiagnosticTarget,
} from '@allrice/database/thread-diagnostics';

const nativeEvents = {
  'system/message': 'prepare',
  'user/message': 'input',
  'turn/start': 'model',
  'turn/end': 'model',
  'request/header': 'model',
  'assistant/first-text': 'model',
  'assistant/message': 'model',
  'assistant/attempt': 'model',
  'tool/call': 'tool',
  'tool/result': 'tool',
} as const;

function projectNativeEvents(events: ThreadTrajectory['events']) {
  return events.flatMap((event) => {
    const kind = event.kind as keyof typeof nativeEvents;
    if (!Object.hasOwn(nativeEvents, kind) || nativeEvents[kind] !== event.lane)
      return [];
    const hasBody =
      kind === 'user/message' ||
      kind === 'assistant/message' ||
      kind === 'assistant/attempt' ||
      kind === 'tool/call' ||
      kind === 'tool/result';
    const code = event.code && redactTrajectoryText(event.code, []);
    return [
      {
        kind,
        lane: nativeEvents[kind],
        at: event.at,
        durationMs: event.durationMs,
        code: code && /^[A-Z][A-Z0-9_]{0,47}$/.test(code) ? code : null,
        text:
          hasBody && event.text ? redactTrajectoryText(event.text, []) : null,
        ...(kind === 'system/message' &&
          event.prompt && { prompt: event.prompt }),
      },
    ];
  });
}

export interface ThreadTrajectorySourcePort {
  read(
    target: ThreadDiagnosticTarget,
    signal: AbortSignal,
  ): Promise<{
    events: ThreadTrajectory['events'];
    journal: 'available' | 'partial';
    pin: string;
  } | null>;
}

export function createThreadTrajectoryHttp(
  source: () => Promise<ThreadTrajectorySourcePort | undefined>,
  service: AbortSignal,
) {
  const inFlight = new Set<Promise<void>>();
  const closing = new AbortController();
  let closeTask: Promise<void> | undefined;
  const handle = async (
    req: IncomingMessage,
    res: ServerResponse,
    stopping: boolean,
  ) => {
    if (req.url !== '/internal/thread-trajectory') return false;
    function send(status: number, body: unknown) {
      if (res.destroyed) return;
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'private, no-store',
      });
      res.end(JSON.stringify(body));
    }
    if (req.method !== 'GET' || req.headers.origin) {
      send(404, { error: 'not_found' });
      return true;
    }
    if (
      stopping ||
      service.aborted ||
      closing.signal.aborted ||
      inFlight.size >= 2
    ) {
      send(503, { error: 'unavailable' });
      return true;
    }
    const gone = new AbortController();
    const close = () => gone.abort();
    res.once('close', close);
    const signal = AbortSignal.any([
      gone.signal,
      service,
      closing.signal,
      AbortSignal.timeout(12_000),
    ]);
    let finish!: () => void;
    const joined = new Promise<void>((resolve) => {
      finish = resolve;
    });
    inFlight.add(joined);
    try {
      const id = ThreadDiagnosticId.parse(
        req.headers['x-allrice-thread-diagnostic'],
      );
      const bearer = req.headers.authorization;
      if (!bearer || !/^Bearer [A-Za-z0-9_-]{16,4096}$/.test(bearer))
        throw new DataAccessError('authentication_required');
      const token = bearer.slice(7);
      const response = await withQueuedDatabaseRead(signal, async () => {
        const db = getDiagnosticsDatabase();
        const login =
          (await authenticatePlatformSession(token, undefined, db)) ??
          (await readAuthenticatedSession(token, undefined, undefined, db));
        if (!login) throw new DataAccessError('authentication_required');
        const target = await readThreadDiagnosticTarget(login, id, db);
        signal.throwIfAborted();
        const journal = target.scope.threadId
          ? await (await source())?.read(target, signal).catch(() => null)
          : null;
        const report = ThreadTrajectory.parse({
          diagnostic: target.diagnostic,
          journal:
            journal?.journal ??
            (target.scope.threadId ? 'unavailable' : 'unbound'),
          events: [
            ...target.observations.map((row) => ({
              lane:
                row.source === 'model'
                  ? 'model'
                  : row.source === 'mcp' || row.source === 'browser'
                    ? 'tool'
                    : 'prepare',
              kind: row.source,
              at: row.at.toISOString(),
              durationMs: row.durationMs,
              code: row.code,
              text: row.stage,
              ...(Object.keys(row.phases).length > 0 && { phases: row.phases }),
            })),
            ...projectNativeEvents(journal?.events ?? []),
          ].sort((a, b) => (a.at ?? '').localeCompare(b.at ?? '')),
        });
        await requireCurrentPlatformAdmin(login, db, false);
        return { report, pin: journal?.pin ?? null };
      });
      signal.throwIfAborted();
      send(200, response);
    } catch (error) {
      const status =
        error instanceof DataAccessError
          ? error.code === 'authentication_required'
            ? 401
            : error.code === 'authorization_denied'
              ? 403
              : 404
          : error instanceof z.ZodError
            ? 400
            : 503;
      send(status, {
        error: status === 503 ? 'unavailable' : 'request_denied',
      });
    } finally {
      res.off('close', close);
      inFlight.delete(joined);
      finish();
    }
    return true;
  };
  return Object.assign(handle, {
    close() {
      closing.abort();
      // A dispatched diagnostic query can outlive the request's abort signal.
      return (closeTask ??= closeDiagnosticsDatabase().finally(() =>
        Promise.all(inFlight),
      ));
    },
  });
}
