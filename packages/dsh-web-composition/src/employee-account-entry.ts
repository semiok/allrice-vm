import { applyIndexInjections } from '@deepseek-ai/dsh-client-web';
import type { nativeProfileDocument } from '../../../apps/web/lib/d-entry/profile-browser';
import type { EmployeeAccountWorkbenchPort } from './employee-account-workbench';
import { installAccountWorkbenchDraftStorage } from './employee-draft-storage';
import {
  startEmployeeWebEntry,
  type EmployeeWebEntryClose,
  type EmployeeWebEntryStart,
} from './employee-web-entry';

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
    __DSH_BOOT_READY__?: unknown;
    __DSH_TRANSPORT__?: AccountDocumentTransport['transport'];
  };
  workbench.signal.throwIfAborted();
  if (
    window !== window.top ||
    container.ownerDocument !== document ||
    !container.isConnected ||
    scope.__DSH_BOOT_READY__ !== undefined ||
    scope.__ALLRICE_ACCOUNT_WORKBENCH__ ||
    scope.__DSH_TRANSPORT__
  )
    throw Error(
      'Account workbench requires its own admitted top-level document',
    );

  scope.__ALLRICE_ACCOUNT_WORKBENCH__ = workbench;
  scope.__DSH_TRANSPORT__ = profile.transport;
  function release() {
    workbench.signal.removeEventListener('abort', revoke);
    if (scope.__ALLRICE_ACCOUNT_WORKBENCH__ === workbench)
      delete scope.__ALLRICE_ACCOUNT_WORKBENCH__;
    if (scope.__DSH_TRANSPORT__ === profile.transport)
      delete scope.__DSH_TRANSPORT__;
  }
  function hideDocument() {
    // Native modal portals render into body, outside the AppFrame mount.
    document.documentElement.inert = true;
    document.documentElement.style.display = 'none';
  }
  let entry: ReturnType<typeof startEmployeeWebEntry>;
  try {
    entry = startEmployeeWebEntry(container, {
      async applyRequiredInjections(signal) {
        const active = AbortSignal.any([workbench.signal, signal]);
        const injections = await profile.bootstrap(active);
        active.throwIfAborted();
        installAccountWorkbenchDraftStorage(workbench);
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
  } catch (reason) {
    release();
    hideDocument();
    const errors: unknown[] = [];
    try {
      profile.cancel();
    } catch (error) {
      errors.push(error);
    }
    const retirement = Promise.resolve()
      .then(() => profile.close())
      .catch((error: unknown) => {
        errors.push(error);
      })
      .then((): EmployeeWebEntryClose =>
        errors.length
          ? {
              state: 'unknown',
              reason: new AggregateError(
                errors,
                'Account document cleanup failed',
              ),
            }
          : { state: 'closed' },
      );
    return Object.freeze({
      started: Promise.resolve<EmployeeWebEntryStart>({
        state: 'failed',
        reason,
      }),
      close: () => retirement,
    });
  }
  function close() {
    hideDocument();
    return entry.close();
  }
  function revoke() {
    void close();
  }
  workbench.signal.addEventListener('abort', revoke, { once: true });
  if (workbench.signal.aborted) revoke();
  void entry.started.then((result) => {
    if (result.state === 'failed') revoke();
  });
  return Object.freeze({ started: entry.started, close });
}
