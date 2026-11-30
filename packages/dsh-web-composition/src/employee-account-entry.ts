import { applyIndexInjections } from '@deepseek-ai/dsh-client-web';
import type { nativeProfileDocument } from '../../../apps/web/lib/d-entry/profile-browser';
import type { EmployeeAccountWorkbenchPort } from './employee-account-workbench';
import { installAccountWorkbenchDraftStorage } from './employee-draft-storage';
import { startEmployeeWebEntry } from './employee-web-entry';

interface AccountDocumentTransport {
  /** Already-account-admitted carrier. The Host fences creation and preset
   * mutation through A1 before bootstrap, including rc.2 default restoration.
   * Neither browser catalog filtering nor a navigation abort admits traffic. */
  readonly transport: ReturnType<typeof nativeProfileDocument>['transport'];
  bootstrap(
    signal: AbortSignal,
  ): Promise<Parameters<typeof applyIndexInjections>[0]>;
  cancel(): void;
  close(): Promise<void>;
}

declare global {
  interface Window {
    __ALLRICE_ACCOUNT_WORKBENCH__?: EmployeeAccountWorkbenchPort;
  }
}

/** Called by the admitted account document with exactly one native transport.
 * The server owns the account Host generation, authentication and catalog ACL. */
export function startEmployeeAccountWebEntry(
  container: HTMLElement,
  workbench: EmployeeAccountWorkbenchPort,
  profile: AccountDocumentTransport,
) {
  const scope = window as Window & {
    __DSH_TRANSPORT__?: AccountDocumentTransport['transport'];
  };
  workbench.signal.throwIfAborted();
  if (
    window !== window.top ||
    container.ownerDocument !== document ||
    !container.isConnected ||
    scope.__ALLRICE_ACCOUNT_WORKBENCH__ ||
    scope.__DSH_TRANSPORT__
  )
    throw Error(
      'Account workbench requires its own admitted top-level document',
    );

  installAccountWorkbenchDraftStorage(workbench);
  scope.__ALLRICE_ACCOUNT_WORKBENCH__ = workbench;
  scope.__DSH_TRANSPORT__ = profile.transport;
  function release() {
    workbench.signal.removeEventListener('abort', revoke);
    if (scope.__ALLRICE_ACCOUNT_WORKBENCH__ === workbench)
      delete scope.__ALLRICE_ACCOUNT_WORKBENCH__;
    if (scope.__DSH_TRANSPORT__ === profile.transport)
      delete scope.__DSH_TRANSPORT__;
  }
  const entry = startEmployeeWebEntry(container, {
    async applyRequiredInjections(signal) {
      const active = AbortSignal.any([workbench.signal, signal]);
      const injections = await profile.bootstrap(active);
      active.throwIfAborted();
      await applyIndexInjections(injections, profile.transport.loadBundle);
    },
    cancel: () => profile.cancel(),
    async cleanup() {
      try {
        await profile.close();
      } finally {
        release();
      }
    },
  });
  function revoke() {
    void entry.close();
  }
  workbench.signal.addEventListener('abort', revoke, { once: true });
  if (workbench.signal.aborted) revoke();
  void entry.started.then((result) => {
    if (result.state === 'failed') revoke();
  });
  return entry;
}
