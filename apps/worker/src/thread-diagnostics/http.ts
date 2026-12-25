import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { redactTrajectoryText } from '../native-web/account-capabilities/thread-diagnostics/redact.js';
import {
  ThreadDiagnosticId,
  ThreadTrajectory,
} from '@allrice/contracts/thread-diagnostics';
import {
  authenticatePlatformSession,
  authenticateSession,
  DataAccessError,
  requireCurrentPlatformAdmin,
} from '@allrice/database';
import {
  readThreadDiagnosticTarget,
  type ThreadDiagnosticTarget,
} from '@allrice/database/thread-diagnostics';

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
  let active = 0;
  return async (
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
    if (stopping || service.aborted || active >= 2) {
      send(503, { error: 'unavailable' });
      return true;
    }
    const gone = new AbortController();
    const close = () => gone.abort();
    res.once('close', close);
    const signal = AbortSignal.any([
      gone.signal,
      service,
      AbortSignal.timeout(12_000),
    ]);
    active++;
    try {
      const id = ThreadDiagnosticId.parse(
        req.headers['x-allrice-thread-diagnostic'],
      );
      const bearer = req.headers.authorization;
      if (!bearer || !/^Bearer [A-Za-z0-9_-]{16,4096}$/.test(bearer))
        throw new DataAccessError('authentication_required');
      const token = bearer.slice(7);
      const login =
        (await authenticatePlatformSession(token, signal)) ??
        (await authenticateSession(token));
      if (!login) throw new DataAccessError('authentication_required');
      const target = await readThreadDiagnosticTarget(login, id);
      signal.throwIfAborted();
      const journal = target.scope.threadId
        ? await (await source())?.read(target, signal).catch(() => null)
        : null;
      const result = ThreadTrajectory.parse({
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
          ...(journal?.events.map((event) => ({
            ...event,
            text:
              event.lane === 'prepare'
                ? null
                : event.text && redactTrajectoryText(event.text, []),
          })) ?? []),
        ].sort((a, b) => (a.at ?? '').localeCompare(b.at ?? '')),
      });
      await requireCurrentPlatformAdmin(login, undefined, false);
      signal.throwIfAborted();
      send(200, { report: result, pin: journal?.pin ?? null });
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
      active--;
    }
    return true;
  };
}
