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
    return Response.json(result.order, { status: result.conflict ? 409 : 200 });
  } catch (error) {
    return employeeHubErrorResponse(error, { lockUnavailable: true });
  }
}
