import { scanMcpHistory } from './account-capabilities/mcp/history.js';
import { registerAccountMcp } from './account-capabilities/mcp/registration.js';
import {
  accountMcpDispatchRecord,
  accountMcpToolRecord,
} from './account-capabilities/mcp/wire.js';
import type { McpModelDispatch } from './account-capabilities/mcp/history.js';
import { inspectNativeSession } from './native-session-observation.js';
import { installModelDisclosureHistory } from './account-capabilities/model-disclosure.js';
import { isTeamReturnVocationalToolName } from './account-delegation-wire.js';
import type { z as Zod } from 'zod';
import type { z as DshZod } from 'zod-dsh';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type {
  AccountNativeDraftCatalog,
  DEntryAccountHostKey,
  DEntryEmployeePresetSnapshot,
  DEntryEmployeeSessionBinding,
  ACCOUNT_OPENAI_SOL_HIGH,
} from '@allrice/contracts';
import type * as LinuxAccount from '@allrice/person-vm/linux-account-guest';
import type {
  Context,
  getPropertyDescriptor as NativeGetPropertyDescriptor,
} from '@deepseek-ai/cordis';
import type { remoteErrorOf as NativeRemoteErrorOf } from '@deepseek-ai/dsh-typert-protocol';
import { withoutLegacyHarnessPrompt } from './account-system-prompt.js';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry';
import type * as NativeCommands from '@deepseek-ai/dsh-commands';
import type * as NativeScope from '@deepseek-ai/dsh-scope';
import type * as NativeStore from '@deepseek-ai/dsh-session-store';
import type * as NativeSession from '@deepseek-ai/dsh-session';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace';
import { skillHistoryRecord } from './account-capabilities/skill-history.js';
import type * as NativeSystemPrompt from '@deepseek-ai/dsh-system-prompt';
import type * as NativeLlm from '@deepseek-ai/dsh-llm';
import type { GenerateOptions } from '@deepseek-ai/dsh-llm';
import { isDeepStrictEqual } from 'node:util';
import {
  accountEmployeePresetTools,
  accountEmployeeToolPromptProof,
  accountScienceProxyProof,
  accountWebSearchProof,
  createAccountSubagentAuthority,
  installAccountEmployeeTools,
  loadAccountEmployeeToolModules,
  type AccountToolTurn,
} from './account-employee-tool-guard.js';
import type { AccountWorkspaceIdentity } from './account-employee-workspaces.js';
import { createStageAAccountGuest } from './account-guest-runtime.js';
import { accountMetadataSchemas } from './account-metadata.js';
import {
  createAccountAntCollab,
  createAccountAntCollabPreferenceStore,
} from './account-ant-collab.js';
import type { AccountBrandMediaDescriptor } from './account-brand-media.js';
import { assertNativeEmployeeAgent } from './employee-session-native.js';
import {
  activatePendingAccountRecovery,
  readAccountRecoveryCut,
  readPendingAccountRecovery,
  type PendingAccountRecovery,
} from './account-pending-recovery.js';

import {
  accountGuestProviderProof,
  hasAccountTerminalProvider,
  installAccountTerminalBroker,
} from './account-terminal-provider.js';
import type AccountAttachmentStore from './account-attachment-store.js';
import {
  installAccountGoalGuest,
  loadAccountGoalTools,
} from './account-goal-guest.js';
import {
  AccountAttachmentFailure,
  attachmentErrorType,
  logAccountAttachment,
} from './attachment-diagnostics.js';
import {
  authorizeAccountGuestGoalRound,
  createAccountGuestBrandMedia,
  createAccountGuestMaterialHistory,
  createAccountGuestDelegationTool,
  createAccountGuestTurnReader,
  postAccountGuestControl,
  readAccountAntCollabStatus,
  readAccountGuestSessionBinding,
  readAccountGuestSessionProjection,
  AccountGuestReadError,
  readAccountGuestSubagentGrant,
  readAccountGuestTeamGrant,
  readAccountGuestTeamGrantReceipt,
  readAccountGuestVocationalTools,
  setAccountAntCollabStatus,
  submitAccountWriteReceipt,
  type BrandMediaOrigin,
  type NativeHumanOrigin,
} from './account-capabilities/guest-control.js';
import {
  managedCarrierOffer,
  type ManagedCarrierOffer,
} from './account-capabilities/managed-carrier-wire.js';
import {
  AccountModelSelectionError,
  accountModelResponseError,
  accountModelReadTimeoutMs,
  accountModelSyncCapability,
  accountModelSyncOperation,
  accountModelSyncPreparation,
  accountSelectedModelReceipt,
  nativeAccountModel,
  promptModelMatches,
  type AccountModelSyncJoinOutcome,
  type AccountModelSyncOperation,
  type AccountModelSyncOutcome,
  type AccountSelectedModel as AccountModel,
} from './account-capabilities/model-wire.js';
import {
  nativeDelegationReceipt,
  nativeDispatchInboxOutcome,
  nativeDelegationResult,
  readAccountNativeInbox,
  readNativeDelegationJournal,
  type NativeDelegationInboxLookup,
  type NativeInboxLookup,
} from './account-capabilities/native-proof.js';
import { createAccountVocationalTools } from './account-capabilities/registry.js';
import {
  accountScheduleRegistrationMs,
  readAccountScheduleStartDeadline,
} from './account-capabilities/schedule-wire.js';
import {
  createAccountDelegationToolFence,
  createAccountToolLeases,
  prepareAccountTeamTools,
} from './account-capabilities/team-lease.js';
import {
  AccountTurnAdmissionError,
  createGuestTurnContext,
  readAccountTurnClaimBinding,
} from './account-capabilities/turn-context.js';
import {
  accountDiscardTurnPreparation,
  accountStageTurnPreparation,
  accountTurnPreparationCapability,
  accountTurnPreparationV2,
  accountTurnPreparationWire,
} from './account-capabilities/turn-context-wire.js';
import { accountToolLeaseRootSchema } from './account-capabilities/team-lease-wire.js';
import {
  accountHistoryRecord,
  type TeamHistoryReturnProof,
} from './account-capabilities/team-history.js';
import type { AccountScheduleWrite } from './account-host/wire.js';

export {
  createAccountGuestBrandMedia,
  createAccountGuestDelegationTool,
  readAccountAntCollabStatus,
  readAccountGuestSessionBinding,
  readAccountGuestSubagentGrant,
  readAccountGuestTeamGrant,
  readAccountGuestVocationalTools,
  setAccountAntCollabStatus,
  submitAccountWriteReceipt,
};
export {
  nativeDelegationIssuer,
  nativeInboxFacts,
} from './account-capabilities/native-proof.js';
export {
  createAccountVocationalTools,
  nativeDelegationReceipt,
  nativeDelegationResult,
  readAccountNativeInbox,
  readNativeDelegationJournal,
  type NativeDelegationInboxLookup,
  type NativeInboxLookup,
};

type WriteCommand =
  | 'begin-tool-a2-write'
  | 'discard-tool-a2-write'
  | 'finish-a2-write'
  | 'begin-terminal-a2-write'
  | 'discard-terminal-a2-write'
  | 'begin-attachment'
  | 'publish-attachment'
  | 'finish-attachment';

export const name = 'allrice-account-guest-control';
export const inject = [
  'agentPresets',
  'agentTeams',
  'storageDomain',
  'agents',
  'allricePrincipal',
  'attachments',
  'commands',
  'connection',
  'fileUploads',
  'fs',
  'goals',
  'sandboxPolicy',
  'sessionController',
  'sessionPersistence',
  'sessionProjections',
  'sessionQuery',
  'sessionTitle',
  'sessions',
  'shellEnv',
  'skills',
  'subprocess',
  'systemPrompt',
  'subagents',
  'tools',
  'userQuestions',
  'workingDirectory',
  'workspaceController',
  'workspaceRegistry',
];

type Configuration = {
  host: DEntryAccountHostKey;
  employees: readonly AccountWorkspaceIdentity[];
  presets: readonly DEntryEmployeePresetSnapshot[];
  seal: { runtimeDigest: string; bwrapSha256: string };
  plugins: PresetDefinition['plugins'];
  cliPath: string;
  reverseOrigin: string;
  attachmentUploadMaxBytes: number;
  previewMaxBytes: number;
  egressCapability: string;
  secret: string;
  turnContext?: true;
  modelSelection?: true;
  platformApi?: true;
  openAiSolHigh?: Pick<
    typeof ACCOUNT_OPENAI_SOL_HIGH,
    'provider' | 'model' | 'reasoningEffort'
  >;
  webSearchEnabled?: true;
  mcpServices?: true;
  goalEnabled?: true;
  brandMedia?: AccountBrandMediaDescriptor;
};

function matches(expected: string, supplied: string | null) {
  return (
    supplied !== null &&
    /^[0-9a-f]{64}$/.test(supplied) &&
    timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))
  );
}

