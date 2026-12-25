import { z } from 'zod';
import { publishThreadTrajectory } from '@allrice/database/thread-diagnostics';
import { deferMcpServicesHttpReply } from '@allrice/database/mcp-services';
import { cookies } from 'next/headers';
import {
  DataAccessError,
  getDiagnosticsDatabase,
  requireCurrentPlatformAdmin,
  withQueuedDatabaseRead,
} from '@allrice/database';
import {
  ThreadDiagnosticId,
  ThreadTrajectory,
} from '@allrice/contracts/thread-diagnostics';
import {
  administrationHeaders,
  requireAdministrationLogin,
} from '../../../../../../lib/identity/administration';
import { sessionCookieName } from '../../../../../../lib/identity/session';
import { brandMediaPortalDeadline } from '../../../../../../lib/d-entry/brand-media-portal';
import {
  threadDiagnosticsError,
  unavailableThreadDiagnostics,
} from '../../../../../../lib/thread-diagnostics-response';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function requestWorkerTrajectory(
  id: string,
  token: string,
  signal: AbortSignal,
) {
  try {
    const base = new URL(
      process.env.ALLRICE_WORKER_INTERNAL_URL?.trim() ||
        `http://127.0.0.1:${process.env.ALLRICE_WORKER_PORT ?? '3101'}`,
    );
    if (
      !['http:', 'https:'].includes(base.protocol) ||
      base.username ||
      base.password ||
      base.hash ||
      base.search
    )
      return null;
    return await fetch(new URL('/internal/thread-trajectory', base), {
      cache: 'no-store',
      redirect: 'error',
      signal,
      headers: {
        authorization: `Bearer ${token}`,
        'x-allrice-thread-diagnostic': id,
      },
    });
  } catch {
    return null;
  }
}

export async function GET(
  request: Request,
  route: { params: Promise<{ id: string }> },
) {
  try {
    const signal = AbortSignal.any([
      request.signal,
      AbortSignal.timeout(15_000),
    ]);
    const context = await withQueuedDatabaseRead(signal, async () => {
      const db = getDiagnosticsDatabase();
      const login = await requireAdministrationLogin(request, db);
      await requireCurrentPlatformAdmin(login, db, false);
      return login;
    });
    const id = ThreadDiagnosticId.parse((await route.params).id);
    const token = (await cookies()).get(sessionCookieName())?.value;
    if (!token) throw new DataAccessError('authentication_required');
    const response = await requestWorkerTrajectory(id, token, signal);
    if (!response) return unavailableThreadDiagnostics();
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const status = [401, 403, 404].includes(response.status)
        ? response.status
        : 503;
      return Response.json(
        { error: 'TRAJECTORY_UNAVAILABLE' },
        { status, headers: administrationHeaders },
      );
    }
    const payload = z
      .strictObject({
        report: ThreadTrajectory,
        pin: ThreadDiagnosticId.nullable(),
      })
      .safeParse(await response.json().catch(() => undefined));
    if (!payload.success || payload.data.report.diagnostic.id !== id)
      return unavailableThreadDiagnostics();
    const { report, pin } = payload.data;
    const available =
      report.journal === 'available' || report.journal === 'partial';
    if (available !== Boolean(pin)) throw new DataAccessError('not_found');
    const portalExpiry = brandMediaPortalDeadline(
      request,
      context,
      context.workspaceId,
    );
    const body = JSON.stringify(report);
    const reply = { status: 200, body };
    const deferred = deferMcpServicesHttpReply(async (send) => {
      try {
        await publishThreadTrajectory(
          context,
          id,
          pin,
          portalExpiry,
          signal,
          () => send(reply),
        );
      } catch (error) {
        const failure = threadDiagnosticsError(error);
        send({ status: failure.status, body: await failure.text() });
      }
    });
    if (deferred) return new Response(null, { headers: administrationHeaders });
    if (available) return unavailableThreadDiagnostics();
    let publishedResponse: Response | undefined;
    await publishThreadTrajectory(
      context,
      id,
      pin,
      portalExpiry,
      signal,
      () => {
        publishedResponse = new Response(body, {
          headers: {
            ...administrationHeaders,
            'Content-Type': 'application/json; charset=utf-8',
          },
        });
      },
    );
    if (!publishedResponse) throw Error('Diagnostic publication declined');
    return publishedResponse;
  } catch (error) {
    return threadDiagnosticsError(error);
  }
}
