import { accountEntrySessionHeader } from '@allrice/contracts';
import { IdentityError } from '@allrice/database';
import { authenticationRequiredProblem } from '../../../../../lib/api-error-response';
import { identityErrorResponse } from '../../../../../lib/identity/responses';
import { getRequestContext } from '../../../../../lib/identity/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const context = await getRequestContext(
      request,
      undefined,
      request.signal,
      true,
    );
    if (!context) {
      return authenticationRequiredProblem();
    }
    return Response.json({ context });
  } catch (error) {
    if (request.signal.aborted && error === request.signal.reason)
      return new Response(null, { status: 499 });
    const response = identityErrorResponse(error);
    if (
      error instanceof IdentityError &&
      error.code === 'tenant_context_invalid' &&
      error.loginSessionId
    ) {
      response.headers.set(accountEntrySessionHeader, error.loginSessionId);
      response.headers.set('cache-control', 'private, no-store');
    }
    return response;
  }
}
