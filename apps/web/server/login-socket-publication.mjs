import {
  DataAccessError,
  IdentityError,
  publishCurrentDEntryLogins,
  publishDEntryScopedLoginOutput,
  readAccountDisabledLogin,
} from '@allrice/database';

/**
 * Hand off one prepared frame before releasing the login witness. The caller
 * owns socket completion and backpressure.
 * @param {Parameters<typeof publishDEntryScopedLoginOutput>[0] | { loginSessionId: string, personId: string, workspaceId?: never }} login
 * @param {AbortSignal} signal
 * @param {() => Promise<void>} send
 * @returns {Promise<void>}
 */
export async function sendCurrentLoginFrame(login, signal, send) {
  let written;
  const write = () => {
    written = send();
    void written.catch(() => {});
  };
  if (login.workspaceId)
    await publishDEntryScopedLoginOutput(login, signal, write);
  else
    await publishCurrentDEntryLogins([login], signal, (current) => {
      if (current.has(login.loginSessionId)) write();
    });
  if (written) return written;
  const frozen = await readAccountDisabledLogin(login);
  if (frozen) throw new IdentityError('account_disabled', frozen);
  throw new DataAccessError('authentication_required');
}
