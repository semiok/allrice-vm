import { ThreadTrajectory } from '@allrice/contracts/thread-diagnostics';
import { z } from 'zod';
import type { ThreadJournalPin } from '@allrice/database/thread-diagnostics';
import { mcpServicesConfiguration } from '../mcp-services/oauth/callback.js';
import {
  createAccountMcpGateway,
  decodeAccountMcpRequest,
} from '../mcp-services/runtime/gateway.js';
import { accountMcpPath } from './account-capabilities/mcp/wire.js';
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
  const configuration = mcpServicesConfiguration();
  const mcpEnabled = Boolean(
    configuration.feishu.credentialsKey ||
    (configuration.hosted.apiKey &&
      configuration.hosted.entitySecret &&
      Object.values(configuration.hosted.apps).some(Boolean)),
  );
  const entries = new Map<string, Entry>();
  const uploads: AccountHostUploads = new Map();
  const state = { entries, uploads };
  const native = createAccountHostNative(input, entries);
  const inbox = createAccountHostInbox(input, entries, native);
  const delegate = createAccountHostDelegate(entries, inbox);
  const {
    control,
    currentModel,
    runJournalOwners,
    recover,
    recoverPromptAcceptance,
    close,
  } = createAccountHostLifecycle(
    mcpEnabled
      ? {
          ...input,
          configuration: { ...input.configuration, nativeMcpServices: true },
        }
      : input,
    entries,
    uploads,
    native,
    inbox,
  );
  const dispatch = createAccountHostCapabilityHandler(
    input,
    state,
    native,
    delegate,
  );
  const service = createAccountHostReverseService(entries, native, dispatch);
  const mcpService = mcpEnabled
    ? createAccountHostReverseService(
        entries,
        native,
        createAccountMcpGateway({ lifetime: input.lifetime, configuration }),
        {
          path: accountMcpPath,
          timeoutMs: 45_000,
          decode: decodeAccountMcpRequest,
        },
      )
    : undefined;

  return {
    control,
    service,
    mcpService,
    currentModel,
    runJournalOwners,
    recover,
    recoverPromptAcceptance,
    close,
    async readThreadTrajectory(
      pin: ThreadJournalPin,
      at: number,
      signal: AbortSignal,
    ) {
      const entry = entries.get(pin.personId);
      const owner = entry?.owner;
      if (
        !entry ||
        !owner ||
        !entry.guest ||
        owner.revoked.aborted ||
        entry.host.organizationId !== pin.organizationId ||
        entry.host.vmId !== pin.vmId ||
        entry.host.instanceId !== pin.instanceId ||
        String(entry.host.leaseEpoch) !== pin.leaseEpoch
      )
        return null;
      const raw = await native.call(
        entry,
        'read-thread-trajectory',
        { nativeSessionId: pin.nativeSessionId, cwd: pin.cwd, at },
        signal,
        owner,
        (active) => native.assertCarrier(entry, owner, active),
      );
      if (raw == null) return null;
      return ThreadTrajectory.pick({ events: true })
        .extend({
          journal: z.enum(['available', 'partial']),
        })
        .parse(raw);
    },
    openNativeDocument: createAccountHostDocument(
      input,
      state,
      native,
      inbox,
      control,
    ),
  };
}
