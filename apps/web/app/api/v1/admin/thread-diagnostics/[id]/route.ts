import { z } from 'zod';
import { publishThreadTrajectory } from '@allrice/database/thread-diagnostics';
import { deferMcpServicesHttpReply } from '@allrice/database/mcp-services';
import { cookies } from 'next/headers';
import {
  DataAccessError,
  requireCurrentPlatformAdmin,
} from '@allrice/database';
import {
  ThreadDiagnosticId,
  ThreadTrajectory,
} from '@allrice/contracts/thread-diagnostics';
import {
  administrationError,
  administrationHeaders,
  requireAdministrationLogin,
} from '../../../../../../lib/identity/administration';
import { sessionCookieName } from '../../../../../../lib/identity/session';
import { brandMediaPortalDeadline } from '../../../../../../lib/d-entry/brand-media-portal';
import { pgConcurrencyErrorResponse } from '../../../../../../lib/execution/responses';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function trajectoryError(error: unknown) {
  if (error instanceof DataAccessError || error instanceof z.ZodError)
    return administrationError(error);
  return (
    pgConcurrencyErrorResponse(error, { log: false, lockUnavailable: true }) ??
    administrationError(error)
  );
}

export async function GET(
  request: Request,
  route: { params: Promise<{ id: string }> },
) {
  try {
    const context = await requireAdministrationLogin(request);
    await requireCurrentPlatformAdmin(context, undefined, false);
    const id = ThreadDiagnosticId.parse((await route.params).id);
    const token = (await cookies()).get(sessionCookieName)?.value;
    if (!token) throw new DataAccessError('authentication_required');
    const signal = AbortSignal.any([
      request.signal,
      AbortSignal.timeout(15_000),
    ]);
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
      throw Error('Invalid worker address');
    const response = await fetch(new URL('/internal/thread-trajectory', base), {
      cache: 'no-store',
      redirect: 'error',
      signal,
      headers: {
        authorization: `Bearer ${token}`,
        'x-allrice-thread-diagnostic': id,
      },
    });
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
    const { report, pin } = z
      .strictObject({
        report: ThreadTrajectory,
        pin: ThreadDiagnosticId.nullable(),
      })
      .parse(await response.json());
    if (report.diagnostic.id !== id) throw Error('Diagnostic identity changed');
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
        const failure = trajectoryError(error);
        send({ status: failure.status, body: await failure.text() });
      }
    });
    if (deferred) return new Response(null, { headers: administrationHeaders });
    if (available)
      return Response.json(
        { error: 'TRAJECTORY_UNAVAILABLE' },
        { status: 503, headers: administrationHeaders },
      );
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
    return trajectoryError(error);
  }
}
