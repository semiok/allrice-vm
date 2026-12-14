import { randomUUID } from 'node:crypto';
import { DataAccessError, getEmployeeDetails } from '@allrice/database';
import { getRequestContext } from '../../../../../../lib/identity/session';
import { employeeHubErrorResponse } from '../../../../../../lib/employeehub/responses';
export const runtime = 'nodejs';
const slowDetailsMs = 1_000;

function sqlState(error: unknown) {
  for (let depth = 0; depth < 5 && error instanceof Error; depth++) {
    if (
      'code' in error &&
      typeof error.code === 'string' &&
      /^[0-9A-Z]{5}$/.test(error.code)
    )
      return error.code;
    error = error.cause;
  }
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const requestId = randomUUID();
  const started = performance.now();
  const ray = request.headers.get('cf-ray');
  const edgeRequest =
    ray && /^[0-9a-f]{16}-[A-Z]{3}$/.test(ray) ? ray : undefined;
  let phase = 'identity';
  let response: Response;
  let failure: string | undefined;
  try {
    const context = await getRequestContext(request);
    if (!context) throw new DataAccessError('authentication_required');
    const workspaceId =
      new URL(request.url).searchParams.get('workspaceId') ??
      context.workspaceId;
    phase = 'content';
    response = Response.json(
      await getEmployeeDetails({ ...context, workspaceId }, (await params).id),
      { headers: { 'Cache-Control': 'private, no-store' } },
    );
  } catch (error) {
    failure = sqlState(error);
    response = employeeHubErrorResponse(error, {
      logUnhandled: false,
      lockUnavailable: true,
    });
  }
  const elapsedMs = Math.round(performance.now() - started);
  response.headers.set('cache-control', 'private, no-store');
  response.headers.set('x-allrice-request-id', requestId);
  response.headers.set('server-timing', `employee-content;dur=${elapsedMs}`);
  if (elapsedMs >= slowDetailsMs || response.status >= 500)
    console.warn('[employee-content] request', {
      requestId,
      edgeRequest,
      elapsedMs,
      phase,
      status: response.status,
      sqlState: failure,
    });
  return response;
}
