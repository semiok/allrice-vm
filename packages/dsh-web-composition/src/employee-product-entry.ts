import { applyIndexInjections } from '@deepseek-ai/dsh-client-web';
import type { EarlyProfileBundles } from '../../../apps/web/lib/d-entry/initial-document';
import {
  EmployeeProfileBundleTimeout,
  nativeProfileDocument,
  readEmployeeDocument,
} from '../../../apps/web/lib/d-entry/profile-browser';
import { warmNativePdfWhenIdle } from '../../../apps/web/lib/chatflow/native-document-location';
import { installEmployeeDraftStorage } from './employee-draft-storage';
import {
  startEmployeeWebEntry,
  type EmployeeWebEntryClose,
} from './employee-web-entry';
import {
  pageEditorMounted,
  pageSkillsRefreshed,
  pageStartupFailed,
  pageThreadScope,
  sendPageMessage,
} from '../../../apps/web/lib/d-entry/page-messages';

const container = document.getElementById('app');
const scope = globalThis as typeof globalThis & {
  __DSH_TRANSPORT__?: ReturnType<typeof nativeProfileDocument>['transport'];
  __ALLRICE_D_ENTRY_LIFETIME__?: AbortSignal;
  __ALLRICE_EMPLOYEE_PLUGIN_SELECTION__?: ReturnType<
    typeof nativeProfileDocument
  >['resolveEmployeePluginSelection'];
  __ALLRICE_EMPLOYEE_DOCUMENT__?: {
    scopeId: string;
    signal: AbortSignal;
    earlyBundles?: EarlyProfileBundles;
    claim(): boolean;
    finish(state: 'closed' | 'unknown'): void;
  };
};
const initial = scope.__ALLRICE_EMPLOYEE_DOCUMENT__;
const scopeId = initial?.scopeId ?? container?.dataset.scopeId;
const fail = (reason?: unknown) =>
  sendPageMessage(parent, {
    type: pageStartupFailed,
    scopeId,
    ...(reason instanceof EmployeeProfileBundleTimeout && {
      reason: 'asset-timeout',
    }),
  });
if (initial && !initial.claim()) initial.finish('closed');
else if (initial && container) boot(container, initial);
else {
  fail();
  initial?.finish('closed');
}

function boot(
  container: HTMLElement,
  documentOwner: NonNullable<typeof initial>,
) {
  let profile: ReturnType<typeof nativeProfileDocument> | undefined;
  let entry: ReturnType<typeof startEmployeeWebEntry> | undefined;
  let closing = false;
  function close() {
    if (closing) return;
    closing = true;
    const joined = entry
      ? entry.close()
      : Promise.resolve().then(async (): Promise<EmployeeWebEntryClose> => {
          profile?.cancel();
          await profile?.close();
          return { state: 'closed' };
        });
    const finish = (state: EmployeeWebEntryClose['state']) => {
      documentOwner.signal.removeEventListener('abort', close);
      if (scope.__DSH_TRANSPORT__ === profile?.transport)
        delete scope.__DSH_TRANSPORT__;
      if (scope.__ALLRICE_D_ENTRY_LIFETIME__ === profile?.signal)
        delete scope.__ALLRICE_D_ENTRY_LIFETIME__;
      if (
        scope.__ALLRICE_EMPLOYEE_PLUGIN_SELECTION__ ===
        profile?.resolveEmployeePluginSelection
      )
        delete scope.__ALLRICE_EMPLOYEE_PLUGIN_SELECTION__;
      documentOwner.finish(state);
    };
    void joined.then(
      ({ state }) => finish(state),
      () => finish('unknown'),
    );
  }
  try {
    documentOwner.signal.throwIfAborted();
    const identity = readEmployeeDocument(container.dataset);
    if (identity.scopeId !== documentOwner.scopeId)
      throw Error('Employee document scope is unavailable');
    const drafts = installEmployeeDraftStorage(identity);
    const document = nativeProfileDocument(
      container,
      close,
      (error) => {
        fail(error);
        close();
      },
      documentOwner.earlyBundles,
      (next) => {
        drafts.registerScope(next.nativeSessionId, next.threadId);
        container.ownerDocument.dispatchEvent(
          new CustomEvent(pageThreadScope, { detail: next }),
        );
      },
      drafts.registerDraft,
      () =>
        container.ownerDocument.dispatchEvent(new Event(pageSkillsRefreshed)),
    );
    profile = document;
    scope.__DSH_TRANSPORT__ = document.transport;
    scope.__ALLRICE_D_ENTRY_LIFETIME__ = document.signal;
    scope.__ALLRICE_EMPLOYEE_PLUGIN_SELECTION__ =
      document.resolveEmployeePluginSelection;
    entry = startEmployeeWebEntry(container, {
      async applyRequiredInjections(signal) {
        const injections = await document.bootstrap(signal);
        await applyIndexInjections(injections, document.transport.loadBundle);
      },
      cancel: document.cancel,
      cleanup: document.close,
    });
    documentOwner.signal.addEventListener('abort', close, { once: true });
    void entry.started.then((result) => {
      if (result.state === 'ready' && !document.signal.aborted && !closing) {
        sendPageMessage(parent, { type: pageEditorMounted, scopeId });
        warmNativePdfWhenIdle(document.signal);
      }
      if (result.state !== 'failed' || closing) return;
      fail(result.reason);
      close();
    });
  } catch {
    fail();
    close();
  }
}