function nativeSessionNotFound(error: unknown) {
  return (
    error instanceof Error &&
    (error.name === 'ApiSessionNotFound' ||
      ('code' in error && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND'))
  );
}

class AccountModelWriteExpired extends AccountModelSelectionError {
  constructor() {
    super('timeout');
  }
}

export function assertAccountModelWriteDeadline(deadline: number) {
  if (performance.now() >= deadline) throw new AccountModelWriteExpired();
}

/** Session resolves Cordis dispatch validation before appending. Ordinary
 * session/event observers run later and cannot veto the write. */
export function installAccountModelWriteFence(ctx: Context) {
  const current = new AsyncLocalStorage<{
    session: NativeSession.Session;
    selected: ReturnType<typeof nativeAccountModel>;
    assertCurrent: () => void;
    accepted: boolean;
    refusedAtAppend: boolean;
    closed: boolean;
  }>();
  const active = new Set<Promise<unknown>>();
  const stop = new AbortController();
  ctx.effect(function* () {
    yield ctx.on(
      'internal/dispatch',
      (mode, name, args) => {
        const write = current.getStore();
        if (!write || mode !== 'emit' || name !== 'session/event') return;
        const [session, event] = args as [
          unknown,
          NativeSession.SessionEvent | undefined,
        ];
        if (event?.type !== 'model/selection') return;
        if (
          session !== write.session ||
          write.accepted ||
          !isDeepStrictEqual(event.data, write.selected)
        )
          throw new AccountModelSelectionError('denied');
        stop.signal.throwIfAborted();
        try {
          write.assertCurrent();
        } catch (error) {
          if (error instanceof AccountModelWriteExpired)
            write.refusedAtAppend = true;
          throw error;
        }
        write.accepted = true;
      },
      { global: true },
    );
    // Cordis tears down this effect in reverse order.
    yield async () => {
      stop.abort();
      await Promise.allSettled(active);
    };
  });
  async function run(
    agent: Agent,
    selected: AccountModel,
    assertCurrent: () => void,
    invoke: () => Promise<void>,
  ) {
    stop.signal.throwIfAborted();
    let started = false;
    let result: Promise<boolean | 'unchanged'>;
    try {
      // AgentLoop cancels and joins maintenance before detaching this Session.
      result = agent.runMaintenance((maintenance) => {
        started = true;
        const write = {
          session: agent.session,
          selected: nativeAccountModel(selected),
          accepted: false,
          refusedAtAppend: false,
          closed: false,
          assertCurrent() {
            maintenance.throwIfAborted();
            assertCurrent();
          },
        };
        const matchesRecorded = () =>
          isDeepStrictEqual(
            ctx
              .get('sessionProjections')
              ?.snapshot(write.session, ['modelSelection']).values
              .modelSelection?.next,
            write.selected,
          );
        const alreadyRecorded = matchesRecorded();
        return current.run(write, async () => {
          try {
            try {
              await invoke();
            } catch (error) {
              if (!write.refusedAtAppend || write.accepted) throw error;
            }
            if (write.accepted) return true;
            if (write.refusedAtAppend) return false;
            // DSH skips a duplicate append when the exact choice is already
            // durable. The controller must still finish under the same fence.
            if (!alreadyRecorded || !matchesRecorded())
              throw new AccountModelSelectionError('denied');
            try {
              write.assertCurrent();
              return 'unchanged';
            } catch (error) {
              if (error instanceof AccountModelWriteExpired) return false;
              throw error;
            }
          } finally {
            write.closed = true;
          }
        });
      });
    } catch (error) {
      if (started) throw error;
      return false;
    }
    active.add(result);
    try {
      return await result;
    } finally {
      active.delete(result);
    }
  }
  return Object.assign(run, {
    currentSelection() {
      const write = current.getStore();
      return write && !write.accepted && !write.closed
        ? write.selected
        : undefined;
    },
  });
}

/** A4 serializes dispatch by native Session. Keep its one exact operation on
 * the live Agent, with the outcome of that maintenance and its own flush. */
export function createAccountModelSyncReceipts() {
  const slots = new WeakMap<
    Agent,
    {
      binding: DEntryEmployeeSessionBinding;
      operation: AccountModelSyncOperation;
      pending?: true;
      run?: { deadline: number; outcome: Promise<AccountModelSyncJoinOutcome> };
    }
  >();
  function slot(
    agent: Agent,
    binding: DEntryEmployeeSessionBinding,
    operation: AccountModelSyncOperation,
  ) {
    const current = slots.get(agent);
    if (
      !current ||
      !isDeepStrictEqual(current.binding, binding) ||
      !isDeepStrictEqual(current.operation, operation)
    )
      throw new AccountModelSelectionError('denied');
    return current;
  }
  return {
    prepare(
      agent: Agent,
      binding: DEntryEmployeeSessionBinding,
      operation: AccountModelSyncOperation,
    ) {
      const prior = slots.get(agent);
      if (prior?.pending || prior?.operation.scopeId === operation.scopeId)
        throw new AccountModelSelectionError('denied');
      slots.set(agent, { binding, operation });
    },
    run(
      agent: Agent,
      binding: DEntryEmployeeSessionBinding,
      operation: AccountModelSyncOperation,
      deadline: number,
      write: () => Promise<AccountModelSyncOutcome>,
    ) {
      const current = slot(agent, binding, operation);
      if (current.run) throw new AccountModelSelectionError('denied');
      current.pending = true;
      const outcome = Promise.resolve()
        .then(write)
        .finally(() => {
          delete current.pending;
        });
      current.run = { deadline, outcome };
      return outcome;
    },
    join(
      agent: Agent,
      binding: DEntryEmployeeSessionBinding,
      operation: AccountModelSyncOperation,
      deadline: number,
    ) {
      const current = slot(agent, binding, operation);
      // Close an untouched slot before attesting that no Guest write ran.
      // The original command cannot start if it arrives after this receipt.
      current.run ??= { deadline, outcome: Promise.resolve('not-started') };
      if (current.run.deadline !== deadline)
        throw new AccountModelSelectionError('denied');
      return current.run.outcome;
    },
  };
}

const readRetainedAccountCut = async (
  ctx: Pick<Context, 'sessions' | 'sessionPersistence'>,
  args: PendingAccountRecovery,
  signal: AbortSignal,
) =>
  readAccountRecoveryCut(
    await readNativeDelegationJournal(
      ctx,
      args.nativeSessionId as SessionId,
      signal,
    ),
    args,
  );

export async function discardRetainedAccountInput(
  ctx: Pick<Context, 'sessions' | 'sessionPersistence' | 'sessionController'>,
  args: PendingAccountRecovery & { checkpointId?: string },
  signal: AbortSignal,
  prepare: () => Promise<void>,
  assertAgent: (agent: Agent) => void,
  mayRemove: () => boolean = () => true,
) {
  const id = args.nativeSessionId as SessionId;
  const inspect = () => readRetainedAccountCut(ctx, args, signal);
  const cut = await inspect();
  if (!cut || (args.checkpointId && args.checkpointId !== cut.checkpointId))
    return null;
  const receipt = {
    messageId: cut.message.id,
    cursor: args.cursor,
    checkpointId: cut.checkpointId,
  };
  if (cut.kind === 'discarded') return receipt;
  if (!mayRemove()) return null;
  await prepare();
  signal.throwIfAborted();
  const resolved = await ctx.sessionController.resolveAgent(id);
  if ('error' in resolved) throw resolved.error;
  const { agent } = resolved;
  const pending = await inspect();
  assertAgent(agent);
  if (
    pending?.kind !== 'pending' ||
    pending.checkpointId !== cut.checkpointId ||
    agent.status !== 'idle' ||
    agent.inbox.nextTurn.length !== 1 ||
    agent.inbox.nextStep.length !== 0 ||
    !isDeepStrictEqual(agent.inbox.nextTurn[0], pending.message) ||
    !mayRemove()
  )
    return null;
  signal.throwIfAborted();
  await ctx.sessionController.updateQueue({
    sessionId: id,
    itemId: pending.message.id,
    action: { kind: 'remove' },
  });
  const discarded = await inspect();
  return discarded?.kind === 'discarded' &&
    discarded.checkpointId === cut.checkpointId
    ? receipt
    : null;
}

export async function apply(ctx: Context, config: Configuration) {
  const linuxHome = new URL('./linux-account-guest.js', import.meta.url).href;
  const linux: typeof LinuxAccount = await import(linuxHome);
  const closing = new AbortController();
  const modelSyncReceipts = createAccountModelSyncReceipts();
  const { host, secret } = config;
  if (!/^[0-9a-f]{64}$/.test(secret))
    throw Error('D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE');
  const nativeRequire = createRequire(config.cliPath);
  const { Context: NativeContext } = (await import(
    pathToFileURL(nativeRequire.resolve('@deepseek-ai/cordis')).href
  )) as { Context: typeof Context };
  const nativeRoot = ctx[NativeContext.root];
  const attachments = ctx.attachments as AccountAttachmentStore;
  if (
    typeof attachments.publish !== 'function' ||
    !hasAccountTerminalProvider(nativeRoot)
  )
    throw Error('D_ENTRY_ACCOUNT_GUEST_PROVIDER_UNAVAILABLE');

  const accountDelegationBatchLimit = 64;
  class AccountDelegationBatchArgumentError extends Error {
    readonly code = 'gateway/arguments-invalid';
    readonly details = { field: 'items', max: accountDelegationBatchLimit };
    constructor() {
      super(
        `Provide between 1 and ${accountDelegationBatchLimit} delegation result items.`,
      );
    }
  }
  async function readDelegationSessions(
    ids: readonly string[],
    signal: AbortSignal,
  ): Promise<{ allowed: Set<string>; frozen: Set<string> }> {
    if (!ids.length) return { allowed: new Set(), frozen: new Set() };
    const { value } = await readAccountGuestSessionProjection(
      config,
      'read-sessions',
      { ids },
      signal,
      closing.signal,
      (reply) =>
        z
          .strictObject({
            allowedIds: z.array(z.string().min(1).max(256)),
            frozenIds: z.array(z.string().min(1).max(256)).optional(),
          })
          .parse(reply),
    );
    return {
      allowed: new Set(value.allowedIds),
      frozen: new Set(value.frozenIds ?? []),
    };
  }

  function reverse(
    command:
      | 'read-model'
      | 'watch-tool-grants'
      | 'register-child'
      | 'authorize-goal'
      | 'record-goal-mutation'
      | WriteCommand,
    args: object,
    signal: AbortSignal,
  ) {
    // A2 joins still need to settle the original receipt during retirement.
    const active =
      command === 'finish-a2-write' ||
      command === 'finish-attachment' ||
      command === 'discard-tool-a2-write' ||
      command === 'discard-terminal-a2-write' ||
      command === 'record-goal-mutation'
        ? signal
        : AbortSignal.any([signal, closing.signal]);
    return postAccountGuestControl(config, command, args, active);
  }

  async function readModel(id: string, signal?: AbortSignal) {
    const deadline = AbortSignal.timeout(accountModelReadTimeoutMs);
    const active = AbortSignal.any([
      deadline,
      closing.signal,
      ...(signal ? [signal] : []),
    ]);
    try {
      const response = await reverse('read-model', { id }, active);
      if (!response.ok) {
        await response.body?.cancel();
        throw accountModelResponseError(response);
      }
      const selected = accountSelectedModelReceipt(z)
        .nullable()
        .parse(await response.json());
      active.throwIfAborted();
      return selected;
    } catch (error) {
      signal?.throwIfAborted();
      closing.signal.throwIfAborted();
      if (deadline.aborted)
        throw new AccountModelSelectionError('timeout', { cause: error });
      throw error;
    }
  }

  const toolLeaseObserver: {
    watch?(binding: DEntryEmployeeSessionBinding): void;
  } = {};
  async function readSession(
    id: string,
    signal: AbortSignal,
    peers?: readonly string[],
  ) {
    const session = await readAccountGuestSessionBinding(
      config,
      closing.signal,
      id,
      signal,
      peers,
    );
    if (session) toolLeaseObserver.watch?.(session.binding);
    return session;
  }

  async function observeWrite(
    command: WriteCommand,
    id: string,
    operationId: string,
    signal: AbortSignal,
  ) {
    const response = await reverse(
      command,
      {
        id,
        operationId,
        ...(command === 'begin-terminal-a2-write' && { issuedAt: Date.now() }),
      },
      signal,
    );
    if (response.status !== 204) {
      await response.body?.cancel();
      throw Error('D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE');
    }
  }

  async function registerToolWrite(
    id: string,
    operationId: string,
    signal: AbortSignal,
    schedule?: AccountScheduleWrite,
  ) {
    const startedAt = performance.now();
    const response = await reverse(
      'begin-tool-a2-write',
      { id, operationId, issuedAt: Date.now(), ...(schedule && { schedule }) },
      AbortSignal.any([
        signal,
        AbortSignal.timeout(accountScheduleRegistrationMs),
      ]),
    );
    if (response.status !== 204) {
      await response.body?.cancel();
      throw Error('D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE');
    }
    if (!schedule) return startedAt;
    return readAccountScheduleStartDeadline(response.headers, startedAt);
  }

  const { z } = nativeRequire('zod') as { z: typeof Zod };
  const metadata = accountMetadataSchemas(z);
  const [{ getPropertyDescriptor }, { remoteErrorOf }] = await Promise.all([
    import(
      pathToFileURL(nativeRequire.resolve('@deepseek-ai/cordis')).href
    ) as Promise<{ getPropertyDescriptor: typeof NativeGetPropertyDescriptor }>,
    import(
      pathToFileURL(nativeRequire.resolve('@deepseek-ai/dsh-typert-protocol'))
        .href
    ) as Promise<{ remoteErrorOf: typeof NativeRemoteErrorOf }>,
  ]);
  const carrierOffer = managedCarrierOffer(z);
  let managedCarrier: ManagedCarrierOffer | undefined;
  let readToolTurn: ((id: string) => AccountToolTurn) | undefined;
  const delegationFence = createAccountDelegationToolFence();
  const isHumanRootTurn = (agent: Agent) =>
    agent.session.header.parentSession === undefined &&
    !delegationFence.blocks(agent) &&
    readToolTurn?.(agent.id) === 'human';
  function allowsTeamReturnVocationalClaim(
    id: string,
    occurrence: { messageId: string; turn: number },
    name?: string,
  ) {
    const agent = ctx.agents.get(id as SessionId);
    const turn = readToolTurn?.(id);
    return (
      agent !== undefined &&
      agent.session.header.parentSession === undefined &&
      (turn === 'human' || turn === 'other') &&
      delegationFence.matchesReturn(
        agent,
        occurrence.messageId,
        occurrence.turn,
      ) &&
      (name === undefined || isTeamReturnVocationalToolName(name))
    );
  }
  const turnReader =
    config.turnContext && createAccountGuestTurnReader(config, z);
  const turnContext =
    turnReader &&
    createGuestTurnContext({
      lifetime: closing.signal,
      modelSelection: config.modelSelection,
      eligible: isHumanRootTurn,
      assertBinding(agent, binding) {
        if (
          binding.personId !== host.personId ||
          binding.organizationId !== host.organizationId ||
          binding.vmId !== host.vmId
        )
          throw new AccountTurnAdmissionError('D_ENTRY_ACCOUNT_GUEST_REVOKED');
        try {
          assertNativeEmployeeAgent(ctx, agent, binding);
        } catch (cause) {
          if (
            cause instanceof Error &&
            cause.message === 'PRINCIPAL_EMPLOYEE_SESSION_DENIED'
          )
            throw new AccountTurnAdmissionError(cause.message, { cause });
          throw cause;
        }
      },
      assertCarrier(candidate) {
        if (
          'authority' in candidate &&
          !isDeepStrictEqual(candidate.authority.carrier, managedCarrier)
        )
          throw new AccountTurnAdmissionError('D_ENTRY_ACCOUNT_GUEST_REVOKED');
      },
      watchBinding: (binding) => toolLeaseObserver.watch?.(binding),
      readPrep: (id, signal, model, picker) =>
        turnReader.readPrep(id, signal, false, model, picker),
      readDispatch: turnReader.readDispatch,
      async readClaimBinding({ sessionId, scopeId, requestId }, signal) {
        const active = AbortSignal.any([
          signal,
          AbortSignal.timeout(accountModelReadTimeoutMs),
        ]);
        try {
          const reply = await postAccountGuestControl(
            config,
            'read-turn-dispatch',
            {
              id: sessionId,
              model: false,
              picker: true,
              claim: { scopeId, requestId },
            },
            active,
          );
          return await readAccountTurnClaimBinding(reply, active, z);
        } catch (cause) {
          signal.throwIfAborted();
          if (
            cause instanceof AccountTurnAdmissionError ||
            (cause instanceof Error &&
              cause.message === 'D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE')
          )
            throw cause;
          throw Error('D_ENTRY_ACCOUNT_GUEST_CONTROL_UNAVAILABLE', { cause });
        }
      },
      async readLegacyBinding(id, signal) {
        try {
          const session = await readSession(id, signal);
          return session && !session.revoked.aborted ? session : null;
        } catch (cause) {
          signal.throwIfAborted();
          if (cause instanceof AccountGuestReadError && cause.code === 'DENIED')
            throw new AccountTurnAdmissionError(cause.message, { cause });
          throw cause;
        }
      },
    });
  const { appendPluginRecord, pluginRecordOf } = (await import(
    pathToFileURL(nativeRequire.resolve('@deepseek-ai/dsh-session-store')).href
  )) as typeof NativeStore;
  const subagentAuthority = createAccountSubagentAuthority(
    ctx,
    z,
    (id, signal, forExecution, returnProjection) =>
      readAccountGuestSubagentGrant(
        config,
        id,
        AbortSignal.any([signal, closing.signal]),
        z,
        forExecution,
        returnProjection,
      ),
  );
  const guest = await createStageAAccountGuest(ctx, {
    binding: host,
    seal: config.seal,
    lifetime: closing.signal,
    linux,
    metadataNative: { getPropertyDescriptor, remoteErrorOf },
    plugins: accountEmployeePresetTools(config.plugins),
    employees: config.employees,
    finishesDispatchBinding: turnContext?.finishesDispatchBinding,
    authority: {
      readSession,
      // Employee directories are real A2 roots. This bridge grants no virtual
      // files unless the Worker supplies exact immutable per-operation files.
      async readCapabilityViews() {
        return [];
      },
    },
    async registerChild(parent, id, signal) {
      const epoch = subagentAuthority.spawningEpoch(parent);
      const response = await reverse(
        'register-child',
        {
          parent,
          id,
          ...(epoch && { subagentGrantEpoch: epoch }),
        },
        signal,
      );
      if (!response.ok) throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
      const binding = (await response.json()) as DEntryEmployeeSessionBinding;
      signal.throwIfAborted();
      return binding;
    },
  });
  const goal = config.goalEnabled === true ? await enableGoal() : undefined;
  async function enableGoal() {
    // The sealed profile's selected in-process providers must expose
    // continuable Agents. Reject any later external activation provider.
    const subagents = ctx.get('subagents');
    for (const name of ['spawn', 'fork']) {
      const provider = subagents?.getProvider(name);
      if (provider && !provider.continuable)
        throw Error('D_ENTRY_ACCOUNT_GOAL_NOT_ADMITTED');
    }
    ctx.on('subagent/provider-added', (provider) => {
      if (!provider.continuable)
        throw Error('D_ENTRY_ACCOUNT_GOAL_NOT_ADMITTED');
    });
    const fromCli = createRequire(config.cliPath);
    const commands: typeof NativeCommands = await import(
      pathToFileURL(fromCli.resolve('@deepseek-ai/dsh-commands')).href
    );
    const scope: typeof NativeScope = await import(
      pathToFileURL(fromCli.resolve('@deepseek-ai/dsh-scope')).href
    );
    const tools = await loadAccountGoalTools(ctx, config.cliPath);
    return installAccountGoalGuest(ctx, {
      host,
      lifetime: closing.signal,
      readSession,
      runLinux: guest.linux.run,
      parseCommand: commands.parseCommand,
      carrierKeyOf: scope.carrierKeyOf,
      tools,
      authorize(args, signal) {
        return goalControl('authorize-goal', args, signal);
      },
      authorizeRound(scope, signal) {
        return authorizeAccountGuestGoalRound(
          config,
          scope,
          AbortSignal.any([signal, closing.signal]),
          tools.HarnessError,
        );
      },
      recordMutation(receipt, signal) {
        return goalControl(
          'record-goal-mutation',
          { scope: receipt.scope, receipt },
          signal,
        );
      },
    });
  }
  async function goalControl(
    command: 'authorize-goal' | 'record-goal-mutation',
    args: object,
    caller: AbortSignal,
  ) {
    const signal = AbortSignal.any([caller, AbortSignal.timeout(3_000)]);
    const response = await reverse(command, args, signal);
    if (response.status !== 204) {
      await response.body?.cancel();
      throw Error('D_ENTRY_ACCOUNT_GOAL_NOT_ADMITTED');
    }
    signal.throwIfAborted();
  }
  installAccountTerminalBroker(ctx, nativeRoot, {
    guest: guest.linux,
    lifetime: closing.signal,
    async authorize(id, cwd, signal) {
      const origin = await readSession(id, signal);
      const agent = ctx.agents.get(id as SessionId);
      if (
        !origin ||
        !agent ||
        origin.binding.parentNativeSessionId !== null ||
        origin.binding.cwd !== cwd
      )
        throw Error('D_ENTRY_ACCOUNT_TERMINAL_DENIED');
      assertNativeEmployeeAgent(ctx, agent, origin.binding);
    },
    register(id, operationId, signal) {
      return observeWrite('begin-terminal-a2-write', id, operationId, signal);
    },
    discard(id, operationId) {
      return submitAccountWriteReceipt(
        (signal) =>
          observeWrite('discard-terminal-a2-write', id, operationId, signal),
        closing.signal,
        true,
      );
    },
    finish(id, operationId) {
      return submitAccountWriteReceipt(
        (signal) => observeWrite('finish-a2-write', id, operationId, signal),
        closing.signal,
        true,
      );
    },
  });
  const sdk = createRequire(
    nativeRequire.resolve('@deepseek-ai/dsh-sdk-minimal/package.json'),
  );
  const { createUserMessage } = (await import(
    pathToFileURL(sdk.resolve('@deepseek-ai/dsh-llm')).href
  )) as Pick<typeof NativeLlm, 'createUserMessage'>;
  const { createScope } = (await import(
    pathToFileURL(sdk.resolve('@deepseek-ai/dsh-scope')).href
  )) as Pick<typeof NativeScope, 'createScope'>;
  const { joinContextSections } = (await import(
    pathToFileURL(sdk.resolve('@deepseek-ai/dsh-system-prompt')).href
  )) as Pick<typeof NativeSystemPrompt, 'joinContextSections'>;
  const storageRequire = createRequire(
    nativeRequire.resolve('@deepseek-ai/dsh-storage-domain'),
  );
  const { z: storageZod } = storageRequire('zod') as { z: typeof DshZod };
  const preferences = createAccountAntCollabPreferenceStore(
    ctx,
    storageZod,
    true,
  );
  await preferences.ensureAvailable().catch(() => {
    ctx.logger.warn('Native Team preference storage unavailable');
  });
  let readAntOrigin: NativeHumanOrigin | undefined;
  let readBrandMediaOrigin: BrandMediaOrigin | undefined;
  let readAntBusy:
    ((lead?: string) => { busy: boolean; revision: number }) | undefined;
  const delegationTool = createAccountGuestDelegationTool(
    ctx,
    config,
    closing.signal,
    z,
    {
      readOrigin: (id) => readAntOrigin?.(id) ?? null,
      assertAgent: (agent, binding) =>
        assertNativeEmployeeAgent(ctx, agent, binding),
    },
  );
  const ant = createAccountAntCollab(
    ctx,
    { createScope, delegationTool },
    preferences,
    {
      signal: closing.signal,
      admittedTurns: true,
      teamAvailable: (agent, epoch) => toolLeases.teamAvailable(agent, epoch),
      teamGrantAbsent: (agent) => toolLeases.teamGrantAbsent(agent),
      readGrant: (id, signal, forExecution) =>
        toolLeases.readTeamGrant(
          ctx.agents.get(id as SessionId),
          () =>
            readAccountGuestTeamGrantReceipt(
              config,
              closing.signal,
              id,
              signal,
              z,
              forExecution,
              true,
            ),
          forExecution,
        ),
    },
  );
  const toolLeases: ReturnType<typeof createAccountToolLeases> =
    createAccountToolLeases({
      lifetime: closing.signal,
      generation: host.generation,
      z,
      open: (id, signal) => reverse('watch-tool-grants', { id }, signal),
      matches(agent, binding) {
        try {
          assertNativeEmployeeAgent(ctx, agent, binding);
          return true;
        } catch {
          return false;
        }
      },
      teamChanged(agent) {
        const grant = toolLeases.read(agent, 'team');
        if (!grant) return;
        const mounted = ant.mountGrant(agent);
        if ((mounted?.epoch ?? null) === grant.epoch) return;
        return ant.restoreFromLease(agent, () =>
          toolLeases.read(agent, 'team') === grant ? grant.epoch : undefined,
        );
      },
    });
  toolLeaseObserver.watch = (binding) => {
    if (binding.parentNativeSessionId !== null) return;
    const agent = ctx.agents.get(binding.nativeSessionId as SessionId);
    if (!agent) return;
    try {
      assertNativeEmployeeAgent(ctx, agent, binding);
    } catch {
      return;
    }
    toolLeases.watch(agent);
  };
  function retainedHumanPrompt(message: Agent['inbox']['nextTurn'][number]) {
    return (
      message.source.kind === 'user' &&
      'principal' in message.source &&
      message.source.principal?.kind === 'allrice-d-entry' &&
      'scopeId' in message.source.principal
    );
  }

  // Native AgentLoop holds the retained inbox until this hook joins.
  ctx.on(
    'agent/created',
    async ({ agent, signal }) => {
      const requiresOrdinaryLease = (
        message: Agent['inbox']['nextTurn'][number],
      ) =>
        retainedHumanPrompt(message) &&
        !delegationFence.pendingInput(agent, message);
      if (
        agent.session.header.parentSession === undefined &&
        (agent.inbox.nextTurn.some(requiresOrdinaryLease) ||
          agent.inbox.nextStep.some(requiresOrdinaryLease))
      ) {
        // A retained Team return can legitimately have a blocked lease.
        await prepareAccountTeamTools(
          toolLeases,
          agent,
          signal ?? closing.signal,
          false,
        );
      }
      return undefined;
    },
    { global: true },
  );
  ctx.on(
    'agent/error',
    ({ agent, turn }) => delegationFence.failClaim(agent, turn),
    { global: true },
  );
  if (turnContext)
    ctx.on(
      'agent/inbox/inserted',
      ({ agent, message }) => turnContext.inserted(agent, message),
      { global: true },
    );
  ctx.on(
    'agent/inbox/claimed',
    ({ agent, message, turn }) => {
      delegationFence.claimed(agent, message, turn);
      turnContext?.claim(agent, message, turn);
      toolLeases.watch(agent);
    },
    { global: true },
  );
  ctx.on(
    'agent/inbox/discarded',
    ({ agent, message }) => {
      delegationFence.discarded(agent, message);
      turnContext?.discard(agent, message);
    },
    { global: true },
  );
  ctx.on(
    'session/event',
    (session, event) => {
      if (
        event.type !== 'turn/end' &&
        event.type !== 'user/message' &&
        event.type !== 'llm/retry' &&
        event.type !== 'llm/retry-started'
      )
        return;
      const agent = ctx.agents.get(session.id);
      if (agent?.session !== session) return;
      if (event.type === 'turn/end') {
        delegationFence.finished(agent, event.data.turn);
        turnContext?.finishTurn(agent, event.data.turn);
      } else if (event.type === 'user/message') {
        turnContext?.recordAdoption(agent, event.data, event.seq);
      } else turnContext?.observeRetry(agent, event);
    },
    { global: true },
  );
  if (turnContext)
    ctx.on('agent/request-error', turnContext.withManagedRetry, {
      global: true,
      prepend: true,
    });
  if (turnContext)
    ctx.on(
      'agent/pre-step',
      async ({ agent, turn, signal }, next) => {
        await turnContext.verifyClaim(agent, turn, signal);
        const decision = await next();
        if (decision.kind === 'enter')
          turnContext.enter(agent, turn, signal, decision.messages);
        return decision;
      },
      { global: true, prepend: true },
    );
  ctx.on(
    'agent/disposed',
    ({ agent }) => {
      turnContext?.retire(agent);
      toolLeases.retire(agent);
    },
    { global: true },
  );
  ctx.effect(() => async () => {
    closing.abort();
    await toolLeases.close();
    await ant.close();
    await preferences.close();
  });
  const mcp = registerAccountMcp({
    enabled: config.mcpServices === true,
    ctx,
    config,
    lifetime: closing.signal,
    z,
    maybeEnabled(context) {
      const prep = turnContext?.prepFor(context);
      return prep && !('status' in prep) ? prep.mcpCandidate : undefined;
    },
    subagentEpoch: subagentAuthority.childEpoch,
    finishAttachment(id, operationId) {
      return submitAccountWriteReceipt(
        (active) =>
          observeWrite('discard-tool-a2-write', id, operationId, active),
        closing.signal,
        true,
      );
    },
    async binding(agent, signal) {
      const session = await readSession(agent.id, signal);
      if (!session || session.revoked.aborted)
        throw Error('MCP_FILE_PUBLICATION_DENIED');
      assertNativeEmployeeAgent(ctx, agent, session.binding);
      return session.binding;
    },
    recordDispatch(session, data: McpModelDispatch) {
      appendPluginRecord(session, accountMcpDispatchRecord, data);
    },
    recordResult(session, data) {
      appendPluginRecord(session, accountMcpToolRecord, data);
    },
  });
  const modelDisclosure = installModelDisclosureHistory(ctx, z, {
    appendPluginRecord,
    pluginRecordOf,
  });
  const vocational = createAccountVocationalTools(
    ctx,
    config.cliPath,
    closing.signal,
    (agent, signal, mode) =>
      readAccountGuestVocationalTools(
        config,
        closing.signal,
        agent.id,
        signal,
        (binding) => assertNativeEmployeeAgent(ctx, agent, binding),
        mode,
      ),
  );
  const brandMedia =
    config.brandMedia &&
    (await createAccountGuestBrandMedia(
      ctx,
      { ...config, brandMedia: config.brandMedia },
      closing.signal,
      () => readBrandMediaOrigin,
      z,
      (context) => {
        const prep = turnContext?.prepFor(context);
        return prep && !('status' in prep)
          ? (prep.brandMediaGrant ?? undefined)
          : undefined;
      },
    ));
  const {
    admitMemoryTools,
    admitScienceProxyTool,
    prepareTeamModelRequest,
    prepareSkillHistory,
    observeSkillLoadContext,
    recordSkillResource,
    recordAccountToolDenial,
    hasManagedWebSearch,
    hasScienceProxy,
  } = await installAccountEmployeeTools(ctx, {
    antCollab: ant,
    readMaterialHistory: createAccountGuestMaterialHistory(
      config,
      closing.signal,
      () => readBrandMediaOrigin,
      z,
    ),
    ...(turnContext && {
      assemblyReadSignal: turnContext.assemblyReadSignal,
      preparedTeamIntent: (context) => {
        const prep = turnContext.prepFor(context);
        if (prep && !('status' in prep)) return prep.teamIntent ?? null;
      },
      preparedVocational: (context) => {
        const prep = turnContext.prepFor(context);
        if (prep)
          return (
            ('status' in prep ? undefined : prep.sessionBinding.vocational) ??
            'projection'
          );
      },
    }),
    readToolTurn(id) {
      const agent = ctx.agents.get(id as SessionId);
      const turn = readToolTurn?.(id) ?? 'other';
      return agent && delegationFence.blocks(agent) && turn === 'human'
        ? 'other'
        : turn;
    },
    joinContextSections,
    goalDefinition: goal?.toolDefinition,
    vocational: vocational.registration,
    subagents: subagentAuthority,
    readToolLease: (agent, kind) =>
      delegationFence.blocks(agent) ? undefined : toolLeases.read(agent, kind),
    prepareOrdinaryInput: (agent, message) =>
      !delegationFence.pendingInput(agent, message),
    waitForToolLease: async (agent, signal) => {
      if (!delegationFence.blocks(agent)) {
        // A completed Team Return can leave its blocked frame in flight.
        // Start watching before native ToolStep captures a fresh root's tools.
        await prepareAccountTeamTools(toolLeases, agent, signal);
      }
    },
    readReturnToolLease: (agent, kind) => {
      if (!delegationFence.returnHistory(agent)) return;
      if (kind === 'subagent') {
        const projected = toolLeases.read(agent, 'return-subagent');
        if (projected) return projected;
        const live = toolLeases.read(agent, 'subagent');
        return live && !live.blocked ? live : undefined;
      }
      return toolLeases.read(agent, kind);
    },
    waitForReturnToolLease: async (agent, signal) => {
      if (delegationFence.returnHistory(agent))
        await toolLeases.ready(agent, signal);
    },
    async readReturnTeamEpoch(agent, signal) {
      const receipt = await readAccountGuestTeamGrantReceipt(
        config,
        closing.signal,
        agent.id,
        signal,
        z,
      );
      return receipt?.epoch ?? null;
    },
    appendAccountHistory: (session, record) =>
      appendPluginRecord(session, accountHistoryRecord, record),
    readRelayModelDisclosure: modelDisclosure.relay,
    appendSkillHistory: (session, record) =>
      appendPluginRecord(session, skillHistoryRecord, record),
    readTeamReturnNotices(root) {
      const agent = ctx.agents.get(root);
      return agent && toolLeases.returnNotices(agent);
    },
    teamReturnHistory: delegationFence.returnHistory,
    modules: await loadAccountEmployeeToolModules(
      config.cliPath,
      config.webSearchEnabled,
    ),
    plugins: config.plugins,
    webSearchEnabled: config.webSearchEnabled,
    linux: goal ? { run: goal.runLinux } : guest.linux,
    writes: {
      async register(id, operationId, signal) {
        await registerToolWrite(id, operationId, signal);
      },
      registerSchedule(id, operationId, schedule, signal) {
        return registerToolWrite(id, operationId, signal, schedule);
      },
      discard(id, operationId) {
        return submitAccountWriteReceipt(
          (signal) =>
            observeWrite('discard-tool-a2-write', id, operationId, signal),
          closing.signal,
        );
      },
      finish(id, operationId) {
        return submitAccountWriteReceipt(
          (signal) => observeWrite('finish-a2-write', id, operationId, signal),
          closing.signal,
        );
      },
    },
    lifetime: closing.signal,
    async readCurrent(agent, active) {
      const current = await readSession(agent.id, active);
      if (!current) throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
      assertNativeEmployeeAgent(ctx, agent, current.binding);
      return current;
    },
  });
  for (const preset of config.presets)
    await guest.sessions.ensurePreset(preset);

  type Resume = PendingAccountRecovery & {
    binding: DEntryEmployeeSessionBinding;
  };
  function matchesRecoveryRoot(wanted: Resume) {
    const { binding, nativeSessionId } = wanted;
    return (
      binding.nativeSessionId === nativeSessionId &&
      binding.parentNativeSessionId === null &&
      binding.organizationId === host.organizationId &&
      binding.personId === host.personId &&
      binding.vmId === host.vmId
    );
  }

  type Discard = Resume & {
    preset: DEntryEmployeePresetSnapshot;
    checkpointId?: string;
  };
  function matchesDiscardRoot(args: Discard) {
    const { instructions, ...revision } = args.preset;
    return (
      matchesRecoveryRoot(args) &&
      isDeepStrictEqual(revision, args.binding.preset) &&
      typeof instructions === 'string'
    );
  }

  const discardRecoveryInput = (
    args: Discard,
    signal: AbortSignal,
    mayRemove?: () => boolean,
  ) =>
    discardRetainedAccountInput(
      ctx,
      args,
      signal,
      () => guest.sessions.ensurePreset(args.preset),
      (agent) => assertNativeEmployeeAgent(ctx, agent, args.binding),
      mayRemove,
    );

  async function discardRecovery(
    args: Discard & { checkpointId: string },
    signal: AbortSignal,
    prompt = false,
  ) {
    const sourceMatches = prompt
      ? (args.continuation === undefined || args.continuation === true) &&
        z.uuid().safeParse(args.scopeId).success &&
        typeof args.requestId === 'string' &&
        args.requestId.length > 0 &&
        args.requestId.length <= 256
      : args.continuation === undefined &&
        /^[a-f0-9]{64}$/.test(args.requestId);
    if (!matchesDiscardRoot(args) || !sourceMatches)
      throw Error('D_ENTRY_RECOVERY_DISCARD_DENIED');
    if (!/^[a-f0-9]{64}$/.test(args.checkpointId))
      throw Error('D_ENTRY_RECOVERY_DISCARD_UNCONFIRMED');
    const receipt = await discardRecoveryInput(args, signal);
    if (!receipt) throw Error('D_ENTRY_RECOVERY_DISCARD_UNCONFIRMED');
    return { messageId: receipt.messageId, cursor: receipt.cursor };
  }
  const ownerSkipPermit = z.strictObject({
    loginSessionId: z.uuid(),
    deadline: z.number().positive(),
  });

  async function pendingResume(wanted: Resume, signal: AbortSignal) {
    const { binding, nativeSessionId } = wanted;
    if (!matchesRecoveryRoot(wanted)) return null;
    const fact = await guest.sessions.inspect(
      nativeSessionId,
      binding.nativeWorkspaceId,
      signal,
    );
    if (
      fact.subagent ||
      fact.parentNativeSessionId !== null ||
      fact.nativeSessionId !== nativeSessionId ||
      fact.nativeWorkspaceId !== binding.nativeWorkspaceId ||
      fact.cwd !== binding.cwd ||
      fact.agentPreset !== binding.preset.agentPreset ||
      (fact.liveAgentPreset !== undefined &&
        fact.liveAgentPreset !== binding.preset.agentPreset)
    )
      return null;
    const id = nativeSessionId as SessionId;
    const live = ctx.sessions.get(id);
    const inspection = await inspectNativeSession(ctx, id, signal);
    const proof = readPendingAccountRecovery(inspection, wanted);
    if (!proof) return null;
    if (
      live &&
      (!(await ctx.sessions.flush(live)) || live !== ctx.sessions.get(id))
    )
      return null;
    signal.throwIfAborted();
    return proof;
  }

  const teamReturnProof = z.strictObject({
    teamEpoch: z.uuid(),
    runId: z.uuid(),
    preferenceRevision: z.int().nonnegative().optional(),
    memberIds: z.array(z.uuid()),
  });
  const delegationDispatch = z.strictObject({
    binding: accountToolLeaseRootSchema(z),
    scopeId: z.uuid(),
    requestId: z.string().min(1).max(256),
    teamReturn: teamReturnProof.optional(),
  });
  const { candidate: turnPreparationCandidate, locator: turnLocator } =
    accountTurnPreparationWire(z);
  const modelWrite =
    config.modelSelection && installAccountModelWriteFence(ctx);
  const commands = {
    ...(turnContext && {
      async [accountStageTurnPreparation](input: unknown, signal: AbortSignal) {
        const candidate = turnPreparationCandidate.parse(input);
        if (managedCarrier && !('authority' in candidate))
          throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
        if ('authority' in candidate) {
          if (
            !managedCarrier ||
            !isDeepStrictEqual(candidate.authority.carrier, managedCarrier) ||
            (candidate.authority.route === null) !==
              (candidate.preparation.modelRoute === null)
          )
            throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
        }
        const { sessionId, scopeId } = candidate.locator;
        const { teamIntent, sessionBinding } = candidate.preparation;
        const anticipatesTeam =
          teamIntent && ('kind' in teamIntent || teamIntent.enabled);
        let agent = ctx.agents.get(sessionId as SessionId);
        if (anticipatesTeam && !agent) {
          const result = await ctx.sessionController.resolveAgent(
            sessionId as SessionId,
          );
          if ('error' in result) throw result.error;
          agent = result.agent;
        }
        if (anticipatesTeam && agent && !delegationFence.blocks(agent)) {
          assertNativeEmployeeAgent(ctx, agent, sessionBinding.binding);
          await prepareAccountTeamTools(toolLeases, agent, signal);
        }
        const staged = turnContext.stage(agent, candidate, signal);
        const prepared = sessionBinding.vocational;
        if (staged && agent && prepared !== undefined) {
          // Reuse the authorized preparation before the native declaration
          // snapshot. Assembly and dispatch still recheck current authority.
          await vocational.registration
            .refresh(agent, signal, prepared)
            .catch(() => {
              signal.throwIfAborted();
            });
        }
        return { scopeId, staged };
      },
      [accountDiscardTurnPreparation](input: unknown, signal: AbortSignal) {
        signal.throwIfAborted();
        turnContext.drop(turnLocator.parse(input));
        return null;
      },
    }),
    'prepare-delegated-tool-prompt': (input: unknown, signal: AbortSignal) => {
      const { binding, scopeId, requestId, teamReturn } =
        delegationDispatch.parse(input);
      const agent = ctx.agents.get(binding.nativeSessionId as SessionId);
      if (agent) assertNativeEmployeeAgent(ctx, agent, binding);
      signal.throwIfAborted();
      delegationFence.prepare(
        binding.nativeSessionId,
        scopeId,
        requestId,
        teamReturn,
      );
      return null;
    },
    prove: async () => ({
      host,
      ...(turnContext && {
        turnPreparation: managedCarrier
          ? accountTurnPreparationV2
          : accountTurnPreparationCapability,
      }),
      ...(modelWrite && { modelSync: accountModelSyncCapability }),
      ...(modelWrite && config.platformApi && { platformApi: true }),
      ...(config.modelSelection &&
        config.openAiSolHigh && {
          openAiSolHigh: config.openAiSolHigh,
        }),
      ...(goal && { goalEnabled: true }),
      toolPrompt: accountEmployeeToolPromptProof,
      ...(hasManagedWebSearch() && {
        webSearch: accountWebSearchProof,
      }),
      ...(hasScienceProxy() && {
        scienceProxy: accountScienceProxyProof,
      }),
      providers:
        readAntBusy &&
        hasAccountTerminalProvider(nativeRoot) &&
        typeof (ctx.attachments as AccountAttachmentStore).publish ===
          'function'
          ? accountGuestProviderProof
          : null,
    }),
    ...(goal && {
      'goal-mutate': goal.mutate,
      'goal-close': goal.close,
      'goal-round': goal.readRound,
      'goal-command-plan': goal.planCommand,
      'goal-command-readonly': goal.readCommand,
      'goal-clear': goal.clear,
      'goal-read': ({ id }: { id: string }, signal: AbortSignal) =>
        goal.read(id, signal),
    }),
    'ant-busy': async (args: { lead?: string }) => {
      if (args.lead !== undefined && typeof args.lead !== 'string')
        throw Error('ANT_COLLAB_UNAVAILABLE');
      if (!readAntBusy) throw Error('ANT_COLLAB_UNAVAILABLE');
      const sample = await readAntBusy(args.lead);
      return args.lead === undefined
        ? { ...sample, metadataPending: guest.history.metadataPending() }
        : sample;
    },
    'read-ant-collab-preference': async (
      args: { id: string; grantEpoch: string; storedOnly?: boolean },
      signal: AbortSignal,
    ) => {
      const { id, grantEpoch, storedOnly } = z
        .strictObject({
          id: z.string().min(1).max(256),
          grantEpoch: z.uuid(),
          storedOnly: z.literal(true).optional(),
        })
        .parse(args);
      signal.throwIfAborted();
      // The Worker holds the authorization transaction. This command may
      // recover local storage for a cold return, without reentering PG.
      if (storedOnly) return ant.readReturnPreference(id, grantEpoch, signal);
      if (!preferences.available()) throw Error('ANT_COLLAB_UNAVAILABLE');
      return ant.read(id, grantEpoch);
    },
    'read-ant-collab-return-ready': (
      args: { id: string; grantEpoch: string },
      signal: AbortSignal,
    ) => {
      const { id, grantEpoch } = z
        .strictObject({ id: z.string().min(1).max(256), grantEpoch: z.uuid() })
        .parse(args);
      return ant.checkReadyReturnPreference(id, grantEpoch, signal);
    },
    'workspace-enroll': (args: AccountWorkspaceIdentity, signal: AbortSignal) =>
      guest.enrollEmployee(args, signal),
    workspace: (args: { id: string }, signal: AbortSignal) =>
      guest.employeeWorkspace(args.id, signal),
    'ensure-preset': async (
      args: { preset: DEntryEmployeePresetSnapshot },
      signal: AbortSignal,
    ) => {
      signal.throwIfAborted();
      await guest.sessions.ensurePreset(args.preset);
      signal.throwIfAborted();
      return null;
    },
    'create-session': async (
      { inspect, ...args }: Parameters<typeof guest.sessions.create>[0],
      signal: AbortSignal,
    ) => {
      signal.throwIfAborted();
      const created = await guest.sessions.create(args);
      signal.throwIfAborted();
      if (inspect !== true) return created;
      const observation = await guest.sessions.inspect(
        created.sessionId,
        args.workspaceId,
        signal,
      );
      signal.throwIfAborted();
      const workspace =
        created.freshBirth &&
        !observation.started &&
        observation.nativeWorkspaceId === args.workspaceId
          ? ctx.workspaceRegistry.get(args.workspaceId as WorkspaceId)
          : undefined;
      const nativeDraft: AccountNativeDraftCatalog | undefined =
        workspace &&
        workspace.sessionIds.includes(created.sessionId as SessionId)
          ? {
              session: {
                sessionId: created.sessionId,
                updatedAt: Date.parse(workspace.updatedAt),
                agentAvailable: true,
                blank: true,
                running: false,
              },
              workspace: {
                workspaceId: workspace.id,
                path: workspace.path,
                title: workspace.title,
                createdAt: workspace.createdAt,
                updatedAt: workspace.updatedAt,
              },
            }
          : undefined;
      return { ...created, observation, ...(nativeDraft && { nativeDraft }) };
    },
    'inspect-session': (
      args: { id: string; workspaceId: string; liveModel?: true },
      signal: AbortSignal,
    ) =>
      guest.sessions.inspect(
        args.id,
        args.workspaceId,
        signal,
        undefined,
        args.liveModel,
      ),
    'select-blank-preset': async (
      args: { id: string; preset: string },
      signal: AbortSignal,
    ) => {
      signal.throwIfAborted();
      await guest.sessions.selectBlankPreset(args.id, args.preset);
      signal.throwIfAborted();
      return null;
    },
    'cancel-brand-media': (
      args: { binding: DEntryEmployeeSessionBinding; requestId: string },
      signal: AbortSignal,
    ) => {
      const { binding } = args;
      const agent = ctx.agents.get(binding.nativeSessionId as SessionId);
      const origin = readBrandMediaOrigin?.(
        binding.nativeSessionId,
        'dispatch',
      );
      if (
        !agent ||
        agent.status !== 'running' ||
        !origin ||
        origin.rootSessionId !== binding.nativeSessionId ||
        origin.requestId !== args.requestId
      )
        return false;
      assertNativeEmployeeAgent(ctx, agent, binding);
      signal.throwIfAborted();
      agent.cancel({ kind: 'user' });
      return true;
    },
    'metadata-write': (args: unknown, signal: AbortSignal) =>
      guest.history.writeMetadata(metadata.write.parse(args), signal),
    'metadata-receipt': (args: unknown) => {
      const { id, operationId } = metadata.address.parse(args);
      return guest.history.metadataReceipt(id, operationId);
    },
    'metadata-ack': (args: unknown) => {
      const { id, operationId } = metadata.address.parse(args);
      guest.history.acknowledgeMetadata(id, operationId);
      return null;
    },
    'read-title': async (args: { id: string }, signal: AbortSignal) =>
      (await guest.history.readTitle(args.id, signal)) ?? null,
    'read-archived': (args: { id: string }, signal: AbortSignal) =>
      guest.history.readArchived(args.id, signal),
    'read-resume': async (
      args: Resume & { teamReturn?: true },
      signal: AbortSignal,
    ) => {
      if (args.teamReturn === true) {
        if (
          !matchesRecoveryRoot(args) ||
          !/^[a-f0-9]{64}$/.test(args.requestId)
        )
          return null;
        const retained = await readNativeDelegationJournal(
          ctx,
          args.nativeSessionId as SessionId,
          signal,
        );
        const proof = readPendingAccountRecovery(retained, args);
        return proof ? { checkpointId: proof.checkpointId } : null;
      }
      const proof = await pendingResume(args, signal);
      return proof ? { checkpointId: proof.checkpointId } : null;
    },
    resume: async (
      args: Resume & {
        checkpointId: string;
        delegated?: true;
        teamReturn?: TeamHistoryReturnProof;
      },
      signal: AbortSignal,
    ) => {
      const retained = await pendingResume(args, signal);
      if (retained?.checkpointId !== args.checkpointId)
        throw Error('D_ENTRY_ACCOUNT_NATIVE_RESUME_UNCONFIRMED');
      let unstage =
        args.delegated === true
          ? delegationFence.recover(
              args.nativeSessionId,
              retained.message.id,
              teamReturnProof.optional().parse(args.teamReturn),
            )
          : undefined;
      try {
        // Resolving the original cold Agent restores its actual inbox.
        const result = await ctx.sessionController.resolveAgent(
          args.nativeSessionId as SessionId,
        );
        if ('error' in result) throw result.error;
        const { agent } = result;
        const proof = await pendingResume(args, signal);
        assertNativeEmployeeAgent(ctx, agent, args.binding);
        if (!proof || proof.checkpointId !== args.checkpointId)
          throw Error('D_ENTRY_ACCOUNT_NATIVE_RESUME_UNCONFIRMED');
        if (args.delegated !== true && retainedHumanPrompt(proof.message))
          await prepareAccountTeamTools(toolLeases, agent, signal);
        const messageId = await activatePendingAccountRecovery(
          agent,
          proof.message,
          () => ctx.sessions.flush(agent.session),
          signal,
          () => {
            unstage = undefined;
          },
        );
        return { messageId, cursor: args.cursor };
      } finally {
        unstage?.();
      }
    },
    'discard-team-return': (
      args: Discard & { checkpointId: string },
      signal: AbortSignal,
    ) => discardRecovery(args, signal),
    'discard-unoffered-prompt': (
      args: Discard & { checkpointId: string },
      signal: AbortSignal,
    ) => discardRecovery(args, signal, true),
    'discard-unoffered-continuation': (
      args: Discard & { checkpointId: string; continuation: true },
      signal: AbortSignal,
    ) => {
      if (args.continuation !== true)
        throw Error('D_ENTRY_RECOVERY_DISCARD_DENIED');
      return discardRecovery(args, signal, true);
    },
    'discard-uncertain-prompt': async (
      args: Discard & { permit?: unknown },
      signal: AbortSignal,
    ) => {
      if (!matchesDiscardRoot(args)) return null;
      if (args.permit !== undefined) {
        const permit = ownerSkipPermit.parse(args.permit);
        const receipt = await discardRecoveryInput(
          args,
          signal,
          () => performance.now() < permit.deadline,
        );
        return receipt && { kind: 'discarded', ...receipt };
      }
      const cut = await readRetainedAccountCut(ctx, args, signal);
      if (!cut) return null;
      if (cut.kind === 'pending')
        return { kind: 'pending', guestMonoMs: performance.now() };
      // Recovery may read a cancellation after the admitted login expires.
      return {
        kind: 'discarded',
        messageId: cut.message.id,
        cursor: args.cursor,
        checkpointId: cut.checkpointId,
      };
    },

    'list-workspace-files': async (
      { id, path }: { id: string; path: string },
      signal: AbortSignal,
    ) => {
      if (
        typeof id !== 'string' ||
        !id ||
        id.length > 256 ||
        typeof path !== 'string'
      )
        throw Error('D_ENTRY_ACCOUNT_FILE_SCOPE_DENIED');
      const session = await readSession(id, signal);
      if (!session || session.binding.parentNativeSessionId !== null)
        throw Error('D_ENTRY_ACCOUNT_FILE_SCOPE_DENIED');
      const execution = await guest.linux.run(
        id,
        { entry: 'native-list', path },
        signal,
      );
      execution.stdin.end();
      const chunks: Uint8Array[] = [];
      const collect = async () => {
        for await (const chunk of execution.stdout)
          chunks.push(chunk as Uint8Array);
      };
      const drainDiagnostics = async () => {
        for await (const chunk of execution.stderr) void chunk;
      };
      const [exit, output, diagnostics] = await Promise.allSettled([
        execution.done,
        collect(),
        drainDiagnostics(),
      ]);
      signal.throwIfAborted();
      if (exit.status === 'rejected') throw exit.reason;
      if (
        exit.value.code !== 0 ||
        output.status !== 'fulfilled' ||
        diagnostics.status !== 'fulfilled'
      )
        throw Error('D_ENTRY_ACCOUNT_FILE_SCOPE_DENIED');
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    },
    'read-delegation-result': async (
      {
        id,
        messageId,
        requestId,
        forTeamReturn,
      }: {
        id: string;
        messageId: string;
        requestId: string;
        forTeamReturn?: true;
      },
      signal: AbortSignal,
    ) => {
      const origin = await readSession(id, signal);
      if (!origin || origin.binding.parentNativeSessionId !== null)
        throw Error('D_ENTRY_DELEGATION_DENIED');
      return projectDelegationText(
        z,
        await inspectNativeSession(ctx, id as SessionId, signal),
        messageId,
        requestId,
        forTeamReturn === true,
      );
    },
    'read-delegation-results': async (
      args: Record<string, unknown>,
      signal: AbortSignal,
    ) => {
      const parsed = z
        .strictObject({
          items: z
            .array(
              z.strictObject({
                id: z.string().min(1).max(256),
                messageId: z.string().min(1).max(256),
                requestId: z.string().min(1).max(256),
                forTeamReturn: z.literal(true).optional(),
              }),
            )
            .min(1)
            .max(accountDelegationBatchLimit),
        })
        .safeParse(args);
      if (!parsed.success) throw new AccountDelegationBatchArgumentError();
      const { items } = parsed.data;
      const { allowed, frozen } = await readDelegationSessions(
        [...new Set(items.map((item) => item.id))],
        signal,
      );
      signal.throwIfAborted();
      type BatchEntry =
        | { ok: true; result: string | null }
        | {
            ok: false;
            error:
              'D_ENTRY_DELEGATION_DENIED' | 'session/not-found' | 'unavailable';
          };
      const results = new Array<BatchEntry>(items.length);
      for (let offset = 0; offset < items.length; offset += 4) {
        const page = items.slice(offset, offset + 4);
        const batch = await Promise.all(
          page.map(async (item): Promise<BatchEntry> => {
            signal.throwIfAborted();
            if (frozen.has(item.id)) return { ok: false, error: 'unavailable' };
            if (!allowed.has(item.id))
              return { ok: false, error: 'D_ENTRY_DELEGATION_DENIED' };
            try {
              const result = projectDelegationText(
                z,
                await inspectNativeSession(ctx, item.id as SessionId, signal),
                item.messageId,
                item.requestId,
                item.forTeamReturn === true,
              );
              return { ok: true, result };
            } catch (error) {
              signal.throwIfAborted();
              if (nativeSessionNotFound(error))
                return { ok: false, error: 'session/not-found' };
              return { ok: false, error: 'unavailable' };
            }
          }),
        );
        for (const [index, entry] of batch.entries())
          results[offset + index] = entry;
      }
      return { results };
    },
    ...createAccountSteerInboxCommands(ctx, host, createUserMessage),
    'has-attachment-receipts': async (
      {
        binding,
        receipts,
        prepareTeamStep,
        prepareVocationalStep,
      }: {
        binding: DEntryEmployeeSessionBinding;
        receipts: string[];
        prepareTeamStep?: true;
        prepareVocationalStep?: true;
      },
      signal: AbortSignal,
    ) => {
      const id = binding?.nativeSessionId;
      const sessionId = id as SessionId;
      if (
        typeof id !== 'string' ||
        !id ||
        id.length > 256 ||
        binding.organizationId !== host.organizationId ||
        binding.personId !== host.personId ||
        binding.vmId !== host.vmId ||
        binding.parentNativeSessionId !== null ||
        (prepareTeamStep !== undefined && prepareTeamStep !== true) ||
        (prepareVocationalStep !== undefined &&
          prepareVocationalStep !== true) ||
        !Array.isArray(receipts) ||
        receipts.length > 32 ||
        !receipts.every(
          (receipt) => typeof receipt === 'string' && receipt.length <= 256,
        )
      )
        throw Error('D_ENTRY_ATTACHMENT_RECEIPT_DENIED');
      signal.throwIfAborted();
      const prepareTools = prepareTeamStep || prepareVocationalStep;
      let live = ctx.agents.get(sessionId);
      // Inline images can have no staged receipts. There is still an exact
      // employee Agent whose tools must be prepared before the first ToolStep.
      if (!live && prepareTools && !receipts.length) {
        const result = await ctx.sessionController.resolveAgent(sessionId);
        if ('error' in result) throw result.error;
        live = result.agent;
      }
      if (!live) return false;
      // The Worker supplies its current A1 binding over the Host-only
      // channel. Confirm the exact live agent and that root's receipts here.
      assertNativeEmployeeAgent(ctx, live, binding);
      const hasReceipts = (agent: Agent) =>
        receipts.every((receipt) =>
          ctx.fileUploads.resolve(
            agent,
            receipt as Parameters<Context['fileUploads']['resolve']>[1],
          ),
        );
      if (!hasReceipts(live)) return false;
      if (!prepareTools || delegationFence.blocks(live)) return true;
      if (prepareTeamStep)
        await prepareAccountTeamTools(toolLeases, live, signal);
      if (prepareVocationalStep)
        await vocational.registration.refresh(live, signal, 'projection');
      signal.throwIfAborted();
      assertNativeEmployeeAgent(ctx, live, binding);
      return hasReceipts(live);
    },
    'recover-delegation-inbox': async (
      { id, ...wanted }: NativeDelegationInboxLookup & { id: string },
      signal: AbortSignal,
    ) =>
      nativeDelegationReceipt(
        await readNativeDelegationJournal(ctx, id as SessionId, signal),
        wanted,
        id,
      ),
    'read-dispatch-inbox': async (input: unknown, signal: AbortSignal) => {
      const { id, ...wanted } = z
        .strictObject({
          id: z.string().min(1).max(256),
          source: z.enum(['prompt', 'delegation']),
          requestId: z.string().min(1).max(256),
          scopeId: z.uuid(),
          nativeRequestId: z.uuid().optional(),
          continuation: z.literal(true).optional(),
        })
        .parse(input);
      if (
        (wanted.continuation && wanted.source !== 'prompt') ||
        (wanted.nativeRequestId &&
          (wanted.source !== 'prompt' || wanted.continuation))
      )
        return { kind: 'unknown' };
      const sessionId = id as SessionId;
      const live = ctx.sessions.get(sessionId);
      const journal = await readNativeDelegationJournal(ctx, sessionId, signal);
      const outcome = nativeDispatchInboxOutcome(journal, wanted);
      if (
        outcome.kind === 'not-accepted' &&
        (live !== ctx.sessions.get(sessionId) ||
          (live && live.seq !== journal.events.length))
      )
        return { kind: 'unknown' };
      return outcome;
    },
    'read-inbox': async (
      args: NativeInboxLookup & { id: string },
      signal: AbortSignal,
    ) => readAccountNativeInbox(ctx, args, signal),
    'prepare-model-sync-v5': async (
      {
        binding,
        operation,
      }: { binding: DEntryEmployeeSessionBinding; operation: unknown },
      signal: AbortSignal,
    ) => {
      signal.throwIfAborted();
      const current = await ctx.sessionController.resolveAgent(
        binding.nativeSessionId as SessionId,
      );
      signal.throwIfAborted();
      if ('error' in current) throw current.error;
      assertNativeEmployeeAgent(ctx, current.agent, binding);
      const prepared = accountModelSyncPreparation(z).parse({
        operation,
        guestMonoMs: performance.now(),
      });
      modelSyncReceipts.prepare(current.agent, binding, prepared.operation);
      return prepared;
    },
    'join-model-sync-v5': async (
      args: {
        id: string;
        binding: DEntryEmployeeSessionBinding;
        operation: unknown;
        deadline: unknown;
      },
      signal: AbortSignal,
    ) => {
      const operation = accountModelSyncOperation(z).parse(args.operation);
      const deadline = z.number().finite().positive().parse(args.deadline);
      const id = args.id as SessionId;
      const agent = ctx.agents.get(id);
      if (!modelWrite || !agent || ctx.sessions.get(id) !== agent.session)
        throw new AccountModelSelectionError('denied');
      signal.throwIfAborted();
      assertNativeEmployeeAgent(ctx, agent, args.binding);
      const outcome = await modelSyncReceipts.join(
        agent,
        args.binding,
        operation,
        deadline,
      );
      signal.throwIfAborted();
      assertNativeEmployeeAgent(ctx, agent, args.binding);
      return { ...operation, sessionId: id, deadline, outcome };
    },
    'sync-model-v5': async (
      args: {
        id: string;
        binding: DEntryEmployeeSessionBinding;
        selected: AccountModel;
        skipMatching?: true | false;
        receipts?: Parameters<Context['fileUploads']['bindPrompt']>[1];
        operation: unknown;
        deadline: unknown;
      },
      signal: AbortSignal,
    ) => {
      const { selected } = args;
      const operation = accountModelSyncOperation(z).parse(args.operation);
      const deadline = z.number().finite().positive().parse(args.deadline);
      if (
        !modelWrite ||
        typeof args.id !== 'string' ||
        !args.id ||
        typeof selected?.provider !== 'string' ||
        (selected.provider !== 'openai-codex' &&
          !config.platformApi &&
          !(
            config.openAiSolHigh &&
            selected?.provider === config.openAiSolHigh.provider &&
            selected.model === config.openAiSolHigh.model &&
            selected.reasoningEffort === config.openAiSolHigh.reasoningEffort
          )) ||
        typeof selected.model !== 'string' ||
        !selected.model ||
        typeof selected.reasoningEffort !== 'string' ||
        !selected.reasoningEffort
      )
        throw new AccountModelSelectionError('denied');
      signal.throwIfAborted();
      const id = args.id as SessionId;
      // The authenticated Worker supplies the authorized selection. A reverse
      // model read here would need the VM row the Worker already has fenced.
      // Start from a live ordinary Agent so selectModel cannot resume it while
      // the Host holds the writer fence.
      const agent = ctx.agents.get(id);
      if (!agent || ctx.sessions.get(id) !== agent.session)
        throw new AccountModelSelectionError('denied');
      assertNativeEmployeeAgent(ctx, agent, args.binding);
      const outcome = await modelSyncReceipts.run(
        agent,
        args.binding,
        operation,
        deadline,
        async () => {
          if (signal.aborted) return 'deferred';
          assertNativeEmployeeAgent(ctx, agent, args.binding);
          if (
            args.receipts === undefined &&
            args.skipMatching === true &&
            promptModelMatches(
              ctx.sessionProjections.snapshot(agent.session, ['modelSelection'])
                .values.modelSelection,
              selected,
            )
          )
            return 'unchanged';
          const live = agent.session;
          const { receipts } = args;
          if (
            receipts !== undefined &&
            (!Array.isArray(receipts) ||
              !receipts.length ||
              !receipts.every(
                (receipt) =>
                  typeof receipt === 'string' &&
                  receipt.length > 0 &&
                  receipt.length <= 256,
              ))
          )
            throw Error('D_ENTRY_ATTACHMENT_RECEIPT_DENIED');
          // DSH owns receipt retention and serializes its native model write.
          // Bind the exact unoffered A4 occurrence while the controller awaits its
          // model checks. The Host retains admission authority until this joins.
          if (performance.now() >= deadline) return 'deferred';
          const held = receipts
            ? ctx.fileUploads.bindPrompt(agent, receipts, operation.requestId)
            : undefined;
          try {
            const assertWrite = () => {
              assertAccountModelWriteDeadline(deadline);
              signal.throwIfAborted();
              if (live !== ctx.sessions.get(id) || agent !== ctx.agents.get(id))
                throw new AccountModelSelectionError('denied');
              assertNativeEmployeeAgent(ctx, agent, args.binding);
              if (
                receipts?.some(
                  (receipt) => !ctx.fileUploads.resolve(agent, receipt),
                )
              )
                throw Error('D_ENTRY_ATTACHMENT_RECEIPT_DENIED');
            };
            try {
              assertWrite();
            } catch (error) {
              if (error instanceof AccountModelWriteExpired) return 'deferred';
              throw error;
            }
            const joined = await modelWrite(
              agent,
              selected,
              assertWrite,
              async () => {
                const nativeSelected = nativeAccountModel(selected);
                const result = await ctx.sessionController.selectModel({
                  sessionId: id,
                  ...nativeSelected,
                });
                if (
                  !isDeepStrictEqual(result.selected, nativeSelected) ||
                  agent !== ctx.agents.get(id) ||
                  live !== ctx.sessions.get(id) ||
                  !(await ctx.sessions.flush(live)) ||
                  live !== ctx.sessions.get(id) ||
                  agent !== ctx.agents.get(id)
                )
                  throw new AccountModelSelectionError('denied');
              },
            );
            // Keep a positive durability result even when the requester
            // cannot receive it. The reply still checks its own signal.
            return joined === 'unchanged'
              ? joined
              : joined
                ? 'written'
                : 'deferred';
          } finally {
            held?.[Symbol.dispose]();
          }
        },
      );
      signal.throwIfAborted();
      return { ...operation, outcome };
    },
  };
  type Command = keyof typeof commands;

  ctx.connection.fetch.register({
    // rc.2 exact custom fetch routes run only for its authenticated Node peer.
    path: '/api/allrice-account/control',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      if (
        !matches(secret, request.headers.get('x-allrice-account-control')) ||
        closing.signal.aborted
      )
        return new Response(null, { status: 404 });
      const body: { generation?: unknown; command?: unknown; args?: unknown } =
        await request.json();
      if (
        body.generation !== host.generation ||
        typeof body.command !== 'string' ||
        !Object.hasOwn(commands, body.command) ||
        !body.args ||
        typeof body.args !== 'object'
      )
        return new Response(null, { status: 404 });
      const dispatch = commands[body.command as Command] as (
        args: Record<string, unknown>,
        signal: AbortSignal,
      ) => Promise<unknown>;
      const signal = AbortSignal.any([request.signal, closing.signal]);
      try {
        const value = await dispatch(
          body.args as Record<string, unknown>,
          signal,
        );
        signal.throwIfAborted();
        return Response.json({ value });
      } catch (error) {
        if (
          body.command === 'read-delegation-result' ||
          body.command === 'read-delegation-results'
        ) {
          if (error instanceof AccountGuestReadError)
            return Response.json({ guestRead: error.code });
          if (
            error instanceof Error &&
            error.message === 'D_ENTRY_DELEGATION_DENIED'
          )
            return Response.json({ guestRead: 'DENIED' });
        }
        if (error instanceof AccountDelegationBatchArgumentError)
          return Response.json(
            {
              code: error.code,
              message: error.message,
              details: error.details,
            },
            { status: 400 },
          );
        if (nativeSessionNotFound(error))
          return Response.json({ code: 'session/not-found' }, { status: 404 });
        if (
          error &&
          typeof error === 'object' &&
          'code' in error &&
          error.code === 'workspace/session-active' &&
          'details' in error
        )
          return Response.json(
            { code: error.code, details: error.details },
            { status: 409 },
          );
        return new Response(null, { status: 503 });
      }
    },
  });
  let previews = 0;
  ctx.connection.fetch.register({
    path: '/api/allrice-account/preview',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      if (
        !matches(secret, request.headers.get('x-allrice-account-control')) ||
        closing.signal.aborted
      )
        return new Response(null, { status: 404 });
      const input = (await request.json()) as {
        generation?: unknown;
        id?: unknown;
        path?: unknown;
        mode?: unknown;
        offset?: unknown;
        length?: unknown;
      };
      if (
        input.generation !== host.generation ||
        typeof input.id !== 'string' ||
        !input.id ||
        input.id.length > 256 ||
        typeof input.path !== 'string' ||
        !input.path ||
        input.path.length > 512 ||
        (input.mode !== 'stat' &&
          input.mode !== 'text' &&
          input.mode !== 'bytes' &&
          input.mode !== 'whole') ||
        typeof input.offset !== 'number' ||
        typeof input.length !== 'number'
      )
        return new Response(null, { status: 404 });
      if (previews >= 2) return new Response(null, { status: 429 });
      previews++;
      const stop = new AbortController();
      const signal = AbortSignal.any([
        request.signal,
        closing.signal,
        stop.signal,
      ]);
      try {
        const origin = await readSession(input.id, signal);
        if (!origin || origin.binding.parentNativeSessionId !== null)
          return new Response(null, { status: 404 });
        const execution = await guest.linux.run(
          input.id,
          {
            entry: 'native-preview',
            mode: input.mode,
            offset: input.offset,
            length: input.length,
            path: input.path,
          },
          signal,
        );
        execution.stdin.end();
        const chunks: Buffer[] = [];
        let length = 0;
        let tooLarge = false;
        const collect = async () => {
          for await (const chunk of execution.stdout) {
            length += chunk.byteLength;
            if (length > config.previewMaxBytes + 512) {
              tooLarge = true;
              stop.abort();
              break;
            }
            chunks.push(chunk);
          }
        };
        const drain = async () => {
          for await (const chunk of execution.stderr) void chunk;
        };
        const [exit, output, diagnostics] = await Promise.allSettled([
          execution.done,
          collect(),
          drain(),
        ]);
        if (exit.status === 'rejected') throw exit.reason;
        if (tooLarge) return new Response(null, { status: 413 });
        signal.throwIfAborted();
        if (
          exit.value.code !== 0 ||
          output.status !== 'fulfilled' ||
          diagnostics.status !== 'fulfilled'
        )
          return new Response(null, { status: 404 });
        const current = await readSession(input.id, signal);
        if (
          !current ||
          current.binding.employeeInstanceId !==
            origin.binding.employeeInstanceId
        )
          return new Response(null, { status: 404 });
        return new Response(new Uint8Array(Buffer.concat(chunks, length)), {
          headers: { 'content-type': 'application/octet-stream' },
        });
      } finally {
        previews--;
      }
    },
  });
  const uploading = new Set<string>();
  ctx.connection.fetch.register({
    path: '/api/allrice-account/attachment',
    methods: ['POST'],
    requestBody: 'streaming',
    async fetch(request) {
      if (
        !matches(secret, request.headers.get('x-allrice-account-control')) ||
        request.headers.get('content-type') !== 'application/octet-stream' ||
        !request.body ||
        closing.signal.aborted
      )
        return new Response(null, { status: 404 });
      const query = new URL(request.url).searchParams;
      const id = query.get('sessionId');
      const name = query.get('name');
      const operationId = query.get('operationId');
      const mediaType = query.get('mediaType');
      if (
        (mediaType !== null &&
          !attachments.imageLimits.mediaTypes.some(
            (allowed) => allowed === mediaType,
          )) ||
        !id ||
        id.length > 256 ||
        (name !== null && name.length > 255) ||
        !operationId ||
        !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(operationId)
      )
        return new Response(null, { status: 400 });
      const requestId = operationId;
      const signal = AbortSignal.any([request.signal, closing.signal]);
      function reply(status: number, stage: string, errorType: string) {
        logAccountAttachment(requestId, stage, status, errorType);
        return new Response(null, { status });
      }
      let origin: Awaited<ReturnType<typeof readSession>>;
      try {
        origin = await readSession(id, signal);
      } catch (error) {
        return reply(503, 'guest-admission', attachmentErrorType(error));
      }
      if (!origin || origin.binding.parentNativeSessionId !== null)
        return reply(404, 'guest-admission', 'session-denied');
      const maxBytes =
        mediaType === null
          ? config.attachmentUploadMaxBytes
          : Math.min(
              config.attachmentUploadMaxBytes,
              attachments.imageLimits.maxImageBytes,
              attachments.imageLimits.maxMessageImageBytes,
            );
      async function* chunks(body: ReadableStream<Uint8Array>) {
        const reader = body.getReader();
        let bytes = 0;
        const cancel = () => {
          void reader.cancel(signal.reason).catch(() => {});
        };
        signal.addEventListener('abort', cancel, { once: true });
        try {
          for (;;) {
            signal.throwIfAborted();
            const piece = await reader.read();
            signal.throwIfAborted();
            if (piece.done) return;
            bytes += piece.value.length;
            if (bytes > maxBytes)
              throw new AccountAttachmentFailure('byte-limit', 413);
            yield piece.value;
          }
        } finally {
          signal.removeEventListener('abort', cancel);
          reader.releaseLock();
        }
      }
      if (uploading.has(operationId))
        return reply(409, 'guest-admission', 'duplicate-operation');
      uploading.add(operationId);
      async function observeAttachmentWrite(
        command:
          'begin-attachment' | 'publish-attachment' | 'finish-attachment',
        active: AbortSignal,
      ) {
        const response = await reverse(
          command,
          { id, operationId: requestId },
          active,
        );
        logAccountAttachment(
          requestId,
          command,
          response.status,
          response.status !== 204 ? 'write-authority-unconfirmed' : undefined,
        );
        await response.body?.cancel();
        if (response.status !== 204)
          throw new AccountAttachmentFailure('guest-http', response.status);
      }
      logAccountAttachment(operationId, 'guest-admission', undefined);
      let stage = 'begin-attachment';
      let outcome: Response;
      try {
        await observeAttachmentWrite('begin-attachment', signal);
        stage = 'guest-native-upload';
        const input = {
          sessionId: id as SessionId,
          data: chunks(request.body),
          signal,
          ...(name === null ? {} : { name }),
        };
        const value =
          mediaType === null
            ? await ctx.fileUploads.uploadStream(input)
            : await ctx.fileUploads.uploadImageStream({ ...input, mediaType });
        stage = 'guest-publish';
        const current = await readSession(id, signal);
        if (
          !current ||
          current.binding.employeeInstanceId !==
            origin.binding.employeeInstanceId
        )
          outcome = reply(404, stage, 'session-denied');
        else {
          const authorize = () =>
            observeAttachmentWrite('publish-attachment', signal);
          if ('file' in value)
            await attachments.publish(value.file, authorize, signal);
          else await authorize();
          outcome = Response.json({ ok: true, value });
        }
      } catch (error) {
        const errorType = attachmentErrorType(error);
        const status =
          error instanceof AccountAttachmentFailure &&
          (error.status === 404 || error.status === 409 || error.status === 413)
            ? error.status
            : errorType === 'session/not-found'
              ? 404
              : errorType === 'session/attachment-invalid'
                ? 400
                : 503;
        outcome = reply(status, stage, errorType);
      }
      try {
        await submitAccountWriteReceipt(
          (active) => observeAttachmentWrite('finish-attachment', active),
          closing.signal,
        );
      } catch (error) {
        const failed = reply(503, 'guest-join', attachmentErrorType(error));
        if (outcome.ok) outcome = failed;
      } finally {
        uploading.delete(operationId);
      }
      if (outcome.ok) logAccountAttachment(operationId, 'guest-response', 200);
      return outcome;
    },
  });
  ctx.provide('allriceAccountGuestReady', {
    recordModelDisclosure: modelDisclosure.record,
    recordMcpModelAttempt: mcp.recordModelAttempt,
    readModelDisclosure: modelDisclosure.read,
    admitMemoryTools,
    admitScienceProxyTool,
    async prepareTeamModelRequest(
      ...args: Parameters<NonNullable<typeof prepareTeamModelRequest>>
    ) {
      const [original, , , evidence] = args;
      const active = evidence?.signal ?? original.signal ?? closing.signal;
      const mcpProjection = await mcp.prepareModel(original, active);
      const prepared = await prepareTeamModelRequest?.(...args);
      if (!mcpProjection) return prepared;
      const request = mcpProjection.project(prepared?.request ?? original);
      return {
        ...prepared,
        request,
        finalize(outgoing: GenerateOptions) {
          const final = prepared?.finalize?.(outgoing);
          const projected = mcpProjection.project(final?.request ?? outgoing);
          return {
            ...(final ?? prepared),
            request: projected,
            mcpHistory: mcpProjection.sources(projected),
            mcpTools: mcpProjection.offered(projected),
            async assertCurrent(signal: AbortSignal) {
              await final?.assertCurrent?.(signal);
              await mcpProjection.assertCurrent(signal);
            },
            recordDispatch() {
              final?.recordDispatch?.();
              mcpProjection.record(projected);
            },
          };
        },
      };
    },
    prepareSkillHistory(
      request: GenerateOptions,
      signal: AbortSignal,
      input: Parameters<typeof prepareSkillHistory>[2],
    ) {
      return prepareSkillHistory(
        withoutLegacyHarnessPrompt(request, joinContextSections),
        signal,
        input,
        async (ids) => {
          if (!request.sessionId) return [];
          const response = await postAccountGuestControl(
            config,
            'read-session',
            { id: request.sessionId, returnFileProofIds: ids },
            signal,
          );
          if (!response.ok) {
            await response.body?.cancel();
            return [];
          }
          const { returnFileProofIds } = z
            .object({ returnFileProofIds: z.array(z.uuid()) })
            .parse(await response.json());
          return returnFileProofIds;
        },
      );
    },
    observeSkillLoadContext,
    recordSkillResource,
    recordAccountToolDenial,
    pinTeamWritePreference: ant.pinWritePreference,
    subagentChildEpoch: subagentAuthority.childEpoch,
    setVocationalTools: vocational.tools.setVocationalTools,
    allowsVocationalClaim(id: string) {
      const agent = ctx.agents.get(id as SessionId);
      return agent !== undefined && isHumanRootTurn(agent);
    },
    allowsTeamReturnVocationalClaim,
    prepareVocationalModelRequest(
      request: GenerateOptions,
      eligible: boolean | 'team-return',
      active?: AbortSignal,
    ) {
      const agent = request.sessionId
        ? ctx.agents.get(request.sessionId as SessionId)
        : undefined;
      return vocational.tools.prepareVocationalModelRequest(
        request,
        eligible === 'team-return'
          ? Boolean(agent && delegationFence.returnHistory(agent)) && eligible
          : eligible && (!agent || isHumanRootTurn(agent)),
        active,
      );
    },
    ...(turnContext && {
      acceptManagedCarrier(value: unknown) {
        if (value === undefined) {
          managedCarrier = undefined;
          return;
        }
        const next = carrierOffer.parse(value);
        if (!isDeepStrictEqual(next.host, host))
          throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
        managedCarrier = next;
        return next;
      },
      withTurnPrep: turnContext.withPrep,
      withTurnDispatch: turnContext.withDispatch,
      readTurnPreparationReceipt: turnContext.receipt,
      takeManagedTurnReceipt: turnContext.takeManagedReceipt,
      assertManagedRetryRoute: turnContext.assertManagedRetryRoute,
      recordManagedTurnFailure: turnContext.recordManagedFailure,
    }),
    ...(brandMedia && {
      brandMediaSearchGrant: brandMedia.searchGrant,
    }),
    setAntProof(
      read: NonNullable<typeof readAntOrigin>,
      busy: NonNullable<typeof readAntBusy>,
      _children: unknown,
      _drain: unknown,
      brandMediaOrigin: NonNullable<typeof readBrandMediaOrigin>,
      toolTurn: NonNullable<typeof readToolTurn>,
    ) {
      readAntOrigin = read;
      readAntBusy = busy;
      readBrandMediaOrigin = brandMediaOrigin;
      readToolTurn = toolTurn;
      return () => {
        if (readAntOrigin === read) {
          readAntOrigin = undefined;
          readAntBusy = undefined;
          readBrandMediaOrigin = undefined;
          readToolTurn = undefined;
        }
      };
    },
    async deliveryRoot(id: string, signal: AbortSignal) {
      const current = await readSession(id, signal);
      const binding = current?.binding;
      if (
        !binding ||
        binding.personId !== host.personId ||
        binding.organizationId !== host.organizationId ||
        binding.vmId !== host.vmId ||
        binding.cwd !== '/work/employees/' + binding.employeeInstanceId ||
        (await guest.employeeWorkspace(binding.employeeInstanceId, signal)) !==
          binding.nativeWorkspaceId
      )
        throw Error('D_ENTRY_ACCOUNT_GUEST_REVOKED');
      signal.throwIfAborted();
      return binding.cwd;
    },
    ...(config.modelSelection && { readModel }),
    ...(config.platformApi &&
      modelWrite && {
        platformModelDuringSync: modelWrite.currentSelection,
      }),
  });
  ctx.effect(() => () => closing.abort());
}

