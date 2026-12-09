import { EmployeeMemoryManageQuerySchema } from '@allrice/contracts';
import { DataAccessError } from '@allrice/database';
import { getRequestContext } from '../../../../../lib/identity/session';
import { storageErrorResponse } from '../../../../../lib/storage/responses';
import { personalEmployeeMemory } from '../../../../../lib/memory/employee-memory-personal-source';
export const runtime = 'nodejs';
export async function GET(request: Request) {
  try {
    const context = await getRequestContext(request);
    if (!context) throw new DataAccessError('authentication_required');
    const expectedSession = request.headers.get(
      'x-allrice-expected-session-id',
    );
    const expectedViewer = request.headers.get('x-allrice-expected-viewer-id');
    if (
      (expectedSession && expectedSession !== context.sessionId) ||
      (expectedViewer && expectedViewer !== context.actor.id)
    )
      throw new DataAccessError('authentication_required');
    const query = EmployeeMemoryManageQuerySchema.parse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    const result = await personalEmployeeMemory.list(
      context,
      query,
      request.signal,
    );
    return Response.json(result, {
      headers: { 'cache-control': 'private, no-store' },
    });
  } catch (error) {
    const response = storageErrorResponse(error);
    response.headers.set('cache-control', 'private, no-store');
    return response;
  }
}
