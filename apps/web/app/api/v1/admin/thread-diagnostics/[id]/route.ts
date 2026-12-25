import { z } from 'zod';
import {
  readThreadJournalPin,
  threadJournalPublicationKey,
} from '@allrice/database/thread-diagnostics';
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

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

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
    if (report.journal === 'available' || report.journal === 'partial') {
      const currentPin = await readThreadJournalPin(id);
      if (!currentPin || threadJournalPublicationKey(currentPin) !== pin)
        throw new DataAccessError('not_found');
    }
    const fresh = await requireAdministrationLogin(request);
    if (
      fresh.sessionId !== context.sessionId ||
      fresh.actor.id !== context.actor.id
    )
      throw new DataAccessError('authentication_required');
    await requireCurrentPlatformAdmin(fresh, undefined, false);
    signal.throwIfAborted();
    return Response.json(report, { headers: administrationHeaders });
  } catch (error) {
    return administrationError(error);
  }
}