export function createAccountSteerInboxCommands(
  ctx: Context,
  host: Pick<DEntryAccountHostKey, 'organizationId' | 'personId' | 'vmId'>,
  createUserMessage: typeof NativeLlm.createUserMessage,
) {
  const attachments = ctx.attachments;
  return {
    'retire-steer-uploads': (
      {
        binding,
        requestId,
      }: { binding: DEntryEmployeeSessionBinding; requestId: string },
      signal: AbortSignal,
    ) => {
      if (
        binding.organizationId !== host.organizationId ||
        binding.personId !== host.personId ||
        binding.vmId !== host.vmId ||
        binding.parentNativeSessionId !== null ||
        typeof requestId !== 'string' ||
        !requestId ||
        requestId.length > 256
      )
        throw Error('D_ENTRY_ATTACHMENT_RECEIPT_DENIED');
      signal.throwIfAborted();
      const agent = ctx.agents.get(binding.nativeSessionId as SessionId);
      if (agent) {
        assertNativeEmployeeAgent(ctx, agent, binding);
        ctx.fileUploads.retirePrompt(agent, requestId);
      }
      return true;
    },
    'steer-running-turn': async (
      args: {
        binding: DEntryEmployeeSessionBinding;
        sessionId: string;
        requestId: string;
        scopeId: string;
        allriceOccurrence: string;
        content: unknown;
      },
      signal: AbortSignal,
    ) => {
      const {
        binding,
        sessionId: rawSessionId,
        requestId,
        scopeId,
        allriceOccurrence,
        content,
      } = args;
      if (
        !binding ||
        typeof rawSessionId !== 'string' ||
        !rawSessionId ||
        rawSessionId.length > 256 ||
        binding.nativeSessionId !== rawSessionId ||
        binding.organizationId !== host.organizationId ||
        binding.personId !== host.personId ||
        binding.vmId !== host.vmId ||
        binding.parentNativeSessionId !== null ||
        typeof requestId !== 'string' ||
        !requestId ||
        requestId.length > 256 ||
        typeof scopeId !== 'string' ||
        !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(scopeId) ||
        typeof allriceOccurrence !== 'string' ||
        !allriceOccurrence ||
        allriceOccurrence.length > 256 ||
        !Array.isArray(content) ||
        content.length === 0
      )
        throw Error('D_ENTRY_ACCOUNT_STEER_DENIED');
      signal.throwIfAborted();
      const sessionId = rawSessionId as SessionId;
      const agent = ctx.agents.get(sessionId);
      if (!agent || ctx.sessions.get(sessionId) !== agent.session)
        return {
          kind: 'not-steered' as const,
          reason: 'steer_unavailable' as const,
        };
      assertNativeEmployeeAgent(ctx, agent, binding);

      const matchesSteerSource = (source: unknown) => {
        if (!source || typeof source !== 'object') return false;
        const s = source as {
          kind?: unknown;
          rpcId?: unknown;
          principal?: { kind?: unknown; scopeId?: unknown };
        };
        return (
          s.kind === 'user' &&
          s.rpcId === requestId &&
          s.principal?.kind === 'allrice-d-entry' &&
          s.principal.scopeId === scopeId
        );
      };
      const findExistingSteer = (live: Agent) => {
        const events = live.session
          .snapshotEvents()
          .slice(live.session.inheritedEventCount);
        for (const event of events) {
          if (
            event.type === 'agent/inbox/spliced' &&
            event.data.target === 'next-step'
          ) {
            const hit = event.data.inserted.find((entry) =>
              matchesSteerSource(entry.source),
            );
            if (hit) return { messageId: hit.id, cursor: event.seq };
          }
        }
        for (const event of events) {
          if (
            event.type === 'user/message' &&
            matchesSteerSource(event.data.source)
          ) {
            return { messageId: event.data.id, cursor: event.seq };
          }
        }
        return null;
      };
      const hasLiveRunningTurn = (live: Agent) => {
        if (
          ctx.agents.get(sessionId) !== live ||
          ctx.sessions.get(sessionId) !== live.session ||
          live.status !== 'running' ||
          ctx.workspaceRegistry.archivedSessionIds.includes(sessionId)
        )
          return false;
        assertNativeEmployeeAgent(ctx, live, binding);
        const events = live.session.snapshotEvents();
        if (live.session.seq !== events.length) return false;
        const boundary = events.findLast(
          (event) => event.type === 'turn/start' || event.type === 'turn/end',
        );
        return (
          boundary?.type === 'turn/start' &&
          boundary.seq >= live.session.inheritedEventCount &&
          events
            .slice(boundary.seq + 1)
            .some(
              (event) =>
                event.type === 'user/message' &&
                event.data.id === allriceOccurrence,
            )
        );
      };

      const existingBefore = findExistingSteer(agent);
      if (existingBefore) {
        if (!(await ctx.sessions.flush(agent.session)))
          throw Error('D_ENTRY_ACCOUNT_STEER_UNCONFIRMED');
        return { kind: 'steered' as const, ...existingBefore };
      }
      if (!hasLiveRunningTurn(agent))
        return {
          kind: 'not-steered' as const,
          reason: 'steer_unavailable' as const,
        };

      // Phase A (async, zero inbox writes): validate content parts, model image
      // modality, staged file receipts, and admit attachments into store.
      type ReceiptId = Parameters<Context['fileUploads']['resolve']>[1];
      type AdmissionPart = Parameters<
        Context['attachments']['admitPromptContent']
      >[0][number];
      const receiptIds = new Set<ReceiptId>();
      const resolvedParts: AdmissionPart[] = [];
      const invalidAttachment = {
        kind: 'not-steered',
        reason: 'attachment_invalid',
      } as const;
      for (const part of content) {
        if (!part || typeof part !== 'object' || Array.isArray(part))
          return invalidAttachment;
        const record = part as Record<string, unknown>;
        if (record.type === 'text' && typeof record.text === 'string') {
          resolvedParts.push({ type: 'text', text: record.text });
        } else if (record.type === 'image' && typeof record.data === 'string') {
          const mediaType = attachments.imageLimits.mediaTypes.find(
            (allowed) => allowed === record.mediaType,
          );
          if (!mediaType) return invalidAttachment;
          resolvedParts.push({
            type: 'image',
            mediaType,
            data: record.data,
            ...(typeof record.name === 'string' && { name: record.name }),
          });
        } else if (
          record.type === 'file' &&
          typeof record.receiptId === 'string' &&
          record.receiptId.length > 0 &&
          record.receiptId.length <= 256
        ) {
          const receiptId = record.receiptId as ReceiptId;
          const staged = ctx.fileUploads.resolve(agent, receiptId);
          if (!staged) return invalidAttachment;
          receiptIds.add(receiptId);
          resolvedParts.push(staged);
        } else return invalidAttachment;
      }
      if (resolvedParts.some((part) => part.type === 'image')) {
        const activeModel = agent.model.current();
        if (activeModel) {
          const model = await ctx.llm.resolveModelInfo(
            activeModel.provider,
            activeModel.model,
          );
          signal.throwIfAborted();
          if (
            model.inputModalities !== undefined &&
            !model.inputModalities.includes('image')
          )
            return invalidAttachment;
        }
      }

      let admittedContent: Parameters<typeof createUserMessage>[0]['content'];
      try {
        admittedContent = await attachments.admitPromptContent(resolvedParts);
      } catch (error) {
        signal.throwIfAborted();
        if (
          ctx.attachments.isAttachmentError?.(error) ||
          (error instanceof Error && error.name === 'AttachmentError')
        )
          return {
            kind: 'not-steered' as const,
            reason: 'attachment_invalid' as const,
          };
        throw error;
      }
      signal.throwIfAborted();

      const principal = Object.freeze({
        kind: 'allrice-d-entry' as const,
        scopeId,
        steerTargetMessageId: allriceOccurrence,
        identity: Object.freeze({
          organizationId: binding.organizationId,
          workspaceId: binding.workspaceId,
          personId: binding.personId,
          employeeInstanceId: binding.employeeInstanceId,
          employeeRevision: binding.preset.employeeRevision,
          employeeVersionId: binding.preset.employeeVersionId,
          threadId: binding.threadId,
        }),
      });
      const message = createUserMessage({
        content: admittedContent,
        source: {
          kind: 'user',
          rpcId: requestId,
          principal,
        } as Parameters<typeof createUserMessage>[0]['source'],
      });

      // Phase B (CRITICAL SINGLE SYNCHRONOUS TICK — ZERO awaits):
      // Re-verify live open turn + receipts, steer into nextStep, and if
      // AgentLoop aborted concurrently and routed to nextTurn, synchronously
      // remove it so no unauthorized new turn can ever start.
      const existingAfterPrep = findExistingSteer(agent);
      if (existingAfterPrep) {
        if (!(await ctx.sessions.flush(agent.session)))
          throw Error('D_ENTRY_ACCOUNT_STEER_UNCONFIRMED');
        return { kind: 'steered' as const, ...existingAfterPrep };
      }
      if (!hasLiveRunningTurn(agent))
        return {
          kind: 'not-steered' as const,
          reason: 'steer_unavailable' as const,
        };
      for (const receipt of receiptIds)
        if (!ctx.fileUploads.resolve(agent, receipt)) return invalidAttachment;

      const uploadBinding = receiptIds.size
        ? ctx.fileUploads.bindPrompt(agent, [...receiptIds], requestId)
        : undefined;
      let cursor: number;
      try {
        agent.steer(message);
        const landedInNextStep = agent.inbox.nextStep.some(
          (item) => item.id === message.id,
        );
        if (!landedInNextStep) {
          if (agent.inbox.nextTurn.some((item) => item.id === message.id)) {
            agent.inbox.remove(message.id);
          }
          return {
            kind: 'not-steered' as const,
            reason: 'steer_unavailable' as const,
          };
        }
        uploadBinding?.commit();
        const afterEvents = agent.session.snapshotEvents();
        const splice = afterEvents.findLast(
          (event) =>
            event.type === 'agent/inbox/spliced' &&
            event.data.target === 'next-step' &&
            event.data.inserted.some((entry) => entry.id === message.id),
        );
        if (!splice) throw Error('D_ENTRY_ACCOUNT_STEER_UNCONFIRMED');
        cursor = splice.seq;
      } finally {
        uploadBinding?.[Symbol.dispose]();
      }

      if (!(await ctx.sessions.flush(agent.session)))
        throw Error('D_ENTRY_ACCOUNT_STEER_UNCONFIRMED');
      return {
        kind: 'steered' as const,
        messageId: message.id,
        cursor,
      };
    },
  };
}

export function projectDelegationText(
  z: typeof Zod,
  inspection: Parameters<typeof nativeDelegationResult>[0],
  messageId: string,
  requestId: string,
  returning: boolean,
) {
  const source = scanMcpHistory(inspection.events, z);
  return nativeDelegationResult(
    inspection,
    messageId,
    requestId,
    returning,
    (id) => {
      // The existing return and status contracts carry plain text. Keep
      // results with missing or protected provenance in the member thread.
      const pins = source.sourcesForAssistant(id);
      return pins !== 'unconfirmed' && pins.length === 0;
    },
  );
}
