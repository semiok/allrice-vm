import { isNativeScheduleChangeNotice } from './native-inbox-facts.mjs';
import { isLiveDirectSubagent } from './account-capabilities/subagent-policy.js';
import {
  accountPromptToolStep,
  admitAccountPromptTools,
  refreshAccountPromptToolStep,
} from './account-system-prompt.js';
import { inspectNativeSession } from './native-session-observation.js';
import { refreshVocationalPolicy } from './account-capabilities/vocational-policy.js';
import { AccountTurnAdmissionError } from './account-capabilities/turn-context.js';
import {
  permitsReturnTool,
  readVocationalReturnReplies,
  resolveVocationalReturn,
} from './account-capabilities/team-return-policy.js';
import {
  readPublishedHumanSchemas,
  selectAccountTool,
} from './account-capabilities/tool-selection.js';
import { installAccountToolFailureBudget } from './account-tool-failure-budget.js';
import { DEntryDelegationToolName } from './account-delegation-wire.js';
import {
  isAccountAntCollabTool,
  type createAccountAntCollab,
} from './account-ant-collab.js';
import {
  accountCapabilities,
  canTransferProtectedReply,
  type CapabilityPolicy,
  type NativeCompactionInput,
} from './account-capabilities/capability-policy.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import type {
  DEntryAdmittedTeamIntent,
  BuiltInDelegationEvidence,
  ModelSourceHistoryProof,
} from '@allrice/contracts';
import type * as LinuxAccount from '@allrice/person-vm/linux-account-guest';
import { isNativeContinuationInput } from './account-capabilities/session-binding-wire.js';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Context } from '@deepseek-ai/cordis';
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry';
import type {
  AssistantMessage,
  GenerateOptions,
  HarnessError,
  ToolSchema,
} from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-repeat-tool-reminder';
import type {} from '@deepseek-ai/dsh-goal';
import type {} from '@deepseek-ai/dsh-subagent';
import type { joinContextSections } from '@deepseek-ai/dsh-system-prompt';
import type {
  ToolArgsError,
  ToolDefinition,
  ToolDispatchExecution,
  ToolExecutionSuccess,
  ToolExecution,
  ToolExecutionResult,
} from '@deepseek-ai/dsh-tools';
import {
  accountEmployeeDispatchTools,
  accountEmployeeToolUnavailable as unavailable,
  installAccountEmployeeDispatchProof,
} from './account-capabilities/native-proof.js';
import {
  createAccountEmployeeToolRegistry,
  isSubagentTool,
  requiresRootAgent,
  type AccountEmployeeToolModules,
  type PreparedVocationalTools,
  type VocationalRegistration,
} from './account-capabilities/registry.js';
import {
  AccountToolLeaseUnconfirmedError,
  type ReadAccountToolLease,
} from './account-capabilities/team-lease.js';
import {
  installSkillLoadGuard,
  type ExecuteSkillLoad,
} from './account-capabilities/skill-load.js';
import type { AppendSkillHistory } from './account-capabilities/skill-history.js';
import {
  accountDisclosurePolicy,
  brandMediaHistoryKey,
  confirmedFilesOnly,
  readAccountToolDisclosure,
  redactAccountToolDenials,
  requiresHumanAccountInput,
  type DisclosureKind,
} from './account-capabilities/tool-disclosure.js';
import {
  accountSubagentGrantRevoked,
  accountTeamHistoryReferenceLimit,
  type AccountTeamHistoryExclusion,
} from './account-capabilities/team-lease-wire.js';
import {
  accountHistoryCovers,
  accountTeamToolHistory,
  combineAccountHistory,
  isRetainedSessionReference,
  observeAccountTeamHistory,
  type ReadRelayModelDisclosure,
  accountHistoryCheckpoint,
  type ActiveAccountTeamReturn,
  type AccountHistorySource,
  type AccountTeamHistory,
  type AppendAccountHistory,
  type ReadTeamReturnNotices,
} from './account-capabilities/team-history.js';

export { accountEmployeeDispatchTools };
export {
  accountEmployeePresetTools,
  loadAccountEmployeeToolModules,
  type AccountEmployeeToolModules,
} from './account-capabilities/registry.js';

import {
  accountHistoryDisclosure,
  isConfirmedFileTool,
  projectOfflineAccountHistory,
  withoutHumanAccountTools,
  type ReadMaterialHistory,
} from './account-capabilities/history-projection.js';
import { hasPersonalMemoryInput } from './account-capabilities/memory-frames.js';
import {
  classifyAccountToolTurn,
  type AccountToolTurn,
} from './account-capabilities/turn-facts.js';
import {
  type SubagentAuthority,
  type SubagentModelOrigin,
  projectSubagentLabels,
} from './account-capabilities/subagent-policy.js';
import {
  committedScheduleId,
  keepsAccountScheduleTarget,
  installAccountScheduleToolAuthority,
  isScheduleMutation,
  usesAccountScheduleDefinition,
  type ScheduleListFormat,
  type AccountEmployeeWriteObservation,
} from './account-capabilities/schedule-policy.js';
import {
  assertShellTimeout,
  assertSupportedShellFields,
  createAccountShellExecutor,
  normalizeShellWorkdir,
  type ShellAuthority,
} from './account-capabilities/shell-policy.js';
import {
  authorityLeaseMs,
  matchesSchema,
  superviseToolAuthority,
  installPresentDelivery,
  type ReadCurrent,
} from './account-capabilities/execution-policy.js';
import {
  projectModelToolPolicy,
  projectTeamModelRequest,
} from './account-capabilities/team-projection.js';

export type { AccountToolTurn } from './account-capabilities/turn-facts.js';
export { createAccountSubagentAuthority } from './account-capabilities/subagent-policy.js';
export {
  createAccountScheduleMutationQueue,
  runAccountScheduleMutation,
} from './account-capabilities/schedule-policy.js';
export { createAccountShellExecutor } from './account-capabilities/shell-policy.js';
export { superviseToolAuthority } from './account-capabilities/execution-policy.js';

type AccountGuest = ReturnType<typeof LinuxAccount.createLinuxAccountGuest>;
export const accountEmployeeToolPromptProof =
  'account-employee-tool-prompt-v24';
export const accountWebSearchProof = 'account-managed-web-search-v1';
export const accountScienceProxyProof = 'account-managed-science-proxy-v1';

type ToolAssemblyContext = NonNullable<
  Parameters<Context['systemPrompt']['assemble']>[0]
>;
type AssemblyReads = {
  assemblyReadSignal?(context: ToolAssemblyContext): AbortSignal | undefined;
  preparedTeamIntent?(
    context: ToolAssemblyContext,
  ): BuiltInDelegationEvidence | DEntryAdmittedTeamIntent | null | undefined;
  preparedVocational?(
    context: ToolAssemblyContext,
  ): PreparedVocationalTools | undefined;
};

