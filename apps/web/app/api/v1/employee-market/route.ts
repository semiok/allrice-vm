import {
  DataAccessError,
  EmployeeInstanceError,
  EmployeeMarketPackUnavailableError,
  EmployeeMarketReceiptPendingError,
  hireFromEmployeeMarket,
  readEmployeeMarket,
  readEmployeeMarketReceipt,
} from '@allrice/database';
import { getRequestContext } from '../../../../lib/identity/session';
import { sameOriginBrowserWrite } from '../../../../lib/identity/request-origin';
import { employeeHubErrorResponse } from '../../../../lib/employeehub/responses';
import { apiProblem } from '../../../../lib/api-problem';

export const runtime = 'nodejs';
const headers = { 'cache-control': 'private, no-store' };

async function contextFor(request: Request) {
  const context = await getRequestContext(request);
  const expected = request.headers.get('x-allrice-expected-session-id');
  if (!context || (expected !== null && expected !== context.sessionId))
    throw new DataAccessError('authentication_required');
  return context;
}

export async function GET(request: Request) {
  try {
    const context = await contextFor(request);
    const query = new URL(request.url).searchParams;
    const workspaceId = query.get('workspaceId') ?? context.workspaceId;
    const receiptId = query.get('receiptId');
    const result =
      receiptId === null
        ? await readEmployeeMarket(context, workspaceId)
        : await readEmployeeMarketReceipt(context, workspaceId, receiptId);
    return Response.json(result, { headers });
  } catch (error) {
    const response = employeeHubErrorResponse(error, { lockUnavailable: true });
    response.headers.set('cache-control', headers['cache-control']);
    return response;
  }
}

export async function POST(request: Request) {
  try {
    if (!sameOriginBrowserWrite(request))
      throw new DataAccessError('authorization_denied');
    const context = await contextFor(request);
    const result = await hireFromEmployeeMarket(context, await request.json());
    return Response.json(result, { headers });
  } catch (error) {
    const response =
      error instanceof EmployeeMarketReceiptPendingError
        ? apiProblem({
            status: 503,
            code: 'DEPENDENCY_UNAVAILABLE',
            message: '招聘结果待核对，请继续上次招聘。',
            requestId: error.requestId,
          })
        : employeeHubErrorResponse(error, { lockUnavailable: true });
    response.headers.set('cache-control', headers['cache-control']);
    if (
      error instanceof EmployeeMarketPackUnavailableError ||
      (error instanceof EmployeeInstanceError &&
        error.code === 'employee_port_slots_full')
    )
      response.headers.set('x-allrice-employee-market-result', 'not-committed');
    return response;
  }
}
