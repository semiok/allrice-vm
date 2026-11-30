import type {
  Appearance,
  ChatSessionSchema,
  DEntryPageSwitchResultSchema,
} from '@allrice/contracts';

export const pageClosing = 'allrice:d-entry:close';
export const pageCompletion = 'allrice:d-entry:completion';
export const pageDirectoryChanged = 'allrice:d-entry:directory-changed';
export const pageDirectoryRefresh = 'allrice:d-entry:directory-refresh';
export const pageDirectoryLoginChanged =
  'allrice:d-entry:directory-login-changed';
export const pageEmployeeArchived = 'allrice:d-entry:employee-archived';
export const pageNavigate = 'allrice:d-entry:navigate';
export const pageRevoked = 'allrice:d-entry:revoked';
export const pageStartupFailed = 'allrice:d-entry:startup-failed';
export const pageDocumentReady = 'allrice:d-entry:document-ready';
export const pageEditorMounted = 'allrice:d-entry:editor-mounted';
export const pageInitialRootOpened = 'allrice:d-entry:initial-root-opened';
export const pageMuxAttach = 'allrice:d-entry:mux-attach';
export const pageSwitchReady = 'allrice:d-entry:switch-ready';
export const pageThreadSwitchPrepare = 'allrice:d-entry:thread-switch-prepare';
export const pageThreadSwitchPrepared =
  'allrice:d-entry:thread-switch-prepared';
export const pageThreadSwitchCancel = 'allrice:d-entry:thread-switch-cancel';
export const pageThreadScope = 'allrice:d-entry:thread-scope';
export const pageThreadSelected = 'allrice:d-entry:thread-selected';
export type PageThreadScope = Extract<
  ReturnType<typeof DEntryPageSwitchResultSchema.parse>,
  { type: 'switched' }
>;

export const pageNativeThreadRegistered =
  'allrice:d-entry:native-thread-registered';
export const pageNativeThreadSelected =
  'allrice:d-entry:native-thread-selected';
export type PageNativeThreadRegistration = {
  scopeId: string;
  resourceScopeId: string;
  nativeSessionId: string;
  thread: ReturnType<typeof ChatSessionSchema.parse>;
};

export const pageSkillsRefreshed = 'allrice:d-entry:skills-refreshed';

export const pageWorkbenchCommand = 'allrice:d-entry:workbench-command';
export const pageWorkbenchState = 'allrice:d-entry:workbench-state';

export type WorkbenchCommand =
  | {
      action:
        | 'settings'
        | 'automations'
        | 'conversation'
        | 'cancel-creation-selection';
    }
  | { action: 'new-session'; requestId?: string }
  | { action: 'select-session'; threadId: string; requestId: string }
  | { action: 'appearance'; preference: Appearance };

// This selection belongs to the same-origin document, including across the
// native owner's separate bundle. A posted cancellation alone can arrive late.
const creationSelection = Symbol.for('allrice:d-entry:creation-selection');

export function readCreationSelection(doc: Document | null | undefined) {
  const app = doc?.getElementById('app');
  return app
    ? (Reflect.get(app, creationSelection) as string | undefined)
    : undefined;
}

export function setCreationSelection(
  doc: Document | null | undefined,
  token: string | undefined,
) {
  const app = doc?.getElementById('app');
  return !!app && Reflect.set(app, creationSelection, token);
}

export function readWorkbenchAppearance(
  value: unknown,
): Appearance | undefined {
  if (value === 'light' || value === 'dark' || value === 'system') return value;
}

type ActiveSessionArchive = (
  sender: Window,
  scopeId: string,
  resourceScopeId: string,
  threadId: string,
  stopActivity: boolean,
) => Promise<Response>;

export type ActiveSessionArchiveHost = Window & {
  __ALLRICE_ARCHIVE_ACTIVE_SESSIONS__?: Map<string, ActiveSessionArchive>;
};

export function sendPageMessage(
  peer: Window,
  data: object,
  transfer?: Transferable[],
) {
  const args = [data, location.origin];
  const destination = peer.postMessage;
  // Use a native peer method when present. A peer-owned wrapper can change
  // sender attribution, so fall back to the local method for wrapped peers.
  const method =
    typeof destination === 'function' &&
    Function.prototype.toString.call(destination) ===
      'function postMessage() { [native code] }'
      ? destination
      : window.postMessage;
  Reflect.apply(method, peer, transfer ? [...args, transfer] : args);
}

export function readPageMessage(
  event: MessageEvent,
  peer: Window | null | undefined,
  scopeId: string | undefined,
): (Record<string, unknown> & { type: string }) | undefined {
  if (
    !event.isTrusted ||
    !peer ||
    !scopeId ||
    event.origin !== location.origin ||
    event.source !== peer
  )
    return;
  const data = event.data;
  if (
    data &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    Object.hasOwn(data, 'type') &&
    typeof data.type === 'string' &&
    Object.hasOwn(data, 'scopeId') &&
    data.scopeId === scopeId
  )
    return data;
}
