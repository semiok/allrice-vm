import { UuidSchema } from '@allrice/contracts';
import { z } from 'zod';
import { createAccountWorkbenchBrowser } from '../../../apps/web/lib/d-entry/account-workbench-browser';
import { accountBootstrapSchema } from '../../../apps/web/lib/d-entry/account-workbench-wire';
import { publicProfileBundles } from '../../../apps/web/lib/d-entry/public-profile-bundles';
import type { startEmployeeAccountWebEntry } from './employee-account-entry';

const input = z.strictObject({
  bootstrap: accountBootstrapSchema,
  loginSessionId: UuidSchema,
  assets: z.strictObject({
    root: z.string().regex(/^\/_next\/static\/dsh-profile\/[a-f0-9]{64}\/$/),
    bundles: publicProfileBundles,
  }),
});

export function startAccountDocument(
  start: typeof startEmployeeAccountWebEntry,
) {
  const mount = document.getElementById('app');
  const state = document.getElementById('allrice-account-bootstrap');
  if (!state) return;
  if (!mount) throw Error('Account document missing');
  const { bootstrap, loginSessionId, assets } = input.parse(
    JSON.parse(state.textContent ?? ''),
  );
  state.remove();
  const { workbench, profileTransport, retire } = createAccountWorkbenchBrowser(
    bootstrap,
    loginSessionId,
    assets,
  );
  const entry = start(mount, workbench, profileTransport);
  let recovering = false;
  async function recover(reason: 'sign-in' | 'denied' | 'failed' | 'renew') {
    if (recovering) return;
    recovering = true;
    await entry.close();
    if (reason === 'renew') {
      // The complete document bootstrap must authenticate again. A lost or
      // expired carrier grants no authority to the new document.
      location.reload();
      return;
    }
    const query = new URLSearchParams(location.search);
    if (reason === 'sign-in') {
      const next = '/chatflow/4.0?' + query.toString();
      location.replace('/login?' + new URLSearchParams({ next }));
    } else {
      query.set('openError', reason);
      location.replace('/chatflow/4.0?' + query.toString());
    }
  }
  workbench.signal.addEventListener(
    'abort',
    () => {
      const reason: unknown = workbench.signal.reason;
      if (reason === 'sign-in' || reason === 'denied' || reason === 'renew')
        void recover(reason);
    },
    { once: true },
  );
  void entry.started.then((result) => {
    if (result.state === 'failed') void recover('failed');
  });
  window.addEventListener(
    'pagehide',
    () => {
      retire();
      void entry.close();
    },
    { once: true },
  );
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) location.reload();
  });
}