export function installAccountEmployeeToolGuard(
  ctx: Context,
  options?: {
    admitted: () => ReadonlyMap<string, ToolDefinition>;
    capabilities?: readonly CapabilityPolicy[];
    readMaterialHistory?: ReadMaterialHistory;
    readToolTurn?(sessionId: string): AccountToolTurn;
    prepareOrdinaryInput?(
      agent: Agent,
      message: Agent['inbox']['nextTurn'][number],
    ): boolean;
    goalDefinition?: (agent: Agent, name: string) => ToolDefinition | undefined;
    delegationDepthOf(agent: Agent): number;
    antCollab?: Pick<
      ReturnType<typeof createAccountAntCollab>,
      | 'definition'
      | 'definitions'
      | 'liveDefinitions'
      | 'liveGrant'
      | 'mountGrant'
      | 'allowsReturnHistory'
      | 'isRelay'
      | 'restoreAfterReadFailure'
      | 'executeTool'
    > &
      Partial<
        Pick<
          ReturnType<typeof createAccountAntCollab>,
          | 'read'
          | 'returnGrant'
          | 'setTurnIntent'
          | 'permitsTurnTools'
          | 'teamGrantAbsent'
          | 'restoreConfiguredTools'
        >
      >;
    joinContextSections?: typeof joinContextSections;
    vocational?: VocationalRegistration;
    readToolLease?: ReadAccountToolLease;
    waitForToolLease?(agent: Agent, signal: AbortSignal): Promise<void>;
    readReturnToolLease?: ReadAccountToolLease;
    waitForReturnToolLease?(agent: Agent, signal: AbortSignal): Promise<void>;
    readReturnTeamEpoch?(
      agent: Agent,
      signal: AbortSignal,
    ): Promise<string | null>;
    appendAccountHistory?: AppendAccountHistory;
    readRelayModelDisclosure?: ReadRelayModelDisclosure;
    appendSkillHistory?: AppendSkillHistory;
    readTeamReturnNotices?: ReadTeamReturnNotices;
    teamReturnHistory?(agent: Agent): ActiveAccountTeamReturn | undefined;
    subagents?: {
      authority: SubagentAuthority;
      definitions: ReadonlyMap<string, ToolDefinition>;
    };
    readCurrent: ReadCurrent;
    current: AsyncLocalStorage<ShellAuthority>;
    lifetime: AbortSignal;
    skillLoads?: ReturnType<typeof installSkillLoadGuard>;
    shellInputError?: typeof HarnessError;
    catalogInputError?: typeof ToolArgsError;
    writes?: AccountEmployeeWriteObservation;
    scheduleList?: ScheduleListFormat;
  } & AssemblyReads,
) {
  const failures =
    options && installAccountToolFailureBudget(ctx, options.appendSkillHistory);
  const writes = options?.writes;
  const scheduleDefinition =
    options && writes?.registerSchedule && writes.discard
      ? installAccountScheduleToolAuthority(
          ctx,
          options.admitted,
          {
            registerSchedule: writes.registerSchedule,
            discard: writes.discard,
            finish: writes.finish,
          },
          options.readToolTurn,
          options.scheduleList,
        )
      : undefined;
  function managedDefinition(agent: Agent, name: string) {
    return scheduleDefinition &&
      usesAccountScheduleDefinition(name, options?.scheduleList)
      ? scheduleDefinition(agent, name)
      : options?.admitted().get(name);
  }
  const publishedHumanSchemas = (agent: Agent) =>
    readPublishedHumanSchemas(
      ctx,
      agent,
      (name, definition) =>
        definition === managedDefinition(agent, name) ||
        definition === options?.vocational?.definition(agent, name),
    );
  // The sealed Goal bridge mounts get_goal only for an admitted Goal round.
  // A generated Goal round has no human Team prompt receipt.
  function goalRound(agent: Agent) {
    return options?.goalDefinition?.(agent, 'get_goal') !== undefined;
  }
  const capabilities = options?.capabilities ?? accountCapabilities(ctx);
  const guardedTool = ({ name, arguments: args }: ToolExecution) =>
    capabilities.find((capability) => capability.guardsTool(name, args));
  const isolated = (agent: Agent) =>
    capabilities.some((capability) => capability.isolates(agent));
  function toolVisibility(agent: Agent | undefined, sessionId = agent?.id) {
    return classifyAccountToolTurn(
      sessionId ? options?.readToolTurn?.(sessionId) : undefined,
      Boolean(agent && goalRound(agent)),
      Boolean(agent && isolated(agent)),
      options?.readToolTurn === undefined,
    );
  }
  function activeVocationalReturn(agent: Agent) {
    const returning = options?.teamReturnHistory?.(agent);
    if (!returning) return;
    const visibility = toolVisibility(agent);
    return resolveVocationalReturn(
      agent,
      returning,
      options?.delegationDepthOf(agent),
      visibility,
    );
  }
  const unconfirmedPreparedLeases = new WeakMap<
    Agent,
    AccountToolLeaseUnconfirmedError
  >();
  if (options?.antCollab || options?.vocational) {
    type InboxMessage = Agent['inbox']['nextTurn'][number];
    const eligible = (agent: Agent, message: InboxMessage) =>
      message.source.kind === 'user' &&
      options.prepareOrdinaryInput?.(agent, message) !== false &&
      agent.session.header.parentSession === undefined &&
      options.delegationDepthOf(agent) === 0 &&
      !goalRound(agent) &&
      capabilities.every((policy) => policy.canPrepareOrdinaryTools(agent));

    const prepare = async (agent: Agent, caller: AbortSignal) => {
      const signal = AbortSignal.any([caller, options.lifetime]);
      unconfirmedPreparedLeases.delete(agent);
      try {
        await options.waitForToolLease?.(agent, signal);
      } catch (error) {
        if (!(error instanceof AccountToolLeaseUnconfirmedError)) throw error;
        signal.throwIfAborted();
        unconfirmedPreparedLeases.set(agent, error);
      }
      await Promise.all([
        options.antCollab?.restoreConfiguredTools?.(agent, signal),
        options.vocational &&
          refreshVocationalPolicy(
            options.vocational,
            agent,
            signal,
            'projection',
          ),
      ]);
    };

    function prepareIdle(agent: Agent) {
      if (agent.status !== 'idle') return;
      // Native send latches the wake during maintenance and only claims the
      // message after the maintenance job joins.
      try {
        void agent
          .runMaintenance((signal) => prepare(agent, signal))
          .catch(() => {
            // Assembly and execution still require current authority.
          });
      } catch (error) {
        // A different native maintenance job can already own the idle phase.
        if (
          !(error instanceof Error) ||
          !error.message.endsWith(' already has active work')
        )
          throw error;
      }
    }

    ctx.on(
      'agent/inbox/inserted',
      ({ agent, message }) => {
        if (eligible(agent, message)) prepareIdle(agent);
      },
      { global: true },
    );

    ctx.on(
      'agent/status',
      ({ agent, status }) => {
        if (
          status === 'idle' &&
          agent.inbox.nextTurn.some((message) => eligible(agent, message))
        )
          prepareIdle(agent);
      },
      { global: true },
    );

    ctx.on(
      'agent/turn-stopping',
      async ({ agent, signal }) => {
        if (agent.inbox.nextTurn.some((message) => eligible(agent, message)))
          await prepare(agent, signal);
      },
      { global: true },
    );
  }

  // RC.4 returns claims on a pre-step exception. A definite authority refusal
  // must retire just the failed human inputs before a later send can wake them.
  if (options) {
    type InboxMessage = Agent['inbox']['nextTurn'][number];
    const unopenedClaims = new WeakMap<
      Agent['session'],
      { agent: Agent; turn: number; messages: InboxMessage[] }
    >();
    ctx.on(
      'agent/inbox/claimed',
      ({ agent, turn, message }) => {
        const current = unopenedClaims.get(agent.session);
        if (current?.agent === agent && current.turn === turn)
          current.messages.push(message);
        else
          unopenedClaims.set(agent.session, {
            agent,
            turn,
            messages: [message],
          });
      },
      { global: true },
    );
    ctx.on(
      'session/event',
      (session, event) => {
        if (event.type === 'step/start' || event.type === 'turn/end')
          unopenedClaims.delete(session);
      },
      { global: true },
    );
    ctx.on(
      'agent/error',
      ({ agent, turn, error }) => {
        const claims = unopenedClaims.get(agent.session);
        if (claims?.agent !== agent || claims.turn !== turn) return;
        if (
          error instanceof AccountToolLeaseUnconfirmedError ||
          error instanceof AccountTurnAdmissionError
        ) {
          for (const { id, source } of claims.messages) {
            if (source.kind === 'user' || source.kind === 'retry')
              agent.inbox.remove(id);
          }
        } else if (
          error instanceof Error &&
          'failure' in error &&
          error.failure !== null &&
          typeof error.failure === 'object' &&
          'code' in error.failure &&
          error.failure.code === 'MODEL_SWITCH_COMPACTION_FAILED'
        ) {
          const boundary = agent.session
            .snapshotEvents()
            .findLast(
              ({ type }) => type === 'turn/start' || type === 'step/start',
            );
          const work = claims.messages.filter(
            (message) => !isNativeScheduleChangeNotice(message),
          );
          const original = work.length === 1 ? work[0] : undefined;
          const source = original?.source;
          const uploadRequest =
            source?.kind === 'user' &&
            'rpcId' in source &&
            source.principal?.kind === 'allrice-d-entry'
              ? source.rpcId
              : undefined;
          if (
            original &&
            (uploadRequest !== undefined ||
              isNativeContinuationInput(original)) &&
            boundary?.type === 'turn/start' &&
            boundary.data.turn === turn &&
            isDeepStrictEqual(
              agent.inbox.nextTurn.slice(0, claims.messages.length),
              claims.messages,
            ) &&
            agent.inbox.remove(original.id)
          ) {
            if (uploadRequest !== undefined)
              ctx.get('fileUploads')?.retirePrompt(agent, uploadRequest);
            // Management notifications were non-waking when native injected
            // them. Do not turn their returned copies into queued work.
            for (const message of claims.messages) {
              if (message !== original) agent.inbox.remove(message.id);
            }
          }
        }
        unopenedClaims.delete(agent.session);
      },
      { global: true },
    );
  }
  const returnAllowsTool = (agent: Agent, name: string) =>
    permitsReturnTool(
      ctx,
      agent,
      name,
      () => activeVocationalReturn(agent),
      options?.vocational,
    );
  function permitsAccountInput(agent: Agent, name: string) {
    return (
      !requiresHumanAccountInput(name) ||
      toolVisibility(agent).human ||
      returnAllowsTool(agent, name)
    );
  }
  function ordinarySubagentDefinition(agent: Agent, name: string) {
    const subagents = options?.subagents;
    if (!subagents || goalRound(agent)) return undefined;
    if (
      options.delegationDepthOf(agent) > 0 &&
      (name === 'subagent' || !subagents.authority.childEpoch(agent.id))
    )
      return undefined;
    return subagents.definitions.get(name);
  }
  const toolPolicy = options && {
    definition: managedDefinition,
    goal: options.goalDefinition,
    goalRound,
    depth: (agent: Agent) => options.delegationDepthOf(agent),
    permitsInput: permitsAccountInput,
    vocational: options.vocational,
    capabilities,
    hasTeamReturn: (agent: Agent) =>
      options.teamReturnHistory?.(agent) !== undefined,
    subagent: ordinarySubagentDefinition,
    team: options.antCollab,
  };
  function approved(agent: ToolExecution['agent'], name: string) {
    return agent && toolPolicy
      ? selectAccountTool(ctx, agent, name, toolPolicy)
      : null;
  }
  const protectedSourceDispatches = new WeakMap<AbortSignal, Agent>();
  const confirmedFileDispatches = new WeakMap<
    AbortSignal,
    {
      agent: Agent;
      sources: ReadonlySet<string>;
    }
  >();
  const hasCapabilityProtection = (agent: Agent, signal: AbortSignal) =>
    capabilities.some((capability) =>
      capability.protectsContext(agent, signal),
    );
  const hasProtectedContext = (agent: Agent, signal: AbortSignal) =>
    protectedSourceDispatches.get(signal) === agent ||
    hasCapabilityProtection(agent, signal);
  function noteGuardDenial(exec: ToolExecution) {
    const { agent, name, signal } = exec;
    if (requiresHumanAccountInput(name) || guardedTool(exec)) {
      failures?.noteDenied(exec);
    } else if (isSubagentTool(name) || isAccountAntCollabTool(name)) {
      failures?.noteDenied(exec, {
        allowCatalogRefusal: Boolean(
          agent &&
          toolVisibility(agent).human &&
          !hasProtectedContext(agent, signal),
        ),
      });
    }
  }
  ctx.tools.guard((exec) => {
    const { agent, name } = exec;
    if (approved(agent, name)) return;
    noteGuardDenial(exec);
    if (name === DEntryDelegationToolName)
      ctx.logger.warn('Account delegation refused', {
        stage: 'tool-guard',
        reason: 'NO_CURRENT_GRANT',
      });
    return unavailable;
  });
  if (!options) return;
  ctx.on(
    'tools/pre-execute',
    (exec, next) => {
      const agent = exec.agent;
      const policy = guardedTool(exec);
      if (
        !agent ||
        (permitsAccountInput(agent, exec.name) &&
          (!policy || policy.permitsExecution(agent, exec.signal, exec.name)))
      )
        return next();
      failures?.noteDenied(exec);
      return Promise.resolve({ kind: 'deny', reason: unavailable });
    },
    { prepend: true },
  );
  const { readToolLease } = options;
  const usesToolLease = (agent: Agent) =>
    readToolLease !== undefined &&
    agent.session.header.parentSession === undefined &&
    options.delegationDepthOf(agent) === 0 &&
    !goalRound(agent);
  const revokedTeamAgents = new WeakSet<Agent>();
  const lastKnownTeamHistory = new WeakMap<
    Agent,
    { epoch: string; history: AccountTeamHistoryExclusion | undefined }
  >();
  function observeTeamLease(agent: Agent) {
    const raw = readToolLease?.(agent, 'team');
    const mounted = options?.antCollab?.mountGrant(agent);
    if (mounted) revokedTeamAgents.delete(agent);
    const live = Boolean(raw && !raw.signal.aborted);
    const mounting = Boolean(live && raw!.mounting?.());
    const confirmed = live && !mounting;
    if (live) {
      if (raw!.epoch !== null) {
        lastKnownTeamHistory.set(agent, {
          epoch: raw!.epoch,
          history: raw!.teamHistory,
        });
      } else {
        lastKnownTeamHistory.delete(agent);
      }
    }
    if (confirmed) {
      if (raw!.epoch !== null && !raw!.blocked) revokedTeamAgents.delete(agent);
      else if (raw!.epoch === null && !raw!.blocked)
        revokedTeamAgents.add(agent);
    }
    return {
      raw: live ? raw : undefined,
      confirmed,
      mounting,
      revoked: confirmed && (raw!.blocked || !raw!.epoch),
    };
  }
  function leasedTeam(agent: Agent) {
    const { raw: lease } = observeTeamLease(agent);
    const mount = options?.antCollab?.mountGrant(agent);
    if (
      lease?.epoch &&
      !lease.blocked &&
      !lease.signal.aborted &&
      mount?.epoch === lease.epoch &&
      !mount.signal.aborted
    )
      return { ...mount, lease: lease.signal };
  }
  type TeamProjection = NonNullable<
    ReturnType<NonNullable<typeof options.antCollab>['mountGrant']>
  > & { lease?: AbortSignal };
  function teamDisclosure(
    agent: Agent,
    signal: AbortSignal,
  ): TeamProjection | Promise<TeamProjection | undefined> | undefined {
    return usesToolLease(agent)
      ? leasedTeam(agent)
      : options?.antCollab?.liveGrant(agent, signal);
  }
  type CoalescedTeamCheck =
    | { status: 'granted'; grant: TeamProjection }
    | { status: 'revoked' }
    | { status: 'unconfirmed' };
  type CoalescedSubagentCheck =
    | { status: 'granted'; epoch: string }
    | { status: 'revoked' }
    | { status: 'unconfirmed' };
  type CoalescedCheck<T> = {
    run: Promise<T>;
    stop: AbortController;
    waiters: number;
  };
  const teamLiveChecks = new WeakMap<
    Agent,
    CoalescedCheck<CoalescedTeamCheck>
  >();
  const subagentLiveChecks = new WeakMap<
    Agent,
    CoalescedCheck<CoalescedSubagentCheck>
  >();
  function awaitWithCaller<T>(promise: Promise<T>, caller: AbortSignal) {
    caller.throwIfAborted();
    let onAbort: (() => void) | undefined;
    return new Promise<T>((resolve, reject) => {
      onAbort = () => reject(caller.reason);
      caller.addEventListener('abort', onAbort, { once: true });
      promise.then(resolve, reject);
    }).finally(() => {
      if (onAbort) caller.removeEventListener('abort', onAbort);
    });
  }
  async function runCoalescedCheck<T>(
    table: WeakMap<Agent, CoalescedCheck<T>>,
    agent: Agent,
    caller: AbortSignal,
    work: (active: AbortSignal) => Promise<T>,
  ): Promise<T> {
    caller.throwIfAborted();
    options!.lifetime.throwIfAborted();
    let entry = table.get(agent);
    if (!entry) {
      const stop = new AbortController();
      const active = AbortSignal.any([
        options!.lifetime,
        stop.signal,
        AbortSignal.timeout(authorityLeaseMs),
      ]);
      const created: CoalescedCheck<T> = {
        stop,
        waiters: 0,
        run: Promise.resolve()
          .then(() => work(active))
          .finally(() => {
            if (table.get(agent) === created) table.delete(agent);
          }),
      };
      void created.run.catch(() => {});
      table.set(agent, created);
      entry = created;
    }
    entry.waiters += 1;
    try {
      return await awaitWithCaller(entry.run, caller);
    } finally {
      entry.waiters -= 1;
      if (entry.waiters === 0) {
        entry.stop.abort();
        if (table.get(agent) === entry) table.delete(agent);
      }
    }
  }
  async function teamLocallyDisabled(
    agent: Agent,
    epochs: ReadonlySet<string> | undefined,
  ) {
    const ant = options?.antCollab;
    const read = ant?.read;
    if (
      options?.preparedTeamIntent ||
      !ant ||
      !read ||
      agent.session.header.parentSession !== undefined
    )
      return false;
    try {
      if (epochs) {
        for (const epoch of epochs) {
          if (read(agent.id, epoch, true).enabled) return false;
        }
      }
      // Only conclude local opt-out when no enabled or unconfirmed epoch
      // remains in this workspace's preference store (e.g. a rotated active
      // epoch E2 whose tools are in the header before any E2 history exists).
      // restoreAfterReadFailure returns false immediately without consulting
      // the signal only when store.hasEnabled(...) is false; otherwise
      // restore() throws AbortError before any I/O.
      const probed = await ant.restoreAfterReadFailure(
        agent,
        AbortSignal.abort(),
      );
      return !probed;
    } catch {
      return false;
    }
  }
  function coalescedLiveTeam(
    agent: Agent,
    caller: AbortSignal,
    historyEpochs?: ReadonlySet<string>,
  ): Promise<CoalescedTeamCheck> {
    return runCoalescedCheck(teamLiveChecks, agent, caller, async (active) => {
      const leased = leasedTeam(agent);
      if (leased) return { status: 'granted', grant: leased };
      const teamState = observeTeamLease(agent);
      if (teamState.mounting) return { status: 'unconfirmed' };
      if (teamState.confirmed) return { status: 'revoked' };
      const ant = options?.antCollab;
      if (!ant) return { status: 'revoked' };
      try {
        if (ant.mountGrant(agent)) {
          const fresh =
            (await ant.liveGrant(agent, active)) ?? leasedTeam(agent);
          active.throwIfAborted();
          if (fresh) {
            revokedTeamAgents.delete(agent);
            return { status: 'granted', grant: fresh };
          }
          if (ant.mountGrant(agent)) return { status: 'unconfirmed' };
          // Old mount was retired by liveGrant (either Host revoked OR rotated
          // to a newer epoch). Attempt restore once before concluding revoked.
          const rotated = await ant.restoreAfterReadFailure(agent, active);
          active.throwIfAborted();
          if (rotated) {
            const nextGrant =
              (await ant.liveGrant(agent, active)) ?? leasedTeam(agent);
            active.throwIfAborted();
            if (nextGrant) {
              revokedTeamAgents.delete(agent);
              return { status: 'granted', grant: nextGrant };
            }
            if (ant.mountGrant(agent)) return { status: 'unconfirmed' };
          }
          // Do not treat an empty post-retirement restore as explicit
          // revocation: if liveGrant retired E1 due to Host rotation E1 -> E2
          // and the subsequent restoreAfterReadFailure hit a transient 503,
          // returning 'revoked' would silently strip Team history and record
          // fake tool removal. Fall through to the fail-closed check below.
        } else {
          const restored = await ant.restoreAfterReadFailure(agent, active);
          active.throwIfAborted();
          if (restored) {
            const fresh =
              (await ant.liveGrant(agent, active)) ?? leasedTeam(agent);
            active.throwIfAborted();
            if (fresh) {
              revokedTeamAgents.delete(agent);
              return { status: 'granted', grant: fresh };
            }
            if (ant.mountGrant(agent)) return { status: 'unconfirmed' };
            // A concurrent Host rotation can also retire the just-restored
            // mount without revoking the newer epoch; fall through to the
            // fail-closed check below.
          }
        }
        // Only treat an unmounted session as revoked during an outage if we
        // already observed an explicit Host revocation OR no Team epoch is
        // enabled in this workspace's durable preference store; otherwise fail
        // closed so transient 503/timeout errors never silently strip history
        // or mounted tools.
        if (revokedTeamAgents.has(agent) || ant.teamGrantAbsent?.(agent))
          return { status: 'revoked' };
        const locallyDisabled = await teamLocallyDisabled(agent, historyEpochs);
        active.throwIfAborted();
        return locallyDisabled
          ? { status: 'revoked' }
          : { status: 'unconfirmed' };
      } catch (error) {
        if (options?.lifetime.aborted) throw error;
        return { status: 'unconfirmed' };
      }
    });
  }
  function coalescedLiveSubagent(
    agent: Agent,
    caller: AbortSignal,
  ): Promise<CoalescedSubagentCheck> {
    return runCoalescedCheck(
      subagentLiveChecks,
      agent,
      caller,
      async (active) => {
        const raw = readToolLease?.(agent, 'subagent');
        if (raw && !raw.signal.aborted)
          return !raw.blocked && raw.epoch
            ? { status: 'granted', epoch: raw.epoch }
            : { status: 'revoked' };
        const authority = options?.subagents?.authority;
        if (!authority) return { status: 'revoked' };
        try {
          const epoch = await authority.readGrant(agent.id, active);
          active.throwIfAborted();
          return epoch ? { status: 'granted', epoch } : { status: 'revoked' };
        } catch (error) {
          if (options?.lifetime.aborted) throw error;
          return { status: 'unconfirmed' };
        }
      },
    );
  }
  function hasHeaderProtectedTools(agent: Agent) {
    const tools = agent.session.requestHeader?.()?.tools;
    return {
      team: Boolean(tools?.some(({ name }) => isAccountAntCollabTool(name))),
      subagent: Boolean(tools?.some(({ name }) => isSubagentTool(name))),
    };
  }
  function requestHasProtectedHistory(
    history: AccountTeamHistory | undefined,
    messages: GenerateOptions['messages'] | undefined,
  ) {
    let team = false;
    let subagent = false;
    let unproven = false;
    const teamEpochs = new Set<string>();
    const waitingForOrigins = Boolean(history?.waitingForOrigins);
    if (!history?.hasHistory || !messages)
      return { team, subagent, unproven, waitingForOrigins, teamEpochs };
    const note = (source: AccountHistorySource) => {
      if (source === false) {
        unproven = true;
        return;
      }
      if (!source || typeof source !== 'object') return;
      if (source.teamEpoch) {
        team = true;
        teamEpochs.add(source.teamEpoch);
      }
      if (source.subagentEpoch) subagent = true;
    };
    for (const message of messages) {
      note(history.message(message.id));
      if (message.role === 'assistant') {
        for (const block of message.content) {
          if (block.type === 'tool-call')
            note(history.call(message.id, block.id));
        }
      }
    }
    return { team, subagent, unproven, waitingForOrigins, teamEpochs };
  }
  const assemblies = new WeakMap<
    AbortSignal,
    {
      agent: Agent;
      epoch: string;
      definitions: ReadonlyMap<string, ToolDefinition>;
      lease?: AbortSignal;
    }
  >();
  const reassembledPrompts = new WeakMap<
    object,
    {
      leaseUnconfirmed: boolean;
      fallbackTeam?: TeamProjection;
      fallbackSubagentEpoch?: string | null;
      vocationalDone: boolean;
    }
  >();
  const retainedTeamReturnSignals = new WeakMap<
    AbortSignal,
    { agent: Agent; tools: readonly ToolSchema[] }
  >();
  type TeamDispatch = {
    epoch: string;
    agent: Agent;
    tools: ToolSchema[];
    revoked: AbortSignal;
    definitions: ReadonlyMap<string, ToolDefinition>;
    lease?: AbortSignal;
  };
  const dispatches = new WeakMap<AbortSignal, TeamDispatch>();
  const offeredTeamTools = new WeakMap<AbortSignal, TeamDispatch>();
  const assistants = new WeakMap<Agent['session'], AssistantMessage>();
  const teamChildren = new Map<
    string,
    {
      runId: string;
      child: Agent;
      parent: Agent;
      epoch: string;
      outputStart: number;
    }
  >();
  const readTeamHistory =
    (readToolLease || options.appendAccountHistory) &&
    observeAccountTeamHistory(
      ctx,
      options.appendAccountHistory,
      (recipient, senderId, settlement) => {
        if (senderId === undefined)
          return options.subagents?.authority.initialPrompt(recipient);
        if (settlement) {
          const team = teamChildren.get(senderId);
          if (team?.parent === recipient)
            return {
              sender: team.child,
              claims: { teamEpoch: team.epoch },
              outputStart: team.outputStart,
            };
        } else if (options.antCollab?.isRelay(senderId, recipient.id)) {
          const team = options.antCollab.mountGrant(recipient);
          const sender = ctx.agents.get(senderId);
          if (sender && team)
            return { sender, claims: { teamEpoch: team.epoch } };
        }
        return options.subagents?.authority.relay(
          recipient,
          senderId,
          settlement,
        );
      },
      options.readTeamReturnNotices,
      options.readRelayModelDisclosure,
    );
  if (readToolLease) {
    const ant = options.antCollab;
    if (ant) {
      ctx.on(
        'subagent/start',
        ({ id, runId, local }) => {
          if (!local) return;
          const child = ctx.agents.get(id);
          const parentId = child?.session.header.parentSession;
          const parent = parentId && ctx.agents.get(parentId);
          const mount = child && ant.mountGrant(child);
          if (
            parent &&
            child &&
            mount &&
            isLiveDirectSubagent(ctx, child, parent)
          )
            teamChildren.set(id, {
              runId,
              child,
              parent,
              epoch: mount.epoch,
              outputStart: child.session.seq,
            });
        },
        { global: true },
      );
      ctx.on(
        'subagent/end',
        ({ id, runId, local }) => {
          if (local && teamChildren.get(id)?.runId === runId)
            teamChildren.delete(id);
        },
        { global: true },
      );
      ctx.effect(() => () => teamChildren.clear());
    }
  }
  if (readToolLease || options.skillLoads || options.readRelayModelDisclosure) {
    ctx.on(
      'session/event',
      (session, event) => {
        if (event.type === 'assistant/message')
          assistants.set(session, event.data.message);
      },
      { global: true },
    );
  }
  const subagentAssemblies = new WeakMap<
    AbortSignal,
    {
      agent: Agent;
      epoch: string;
      lease?: AbortSignal;
      revocation?: AbortSignal;
    }
  >();
  const subagentDispatches = new WeakMap<
    AbortSignal,
    { agent: Agent; epoch: string; tools: readonly ToolSchema[] }
  >();
  const assemblyTools = new WeakMap<
    AbortSignal,
    {
      agent: Agent;
      tools: ReadonlyMap<string, ToolSchema>;
    }
  >();
  function approvedStepSchemas(request: GenerateOptions): ToolSchema[] {
    const view = request.signal && assemblyTools.get(request.signal);
    if (
      !view ||
      view.agent.id !== request.sessionId ||
      ctx.agents.get(view.agent.id) !== view.agent
    )
      return [];
    return (request.tools ?? []).flatMap((schema) => {
      const approved = view.tools.get(schema.name);
      return approved ? [approved] : [];
    });
  }
  // DSH publishes registered schemas before it runs execution guards. Keep
  // model-facing tools aligned with the definitions this account can execute.
  ctx.on(
    'system-prompt/assemble',
    async (_assembly, context, next) => {
      const { agent, scope, signal } = context;
      const readSignal = options.assemblyReadSignal?.(context);
      if (agent && scope === agent && options.preparedTeamIntent) {
        const intent = options.preparedTeamIntent(context);
        if (intent !== undefined)
          options.antCollab?.setTurnIntent?.(agent, intent ?? undefined);
      }
      const initial = toolVisibility(agent);
      const initialReturn =
        agent &&
        !initial.automated &&
        !initial.aiRoot &&
        initial.turn === 'other' &&
        options.teamReturnHistory?.(agent);
      const retainCapabilityTools =
        initial.automated || initial.turn === 'mixed' || Boolean(initialReturn);
      const before = agent && options.antCollab?.definitions(agent);
      if (agent && scope === agent) {
        let changed = false;
        for (const capability of capabilities)
          changed =
            (await capability.observeTools({
              agent,
              context,
              readSignal,
              human: initial.human,
              memory:
                !initial.automated &&
                !initial.aiRoot &&
                initial.turn !== 'mixed',
              retain: retainCapabilityTools,
            })) || changed;
        if (changed) return ctx.systemPrompt.assemble(context);
      }
      const { automated, aiRoot, human: humanTools } = toolVisibility(agent);
      const special = automated || aiRoot;
      const teamReturn = !special && initialReturn;
      const active = signal ?? options.lifetime;
      const returningVocational = agent && activeVocationalReturn(agent);
      const carriedPrompt = reassembledPrompts.get(context);
      if (carriedPrompt) reassembledPrompts.delete(context);
      if (
        !carriedPrompt?.vocationalDone &&
        agent &&
        scope === agent &&
        (humanTools || returningVocational) &&
        options.vocational &&
        options.delegationDepthOf(agent) === 0
      ) {
        await refreshVocationalPolicy(
          options.vocational,
          agent,
          readSignal ?? active,
          returningVocational
            ? 'projection'
            : options.preparedVocational?.(context),
        );
      }
      let leaseUnconfirmed = carriedPrompt?.leaseUnconfirmed ?? false;
      let fallbackTeam: TeamProjection | undefined =
        carriedPrompt?.fallbackTeam;
      let fallbackSubagentEpoch: string | null | undefined =
        carriedPrompt?.fallbackSubagentEpoch;
      const preparedLeaseFailure =
        agent && context.toolStep?.agent === agent
          ? unconfirmedPreparedLeases.get(agent)
          : undefined;
      if (agent && preparedLeaseFailure)
        unconfirmedPreparedLeases.delete(agent);
      let leaseFailure = preparedLeaseFailure;
      async function confirmPromptLease(target: Agent) {
        if (!options?.waitForToolLease) return;
        try {
          if (leaseFailure) {
            const error = leaseFailure;
            leaseFailure = undefined;
            throw error;
          }
          await options.waitForToolLease(target, active);
        } catch (error) {
          if (!(error instanceof AccountToolLeaseUnconfirmedError)) throw error;
          leaseUnconfirmed = true;
          const headerProtected = hasHeaderProtectedTools(target);
          const sessionHistory = readTeamHistory
            ? await readTeamHistory(target.id, target.session, active)
            : undefined;
          const derivedMessages = target.session.deriveMessages?.();
          const historyProtected = requestHasProtectedHistory(
            sessionHistory,
            derivedMessages,
          );
          if (
            historyProtected.waitingForOrigins &&
            (derivedMessages === undefined || historyProtected.unproven)
          )
            throw error;
          const presentTeam = leasedTeam(target);
          const teamState = observeTeamLease(target);
          if (presentTeam) {
            fallbackTeam = presentTeam;
          } else if (teamState.mounting) {
            throw error;
          } else if (
            options.antCollab &&
            !teamState.confirmed &&
            (options.antCollab.mountGrant(target) ||
              headerProtected.team ||
              historyProtected.team ||
              (target.session.header.parentSession === undefined &&
                options.antCollab.read !== undefined &&
                !revokedTeamAgents.has(target) &&
                !(await teamLocallyDisabled(target, undefined))))
          ) {
            const liveTeam = await coalescedLiveTeam(
              target,
              active,
              historyProtected.teamEpochs,
            );
            if (liveTeam.status === 'granted') fallbackTeam = liveTeam.grant;
            else if (liveTeam.status === 'unconfirmed') throw error;
          }
          const subagents = options.subagents?.authority;
          const delegated = options.delegationDepthOf(target) > 0;
          const childEpoch = subagents?.childEpoch(target.id);
          const presentSubagent = readToolLease?.(target, 'subagent');
          if (
            subagents &&
            scope === target &&
            (!delegated || childEpoch) &&
            presentSubagent &&
            !presentSubagent.signal.aborted
          ) {
            fallbackSubagentEpoch = !presentSubagent.blocked
              ? presentSubagent.epoch
              : null;
          } else if (
            subagents &&
            scope === target &&
            (!delegated || childEpoch) &&
            !presentSubagent &&
            (headerProtected.subagent || historyProtected.subagent)
          ) {
            const liveSubagent = await coalescedLiveSubagent(target, active);
            if (liveSubagent.status === 'granted')
              fallbackSubagentEpoch = liveSubagent.epoch;
            else if (liveSubagent.status === 'unconfirmed') throw error;
            else fallbackSubagentEpoch = null;
          }
        }
      }
      const canRetainReturnProtected = Boolean(
        agent &&
        teamReturn &&
        scope === agent &&
        agent.session?.header?.parentSession === undefined &&
        options.delegationDepthOf(agent) === 0 &&
        options.joinContextSections !== undefined,
      );
      if (
        canRetainReturnProtected &&
        agent &&
        options.waitForReturnToolLease &&
        !carriedPrompt
      ) {
        try {
          await options.waitForReturnToolLease(agent, active);
        } catch (error) {
          if (!(error instanceof AccountToolLeaseUnconfirmedError)) throw error;
        }
        const mounted = options.antCollab?.definitions(agent);
        if (mounted && mounted !== before) {
          reassembledPrompts.set(context, {
            leaseUnconfirmed,
            fallbackTeam,
            fallbackSubagentEpoch,
            vocationalDone: true,
          });
          return ctx.systemPrompt.assemble(context);
        }
      }
      if (
        agent &&
        !special &&
        !teamReturn &&
        usesToolLease(agent) &&
        !carriedPrompt
      ) {
        await confirmPromptLease(agent);
        const mounted = options.antCollab?.definitions(agent);
        if (mounted && mounted !== before) {
          reassembledPrompts.set(context, {
            leaseUnconfirmed,
            fallbackTeam,
            fallbackSubagentEpoch,
            vocationalDone: true,
          });
          return ctx.systemPrompt.assemble(context);
        }
      }
      // A failed cold restore may recover while the native prompt already
      // holds a tool snapshot. Reassemble once after the mount is published.
      if (
        agent &&
        !special &&
        !usesToolLease(agent) &&
        (await options.antCollab?.restoreAfterReadFailure(
          agent,
          signal ?? options.lifetime,
        ))
      )
        return ctx.systemPrompt.assemble(context);
      const prompt = await next();
      if (!agent) return prompt;
      const delegated = options.delegationDepthOf(agent) > 0;
      const subagents = options.subagents?.authority;
      const childEpoch = subagents?.childEpoch(agent.id);
      const useLease = !special && !teamReturn && usesToolLease(agent);
      if (
        useLease &&
        !leaseUnconfirmed &&
        options.waitForToolLease &&
        (!observeTeamLease(agent).confirmed ||
          (subagents &&
            scope === agent &&
            (!delegated || childEpoch) &&
            !readToolLease?.(agent, 'subagent')))
      ) {
        await confirmPromptLease(agent);
      }
      const subagentLease = useLease && readToolLease?.(agent, 'subagent');
      const subagentGrant =
        subagents &&
        signal &&
        scope === agent &&
        !special &&
        !teamReturn &&
        (!delegated || childEpoch)
          ? useLease
            ? subagentLease && !subagentLease.signal.aborted
              ? !subagentLease.blocked
                ? subagentLease.epoch
                : null
              : leaseUnconfirmed
                ? (fallbackSubagentEpoch ?? null)
                : null
            : await subagents
                .readGrant(agent.id, signal)
                .catch((error: unknown) => {
                  signal.throwIfAborted();
                  ctx.logger.warn('Account subagent grant read failed', {
                    stage: 'prompt-assembly',
                    reason:
                      error instanceof DOMException &&
                      error.name === 'TimeoutError'
                        ? 'TIMEOUT'
                        : 'AUTHORITY_UNAVAILABLE',
                  });
                  return null;
                })
          : null;
      const subagentEpoch =
        !delegated || childEpoch === subagentGrant ? subagentGrant : null;
      if (signal) {
        if (subagentEpoch) {
          const liveSubagentLease =
            subagentLease &&
            !subagentLease.blocked &&
            !subagentLease.signal.aborted &&
            subagentLease.epoch === subagentEpoch
              ? subagentLease
              : undefined;
          subagentAssemblies.set(signal, {
            agent,
            epoch: subagentEpoch,
            lease: liveSubagentLease?.signal,
            revocation: liveSubagentLease?.revocation,
          });
        } else subagentAssemblies.delete(signal);
      }
      const liveTeamState = useLease ? observeTeamLease(agent) : undefined;
      const live =
        special || teamReturn
          ? undefined
          : useLease
            ? liveTeamState?.confirmed
              ? leasedTeam(agent)
              : leaseUnconfirmed
                ? !liveTeamState?.raw ||
                  (!liveTeamState.raw.blocked &&
                    liveTeamState.raw.epoch === fallbackTeam?.epoch)
                  ? fallbackTeam
                  : undefined
                : leasedTeam(agent)
            : await teamDisclosure(agent, active);
      const grant = useLease || before === live?.definitions ? live : undefined;
      const team =
        grant &&
        options.antCollab?.permitsTurnTools?.(agent, grant.epoch) !== false
          ? grant.definitions
          : undefined;
      // Keep prior registry entries mounted for DSH's transcript diff.
      // The request and execution guards admit only the current return subset.
      const retainedHuman =
        teamReturn && !delegated && scope === agent
          ? publishedHumanSchemas(agent)
          : [];
      const retainedReturnProtected: ToolSchema[] = [];
      const returnDefinitions = new Map<string, ToolDefinition>();
      if (canRetainReturnProtected) {
        const headerTools = agent.session?.requestHeader?.()?.tools ?? [];
        const headerProtected = hasHeaderProtectedTools(agent);
        const returnTeamMount = options.antCollab?.mountGrant(agent);
        const returnTeamLease = options.readReturnToolLease?.(agent, 'team');
        const confirmedTeamLease =
          returnTeamLease && !returnTeamLease.signal.aborted
            ? returnTeamLease
            : undefined;
        const boundedReturnRead = () =>
          AbortSignal.any([active, AbortSignal.timeout(1_500)]);
        let returnTeamSignal: AbortSignal | undefined;
        if (confirmedTeamLease && !confirmedTeamLease.mounting?.()) {
          if (
            returnTeamMount &&
            confirmedTeamLease.epoch === returnTeamMount.epoch
          )
            returnTeamSignal = AbortSignal.any([
              confirmedTeamLease.signal,
              returnTeamMount.signal,
            ]);
          else if (
            confirmedTeamLease.epoch &&
            !returnTeamMount &&
            headerProtected.team
          )
            throw new AccountToolLeaseUnconfirmedError();
        } else if (headerProtected.team && options.readReturnTeamEpoch) {
          // A projection receipt distinguishes confirmed revocation from a
          // short read even while the return lease blocks tool execution.
          const bounded = boundedReturnRead();
          const epoch = await options
            .readReturnTeamEpoch(agent, bounded)
            .catch(() => {
              active.throwIfAborted();
              throw new AccountToolLeaseUnconfirmedError();
            });
          if (epoch) {
            if (
              returnTeamMount?.epoch !== epoch ||
              returnTeamMount.signal.aborted
            )
              throw new AccountToolLeaseUnconfirmedError();
            bounded.throwIfAborted();
            returnTeamSignal = returnTeamMount.signal;
          }
        } else if (returnTeamMount && !returnTeamMount.signal.aborted) {
          if (options.antCollab?.returnGrant) {
            const bounded = boundedReturnRead();
            const liveReturnTeam = await options.antCollab
              .returnGrant(agent, bounded)
              .catch(() => {
                active.throwIfAborted();
                return undefined;
              });
            if (liveReturnTeam?.epoch === returnTeamMount.epoch)
              returnTeamSignal = liveReturnTeam.signal;
            else if (headerProtected.team && !returnTeamMount.signal.aborted)
              throw new AccountToolLeaseUnconfirmedError();
          } else if (!options.readReturnToolLease && !readToolLease) {
            returnTeamSignal = returnTeamMount.signal;
          }
        } else if (
          headerProtected.team &&
          options.readReturnToolLease &&
          confirmedTeamLease?.epoch !== null
        ) {
          throw new AccountToolLeaseUnconfirmedError();
        }
        let returnSubagentSignal: AbortSignal | undefined;
        if (subagents) {
          const returnSubagentLease = options.readReturnToolLease?.(
            agent,
            'subagent',
          );
          if (returnSubagentLease && !returnSubagentLease.signal.aborted) {
            if (returnSubagentLease.epoch !== null)
              returnSubagentSignal = returnSubagentLease.signal;
          } else if (signal) {
            const bounded = boundedReturnRead();
            const grantEpoch = await subagents
              .readGrant(agent.id, bounded, undefined, true)
              .catch(() => {
                signal.throwIfAborted();
                return undefined;
              });
            if (grantEpoch === undefined && headerProtected.subagent)
              throw new AccountToolLeaseUnconfirmedError();
            if (grantEpoch) returnSubagentSignal = signal;
          }
        }
        active.throwIfAborted();
        if (
          (headerProtected.team &&
            returnTeamSignal?.aborted &&
            options.readReturnToolLease?.(agent, 'team')?.epoch !== null) ||
          (headerProtected.subagent &&
            returnSubagentSignal?.aborted &&
            options.readReturnToolLease?.(agent, 'subagent')?.epoch !== null)
        )
          throw new AccountToolLeaseUnconfirmedError();
        for (const schema of headerTools) {
          const { name } = schema;
          const definition = ctx.tools.get(name, agent);
          if (!definition || !matchesSchema(schema, definition)) continue;
          // Team and Subagent can share a name. Check which live grant owns
          // the registered definition before retaining its historical schema.
          const retainedTeam =
            isAccountAntCollabTool(name) &&
            returnTeamSignal?.aborted === false &&
            returnTeamMount?.signal.aborted === false &&
            returnTeamMount.definitions.get(name) === definition;
          const retainedSubagent =
            isSubagentTool(name) &&
            returnSubagentSignal?.aborted === false &&
            ordinarySubagentDefinition(agent, name) === definition;
          if (retainedTeam || retainedSubagent) {
            returnDefinitions.set(name, definition);
            retainedReturnProtected.push(schema);
          }
        }
      }
      const step = context.toolStep;
      if (step?.agent === agent && scope === agent) {
        const refreshExisting =
          humanTools || returningVocational || canRetainReturnProtected;
        if (refreshExisting || capabilities.length) {
          active.throwIfAborted();
          const refreshed = ctx.tools
            .getAll(agent)
            .filter(
              (definition) =>
                returnDefinitions.get(definition.name) === definition ||
                (humanTools && team?.get(definition.name) === definition) ||
                ((humanTools || returningVocational) &&
                  options.vocational?.definition(agent, definition.name) ===
                    definition) ||
                capabilities.some(
                  (capability) =>
                    capability.definition(
                      agent,
                      definition.name,
                      retainCapabilityTools,
                    ) === definition,
                ),
            );
          if (refreshExisting || refreshed.length)
            refreshAccountPromptToolStep(step, refreshed);
        }
      }
      const declared =
        context.toolStep?.agent === agent
          ? accountPromptToolStep(context.toolStep).declarations
          : !context.toolStep && scope === agent
            ? ctx.tools.getAll(agent)
            : [];
      const baseTools = declared.flatMap((definition) => {
        const { name, description, parameters, deferLoading } = definition;
        if (ctx.tools.get(name, agent) !== definition) return [];
        return [
          {
            name,
            description,
            parameters,
            ...(deferLoading && { deferLoading }),
          },
        ];
      });
      if (signal) {
        if (grant && team) assemblies.set(signal, { agent, ...grant });
        else assemblies.delete(signal);
        if (retainedReturnProtected.length)
          retainedTeamReturnSignals.set(signal, {
            agent,
            tools: retainedReturnProtected,
          });
        else retainedTeamReturnSignals.delete(signal);
      }
      const approved = baseTools
        .filter((schema) => {
          if (delegated && requiresRootAgent(schema.name)) return false;
          if (
            capabilities.some(
              (capability) => !capability.permitsTool(agent, schema.name),
            )
          )
            return false;
          if (retainedHuman.some((prior) => matchesSchema(schema, prior)))
            return true;
          if (!permitsAccountInput(agent, schema.name)) return false;
          const retainedReturnTool = retainedReturnProtected.some((prior) =>
            matchesSchema(schema, prior),
          );
          if (retainedReturnTool) return true;
          const managed = managedDefinition(agent, schema.name);
          const vocational =
            scope === agent && !delegated && (humanTools || returningVocational)
              ? options.vocational?.definition(agent, schema.name)
              : undefined;
          const ant = team?.get(schema.name);
          const subagent = subagentEpoch
            ? ordinarySubagentDefinition(agent, schema.name)
            : undefined;
          const contributed = capabilities
            .map((capability) =>
              capability.definition(agent, schema.name, retainCapabilityTools),
            )
            .find((definition) => definition !== undefined);
          const goal =
            scope === agent
              ? options.goalDefinition?.(agent, schema.name)
              : undefined;
          if (
            !managed &&
            !ant &&
            !goal &&
            !vocational &&
            !contributed &&
            !subagent
          )
            return false;
          const definition = ctx.tools.get(schema.name, agent);
          if (
            !definition ||
            (definition !== managed &&
              definition !== ant &&
              definition !== subagent &&
              definition !== goal &&
              definition !== vocational &&
              definition !== contributed)
          )
            return false;
          // The native prompt snapshots schemas before asynchronous listeners
          // run. A removed shadow must not be published under a trusted name.
          return matchesSchema(schema, definition);
        })
        .map((schema) =>
          schema.name === 'bash'
            ? {
                ...schema,
                description:
                  schema.description +
                  ' For the current employee workspace, omit workdir or pass ".". Use relative subdirectories within that workspace.',
              }
            : schema,
        );
      if (signal)
        assemblyTools.set(signal, {
          agent,
          tools: new Map(approved.map((schema) => [schema.name, schema])),
        });
      admitAccountPromptTools(context, approved);
      return {
        ...prompt,
        ...((options.antCollab || subagents) && {
          sections: prompt.sections.filter(
            ({ name }) =>
              (!options.antCollab || team?.size || name !== 'team:policy') &&
              (subagentEpoch || name !== 'tool:subagent'),
          ),
          contexts: prompt.contexts.filter(
            ({ name }) =>
              (!options.antCollab || team?.size || name !== 'team:identity') &&
              (subagentEpoch || name !== 'subagent:identity') &&
              ((subagentEpoch && !delegated) || name !== 'tool:subagent:depth'),
          ),
        }),
      };
    },
    { global: true, prepend: true },
  );
  installAccountEmployeeDispatchProof(ctx);
  if (options.antCollab) {
    // A request can be delayed or retried after assembly. DSH's logged
    // request is frozen. Refuse a stale team request before model dispatch.
    ctx.on(
      'llm/stream',
      async function* (request, next) {
        if (request.signal) offeredTeamTools.delete(request.signal);
        const candidates = approvedStepSchemas(request).filter((schema) => {
          if (!isAccountAntCollabTool(schema.name)) return false;
          const ordinary = options.admitted().get(schema.name);
          const subagent = options.subagents?.definitions.get(schema.name);
          const agent =
            request.signal && subagentAssemblies.get(request.signal)?.agent;
          return (
            (!ordinary || !matchesSchema(schema, ordinary)) &&
            (!subagent ||
              !agent ||
              ctx.tools.get(schema.name, agent) !== subagent ||
              !matchesSchema(schema, subagent))
          );
        });
        // Native maintenance deliberately replays the last request header.
        // The managed adapter removes Team from that immutable input.
        if (
          !candidates?.length ||
          (request.purpose && options.joinContextSections)
        ) {
          yield* next();
          return;
        }
        if (request.signal && !request.purpose && options.joinContextSections) {
          const retainedReturn = retainedTeamReturnSignals.get(request.signal);
          if (
            retainedReturn &&
            retainedReturn.agent.id === request.sessionId &&
            !dispatches.has(request.signal) &&
            options.teamReturnHistory?.(retainedReturn.agent) &&
            candidates.every((schema) =>
              retainedReturn.tools.some((prior) =>
                matchesSchema(schema, prior),
              ),
            )
          ) {
            yield* next();
            return;
          }
        }
        if (!request.signal || request.purpose) throw Error(unavailable);
        const proof = assemblies.get(request.signal);
        if (
          !proof ||
          proof.agent.id !== request.sessionId ||
          dispatches.has(request.signal)
        )
          throw Error(unavailable);
        let grant = await teamDisclosure(proof.agent, request.signal);
        const sameTeamGrant = (candidate: TeamProjection | undefined) =>
          candidate?.epoch === proof.epoch &&
          candidate.definitions === proof.definitions &&
          (options.waitForToolLease !== undefined ||
            candidate.lease === proof.lease);
        if (
          !sameTeamGrant(grant) &&
          usesToolLease(proof.agent) &&
          options.waitForToolLease &&
          !observeTeamLease(proof.agent).confirmed
        ) {
          if (proof.lease === undefined) {
            const liveTeam = await coalescedLiveTeam(
              proof.agent,
              request.signal,
            );
            if (liveTeam.status === 'granted') grant = liveTeam.grant;
            else if (liveTeam.status === 'unconfirmed')
              throw new AccountToolLeaseUnconfirmedError();
            else grant = undefined;
          } else {
            try {
              await options.waitForToolLease(proof.agent, request.signal);
              grant = leasedTeam(proof.agent);
            } catch (error) {
              if (!(error instanceof AccountToolLeaseUnconfirmedError))
                throw error;
              const liveTeam = await coalescedLiveTeam(
                proof.agent,
                request.signal,
              );
              if (liveTeam.status === 'granted') grant = liveTeam.grant;
              else if (liveTeam.status === 'unconfirmed') throw error;
              else grant = undefined;
            }
          }
        }
        if (!grant || !sameTeamGrant(grant)) {
          if (usesToolLease(proof.agent) && options.joinContextSections) {
            // The managed adapter projects the unavailable optional tools
            // and their contexts out of the journal's immutable request.
            yield* next();
            return;
          }
          throw Error(unavailable);
        }
        for (const schema of candidates) {
          const definition = grant.definitions.get(schema.name);
          if (
            !definition ||
            ctx.tools.get(schema.name, proof.agent) !== definition ||
            !matchesSchema(schema, definition)
          )
            throw Error(unavailable);
        }
        dispatches.set(request.signal, {
          epoch: proof.epoch,
          agent: proof.agent,
          tools: candidates,
          revoked: grant.signal,
          definitions: proof.definitions,
          lease: grant.lease,
        });
        try {
          yield* next();
        } finally {
          dispatches.delete(request.signal);
        }
      },
      { prepend: true },
    );
  }
  const presentDelivery = installPresentDelivery(ctx);

  function committedAssistant(
    exec: ToolDispatchExecution,
    assistant?: AssistantMessage,
  ) {
    const calls = assistant?.content.filter(
      (block) => block.type === 'tool-call' && block.id === exec.callId,
    );
    return calls?.length === 1 &&
      calls[0]?.type === 'tool-call' &&
      calls[0].name === exec.name
      ? assistant
      : undefined;
  }

  const skillLoads = options.skillLoads;
  const skillDispatches = new WeakMap<
    ToolDispatchExecution,
    ExecuteSkillLoad
  >();
  if (skillLoads)
    ctx.on(
      'tools/execute',
      (exec, next) => {
        if (exec.name !== 'skill') return next();
        const assistant = exec.agent && assistants.get(exec.agent.session);
        // Serialize before the principal discovery hook and its initial scope read.
        return skillLoads.execute(
          exec,
          exec.signal,
          committedAssistant(exec, assistant)?.id,
          async (load) => {
            skillDispatches.set(exec, load);
            try {
              return await next();
            } finally {
              skillDispatches.delete(exec);
            }
          },
          () => failures?.noteDenied(exec),
        );
      },
      { prepend: true },
    );

  ctx.on('tools/execute', async (exec, next) => {
    const rejectBeforeDispatch = () => {
      noteGuardDenial(exec);
      throw Error(unavailable);
    };
    const access = approved(exec.agent, exec.name);
    if (!access) return rejectBeforeDispatch();
    const load = skillDispatches.get(exec);
    if (exec.name === 'skill' && skillLoads && !load) throw Error(unavailable);
    const previous = exec.signal;
    const assistant = assistants.get(access.agent.session);
    const committed = committedAssistant(exec, assistant);
    const confirmedFiles = confirmedFileDispatches.get(previous);
    const fileTransfer =
      confirmedFiles?.agent === access.agent && isConfirmedFileTool(exec.name)
        ? confirmedFiles.sources
        : undefined;
    if (
      ((isAccountAntCollabTool(exec.name) || isSubagentTool(exec.name)) &&
        hasProtectedContext(access.agent, previous) &&
        (!fileTransfer || hasCapabilityProtection(access.agent, previous))) ||
      (canTransferProtectedReply(exec.name) &&
        (protectedSourceDispatches.get(previous) === access.agent ||
          capabilities.some((capability) =>
            capability.blocksTransfer(access.agent, previous),
          ))) ||
      (requiresHumanAccountInput(exec.name) &&
        options.vocational?.definition(access.agent, exec.name) ===
          access.definition &&
        protectedSourceDispatches.get(previous) === access.agent &&
        !fileTransfer)
    ) {
      failures?.noteDenied(exec);
      throw Error(unavailable);
    }
    const subagent = access.subagent && subagentDispatches.get(previous);
    if (
      access.subagent &&
      (!subagent ||
        subagent.agent !== access.agent ||
        !subagent.tools.some(
          (schema) =>
            schema.name === exec.name &&
            matchesSchema(schema, access.definition),
        ))
    )
      return rejectBeforeDispatch();
    const assembled = access.ant ? assemblies.get(previous) : undefined;
    if (access.ant) {
      // The rc.2 loop hands this step's signal to its queued tool calls.
      // A later explicit opt-in must not authorize a prior model's tools.
      if (
        assembled?.agent !== access.agent ||
        assembled.definitions.get(exec.name) !== access.definition
      )
        return rejectBeforeDispatch();
      if (readToolLease) {
        const offered = offeredTeamTools.get(previous);
        if (
          offered?.agent !== access.agent ||
          offered.epoch !== assembled.epoch ||
          offered.definitions.get(exec.name) !== access.definition ||
          !assistant ||
          committed !== assistant ||
          !offered.tools.some(
            (schema) =>
              schema.name === exec.name &&
              matchesSchema(schema, access.definition),
          )
        )
          return rejectBeforeDispatch();
      }
    }
    const authority = options.subagents?.authority;
    const childEpoch = authority?.childEpoch(access.agent.id);
    const epoch = childEpoch ?? (subagent ? subagent.epoch : undefined);
    const retiring = new AbortController();
    const joined = new AbortController();
    let supervision: Promise<void> | undefined;
    let handoffToPostExecute = false;
    const signal = AbortSignal.any([
      previous,
      retiring.signal,
      options.lifetime,
    ]);
    const unwatch = ctx.on('tools/change', () => {
      if (approved(exec.agent, exec.name)?.definition !== access.definition)
        retiring.abort(Error(unavailable));
    });
    try {
      const shell = exec.name === 'bash';
      // A kept tool schema alone is insufficient. Bind writes to the source
      // proof on the committed assistant message that actually owns the call.
      const readCommittedDisclosure = () => {
        const reader = options.readRelayModelDisclosure;
        if (!reader && !fileTransfer) return;
        const event =
          committed &&
          access.agent.session
            .snapshotEvents()
            .findLast(
              (entry) =>
                entry.type === 'assistant/message' &&
                entry.data.message.id === committed.id,
            );
        if (!event) throw Error(unavailable);
        const proof = reader?.(access.agent.session, {
          assistantSeq: event.seq,
        });
        if (
          proof?.unconfirmed ||
          proof?.brandMedia ||
          (proof?.materialHistory?.length &&
            !confirmedFilesOnly(proof.materialHistory))
        )
          throw Error(unavailable);
        if (fileTransfer) {
          const bound = new Set(
            proof?.materialHistory?.map(brandMediaHistoryKey),
          );
          for (const source of fileTransfer)
            if (!bound.has(source)) throw Error(unavailable);
        }
        return proof;
      };
      if (fileTransfer && !access.ant) readCommittedDisclosure();
      const dispatchTeamTool = async (admitted: AbortSignal) => {
        exec.signal = admitted;
        if (exec.name !== DEntryDelegationToolName) return dispatch();
        const args = exec.arguments;
        const writing =
          args &&
          typeof args === 'object' &&
          'operation' in args &&
          args.operation === 'delegate';
        const disclosure = writing ? readCommittedDisclosure() : undefined;
        if (!readTeamHistory) {
          if (
            writing &&
            (fileTransfer ||
              disclosure?.materialHistory?.length ||
              disclosure?.returnFileProofIds?.length)
          )
            throw Error(unavailable);
          return dispatch();
        }
        const journal = await readTeamHistory(
          access.agent.id,
          access.agent.session,
          admitted,
        );
        const source = journal.message(assistant?.id);
        if (source === false) throw Error(unavailable);
        const fileProofs = disclosure?.returnFileProofIds;
        const derivedFileMentions = disclosure?.materialHistory?.flatMap(
          (pin) => (pin.kind === 'quote' && pin.derived ? [pin.encoded] : []),
        );
        if (!source && !fileProofs?.length && !derivedFileMentions?.length)
          return dispatch();
        return accountTeamToolHistory.run(
          {
            agent: access.agent,
            callId: exec.callId,
            source: {
              ...source,
              ...(fileProofs?.length && { returnFileProofIds: fileProofs }),
              ...(derivedFileMentions?.length && { derivedFileMentions }),
            },
          },
          dispatch,
        );
      };
      const vocational =
        options.vocational?.definition(access.agent, exec.name) ===
        access.definition;
      const returning = vocational && returnAllowsTool(access.agent, exec.name);
      if (vocational)
        for (const capability of capabilities)
          capability.assertVocationalAllowed(access.agent, previous);
      const observed =
        shell ||
        access.ant ||
        exec.name === 'web_search' ||
        exec.name === 'materials_project_query' ||
        exec.name === 'present' ||
        vocational ||
        epoch !== undefined;
      const read = observed
        ? AbortSignal.any([signal, AbortSignal.timeout(authorityLeaseMs)])
        : signal;
      const checkedAt = performance.now();
      const { binding, revoked } = await options.readCurrent(
        access.agent,
        read,
      );
      read.throwIfAborted();
      const active = AbortSignal.any([signal, revoked]);
      active.throwIfAborted();
      if (approved(exec.agent, exec.name)?.definition !== access.definition)
        throw Error(unavailable);
      const assertCapability = async (readSignal: AbortSignal) => {
        if (
          epoch &&
          ((childEpoch &&
            authority?.childEpoch(access.agent.id) !== childEpoch) ||
            (await authority?.readGrant(access.agent.id, readSignal, true)) !==
              epoch)
        )
          throw Error(unavailable);
        if (access.ant) {
          const live = await options.antCollab!.liveDefinitions(
            access.agent,
            readSignal,
          );
          if (
            live?.get(exec.name) !== access.definition ||
            (options.antCollab!.permitsTurnTools &&
              (!assembled ||
                !options.antCollab!.permitsTurnTools(
                  access.agent,
                  assembled.epoch,
                )))
          )
            return rejectBeforeDispatch();
        }
        if (vocational) {
          for (const capability of capabilities)
            capability.assertVocationalAllowed(access.agent, previous);
          await options.vocational!.refresh(
            access.agent,
            readSignal,
            returning ? 'projection' : undefined,
          );
        }
      };
      const assertCurrent = async (readSignal: AbortSignal) => {
        const fresh = await options.readCurrent(access.agent, readSignal);
        readSignal.throwIfAborted();
        fresh.revoked.throwIfAborted();
        if (!isDeepStrictEqual(fresh.binding, binding))
          throw Error(unavailable);
        await assertCapability(readSignal);
        readSignal.throwIfAborted();
        fresh.revoked.throwIfAborted();
        if (approved(exec.agent, exec.name)?.definition !== access.definition)
          throw Error(unavailable);
      };
      const dispatch = async () => {
        exec.signal.throwIfAborted();
        active.throwIfAborted();
        // DSH passes an absolute path to ShellExecutor after resolving the
        // model's relative override. Only the raw argument can distinguish them.
        const args = exec.arguments;
        if (
          shell &&
          options.shellInputError &&
          args &&
          typeof args === 'object'
        ) {
          // The native Bash body consumes only its declared parameters. Reject
          // executor-only overrides before that body can silently omit them.
          assertSupportedShellFields(
            [
              'env',
              'stdin',
              'onExpiry',
              'sandboxPolicy',
              'sandboxMode',
              'stdoutMaxBytes',
            ].filter((field) => Object.hasOwn(args, field)),
            options.shellInputError,
          );
          if ('workdir' in args)
            normalizeShellWorkdir(
              binding.cwd,
              args.workdir,
              options.shellInputError,
            );
          if ('timeoutMs' in args)
            assertShellTimeout(args.timeoutMs, options.shellInputError);
        }
        if (
          subagent &&
          (exec.name === 'send_message' || exec.name === 'interrupt_agent')
        ) {
          if (
            !args ||
            typeof args !== 'object' ||
            !('agent' in args) ||
            typeof args.agent !== 'string'
          )
            throw Error(unavailable);
          const sender = access.agent;
          const runtime = ctx.subagents;
          const root = runtime.rootOf(sender);
          const recipient = await runtime.resolveName(
            sender,
            args.agent,
            active,
          );
          const liveRecipient = ctx.agents.get(recipient);
          const direct =
            exec.name === 'interrupt_agent'
              ? liveRecipient &&
                isLiveDirectSubagent(ctx, liveRecipient, sender)
              : liveRecipient
                ? isLiveDirectSubagent(ctx, liveRecipient, sender) ||
                  isLiveDirectSubagent(ctx, sender, liveRecipient)
                : await inspectNativeSession(ctx, recipient, active).then(
                    ({ meta }) =>
                      meta.origin === 'subagent' &&
                      meta.parentSession === sender.id,
                  );
          if (
            !direct ||
            ctx.agents.get(sender.id) !== sender ||
            runtime.rootOf(sender) !== root
          )
            throw Error(unavailable);
          active.throwIfAborted();
        }
        const result = await (load ? load(next) : next());
        // A delivery-time denial can hide the result from the model but
        // cannot turn an uncertain side effect into a safe retry.
        failures?.noteOutcome(exec, result);
        return result;
      };
      if (vocational || epoch || access.ant) {
        // This capability check and dispatch share the read above. Supervision
        // and delivery still resolve a fresh binding.
        await assertCapability(AbortSignal.any([read, revoked]));
        read.throwIfAborted();
        active.throwIfAborted();
        if (approved(exec.agent, exec.name)?.definition !== access.definition)
          throw Error(unavailable);
      }
      if (observed) {
        if (performance.now() >= checkedAt + authorityLeaseMs)
          throw Error(unavailable);
        const watching = AbortSignal.any([active, joined.signal]);
        supervision = superviseToolAuthority(
          () => assertCurrent(watching),
          checkedAt,
          watching,
          retiring,
        );
      }
      exec.signal = active;
      let result: ToolExecutionResult;
      try {
        // RC.4 compiles empty parameter maps as open objects. The account
        // catalog has no options, and its result must only follow that call.
        if (
          subagent &&
          exec.name === 'list_agents' &&
          (typeof exec.arguments !== 'object' ||
            exec.arguments === null ||
            Array.isArray(exec.arguments) ||
            Object.keys(exec.arguments).length !== 0)
        ) {
          const message = 'list_agents accepts only an empty object';
          throw options.catalogInputError
            ? new options.catalogInputError([message])
            : Error(message);
        }
        if (isScheduleMutation(exec.name)) {
          if (!keepsAccountScheduleTarget(exec.name, exec.arguments))
            throw Error(
              exec.name === 'schedule_create'
                ? '请将 target 设置为 this_session。员工定时任务只能在当前会话运行。'
                : '请移除 target。员工定时任务不能改到其他会话。',
            );
          if (!scheduleDefinition) await assertCurrent(active);
          result = await dispatch();
          // Native persistence already owns a committed create. Keep the
          // canonical result when the next model leg loses its grant.
          if (
            exec.name === 'schedule_create' &&
            !result.isError &&
            committedScheduleId(result.value, exec.name, undefined)
          )
            return result;
        } else {
          const policy = guardedTool(exec);
          result = policy
            ? await policy.execute(
                access.agent,
                previous,
                active,
                dispatch,
                () => failures?.noteDenied(exec, { signal: previous }),
              )
            : access.ant
              ? await options.antCollab!.executeTool(
                  access.agent,
                  exec.name,
                  active,
                  dispatchTeamTool,
                )
              : subagent
                ? await options.subagents!.authority.execute(
                    access.agent,
                    subagent.epoch,
                    exec.name,
                    dispatch,
                  )
                : shell
                  ? await options.current.run(
                      { binding, signal: active },
                      dispatch,
                    )
                  : await dispatch();
        }
        if (subagent && exec.name === 'list_agents' && !result.isError) {
          const projectLabels = async (
            nativeRows: ToolExecutionSuccess['value'][],
          ) => {
            const teamRows = readTeamHistory
              ? await projectSubagentLabels(
                  ctx,
                  readTeamHistory,
                  access.agent,
                  assistant,
                  nativeRows,
                  subagent.epoch,
                  active,
                )
              : nativeRows;
            return (
              (await options.skillLoads?.projectAgentLabels(
                exec,
                access.agent,
                committed?.id,
                teamRows,
                active,
              )) ?? teamRows
            );
          };
          result = {
            ...result,
            value: Array.isArray(result.value)
              ? await projectLabels(result.value)
              : await options.subagents!.authority.projectCatalog(
                  access.agent,
                  result.value,
                  active,
                  projectLabels,
                ),
          };
        }
        if (
          options.skillLoads &&
          !result.isError &&
          (exec.name === 'schedule_list' || exec.name === 'schedule_edit')
        )
          result = {
            ...result,
            value: options.skillLoads.projectScheduleCatalog(
              exec,
              access.agent,
              committed?.id,
              result.value,
            ),
          };
      } finally {
        // present keeps supervision live through post-dispatch assertCurrent into
        // tools/post-execute; errors and aborts clean up in the outer finally.
        if (exec.name !== 'present') {
          joined.abort();
          await supervision;
        }
      }
      // A delegation receipt describes a write already authorized and
      // committed by A4. A later revoke cannot turn that receipt into a denial.
      const args = exec.arguments;
      if (
        access.ant &&
        exec.name === DEntryDelegationToolName &&
        args &&
        typeof args === 'object' &&
        'operation' in args &&
        args.operation === 'delegate'
      )
        return result;
      active.throwIfAborted();
      await assertCurrent(
        observed
          ? AbortSignal.any([active, AbortSignal.timeout(authorityLeaseMs)])
          : active,
      );
      active.throwIfAborted();
      if (
        exec.name === 'present' &&
        !result.isError &&
        !active.aborted &&
        !presentDelivery.disposed
      ) {
        // Keep the guard's retiring signal and authority supervision alive
        // across tools/execute -> tools/post-execute so observeNativeDeliveries
        // can hand off captured bytes and await Worker reconciliation while
        // mid-delivery revocation still aborts the pending offer immediately.
        handoffToPostExecute = true;
        const onActiveAbort = () => {
          void presentDelivery.finish(exec.token);
        };
        active.addEventListener('abort', onActiveAbort, { once: true });
        presentDelivery.track(exec.token, {
          agent: access.agent,
          joined,
          supervision,
          retiring,
          unwatch,
          detachAbort: () => active.removeEventListener('abort', onActiveAbort),
        });
        if (active.aborted) {
          void presentDelivery.finish(exec.token);
        }
      }
      return result;
    } finally {
      exec.signal = previous;
      if (!handoffToPostExecute) {
        joined.abort();
        await supervision;
        retiring.abort();
        unwatch();
      }
    }
  });

  return async function prepareTeamModelRequest(
    request: GenerateOptions,
    isTeamCompaction?: (
      sessionId: string,
      signal: AbortSignal,
    ) => Promise<boolean>,
    nativeSubagent?: SubagentModelOrigin,
    input?: {
      personalMemoryInput?: string;
      automationInputId?: string;
      compactionInput?: NativeCompactionInput;
      signal: AbortSignal;
    },
  ) {
    const join = options.joinContextSections;
    const agent = request.sessionId
      ? ctx.get('agents')?.get(request.sessionId)
      : undefined;
    const visibility = toolVisibility(agent, request.sessionId);
    const { turn, automated, aiRoot } = visibility;
    const protectGoalHistory =
      turn === 'goal' || Boolean(agent && goalRound(agent));
    const special = automated || aiRoot;
    // A4 validates the current human's own conversation for mixed compaction.
    // Replay without that authority checks the original sources.
    const humanCompaction =
      request.purpose === 'compaction' &&
      (turn === 'human' || turn === 'mixed');
    const strip =
      special ||
      (options.readToolTurn &&
        !humanCompaction &&
        (turn !== 'human' || request.purpose === 'session-title'));
    const original = request;
    const messagesWithoutReferences = request.messages.filter(
      (message) =>
        message.role !== 'user' || !isRetainedSessionReference(message.source),
    );
    if (messagesWithoutReferences.length !== request.messages.length)
      request = { ...request, messages: messagesWithoutReferences };
    if (!request.purpose) {
      if (
        agent &&
        request.tools?.length &&
        (!request.signal || !assemblyTools.has(request.signal))
      )
        throw Error(unavailable);
      const tools = approvedStepSchemas(request);
      request = { ...request, tools };
    }
    const signal = request.signal ?? options.lifetime;
    const session = agent?.session;
    const liveEvents = session?.snapshotEvents?.();
    const events =
      liveEvents ??
      (request.sessionId &&
      request.messages.some(
        ({ role, source }) =>
          role === 'assistant' ||
          role === 'tool' ||
          source?.kind === 'compact-checkpoint' ||
          source?.kind === 'agent-message',
      )
        ? (await inspectNativeSession(ctx, request.sessionId, signal))?.events
        : undefined);
    const needsReferenceProjection = events?.some(
      (event) =>
        event.type === 'user/message' &&
        isRetainedSessionReference(event.data.source),
    );
    if (request.signal) {
      protectedSourceDispatches.delete(request.signal);
      confirmedFileDispatches.delete(request.signal);
    }
    const projectHistory =
      input && join
        ? async (outgoing: GenerateOptions) => {
            for (const capability of capabilities) {
              const projected = await capability.projectHistory({
                original,
                request: outgoing,
                agent,
                events,
                human: visibility.human || humanCompaction,
                join,
                ...input,
              });
              if (projected) return projected;
            }
            return projectOfflineAccountHistory({
              original,
              request: outgoing,
              events,
              acceptsMemory: Boolean(
                !outgoing.purpose &&
                agent &&
                agent.id === outgoing.sessionId &&
                agent.session.header.parentSession === undefined &&
                !input.automationInputId &&
                !special &&
                turn !== 'mixed' &&
                hasPersonalMemoryInput(
                  original.messages,
                  agent,
                  input.personalMemoryInput,
                ),
              ),
              acceptsContinuationMaterial:
                turn === 'continuation' && !special && !outgoing.purpose,
              reader:
                visibility.human || turn === 'continuation'
                  ? options.readMaterialHistory
                  : undefined,
              join,
              signal: input.signal,
            });
          }
        : undefined;
    const readTeamReturn = options.teamReturnHistory;
    const teamReturn =
      !special && !request.purpose && agent
        ? readTeamReturn?.(agent)
        : undefined;
    const vocationalReturn =
      !request.purpose && agent && activeVocationalReturn(agent);
    const offeredReturnTools = new Set(
      vocationalReturn
        ? request.tools?.flatMap((schema) => {
            const definition = options.vocational?.definition(
              agent,
              schema.name,
            );
            return definition &&
              returnAllowsTool(agent, schema.name) &&
              matchesSchema(schema, definition)
              ? [schema.name]
              : [];
          })
        : [],
    );
    const allowsVocational = (name: string) => offeredReturnTools.has(name);
    const returnReplies =
      vocationalReturn && events
        ? readVocationalReturnReplies(events, vocationalReturn.notice.id)
        : new Set<string>();
    let toolFeedback: readonly string[] | undefined;
    if (events)
      request = redactAccountToolDenials(
        request,
        events,
        'Error: ' + unavailable,
        {
          replies: returnReplies,
          accept(text) {
            toolFeedback = text;
          },
        },
        liveEvents ? session : undefined,
      );
    const filterDerivedHistory = Boolean(
      special ||
      turn === 'mixed' ||
      turn === 'continuation' ||
      vocationalReturn,
    );
    const protectedHistory =
      strip &&
      filterDerivedHistory &&
      request.sessionId &&
      request.purpose !== 'session-title' &&
      events;
    if (strip) {
      request = withoutHumanAccountTools(
        request,
        filterDerivedHistory || request.purpose === 'session-title',
        protectedHistory
          ? readAccountToolDisclosure(
              protectedHistory,
              (name, _args, assistantId) =>
                requiresHumanAccountInput(name) &&
                (!allowsVocational(name) || !returnReplies.has(assistantId)),
              protectGoalHistory ? 'goal' : 'human-tools',
              undefined,
              vocationalReturn ? 'Error: ' + unavailable : undefined,
              liveEvents ? session : undefined,
              {
                continuation: turn === 'continuation',
              },
            )
          : undefined,
        allowsVocational,
        returnReplies,
        turn === 'continuation',
      );
    }
    function completeRequest(
      outgoing: GenerateOptions,
      grants: readonly (string | undefined)[],
    ) {
      if (!agent || outgoing.purpose) return outgoing;
      if (
        ctx.get('agents')?.get(agent.id) !== agent ||
        !isDeepStrictEqual(visibility, toolVisibility(agent)) ||
        teamReturn?.notice.id !==
          ((!special && readTeamReturn?.(agent)) || undefined)?.notice.id
      )
        throw Error(unavailable);
      if (toolFeedback)
        outgoing = {
          ...outgoing,
          messages: [
            ...outgoing.messages,
            {
              role: 'user',
              content: toolFeedback.map((text) => ({
                type: 'text' as const,
                text,
              })),
            },
          ],
        };
      return (
        failures?.projectRequest(
          agent,
          outgoing,
          [turn, teamReturn?.notice.id, ...offeredReturnTools, ...grants],
          Boolean(vocationalReturn),
        ) ?? outgoing
      );
    }
    if (!join || (!options.antCollab && !options.subagents)) {
      if (needsReferenceProjection) throw Error(unavailable);
      return request === original && !agent
        ? undefined
        : { request, completeRequest, projectHistory };
    }
    if (request.signal && !request.purpose)
      subagentDispatches.delete(request.signal);
    const dispatch =
      !special && !request.purpose && request.signal
        ? dispatches.get(request.signal)
        : undefined;
    if (dispatch && dispatch.agent.id !== request.sessionId)
      throw Error(unavailable);
    let currentTeam: TeamProjection | undefined = dispatch?.lease
      ? leasedTeam(dispatch.agent)
      : undefined;
    let active: TeamDispatch | undefined = dispatch;
    if (
      dispatch?.lease &&
      (currentTeam?.epoch !== dispatch.epoch ||
        currentTeam.definitions !== dispatch.definitions ||
        (options.waitForToolLease === undefined &&
          currentTeam.lease !== dispatch.lease))
    ) {
      if (
        options.waitForToolLease &&
        !observeTeamLease(dispatch.agent).confirmed
      ) {
        try {
          await options.waitForToolLease(dispatch.agent, signal);
          currentTeam = leasedTeam(dispatch.agent);
        } catch (error) {
          if (!(error instanceof AccountToolLeaseUnconfirmedError)) throw error;
          const liveTeam = await coalescedLiveTeam(dispatch.agent, signal);
          if (liveTeam.status === 'granted') currentTeam = liveTeam.grant;
          else if (liveTeam.status === 'unconfirmed') throw error;
          else currentTeam = undefined;
        }
        active =
          currentTeam?.epoch === dispatch.epoch &&
          currentTeam.definitions === dispatch.definitions
            ? {
                ...dispatch,
                lease: currentTeam.lease,
                revoked: currentTeam.signal,
              }
            : undefined;
      } else {
        active = undefined;
      }
    } else if (dispatch?.lease && currentTeam) {
      active = {
        ...dispatch,
        lease: currentTeam.lease,
        revoked: currentTeam.signal,
      };
    } else if (dispatch && !dispatch.lease) {
      const teamState = observeTeamLease(dispatch.agent);
      if (teamState.confirmed) {
        const liveTeam = leasedTeam(dispatch.agent);
        active =
          liveTeam?.epoch === dispatch.epoch &&
          liveTeam.definitions === dispatch.definitions
            ? {
                ...dispatch,
                lease: liveTeam.lease,
                revoked: liveTeam.signal,
              }
            : undefined;
      }
    }
    if (
      active &&
      options.antCollab?.permitsTurnTools?.(active.agent, active.epoch) ===
        false
    )
      active = undefined;
    if (active?.lease && nativeSubagent && !nativeSubagent.tools) {
      const fresh = await options.antCollab!.liveGrant(
        active.agent,
        request.signal ?? options.lifetime,
      );
      active =
        fresh?.epoch === active.epoch &&
        fresh.definitions === active.definitions
          ? { ...active, lease: undefined }
          : undefined;
    }
    let history =
      readTeamHistory && request.sessionId
        ? await readTeamHistory(request.sessionId, session, signal)
        : undefined;
    if (needsReferenceProjection && !history) throw Error(unavailable);
    const compactionAgent =
      !special && request.purpose === 'compaction' ? agent : undefined;
    const parentId = agent?.session.header.parentSession;
    const parent =
      !special && history?.hasHistory && parentId && nativeSubagent?.epoch
        ? ctx.agents.get(parentId)
        : undefined;
    // An ordinary native fork can replay the root's history, under the
    // exact root Team grant in addition to its own child grant.
    const ordinaryCompaction =
      compactionAgent && usesToolLease(compactionAgent)
        ? compactionAgent
        : undefined;
    const historyOwner =
      agent &&
      parent &&
      usesToolLease(parent) &&
      isLiveDirectSubagent(ctx, agent, parent)
        ? parent
        : (ordinaryCompaction ??
          (!special &&
          request.purpose !== 'session-title' &&
          agent &&
          usesToolLease(agent) &&
          options.waitForToolLease
            ? agent
            : undefined));
    const subagentAssembly =
      !special && request.signal
        ? subagentAssemblies.get(request.signal)
        : undefined;
    let fallbackHistoryTeam: TeamProjection | undefined;
    let fallbackHistorySubagentEpoch: string | undefined;
    let fallbackHistorySubagentChecked = false;
    if (
      historyOwner &&
      history?.hasHistory &&
      request.sessionId &&
      readTeamHistory
    ) {
      const historyProtected = requestHasProtectedHistory(
        history,
        request.messages,
      );
      const subagentAlreadyFellBack =
        subagentAssembly !== undefined &&
        subagentAssembly.lease === undefined &&
        subagentAssembly.agent === historyOwner;
      const needsOriginWait = Boolean(history.waitingForOrigins);
      const needsTeamWait =
        historyProtected.team &&
        !(active && historyOwner === agent) &&
        !observeTeamLease(historyOwner).confirmed;
      const needsSubagentWait =
        historyProtected.subagent &&
        Boolean(options.subagents?.authority) &&
        request.purpose !== 'session-title' &&
        !readToolLease?.(historyOwner, 'subagent');
      const needsLeaseWait =
        !options.waitForToolLease ||
        needsOriginWait ||
        needsTeamWait ||
        (needsSubagentWait && !subagentAlreadyFellBack);
      if (needsLeaseWait) {
        try {
          await options.waitForToolLease?.(historyOwner, signal);
        } catch (error) {
          if (!(error instanceof AccountToolLeaseUnconfirmedError)) throw error;
          if (historyProtected.waitingForOrigins && historyProtected.unproven)
            throw error;
          if (
            historyProtected.team &&
            options.antCollab &&
            !observeTeamLease(historyOwner).confirmed
          ) {
            const liveTeam = await coalescedLiveTeam(
              historyOwner,
              signal,
              historyProtected.teamEpochs,
            );
            if (liveTeam.status === 'granted')
              fallbackHistoryTeam = liveTeam.grant;
            else if (liveTeam.status === 'unconfirmed') throw error;
          }
          if (
            historyProtected.subagent &&
            options.subagents?.authority &&
            request.purpose !== 'session-title' &&
            !readToolLease?.(historyOwner, 'subagent')
          ) {
            const liveSubagent = await coalescedLiveSubagent(
              historyOwner,
              signal,
            );
            fallbackHistorySubagentChecked = true;
            if (liveSubagent.status === 'granted')
              fallbackHistorySubagentEpoch = liveSubagent.epoch;
            else if (liveSubagent.status === 'unconfirmed') throw error;
          }
        }
        history = await readTeamHistory(request.sessionId, session, signal);
      } else if (needsSubagentWait && subagentAlreadyFellBack) {
        const liveSubagent = await coalescedLiveSubagent(historyOwner, signal);
        fallbackHistorySubagentChecked = true;
        if (liveSubagent.status === 'granted')
          fallbackHistorySubagentEpoch = liveSubagent.epoch;
        else if (liveSubagent.status === 'unconfirmed')
          throw new AccountToolLeaseUnconfirmedError();
      }
    }
    const grant =
      compactionAgent && options.antCollab?.mountGrant(compactionAgent);
    const authorizedHistory =
      historyOwner &&
      history?.hasHistory &&
      (observeTeamLease(historyOwner).confirmed
        ? leasedTeam(historyOwner)
        : (leasedTeam(historyOwner) ?? fallbackHistoryTeam));
    const historyProof = historyOwner &&
      authorizedHistory && {
        ...authorizedHistory,
        agent: historyOwner,
        revoked: authorizedHistory.signal,
      };
    const dispatchProof =
      active ||
      (compactionAgent &&
        grant &&
        (await isTeamCompaction?.(compactionAgent.id, signal)) && {
          agent: compactionAgent,
          epoch: grant.epoch,
          definitions: grant.definitions,
          revoked: grant.signal,
          lease: undefined,
        });
    if (dispatchProof && dispatchProof.agent.id !== request.sessionId)
      throw Error(unavailable);
    const subagents = options.subagents?.authority;
    const requiredSubagentEpoch = special ? undefined : nativeSubagent?.epoch;
    let subagentEpoch =
      requiredSubagentEpoch ??
      (nativeSubagent?.tools ? subagentAssembly?.epoch : undefined);
    const optionalSubagentLease = requiredSubagentEpoch
      ? undefined
      : subagentAssembly?.lease;
    const optionalEpoch =
      optionalSubagentLease ||
      (options.waitForToolLease !== undefined &&
        !requiredSubagentEpoch &&
        subagentAssembly &&
        usesToolLease(subagentAssembly.agent))
        ? subagentEpoch
        : undefined;
    function optionalSubagentCurrent(epoch: string) {
      subagentAssembly?.revocation?.throwIfAborted();
      const agent = subagentAssembly?.agent;
      const current =
        agent && agent.id === request.sessionId
          ? readToolLease?.(agent, 'subagent')
          : undefined;
      if (
        current &&
        !current.signal.aborted &&
        (current.blocked || current.epoch !== epoch)
      )
        throw Error(accountSubagentGrantRevoked);
      if (options?.waitForToolLease !== undefined)
        return Boolean(
          current &&
          !current.signal.aborted &&
          !current.blocked &&
          current.epoch === epoch,
        );
      return (
        current?.signal === optionalSubagentLease &&
        !optionalSubagentLease?.aborted
      );
    }
    const assertSubagent = async (epoch: string, signal: AbortSignal) => {
      if (
        !request.sessionId ||
        !subagents ||
        (await subagents.readGrant(request.sessionId, signal)) !== epoch
      )
        throw Error(accountSubagentGrantRevoked);
    };
    let optionalSubagentLiveConfirmed = false;
    if (optionalEpoch) {
      if (!optionalSubagentCurrent(optionalEpoch)) {
        if (
          options.waitForToolLease &&
          subagentAssembly &&
          !subagentAssembly.revocation?.aborted &&
          !readToolLease?.(subagentAssembly.agent, 'subagent')
        ) {
          if (
            fallbackHistorySubagentChecked &&
            subagentAssembly.agent === historyOwner
          ) {
            if (fallbackHistorySubagentEpoch === optionalEpoch) {
              optionalSubagentLiveConfirmed = true;
            } else {
              throw Error(accountSubagentGrantRevoked);
            }
          } else if (optionalSubagentLease === undefined) {
            const liveSubagent = await coalescedLiveSubagent(
              subagentAssembly.agent,
              signal,
            );
            if (
              liveSubagent.status === 'granted' &&
              liveSubagent.epoch === optionalEpoch
            ) {
              optionalSubagentLiveConfirmed = true;
            } else if (liveSubagent.status === 'unconfirmed') {
              throw new AccountToolLeaseUnconfirmedError();
            } else {
              throw Error(accountSubagentGrantRevoked);
            }
          } else {
            try {
              await options.waitForToolLease(subagentAssembly.agent, signal);
            } catch (error) {
              if (!(error instanceof AccountToolLeaseUnconfirmedError))
                throw error;
              const liveSubagent = await coalescedLiveSubagent(
                subagentAssembly.agent,
                signal,
              );
              if (
                liveSubagent.status === 'granted' &&
                liveSubagent.epoch === optionalEpoch
              ) {
                optionalSubagentLiveConfirmed = true;
              } else if (liveSubagent.status === 'unconfirmed') {
                throw error;
              } else {
                throw Error(accountSubagentGrantRevoked);
              }
            }
          }
          if (!optionalSubagentLiveConfirmed) {
            const refreshed = readToolLease?.(
              subagentAssembly.agent,
              'subagent',
            );
            if (
              refreshed &&
              !refreshed.signal.aborted &&
              !refreshed.blocked &&
              refreshed.epoch === optionalEpoch
            ) {
              // Renewed via live lease; leave optionalSubagentLiveConfirmed
              // false so finalize() and assertCurrent() keep checking the lease.
            } else if (refreshed && !refreshed.signal.aborted) {
              throw Error(accountSubagentGrantRevoked);
            } else {
              subagentEpoch = undefined;
            }
          }
        } else {
          subagentEpoch = undefined;
        }
      }
    } else if (subagentEpoch) {
      const signal = request.signal ?? options.lifetime;
      try {
        await assertSubagent(subagentEpoch, signal);
      } catch (error) {
        signal.throwIfAborted();
        options.lifetime.throwIfAborted();
        const agent = subagentAssembly?.agent;
        if (
          requiredSubagentEpoch ||
          !agent ||
          agent.id !== request.sessionId ||
          options.delegationDepthOf(agent) !== 0 ||
          !(error instanceof DOMException && error.name === 'TimeoutError') ||
          (options.waitForToolLease !== undefined &&
            requestHasProtectedHistory(history, request.messages).subagent)
        )
          throw error;
        // A root reply can continue with the optional subagent tools omitted.
        // Their schemas, policy and epoch are projected out before the reference.
        subagentEpoch = undefined;
        ctx.logger.warn('Account subagent grant read failed', {
          stage: 'model-preparation',
          reason: 'TIMEOUT',
        });
      }
    }
    const subagentSchemas =
      nativeSubagent?.tools &&
      !request.purpose &&
      subagentAssembly &&
      subagentAssembly.agent.id === request.sessionId &&
      subagentEpoch === subagentAssembly.epoch
        ? accountEmployeeDispatchTools(request).filter((schema) => {
            const definition = ordinarySubagentDefinition(
              subagentAssembly.agent,
              schema.name,
            );
            return (
              definition &&
              ctx.tools.get(schema.name, subagentAssembly.agent) ===
                definition &&
              matchesSchema(schema, definition)
            );
          })
        : [];
    const historySubagentLease =
      !special &&
      history?.hasHistory &&
      agent &&
      usesToolLease(agent) &&
      request.purpose !== 'session-title'
        ? readToolLease?.(agent, 'subagent')
        : undefined;
    const ownerSubagentLease =
      historyOwner && historyOwner !== agent
        ? readToolLease?.(historyOwner, 'subagent')
        : historySubagentLease;
    const historyLeaseEpoch =
      ownerSubagentLease && !ownerSubagentLease.signal.aborted
        ? !ownerSubagentLease.blocked
          ? (ownerSubagentLease.epoch ?? undefined)
          : undefined
        : fallbackHistorySubagentEpoch;
    const currentTeamReturn =
      !special && request.purpose !== 'session-title' && agent
        ? (teamReturn ?? readTeamReturn?.(agent))
        : undefined;
    let restoreNotice:
      | { notice: ActiveAccountTeamReturn['notice']; checkpoint: string }
      | undefined;
    if (
      currentTeamReturn &&
      session &&
      !request.purpose &&
      !request.messages.some(({ id }) => id === currentTeamReturn.notice.id)
    ) {
      const checkpoint = accountHistoryCheckpoint(
        session,
        currentTeamReturn.notice.id,
      );
      if (!checkpoint || !request.messages.some(({ id }) => id === checkpoint))
        throw Error(unavailable);
      restoreNotice = { notice: currentTeamReturn.notice, checkpoint };
    }
    const team = dispatchProof || historyProof;
    const liveTeamLease = team
      ? readToolLease?.(team.agent, 'team')
      : undefined;
    if (team && liveTeamLease && !liveTeamLease.signal.aborted) {
      if (liveTeamLease.epoch === null) lastKnownTeamHistory.delete(team.agent);
      else
        lastKnownTeamHistory.set(team.agent, {
          epoch: liveTeamLease.epoch,
          history: liveTeamLease.teamHistory,
        });
    }
    const retainedTeamHistory =
      team && !(liveTeamLease && !liveTeamLease.signal.aborted)
        ? readToolLease?.(team.agent, 'team-last-history')
        : undefined;
    const excludedTeamHistory = team
      ? liveTeamLease && !liveTeamLease.signal.aborted
        ? liveTeamLease.teamHistory
        : retainedTeamHistory?.retainedHistory &&
            retainedTeamHistory.epoch === team.epoch
          ? retainedTeamHistory.teamHistory
          : lastKnownTeamHistory.get(team.agent)?.epoch === team.epoch
            ? lastKnownTeamHistory.get(team.agent)?.history
            : undefined
      : undefined;
    const historyProjection = history && {
      journal: history,
      current: {
        teamEpoch: (team || undefined)?.epoch,
        subagentEpoch: subagentEpoch ?? historyLeaseEpoch,
      },
      activeReturn: currentTeamReturn?.claims,
      restoreNotice,
      excludedTeamHistory,
      allowsReturnHistory(revision: number | undefined) {
        return !!(
          team &&
          options.antCollab?.allowsReturnHistory(
            team.agent,
            team.epoch,
            revision,
          )
        );
      },
    };
    let omitTeamHistory = false;
    const project = () =>
      projectTeamModelRequest(
        request,
        active ? active.tools : [],
        join,
        subagentSchemas,
        historyProjection && { ...historyProjection, omitTeamHistory },
      );
    let projected = project();
    if (
      (projected.used.teamSubjects || projected.used.teamReturns) &&
      Buffer.byteLength(JSON.stringify(projected.used)) >
        accountTeamHistoryReferenceLimit - 1024
    ) {
      omitTeamHistory = true;
      projected = project();
    }
    const initialChildMessage = history?.pendingInitialChildMessage;
    if (history && initialChildMessage && request.purpose !== 'session-title') {
      const presented = (id: string) =>
        projected.request.messages.some((message) => message.id === id);
      const checkpoint =
        session && accountHistoryCheckpoint(session, initialChildMessage);
      const coversInitial =
        checkpoint &&
        presented(checkpoint) &&
        accountHistoryCovers(
          history.message(checkpoint),
          history.message(initialChildMessage),
        );
      const compactingInitial = request.messages.some(
        ({ id }) =>
          id === initialChildMessage || (checkpoint && id === checkpoint),
      );
      if (
        (!request.purpose || compactingInitial) &&
        !presented(initialChildMessage) &&
        !coversInitial
      )
        throw Error(unavailable);
    }
    return {
      request: projected.request,
      completeRequest,
      projectHistory,
      finalize(final: GenerateOptions) {
        const disclosure = accountHistoryDisclosure(final);
        const confirmedFiles =
          agent &&
          request.signal &&
          !hasCapabilityProtection(agent, request.signal) &&
          disclosure.confirmedFiles;
        let appendPersonalMemory:
          | ((
              digest: string | undefined,
              currentMaterial?: readonly ModelSourceHistoryProof[],
            ) => void)
          | undefined;
        if (
          agent &&
          request.signal &&
          (hasProtectedContext(agent, request.signal) || disclosure.hasSources)
        ) {
          const keep = ({ name }: ToolSchema) =>
            (confirmedFiles && isConfirmedFileTool(name)) ||
            (!isAccountAntCollabTool(name) && !isSubagentTool(name));
          final = {
            ...final,
            ...(final.tools && { tools: final.tools.filter(keep) }),
            ...(final.toolHistory && {
              toolHistory: {
                ...final.toolHistory,
                tools: final.toolHistory.tools.filter(keep),
              },
            }),
          };
        }
        // Authorize the messages and record the schemas that actually leave.
        const finalTeam = active?.tools.filter((schema) =>
          final.tools?.includes(schema),
        );
        const disclosed = projected.disclosedHistory(final.messages);
        const currentSubagentLease = agent
          ? readToolLease?.(agent, 'subagent')
          : undefined;
        if (
          optionalEpoch !== undefined &&
          optionalSubagentLiveConfirmed &&
          subagentEpoch === optionalEpoch &&
          currentSubagentLease &&
          !currentSubagentLease.signal.aborted &&
          (currentSubagentLease.blocked ||
            currentSubagentLease.epoch !== optionalEpoch)
        )
          throw Error(accountSubagentGrantRevoked);
        const lostOptional =
          optionalEpoch !== undefined &&
          !optionalSubagentLiveConfirmed &&
          subagentEpoch === optionalEpoch &&
          (subagentSchemas.some(
            (schema) =>
              final.tools?.includes(schema) ||
              final.toolHistory?.tools.includes(schema),
          ) ||
            disclosed.subagentEpoch === optionalEpoch) &&
          !optionalSubagentCurrent(optionalEpoch) &&
          !(
            options.waitForToolLease !== undefined &&
            currentSubagentLease === undefined
          );
        const historyLiveSubagentLease = historyOwner
          ? readToolLease?.(historyOwner, 'subagent')
          : currentSubagentLease;
        if (
          !requiredSubagentEpoch &&
          historyLeaseEpoch !== undefined &&
          historySubagentLease === undefined &&
          disclosed.subagentEpoch === historyLeaseEpoch &&
          historyLiveSubagentLease &&
          !historyLiveSubagentLease.signal.aborted &&
          (historyLiveSubagentLease.blocked ||
            historyLiveSubagentLease.epoch !== historyLeaseEpoch)
        )
          throw Error(accountSubagentGrantRevoked);
        const needsHistoricalSubagentLease =
          !requiredSubagentEpoch &&
          historyLeaseEpoch !== undefined &&
          historySubagentLease !== undefined &&
          disclosed.subagentEpoch === historyLeaseEpoch;
        if (needsHistoricalSubagentLease) {
          historySubagentLease?.revocation?.throwIfAborted();
          if (
            historyLiveSubagentLease &&
            !historyLiveSubagentLease.signal.aborted &&
            (historyLiveSubagentLease.blocked ||
              historyLiveSubagentLease.epoch !== historyLeaseEpoch)
          )
            throw Error(accountSubagentGrantRevoked);
        }
        const lostHistory =
          needsHistoricalSubagentLease &&
          (options.waitForToolLease !== undefined
            ? Boolean(
                currentSubagentLease &&
                (currentSubagentLease.signal.aborted ||
                  currentSubagentLease.blocked ||
                  currentSubagentLease.epoch !== historyLeaseEpoch),
              )
            : historySubagentLease?.signal.aborted ||
              !agent ||
              currentSubagentLease?.signal !== historySubagentLease?.signal);
        let candidate = projected;
        let outgoing = final;
        if (lostOptional || lostHistory) {
          candidate = projectTeamModelRequest(
            final,
            finalTeam ?? [],
            join,
            [],
            historyProjection && {
              ...historyProjection,
              current: {
                ...historyProjection.current,
                subagentEpoch: undefined,
              },
              restoreNotice: undefined,
              omitTeamHistory,
            },
          );
          const keep = (schema: ToolSchema) =>
            !subagentSchemas.includes(schema);
          outgoing = {
            ...final,
            messages: candidate.request.messages,
            ...(final.tools && { tools: final.tools.filter(keep) }),
            ...(final.toolHistory && {
              toolHistory: {
                ...final.toolHistory,
                tools: final.toolHistory.tools.filter(keep),
              },
            }),
          };
        }
        const finalSubagent = subagentSchemas.filter((schema) =>
          outgoing.tools?.includes(schema),
        );
        const outbound = projectModelToolPolicy(
          outgoing,
          finalTeam?.some(({ name }) => name !== DEntryDelegationToolName) ??
            false,
          finalSubagent.some(({ name }) => name === 'subagent'),
        );
        const used =
          outbound.messages === final.messages
            ? disclosed
            : candidate.disclosedHistory(outbound.messages);
        const inToolHistory = (schema: ToolSchema) =>
          outgoing.toolHistory?.tools.includes(schema);
        const needsTeam =
          used.teamEpoch ||
          compactionAgent ||
          finalTeam?.length ||
          active?.tools.some(inToolHistory);
        const proof =
          (needsTeam && dispatchProof) ||
          (used.teamEpoch ? historyProof : undefined);
        const admittedSubagentEpoch =
          requiredSubagentEpoch ??
          (finalSubagent.length || subagentSchemas.some(inToolHistory)
            ? subagentEpoch
            : undefined) ??
          used.subagentEpoch;
        const subagentRevocation =
          admittedSubagentEpoch &&
          (admittedSubagentEpoch === optionalEpoch
            ? subagentAssembly?.revocation
            : admittedSubagentEpoch === historyLeaseEpoch
              ? historySubagentLease?.revocation
              : undefined);
        const teamRevocation = (proof || undefined)?.revoked;
        const revoked =
          teamRevocation && subagentRevocation
            ? AbortSignal.any([teamRevocation, subagentRevocation])
            : teamRevocation || subagentRevocation;
        const admittedHistory = combineAccountHistory(
          used,
          request.purpose ? undefined : currentTeamReturn?.claims,
        );
        if (admittedHistory === false) throw Error(unavailable);
        return {
          request: outbound,
          ...(readToolLease &&
            !request.purpose && { validateToolCallIds: true as const }),
          ...(admittedSubagentEpoch && {
            subagentGrantEpoch: admittedSubagentEpoch,
          }),
          ...(proof &&
            used.teamSubjects?.length && {
              teamHistorySubjects: used.teamSubjects,
            }),
          ...(proof &&
            used.teamReturns?.length && {
              teamHistoryReturns: used.teamReturns,
            }),
          ...(proof && { grantEpoch: proof.epoch }),
          ...(options.preparedTeamIntent &&
            finalTeam?.some(
              ({ name }) => name === DEntryDelegationToolName,
            ) && { delegationOffered: true as const }),
          ...(revoked && { revoked }),
          ...((proof || admittedSubagentEpoch) && {
            async assertCurrent(signal: AbortSignal) {
              signal.throwIfAborted();
              const optionalStillLeased =
                admittedSubagentEpoch &&
                admittedSubagentEpoch === optionalEpoch &&
                !optionalSubagentLiveConfirmed
                  ? optionalSubagentCurrent(optionalEpoch)
                  : false;
              let historyStillLeased = false;
              if (
                admittedSubagentEpoch &&
                !requiredSubagentEpoch &&
                historySubagentLease &&
                historyLeaseEpoch === admittedSubagentEpoch
              ) {
                historySubagentLease.revocation?.throwIfAborted();
                const currentSubagent = agent
                  ? readToolLease?.(agent, 'subagent')
                  : undefined;
                if (
                  currentSubagent &&
                  !currentSubagent.signal.aborted &&
                  (currentSubagent.blocked ||
                    currentSubagent.epoch !== admittedSubagentEpoch)
                )
                  throw Error(accountSubagentGrantRevoked);
                historyStillLeased = Boolean(
                  currentSubagent &&
                  !currentSubagent.signal.aborted &&
                  !currentSubagent.blocked &&
                  currentSubagent.epoch === admittedSubagentEpoch &&
                  (options.waitForToolLease !== undefined ||
                    currentSubagent.signal === historySubagentLease.signal),
                );
              }
              const shouldAssertSubagent =
                options.waitForToolLease !== undefined
                  ? !optionalStillLeased && !historyStillLeased
                  : (!optionalSubagentLease || optionalSubagentLiveConfirmed) &&
                    (requiredSubagentEpoch ||
                      !historySubagentLease ||
                      historyLeaseEpoch !== admittedSubagentEpoch);
              if (admittedSubagentEpoch && shouldAssertSubagent)
                await assertSubagent(admittedSubagentEpoch, signal);
              if (!proof) return;
              // A5 checks this exact epoch under the first-write authority
              // lock, including when the Guest's subscription has a gap.
              let teamStillLeased = Boolean(
                proof.lease && !proof.lease.aborted,
              );
              if (!teamStillLeased) {
                const renewed = readToolLease?.(proof.agent, 'team');
                if (
                  renewed &&
                  !renewed.signal.aborted &&
                  !renewed.mounting?.()
                ) {
                  if (
                    renewed.blocked ||
                    renewed.epoch !== proof.epoch ||
                    !isDeepStrictEqual(renewed.teamHistory, excludedTeamHistory)
                  )
                    throw Error(unavailable);
                  teamStillLeased = Boolean(
                    proof.lease && options.waitForToolLease !== undefined,
                  );
                }
              }
              const current = teamStillLeased
                ? options.antCollab!.mountGrant(proof.agent)
                : await options.antCollab!.liveGrant(proof.agent, signal);
              if (
                current?.epoch !== proof.epoch ||
                current?.definitions !== proof.definitions
              )
                throw Error(unavailable);
            },
          }),
          recordDispatch() {
            if (request.signal && !request.purpose) {
              if (agent && disclosure.hasSources)
                protectedSourceDispatches.set(request.signal, agent);
              if (agent && confirmedFiles)
                confirmedFileDispatches.set(request.signal, {
                  agent,
                  sources: new Set(confirmedFiles.map(brandMediaHistoryKey)),
                });
              if (active && finalTeam?.length)
                offeredTeamTools.set(request.signal, {
                  ...active,
                  tools: finalTeam,
                });
              if (subagentAssembly && subagentEpoch && finalSubagent.length)
                subagentDispatches.set(request.signal, {
                  ...subagentAssembly,
                  tools: finalSubagent,
                });
            }
            if (!session || !history || request.purpose === 'session-title')
              return;
            const protectedKinds: DisclosureKind[] = [];
            if (protectedHistory && !vocationalReturn) {
              protectedKinds.push(protectGoalHistory ? 'goal' : 'human-tools');
            }
            protectedKinds.push(...disclosure.kinds);
            if (projectHistory && request.purpose === 'compaction')
              protectedKinds.push('personal-memory');
            const recordDisclosure =
              protectedKinds.length > 0 ||
              disclosure.hasReceipt ||
              request.purpose === 'compaction';
            const teamTools =
              active && finalTeam?.length
                ? {
                    epoch: active.epoch,
                    names: finalTeam.map(({ name }) => name),
                  }
                : undefined;
            const subagentTools =
              subagentEpoch && finalSubagent.length
                ? {
                    epoch: subagentEpoch,
                    names: finalSubagent.map(({ name }) => name),
                  }
                : undefined;
            const recordsHistory =
              history.hasHistory ||
              admittedHistory?.teamEpoch ||
              admittedHistory?.subagentEpoch ||
              teamTools ||
              subagentTools ||
              recordDisclosure;
            const recordsMemory = !request.purpose;
            if (!recordsHistory && !recordsMemory) return;
            const record = history.prove(
              request.purpose ?? 'assistant',
              admittedHistory ?? {},
              teamTools,
              subagentTools,
            );
            if (record) {
              const proved =
                record.phase !== 'relay' && recordDisclosure
                  ? ({
                      ...record,
                      protectedKinds,
                      disclosurePolicy: accountDisclosurePolicy,
                      ...disclosure.journal,
                    } as const)
                  : record;
              if (recordsHistory)
                options.appendAccountHistory?.(session, proved);
              if (record.phase === 'assistant' && recordsMemory)
                appendPersonalMemory = (modelMemoryDigest, currentMaterial) => {
                  const stamped = {
                    ...proved,
                    disclosurePolicy: accountDisclosurePolicy,
                    modelMemoryDigest,
                    ...(currentMaterial !== undefined && {
                      currentMaterialHistory: {
                        sessionId: session.id,
                        history: currentMaterial,
                      },
                    }),
                  } as const;
                  options.appendAccountHistory?.(session, stamped);
                  appendPersonalMemory = undefined;
                };
            }
          },
          recordPersonalMemory(
            digest: string | undefined,
            messages?: GenerateOptions['messages'],
            currentMaterial?: readonly ModelSourceHistoryProof[],
          ) {
            if (agent && !request.purpose && messages)
              failures?.recordModelMemory(
                agent,
                request.signal,
                digest,
                messages,
              );
            if (digest !== undefined || currentMaterial !== undefined)
              appendPersonalMemory?.(digest, currentMaterial);
          },
        };
      },
    };
  };
}

