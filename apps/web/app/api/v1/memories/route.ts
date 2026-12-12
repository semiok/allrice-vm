import { DataAccessError } from '@allrice/database';
import { getRequestContext } from '../../../../lib/identity/session';
import { sameOriginBrowserWrite } from '../../../../lib/identity/request-origin';
import { storageErrorResponse } from '../../../../lib/storage/responses';
import { personalEmployeeMemory } from '../../../../lib/memory/employee-memory-personal-source';

export const runtime = 'nodejs';

export async function POST(request: Request) {
  try {
    if (!sameOriginBrowserWrite(request))
      throw new DataAccessError('authorization_denied');
    const context = await getRequestContext(request);
    if (!context) throw new DataAccessError('authentication_required');
    const expected = request.headers.get('x-allrice-expected-session-id');
    const viewer = request.headers.get('x-allrice-expected-viewer-id');
    if (
      (expected && expected !== context.sessionId) ||
      (viewer && viewer !== context.actor.id)
    )
      throw new DataAccessError('authentication_required');
    const input = await request.json();
    const result = await personalEmployeeMemory.create(
      context,
      input,
      request.signal,
    );
    return Response.json(result, {
      status: 201,
      headers: { 'cache-control': 'private, no-store' },
    });
  } catch (error) {
    const response = storageErrorResponse(error);
    response.headers.set('cache-control', 'private, no-store');
    return response;
  }
}
