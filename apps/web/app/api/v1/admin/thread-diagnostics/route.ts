import { ThreadDiagnosticsQuery } from '@allrice/contracts/thread-diagnostics';
import { listThreadDiagnostics } from '@allrice/database/thread-diagnostics';
import {
  administrationError,
  administrationHeaders,
  requireAdministrationLogin,
} from '../../../../../lib/identity/administration';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const context = await requireAdministrationLogin(request);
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
    const result = await listThreadDiagnostics(context, input);
    request.signal.throwIfAborted();
    return Response.json(result, { headers: administrationHeaders });
  } catch (error) {
    return administrationError(error);
  }
}
