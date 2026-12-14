import { createAccountHostCapabilityHandler } from './account-host/capabilities.js';
import { createAccountHostDelegate } from './account-host/delegation.js';
import { createAccountHostDocument } from './account-host/document.js';
import { createAccountHostInbox } from './account-host/inbox.js';
import { createAccountHostLifecycle } from './account-host/lifecycle.js';
import { createAccountHostNative } from './account-host/native.js';
import { createAccountHostReverseService } from './account-host/reverse-envelope.js';
import type {
  AccountHostInput,
  AccountHostUploads,
  Entry,
} from './account-host/state.js';

export {
  readAccountDelegationStatus,
  resolveAccountTeamReturn,
  runAccountTeamDelegation,
  withAccountTeamDelegationAuthority,
} from './account-host/delegation.js';
export { requireAccountGuestProviders } from './account-host/lifecycle.js';
export {
  readAccountGuestSession,
  readAccountGuestSubagentGrant,
  readAccountGuestTeamGrant,
  readCurrentAccountGuestSessionOrigin,
} from './account-host/sessions.js';
export { AccountGuestReadSessionRequestSchema } from './account-host/wire.js';

export function createProductionStageAAccountControl(input: AccountHostInput) {
  const entries = new Map<string, Entry>();
  const uploads: AccountHostUploads = new Map();
  const state = { entries, uploads };
  const native = createAccountHostNative(input, entries);
  const inbox = createAccountHostInbox(input, entries, native);
  const delegate = createAccountHostDelegate(entries, native, inbox);
  const {
    control,
    currentModel,
    runJournalOwners,
    recover,
    recoverPromptAcceptance,
    close,
  } = createAccountHostLifecycle(input, entries, uploads, native, inbox);
  const dispatch = createAccountHostCapabilityHandler(
    input,
    state,
    native,
    delegate,
  );
  const service = createAccountHostReverseService(entries, native, dispatch);

  return {
    control,
    service,
    currentModel,
    runJournalOwners,
    recover,
    recoverPromptAcceptance,
    close,
    openNativeDocument: createAccountHostDocument(
      input,
      state,
      native,
      inbox,
      control,
    ),
  };
}
