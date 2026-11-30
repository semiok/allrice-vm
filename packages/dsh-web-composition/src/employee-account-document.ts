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
  const { workbench, profileTransport } = createAccountWorkbenchBrowser(
    bootstrap,
    loginSessionId,
    assets,
  );
  const entry = start(mount, workbench, profileTransport);
  window.addEventListener('pagehide', () => void entry.close(), { once: true });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) location.reload();
  });
}
