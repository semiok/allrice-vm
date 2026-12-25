import {
  accountDisabledCode,
  accountEntrySessionHeader,
  sessionRevocationReasonHeader,
  UuidSchema,
} from '@allrice/contracts';
import { broadcastAuthEpoch, readAuthEpoch } from './auth-authority-broadcast';

const intentKey = 'allrice:account-disabled-login';
const exits = new Map<string, Promise<boolean>>();

export function accountDisabledLoginId(response: Response) {
  if (
    response.status !== 403 ||
    response.headers.get(sessionRevocationReasonHeader) !== accountDisabledCode
  )
    return undefined;
  return UuidSchema.safeParse(response.headers.get(accountEntrySessionHeader))
    .data;
}

export function takeAccountDisabledIntent() {
  try {
    const value = sessionStorage.getItem(intentKey);
    sessionStorage.removeItem(intentKey);
    return UuidSchema.safeParse(value).data;
  } catch {
    return undefined;
  }
}

export async function confirmAccountDisabledLogin(
  loginSessionId: string,
  signal?: AbortSignal,
) {
  const response = await fetch('/api/v1/auth/session', {
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    headers: { 'x-allrice-expected-session-id': loginSessionId },
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(5_000)])
      : AbortSignal.timeout(5_000),
  }).catch(() => undefined);
  return !!response && accountDisabledLoginId(response) === loginSessionId;
}

/** The server already revoked the cookie's login. Retire the matching browser
 * documents without issuing logout or changing the shared cookie. */
export function retireAccountDisabledLogin(
  loginSessionId: string,
  options: {
    sourceId?: string;
    onRetire?: () => void;
  } = {},
): Promise<boolean> {
  const existing = exits.get(loginSessionId);
  if (existing) return existing;
  const exit = (async () => {
    const epoch = readAuthEpoch()?.epoch;
    if (!(await confirmAccountDisabledLogin(loginSessionId))) return false;
    const navigate = () => {
      const current = readAuthEpoch();
      if (current?.kind === 'login' && current.epoch !== epoch) return false;
      options.onRetire?.();
      if (readAuthEpoch(loginSessionId)?.kind !== 'account-disabled') {
        try {
          sessionStorage.setItem(intentKey, loginSessionId);
        } catch {
          // The login remains revoked even when local storage is blocked.
        }
        broadcastAuthEpoch(
          'account-disabled',
          options.sourceId,
          loginSessionId,
        );
      }
      window.location.replace('/login');
      return true;
    };
    // Simultaneous failures in the same origin claim the same login receipt.
    // The existing epoch also carries the cleanup target to sibling windows.
    return typeof navigator.locks?.request === 'function'
      ? navigator.locks.request(
          'allrice:account-disabled:' + loginSessionId,
          navigate,
        )
      : navigate();
  })().catch(() => false);
  exits.set(loginSessionId, exit);
  void exit.then((navigated) => {
    if (!navigated && exits.get(loginSessionId) === exit)
      exits.delete(loginSessionId);
  });
  return exit;
}
