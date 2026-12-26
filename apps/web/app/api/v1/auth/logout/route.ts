import { cookies } from 'next/headers';

import { IdentityError, revokeSession } from '@allrice/database';
import { authenticationRequiredProblem } from '../../../../../lib/api-error-response';
import {
  browserLoginReceiptCookie,
  revokedLoginSessionHeader,
} from '../../../../../lib/d-entry/auth-authority-broadcast';

import {
  getRequestContext,
  sessionCookieName,
  sessionCookieOptions,
} from '../../../../../lib/identity/session';
import {
  portalSessionCookieName,
  portalSessionCookieOptions,
} from '../../../../../lib/portal/session';

export const runtime = 'nodejs';

export async function POST(request: Request) {
  const expectedSession =
    request.headers.get('x-allrice-expected-session-id')?.toLowerCase() ?? null;
  if (expectedSession !== null) {
    let loginSessionId: string | undefined;
    try {
      loginSessionId = (await getRequestContext(request))?.sessionId;
    } catch (error) {
      if (!(error instanceof IdentityError)) throw error;
      if (error.code === 'tenant_context_invalid')
        loginSessionId = error.loginSessionId;
    }
    if (loginSessionId !== expectedSession)
      return authenticationRequiredProblem();
  }
  const cookieStore = await cookies();
  const token = cookieStore.get(sessionCookieName())?.value;
  const revoked = token && (await revokeSession(token));
  const headers = revoked
    ? { [revokedLoginSessionHeader]: revoked }
    : undefined;
  // A late response from the old workbench must leave a replacement login alone.
  if (expectedSession !== null)
    return new Response(null, { status: 204, headers });
  cookieStore.set(sessionCookieName(), '', {
    ...sessionCookieOptions(),
    expires: new Date(0),
  });
  cookieStore.set(browserLoginReceiptCookie, '', {
    ...sessionCookieOptions(),
    httpOnly: false,
    expires: new Date(0),
  });
  cookieStore.set(portalSessionCookieName, '', {
    ...portalSessionCookieOptions,
    expires: new Date(0),
  });
  return new Response(null, { status: 204, headers });
}
