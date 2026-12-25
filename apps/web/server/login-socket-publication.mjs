import {
  DataAccessError,
  IdentityError,
  publishCurrentDEntryLogins,
  readAccountDisabledLogin,
} from '@allrice/database';

/** Hand off one prepared frame before releasing the login witness. Socket
 * completion/backpressure belongs to the consumer of the returned promise. */
export async function sendCurrentLoginFrame(login, signal, send) {
  let written;
  await publishCurrentDEntryLogins([login], signal, (current) => {
    if (!current.has(login.loginSessionId)) return;
    written = send();
    void written.catch(() => {});
  });
  if (written) return written;
  const frozen = await readAccountDisabledLogin(login);
  if (frozen) throw new IdentityError('account_disabled', frozen);
  throw new DataAccessError('authentication_required');
}
