import { DataAccessError, reorderEmployeeSidebar } from '@allrice/database';
import { getRequestContext } from '../../../../../lib/identity/session';
import { sameOriginBrowserWrite } from '../../../../../lib/identity/request-origin';
import { employeeHubErrorResponse } from '../../../../../lib/employeehub/responses';

export const runtime = 'nodejs';

export async function PATCH(request: Request) {
  try {
    if (!sameOriginBrowserWrite(request))
      throw new DataAccessError('authorization_denied');
    const context = await getRequestContext(request);
    const expectedSession = request.headers.get(
      'x-allrice-expected-session-id',
    );
    if (
      !context ||
      (expectedSession !== null && expectedSession !== context.sessionId)
    )
      throw new DataAccessError('authentication_required');
    const result = await reorderEmployeeSidebar(context, await request.json());
    return Response.json(result.order, {
      status: result.conflict ? 409 : 200,
      headers: { 'cache-control': 'private, no-store' },
    });
  } catch (error) {
    const response = employeeHubErrorResponse(error, { lockUnavailable: true });
    response.headers.set('cache-control', 'private, no-store');
    return response;
  }
}
