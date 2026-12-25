import { z } from 'zod';
import {
  readThreadJournalPin,
  threadJournalPublicationKey,
} from '@allrice/database/thread-diagnostics';
import { cookies } from 'next/headers';
import {
  DataAccessError,
  getDatabase,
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
    const reply = Response.json(report, { headers: administrationHeaders });
    // Resolve the original login and storage pin against one PG snapshot.
    // Only the short proofs run inside this transaction.
    await getDatabase().begin(
      'isolation level repeatable read read only',
      async (tx) => {
        signal.throwIfAborted();
        await requireCurrentPlatformAdmin(context, tx, false);
        if (report.journal === 'available' || report.journal === 'partial') {
          const currentPin = await readThreadJournalPin(id, tx);
          if (!currentPin || threadJournalPublicationKey(currentPin) !== pin)
            throw new DataAccessError('not_found');
        }
      },
    );
    brandMediaPortalDeadline(request, context, context.workspaceId);
    signal.throwIfAborted();
    return reply;
  } catch (error) {
    return administrationError(error);
  }
}
