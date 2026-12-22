import { applyIndexInjections } from '@deepseek-ai/dsh-client-web';
import type { AccountDocumentTransport } from '../../../apps/web/lib/d-entry/account-workbench-transport';
import type { EmployeeAccountWorkbenchPort } from './employee-account-workbench';
import { startAccountDocument } from './employee-account-document';
import { installAccountWorkbenchDraftStorage } from './employee-draft-storage';
import {
  startEmployeeWebEntry,
  type EmployeeWebEntryClose,
  type EmployeeWebEntryStart,
} from './employee-web-entry';
import './employee-new-session-layout.css';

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
    __DSH_FILE_UPLOAD__?: {
      fetch: NonNullable<AccountDocumentTransport['uploadAttachment']>;
    };
  };
  workbench.signal.throwIfAborted();
  if (
    window !== window.top ||
    container.ownerDocument !== document ||
    !container.isConnected ||
    scope.__DSH_BOOT_READY__ !== undefined ||
    scope.__ALLRICE_ACCOUNT_WORKBENCH__ ||
    scope.__DSH_TRANSPORT__ ||
    scope.__DSH_FILE_UPLOAD__
  )
    throw Error(
      'Account workbench requires its own admitted top-level document',
    );

  scope.__ALLRICE_ACCOUNT_WORKBENCH__ = workbench;
  document.documentElement.setAttribute('data-allrice-account-workbench', '');
  document.documentElement.toggleAttribute(
    'data-allrice-opening-initial-thread',
    'threadId' in workbench.initial,
  );
  container.classList.add('allrice-account-workbench-content');
  scope.__DSH_TRANSPORT__ = profile.transport;
  const upload = profile.uploadAttachment && {
    fetch: profile.uploadAttachment,
  };
  if (upload) scope.__DSH_FILE_UPLOAD__ = upload;
  function release() {
    workbench.signal.removeEventListener('abort', revoke);
    if (scope.__ALLRICE_ACCOUNT_WORKBENCH__ === workbench) {
      delete scope.__ALLRICE_ACCOUNT_WORKBENCH__;
      document.documentElement.removeAttribute(
        'data-allrice-account-workbench',
      );
      document.documentElement.removeAttribute(
        'data-allrice-opening-initial-thread',
      );
      container.classList.remove('allrice-account-workbench-content');
    }
    if (scope.__DSH_TRANSPORT__ === profile.transport)
      delete scope.__DSH_TRANSPORT__;
    if (upload && scope.__DSH_FILE_UPLOAD__ === upload)
      delete scope.__DSH_FILE_UPLOAD__;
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

if (typeof document !== 'undefined')
  startAccountDocument(startEmployeeAccountWebEntry);
