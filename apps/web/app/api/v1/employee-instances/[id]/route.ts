import {
  DataAccessError,
  getEmployeeInstanceForHistory,
  updateEmployeeInstance,
} from '@allrice/database';
import { getRequestContext } from '../../../../../lib/identity/session';
import { sameOriginBrowserWrite } from '../../../../../lib/identity/request-origin';
import { employeeHubErrorResponse } from '../../../../../lib/employeehub/responses';

export const runtime = 'nodejs';
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const context = await getRequestContext(request);
    const expectedSession = request.headers.get(
      'x-allrice-expected-session-id',
    );
    if (
      !context ||
      (expectedSession !== null && expectedSession !== context.sessionId)
    )
      throw new DataAccessError('authentication_required');
    const workspaceId =
      new URL(request.url).searchParams.get('workspaceId') ??
      context.workspaceId;
    return Response.json(
      {
        instance: await getEmployeeInstanceForHistory(
          { ...context, workspaceId },
          (await params).id,
        ),
      },
      { headers: { 'cache-control': 'private, no-store' } },
    );
  } catch (error) {
    return employeeHubErrorResponse(error);
  }
}
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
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
    return Response.json({
      instance: await updateEmployeeInstance(
        context,
        (await params).id,
        await request.json(),
      ),
    });
  } catch (error) {
    return employeeHubErrorResponse(error);
  }
}
