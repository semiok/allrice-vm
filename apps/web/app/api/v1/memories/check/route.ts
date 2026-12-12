import { sameOriginBrowserWrite } from '../../../../../lib/identity/request-origin';
import { DataAccessError } from '@allrice/database';
import { getRequestContext } from '../../../../../lib/identity/session';
import { storageErrorResponse } from '../../../../../lib/storage/responses';
import {
  denyArchivedEmployee,
  personalEmployeeMemory,
} from '../../../../../lib/memory/employee-memory-personal-source';
export const runtime = 'nodejs';
export async function POST(request: Request) {
  try {
    if (!sameOriginBrowserWrite(request))
      throw new DataAccessError('authorization_denied');
    const context = await getRequestContext(request);
    if (!context) throw new DataAccessError('authentication_required');
    const expectedSession = request.headers.get(
      'x-allrice-expected-session-id',
    );
    const expectedViewer = request.headers.get('x-allrice-expected-viewer-id');
    if (
      expectedSession !== context.sessionId ||
      (expectedViewer && expectedViewer !== context.actor.id)
    )
      throw new DataAccessError('authentication_required');
    const result = await personalEmployeeMemory
      .checkReceipt(context, await request.json(), request.signal)
      .catch(denyArchivedEmployee);
    return Response.json(result, {
      headers: { 'cache-control': 'private, no-store' },
    });
  } catch (error) {
    const response = storageErrorResponse(error);
    response.headers.set('cache-control', 'private, no-store');
    return response;
  }
}
