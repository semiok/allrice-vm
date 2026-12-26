import { ThreadDiagnosticsQuery } from '@allrice/contracts/thread-diagnostics';
import {
  getDiagnosticsDatabase,
  withQueuedDatabaseRead,
} from '@allrice/database';
import { deferMcpServicesHttpReply } from '@allrice/database/mcp-services';
import {
  listThreadDiagnostics,
  publishThreadDiagnostics,
} from '@allrice/database/thread-diagnostics';
import { brandMediaPortalDeadline } from '../../../../../lib/d-entry/brand-media-portal';
import {
  administrationHeaders,
  requireAdministrationLogin,
} from '../../../../../lib/identity/administration';
import {
  threadDiagnosticsError,
  unavailableThreadDiagnostics,
} from '../../../../../lib/thread-diagnostics-response';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
let active = 0;

export async function GET(request: Request) {
  if (active >= 2) return unavailableThreadDiagnostics();
  active++;
  try {
    const signal = AbortSignal.any([
      request.signal,
      AbortSignal.timeout(5_000),
    ]);
    const { context, result } = await withQueuedDatabaseRead(
      signal,
      async () => {
        const db = getDiagnosticsDatabase();
        const context = await requireAdministrationLogin(request, db);
        const query = new URL(request.url).searchParams;
        const input = ThreadDiagnosticsQuery.parse({
          from: query.get('from'),
          through: query.get('through'),
          summary: query.get('summary') === '1',
          organizationId: query.get('organizationId') ?? undefined,
          category: query.get('category') ?? undefined,
          status: query.get('status') ?? undefined,
          cursor:
            query.has('after') || query.has('afterId')
              ? { at: query.get('after'), id: query.get('afterId') }
              : undefined,
        });
        return {
          context,
          result: await listThreadDiagnostics(context, input, db),
        };
      },
    );
    const portalExpiry = brandMediaPortalDeadline(
      request,
      context,
      context.workspaceId,
    );
    const reply = { status: 200, body: JSON.stringify(result) };
    const deferred = deferMcpServicesHttpReply(async (send) => {
      try {
        await publishThreadDiagnostics(context, portalExpiry, signal, () =>
          send(reply),
        );
      } catch (error) {
        const failure = threadDiagnosticsError(error);
        send({ status: failure.status, body: await failure.text() });
      }
    });
    return deferred
      ? new Response(null, { headers: administrationHeaders })
      : unavailableThreadDiagnostics();
  } catch (error) {
    return threadDiagnosticsError(error);
  } finally {
    active--;
  }
}
