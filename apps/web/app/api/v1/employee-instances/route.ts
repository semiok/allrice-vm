import {
  bindDEntryResourceHttpPublication,
  DataAccessError,
  createEmployeeInstance,
  listEmployeeHub,
  listHistoricalEmployeeInstances,
} from '@allrice/database';
import { getRequestContext } from '../../../../lib/identity/session';
import { sameOriginBrowserWrite } from '../../../../lib/identity/request-origin';
import { employeeHubErrorResponse } from '../../../../lib/employeehub/responses';

export const runtime = 'nodejs';
const headers = { 'cache-control': 'private, no-store' };
export async function GET(request: Request) {
  try {
    const context = await getRequestContext(
      request,
      undefined,
      request.signal,
      true,
    );
    const expectedSession = request.headers.get(
      'x-allrice-expected-session-id',
    );
    if (
      !context ||
      (expectedSession !== null && expectedSession !== context.sessionId)
    )
      throw new DataAccessError('authentication_required');
    const query = new URL(request.url).searchParams;
    const workspaceId = query.get('workspaceId') ?? undefined;
    if (query.get('view') === 'history') {
      const expectedViewer = request.headers.get(
        'x-allrice-expected-viewer-id',
      );
      if (expectedViewer && expectedViewer !== context.actor.id)
        throw new DataAccessError('authorization_denied');
      const scope = workspaceId ?? context.workspaceId ?? '';
      const result = await listHistoricalEmployeeInstances(
        context,
        scope,
        query.get('beforeId') ?? undefined,
      );
      bindDEntryResourceHttpPublication(context, { workspaceId: scope });
      return Response.json(result, { headers });
    }
    const hub = await listEmployeeHub(context, workspaceId);
    bindDEntryResourceHttpPublication(context, {
      workspaceId: hub.workspaceId,
    });
    return Response.json({
      instances: hub.assignments.flatMap((a) => a.instances ?? []),
    });
  } catch (error) {
    return employeeHubErrorResponse(error);
  }
}
export async function POST(request: Request) {
  try {
    if (!sameOriginBrowserWrite(request))
      throw new DataAccessError('authorization_denied');
    const context = await getRequestContext(
      request,
      undefined,
      request.signal,
      true,
    );
    const expectedSession = request.headers.get(
      'x-allrice-expected-session-id',
    );
    if (
      !context ||
      (expectedSession !== null && expectedSession !== context.sessionId)
    )
      throw new DataAccessError('authentication_required');
    const instance = await createEmployeeInstance(
      context,
      await request.json(),
    );
    bindDEntryResourceHttpPublication(
      context,
      { workspaceId: instance.workspaceId },
      true,
    );
    return Response.json({ instance }, { status: 201, headers });
  } catch (error) {
    const response = employeeHubErrorResponse(error, { lockUnavailable: true });
    response.headers.set('cache-control', headers['cache-control']);
    return response;
  }
}