export async function installAccountEmployeeTools(
  ctx: Context,
  input: {
    modules: AccountEmployeeToolModules;
    webSearchEnabled?: boolean;
    readToolTurn?(sessionId: string): AccountToolTurn;
    prepareOrdinaryInput?(
      agent: Agent,
      message: Agent['inbox']['nextTurn'][number],
    ): boolean;
    joinContextSections?: typeof joinContextSections;
    vocational?: VocationalRegistration;
    readToolLease?: ReadAccountToolLease;
    waitForToolLease?(agent: Agent, signal: AbortSignal): Promise<void>;
    readReturnToolLease?: ReadAccountToolLease;
    waitForReturnToolLease?(agent: Agent, signal: AbortSignal): Promise<void>;
    readReturnTeamEpoch?(
      agent: Agent,
      signal: AbortSignal,
    ): Promise<string | null>;
    appendAccountHistory?: AppendAccountHistory;
    readRelayModelDisclosure?: ReadRelayModelDisclosure;
    readTeamReturnNotices?: ReadTeamReturnNotices;
    teamReturnHistory?(agent: Agent): ActiveAccountTeamReturn | undefined;
    subagents?: SubagentAuthority;
    plugins: PresetDefinition['plugins'];
    appendSkillHistory?: AppendSkillHistory;
    linux: Pick<AccountGuest, 'run'>;
    writes: AccountEmployeeWriteObservation;
    readCurrent: ReadCurrent;
    lifetime: AbortSignal;
    goalDefinition?: (agent: Agent, name: string) => ToolDefinition | undefined;
    capabilities?: readonly CapabilityPolicy[];
    readMaterialHistory?: ReadMaterialHistory;
    antCollab?: Pick<
      ReturnType<typeof createAccountAntCollab>,
      | 'definition'
      | 'definitions'
      | 'liveDefinitions'
      | 'liveGrant'
      | 'mountGrant'
      | 'allowsReturnHistory'
      | 'isRelay'
      | 'restoreAfterReadFailure'
      | 'executeTool'
    > &
      Partial<
        Pick<
          ReturnType<typeof createAccountAntCollab>,
          | 'read'
          | 'returnGrant'
          | 'setTurnIntent'
          | 'permitsTurnTools'
          | 'teamGrantAbsent'
          | 'restoreConfiguredTools'
        >
      >;
  } & AssemblyReads,
) {
  const current = new AsyncLocalStorage<ShellAuthority>();
  const registry = createAccountEmployeeToolRegistry(ctx);
  const skillLoads = installSkillLoadGuard(
    ctx,
    input.modules.renderSkillContent,
    input.appendSkillHistory,
  );
  const prepareTeamModelRequest = installAccountEmployeeToolGuard(ctx, {
    admitted: () => registry.admitted,
    capabilities: input.capabilities ?? accountCapabilities(ctx),
    readMaterialHistory: input.readMaterialHistory,
    assemblyReadSignal: input.assemblyReadSignal,
    preparedTeamIntent: input.preparedTeamIntent,
    preparedVocational: input.preparedVocational,
    readToolTurn: input.readToolTurn,
    prepareOrdinaryInput: input.prepareOrdinaryInput,
    joinContextSections: input.joinContextSections,
    goalDefinition: input.goalDefinition,
    vocational: input.vocational,
    readToolLease: input.readToolLease,
    waitForToolLease: input.waitForToolLease,
    readReturnToolLease: input.readReturnToolLease,
    waitForReturnToolLease: input.waitForReturnToolLease,
    readReturnTeamEpoch: input.readReturnTeamEpoch,
    appendAccountHistory: input.appendAccountHistory,
    readRelayModelDisclosure: input.readRelayModelDisclosure,
    appendSkillHistory: input.appendSkillHistory,
    readTeamReturnNotices: input.readTeamReturnNotices,
    teamReturnHistory: input.teamReturnHistory,
    ...(input.subagents && {
      subagents: {
        authority: input.subagents,
        definitions: registry.subagentDefinitions,
      },
    }),
    delegationDepthOf: input.modules.delegationDepthOf,
    ...(input.antCollab && { antCollab: input.antCollab }),
    readCurrent: input.readCurrent,
    current,
    lifetime: input.lifetime,
    writes: input.writes,
    skillLoads,
    shellInputError: input.modules.HarnessError,
    catalogInputError: input.modules.ToolArgsError,
    scheduleList: input.modules.scheduleList,
  });
  await ctx.plugin(
    createAccountShellExecutor(
      input.modules.shell,
      current,
      input.linux,
      input.modules.HarnessError,
      input.writes,
    ),
  );
  await registry.mountTools({
    modules: input.modules,
    plugins: input.plugins,
    webSearchEnabled: input.webSearchEnabled,
    subagents: input.subagents !== undefined,
  });
  return {
    admitMemoryTools: registry.admitMemoryTools,
    admitScienceProxyTool: registry.admitScienceProxyTool,
    prepareTeamModelRequest,
    prepareSkillHistory: skillLoads.prepareHistory,
    observeSkillLoadContext: skillLoads.observeContext,
    recordSkillResource: skillLoads.recordSkillResource,
    recordAccountToolDenial: input.appendSkillHistory,
    hasManagedWebSearch: registry.hasManagedWebSearch,
    hasScienceProxy: registry.hasScienceProxy,
  };
}
