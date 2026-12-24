import { UuidSchema } from '@allrice/contracts';
import { z } from 'zod';
import { createAccountWorkbenchBrowser } from '../../../apps/web/lib/d-entry/account-workbench-browser';
import { accountBootstrapSchema } from '../../../apps/web/lib/d-entry/account-workbench-wire';
import { publicProfileBundles } from '../../../apps/web/lib/d-entry/public-profile-bundles';
import { rememberAccountDraftHistory } from '../../../apps/web/lib/d-entry/entry-client';
import type { startEmployeeAccountWebEntry } from './employee-account-entry';
import { finishAccountDraftCleanup } from './employee-draft-cleanup';

const input = z.strictObject({
  bootstrap: accountBootstrapSchema,
  loginSessionId: UuidSchema,
  sidebarBrowserEnabled: z.boolean().optional(),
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
  const { bootstrap, loginSessionId, assets, sidebarBrowserEnabled } =
    input.parse(JSON.parse(state.textContent ?? ''));
  state.remove();
  const { workbench, profileTransport, retire, draftCleanup } =
    createAccountWorkbenchBrowser(
      bootstrap,
      loginSessionId,
      assets,
      sidebarBrowserEnabled,
    );
  const entry = start(mount, workbench, profileTransport);
  let recovering = false;
  async function recover(reason: 'sign-in' | 'denied' | 'failed') {
    if (recovering) return;
    recovering = true;
    await entry.close();
    await finishAccountDraftCleanup(draftCleanup);
    const query = new URLSearchParams(location.search);
    query.delete('mode');
    if (reason === 'sign-in') {
      const next = '/?' + query.toString();
      location.replace('/login?' + new URLSearchParams({ next }));
    } else {
      const denied = workbench.withdrawnDraftScope;
      const destination =
        reason === 'failed'
          ? query
          : new URLSearchParams(
              denied?.employeeInstanceId && {
                workspaceId: denied.workspaceId,
                employeeInstanceId: denied.employeeInstanceId,
                ...(denied.threadId
                  ? { threadId: denied.threadId }
                  : { mode: 'draft' }),
              },
            );
      destination.set('openError', reason);
      location.replace('/?' + destination.toString());
    }
  }
  workbench.signal.addEventListener(
    'abort',
    () => {
      const reason: unknown = workbench.signal.reason;
      if (reason === 'sign-in' || reason === 'denied') void recover(reason);
    },
    { once: true },
  );
  void entry.started.then((result) => {
    if (result.state === 'failed') void recover('failed');
  });
  window.addEventListener(
    'pagehide',
    () => {
      void entry.close();
      retire();
    },
    { once: true },
  );
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) {
      rememberAccountDraftHistory(location.href, loginSessionId);
      location.reload();
    }
  });
}
