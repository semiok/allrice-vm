import { readAccountTaskModelSelection } from '../../native-web/account-model-selection.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  DEntryDelegationOriginSchema,
  DEntryGoalModelReceiptSchema,
  DEntryTeamReturnAuthorizationSchema,
  DEntryTeamReturnToolAuthoritySchema,
  readDEntryAdmittedTeamIntent,
  readBuiltInDelegationEvidence,
  decodeEmployeeFileMention,
  isEmployeeMaterialHistoryProof,
  sameDEntryAccountHost,
  sameDEntryAccountVm,
  type BrandMediaHistoryProof,
  type ContentPrincipal,
  type DEntryGoalModelReceipt,
  type RequestContext,
} from '@allrice/contracts';
import {
  assertDEntryBusinessRunOrigin,
  assertDEntryAccountHostWriter,
  assertBrandMediaAiTicket,
  authorizeAccountBrandMediaHistory,
  lockBrandMediaAiSettlement,
  readBrandMediaAiSourceDeadline,
  createApplicationBuiltinModuleAuthority,
  createDEntryAccountHostStore,
  createDEntryTaskQueue,
  DataAccessError,
  DEntryA2WriteFrozenError,
  DEntryDelegationIssuerRevoked,
  dEntryTeamReturnRequestId,
  getDatabase,
  getEmployeeInstance,
  lockDEntryTeamHistoryDeliveryRoot,
  MAX_ADMITTED_STEERS_PER_TURN,
  readAccountBrandMediaGrant,
  readAdmittedSteers,
  readCurrentWorkspaceWriteContext,
  readDEntryEmployeeSessionOrigin,
  readDEntryEmployeeSessionRoot,
  readDEntryLoginDispatchDeadline,
  readDEntryLoginDispatchDeadlines,
  readDEntryReturnFileProofs,
  RuntimePolicyError,
  readPersonVmWakeRoster,
  requireCurrentWorkspaceWriteAuthority,
  waitForDEntryAccountRead,
  withDEntryBusinessAuthority,
  withDatabaseShortRead,
  type DEntryBusinessRequest,
  type DEntryTaskScheduleTurn,
  type DEntryDataAction,
} from '@allrice/database';
import {
  lockTeamTaskEmployee,
  readTeamTaskEmployeeVersion,
  readTeamTaskPluginGrant,
  readDEntryTeamEpoch,
  readDEntryTeamAccess,
} from '@allrice/database/team-task-plugin';
import {
  readSubagentPluginGrant,
  SubagentPluginReadBusy,
} from '@allrice/database/subagent-plugin';
import {
  createDEntryEmployeeSessionGate,
  type DEntryEmployeeSessionNativePort,
} from '@allrice/d-entry-principal/policy';
import {
  ModelGatewayError,
  registerModelDispatchRetryBudget,
  type ModelCallBinding,
  type ModelDispatchRetryBudget,
} from '@allrice/model-gateway';
import {
  createLinkedAbortSignal,
  PostgresPersonVmStore,
  type PersonVmBinding,
} from '@allrice/person-vm';
import type { SessionAddress } from '@deepseek-ai/dsh-api-session-controller/types';
import { SessionId } from '@deepseek-ai/dsh-session';
import type {
  NativeModelAttemptKind,
  NativeTeamWritePreference,
} from '../../native-web/owner.js';
import type { TeamHistoryReturn } from '../../native-web/account-capabilities/team-history.js';
import {
  boundBusinessFirstWrite,
  createProductionDEntryBusiness,
  type BusinessTransaction,
  type NativeModelBusinessAdmission,
} from '../production-dentry-business.js';
import {
  assertOwnerSchedule,
  scheduledRunId,
  withPreparedOwnerSchedule,
} from '../production-scheduled-model.js';
import {
  AccountAuthorityLeaseBusy,
  accountAuthorityTemporarilyUnavailable,
  awaitAccountAuthorityRead,
} from './authority-read.js';
import {
  accountTeamReturnHistoryProof,
  assertAccountTeamReturn,
  lockAccountTeamHistory,
  prepareAccountTeamReturnPreference,
  readAccountTeamReturnModelText,
  teamReturnPreferenceMatches,
} from '../../native-web/account-team-return-authority.js';
import { NativePromptReprepare } from '../../native-web/employee-session-authority.js';
import {
  matchesSkillDispatchFence,
  SkillAuthorityError,
} from '../../native-web/skill-dispatch-fence.js';
import {
  sameManagedRecipient,
  type ManagedStreamSelection,
} from '../native-model-turn/managed-stream.js';
import type {
  AccountModelAdmissionStage,
  ProductionAccountModelOwner,
} from './contracts.js';

function denied(): never {
  throw new ModelGatewayError('AUTHORIZATION_DENIED');
}

const modules = createApplicationBuiltinModuleAuthority('worker');
const enabledTeamPreference = z.looseObject({
  enabled: z.literal(true),
  revision: z.int().nonnegative(),
});

export type AccountModelEvidenceReader = <T>(
  bound: NativeModelBusinessAdmission,
  signal: AbortSignal,
  persisted: boolean,
  read: (tx: BusinessTransaction, signal: AbortSignal) => Promise<T>,
) => Promise<T>;

/** Model ingress uses native attempt/recipient proof and the account's A1/A3/A4
 * evidence before passing the same immutable source to A5 and the gateway. */
export function createProductionAccountModel(
  owner: ProductionAccountModelOwner,
) {
  const firstWrite = new AsyncLocalStorage<{
    attempt: object;
    signal: AbortSignal;
    teamMutationVersion?: number;
    teamPreferenceRevision?: number;
    teamGrantPreferencePinned?: boolean;
    teamReturnPreferencePinned?: boolean;
    teamReturnPreferenceSnapshot?: unknown;
  }>();
  const preparedFirstWrite = new AsyncLocalStorage<{
    attempt: object;
    scheduleWriteCurrent?: () => boolean;
    signal: AbortSignal;
    inspectedSession?: {
      id: string;
      workspaceId: string;
      observation: Awaited<
        ReturnType<DEntryEmployeeSessionNativePort['inspect']>
      >;
    };
  }>();
  const store = createDEntryAccountHostStore(undefined, undefined, {
    requireCutover: true,
  });
  const queue = createDEntryTaskQueue(undefined, store, {
    requireCutover: true,
  });
  return async function authorize(
    binding: PersonVmBinding,
    wanted: {
      sessionId: string;
      adapterId: string;
      recipient: string;
      managed?: ManagedStreamSelection['locator'];
      teamGrantEpoch?: string;
      teamDelegationOffered?: true;
      teamHistorySubjects?: string[];
      teamHistoryReturns?: TeamHistoryReturn[];
      subagentGrantEpoch?: string;
      brandMediaGrant?: string;
      brandMediaHistory?: BrandMediaHistoryProof[];
      skillHistoryFence?: string;
      returnFileProofIds?: readonly string[];
    },
    kind: NativeModelAttemptKind,
    caller: AbortSignal,
    markStage?: (stage: AccountModelAdmissionStage) => void,
  ) {
    function readProof<T>(signal: AbortSignal, read: () => Promise<T>) {
      return PostgresPersonVmStore.withProofReadSignal(
        binding.personId,
        signal,
        read,
      );
    }
    const currentModel = (signal: AbortSignal, tx?: BusinessTransaction) =>
      tx
        ? owner.currentModel(binding, signal, tx)
        : readProof(signal, () => owner.currentModel(binding, signal));

    markStage?.('account_host');
    const {
      key,
      guest,
      taskRuntimeRevoked,
      sessions,
      readTeamReturnPreference,
      excludeTeamHistory,
      verifyTeamReturnHistory,
      openAiSolHigh,
      readAcceptedMessage,
      readAcceptedPrompt,
      readGoalAttempt,
    } = await currentModel(caller);
    if (
      !sameDEntryAccountVm(key, binding) ||
      guest.modelAdapterId !== wanted.adapterId
    )
      return denied();
    using activeLink = createLinkedAbortSignal([caller, guest.revoked]);
    const active = activeLink.signal;
    active.throwIfAborted();
    let ordinaryHuman = false;
    function assertLocalHostLifetime(signal: AbortSignal) {
      guest.revoked.throwIfAborted();
      taskRuntimeRevoked?.throwIfAborted();
      signal.throwIfAborted();
    }
    const proofSessions: typeof sessions = {
      ...sessions,
      inspect(id, workspaceId, signal) {
        // Ordinary A5 preflight is already bracketed by the caller's
        // Host/task proof and the locked A5 recheck. The read-only native
        // preset observation needs the live Host signal between them.
        return ordinaryHuman
          ? sessions.inspect(id, workspaceId, signal, async (current) =>
              assertLocalHostLifetime(current),
            )
          : readProof(signal, () => sessions.inspect(id, workspaceId, signal));
      },
    };
    markStage?.('account_session');
    const { session, parent, root } = await withDatabaseShortRead(
      active,
      async (tx) => {
        const a1 = await readDEntryEmployeeSessionOrigin(
          {
            organizationId: key.organizationId,
            personId: key.personId,
            vmId: key.vmId,
            nativeSessionId: wanted.sessionId,
          },
          tx,
        );
        if (!a1) return denied();
        const session = a1.binding;
        const parent = session.parentNativeSessionId;
        const root = parent
          ? await readDEntryEmployeeSessionRoot(tx, session)
          : a1;
        if (!root || (parent && kind === 'session-title')) return denied();
        return { session, parent, root };
      },
      getDatabase(),
    );
    const address: SessionAddress = parent
      ? {
          kind: 'subagent',
          parentSessionId: SessionId(parent),
          childSessionId: SessionId(session.nativeSessionId),
          mode: 'unknown',
        }
      : { kind: 'session', sessionId: SessionId(session.nativeSessionId) };
    const requestId = randomUUID();
    // Service-only lookup correlation, not a login. Only a genuine A4 human
    // admission can supply a login session, and A5 rechecks it.
    const selector: RequestContext = {
      requestId,
      sessionId: requestId,
      actor: { type: 'user', id: session.personId },
      organizationId: session.organizationId,
      workspaceId: session.workspaceId,
      memberships: [],
      authenticatedAt: new Date().toISOString(),
    };

    async function assertReadyHost(
      signal: AbortSignal,
      tx?: BusinessTransaction,
    ) {
      guest.revoked.throwIfAborted();
      const now = await currentModel(signal, tx);
      if (
        !sameDEntryAccountHost(now.key, key) ||
        now.guest !== guest ||
        now.taskRuntimeRevoked !== taskRuntimeRevoked
      )
        return denied();
      assertLocalHostLifetime(signal);
    }

    const pinnedHostTx = new WeakSet<BusinessTransaction>();
    async function assertHostCurrent(
      signal: AbortSignal,
      tx?: BusinessTransaction,
    ) {
      if (!tx) {
        if (!ordinaryHuman) return assertReadyHost(signal);
        return readHostEvidence(signal, async () => {});
      }
      const prepared = preparedFirstWrite.getStore();
      if (prepared?.attempt === attempt && pinnedHostTx.has(tx)) {
        using activeLink = createLinkedAbortSignal([signal, prepared.signal]);
        assertLocalHostLifetime(activeLink.signal);
        if (prepared.scheduleWriteCurrent?.() === false)
          throw new AccountAuthorityLeaseBusy();
        return;
      }
      // The VM and Host rows, followed by the exact local job, use the
      // caller's locked transaction. There is no nested connection checkout.
      await assertDEntryAccountHostWriter(tx, key, true);
      await assertReadyHost(signal, tx);
      if (prepared?.attempt === attempt) pinnedHostTx.add(tx);
    }

    function readHostEvidence<T>(
      signal: AbortSignal,
      read: (tx: BusinessTransaction, signal: AbortSignal) => Promise<T>,
    ) {
      return withDatabaseShortRead(
        signal,
        async (tx, active) => {
          await assertReadyHost(active, tx);
          return read(tx, active);
        },
        getDatabase(),
        { repeatableRead: true },
      );
    }

    function readAttempt(
      context: RequestContext,
      signal: AbortSignal,
      tx?: BusinessTransaction,
    ) {
      return guest.readNativeAttemptFor(
        context,
        address,
        signal,
        kind,
        (active) => assertHostCurrent(active, tx),
      );
    }
    markStage?.('native_attempt');
    const attempt = await readAttempt(selector, active);
    const adoption = attempt?.observation?.human;
    const teamRelay =
      attempt && 'teamRootRelay' in attempt && attempt.teamRootRelay === true;
    const teamChild =
      attempt && 'teamChild' in attempt && attempt.teamChild === true;
    const subagentEpoch =
      attempt && 'subagentGrantEpoch' in attempt
        ? attempt.subagentGrantEpoch
        : undefined;
    const rootRelay = teamRelay || (!parent && !!subagentEpoch);
    if (
      !attempt ||
      attempt.kind !== kind ||
      attempt.rootSessionId !== root.binding.nativeSessionId ||
      attempt.sourceTurn === null ||
      (attempt.delegated !== Boolean(parent) && !rootRelay) ||
      ((teamRelay || teamChild) && !wanted.teamGrantEpoch) ||
      (subagentEpoch && subagentEpoch !== wanted.subagentGrantEpoch) ||
      (parent &&
        !teamChild &&
        (!subagentEpoch || parent !== root.binding.nativeSessionId)) ||
      (wanted.subagentGrantEpoch && teamChild) ||
      !attempt.recipient ||
      (wanted.managed &&
        (kind !== 'assistant' ||
          parent !== null ||
          rootRelay ||
          !adoption ||
          attempt.observation?.proofState !== 'adopted' ||
          adoption.kind !== 'ordinary-human-message' ||
          !isDeepStrictEqual(wanted.managed, {
            ...adoption.occurrence,
            sequence: adoption.sequence,
          }) ||
          !sameManagedRecipient(attempt.recipient, wanted.recipient))) ||
      Buffer.byteLength(attempt.recipient) !==
        Buffer.byteLength(wanted.recipient) ||
      !timingSafeEqual(
        Buffer.from(attempt.recipient),
        Buffer.from(wanted.recipient),
      )
    )
      return denied();

    const messages = attempt.scheduled;
    const goalInput = attempt.goal;
    const extraPrompts = attempt.prompts.slice(1);
    const hasExtraPrompts = extraPrompts.length > 0;
    const maxTurnPrompts = MAX_ADMITTED_STEERS_PER_TURN + 1;
    const allInherited =
      attempt.inheritedPromptIndexes.length === attempt.prompts.length &&
      attempt.inheritedPromptIndexes.every(
        (index, position) => index === position,
      );
    // A root holds one A4 slot. Ordinary running root turns may absorb up to
    // MAX_ADMITTED_STEERS_PER_TURN explicitly admitted steered prompts alongside
    // prompts[0], and child/relay turns inherit that exact prompt tuple.
    if (
      (rootRelay &&
        (parent || messages || kind === 'session-title' || !allInherited)) ||
      (messages && (parent || kind === 'session-title')) ||
      (goalInput && (messages || parent || attempt.prompts.length)) ||
      attempt.prompts.length > maxTurnPrompts ||
      (hasExtraPrompts &&
        (goalInput || messages || wanted.brandMediaGrant || wanted.managed)) ||
      (!goalInput && !messages && attempt.prompts.length < 1) ||
      (parent
        ? !allInherited
        : !rootRelay && attempt.inheritedPromptIndexes.length !== 0)
    )
      return denied();
    const prompted = attempt.prompts[0];
    if (
      wanted.brandMediaGrant &&
      (parent ||
        rootRelay ||
        teamChild ||
        goalInput ||
        messages ||
        !prompted ||
        hasExtraPrompts ||
        kind !== 'assistant')
    )
      return denied();
    const scheduled = messages?.[0];
    const messageId =
      goalInput?.messageId ?? prompted?.messageId ?? scheduled?.messageId;
    if (
      !messageId ||
      (prompted &&
        (prompted.sessionId !== root.binding.nativeSessionId ||
          prompted.parentSessionId !== undefined ||
          (!parent && !rootRelay && prompted.turn !== attempt.sourceTurn))) ||
      extraPrompts.some(
        (extra) =>
          extra.sessionId !== root.binding.nativeSessionId ||
          extra.parentSessionId !== undefined ||
          (!parent && !rootRelay && extra.turn !== attempt.sourceTurn) ||
          typeof extra.scopeId !== 'string' ||
          !extra.scopeId,
      )
    )
      return denied();
    const scheduledOnly = !prompted && scheduled;
    const sourceKind = scheduledOnly ? 'schedule' : 'prompt';
    let source: DEntryBusinessRequest['source'] | undefined = scheduledOnly
      ? {
          kind: 'schedule',
          scheduleId: scheduledOnly.scheduleIds[0]!,
          messageId,
        }
      : undefined;
    let goal: DEntryGoalModelReceipt | undefined;
    if (goalInput) {
      if (kind === 'session-title' || !readGoalAttempt) return denied();
      const fact = {
        ...goalInput,
        kind,
        nativeAttemptId: attempt.id,
        nativeAttemptCursor: attempt.cursor,
        nativeInstanceId: guest.nativeInstanceId,
      };
      const proved = DEntryGoalModelReceiptSchema.safeParse(
        await readProof(active, () =>
          readGoalAttempt(session.nativeSessionId, fact, active),
        ),
      );
      if (!proved.success) return denied();
      const receipt = proved.data;
      if (
        !sameDEntryAccountHost(receipt.scope.host, key) ||
        receipt.scope.nativeSessionId !== session.nativeSessionId ||
        receipt.scope.employeeInstanceId !== session.employeeInstanceId ||
        receipt.goalId !== fact.goalId ||
        receipt.revision !== fact.revision ||
        receipt.round !== fact.round ||
        receipt.messageId !== fact.messageId ||
        receipt.cursor !== fact.cursor ||
        receipt.nativeTurn !== fact.nativeTurn ||
        receipt.nativeTurnStartSequence !== fact.nativeTurnStartSequence ||
        receipt.nativeAttemptId !== fact.nativeAttemptId ||
        receipt.nativeAttemptCursor !== fact.nativeAttemptCursor ||
        receipt.nativeInstanceId !== fact.nativeInstanceId
      )
        return denied();
      if (
        !(await queue.recordGoalModelAttempt(
          key,
          root.binding,
          receipt,
          active,
        ))
      )
        return denied();
      goal = receipt;
      source = { kind: 'goal', receipt };
    }
    let scheduleTurn: DEntryTaskScheduleTurn | undefined;
    if (messages) {
      markStage?.('schedule_receipt');
      await createDEntryEmployeeSessionGate(proofSessions).assertPreset(
        session,
        active,
      );
      await assertOwnerSchedule(
        guest,
        assertHostCurrent,
        session.nativeSessionId,
        messages,
        active,
        true,
      );
      using evidenceLink = createLinkedAbortSignal([active], {
        timeoutMs: 5_000,
      });
      const evidence = evidenceLink.signal;
      const accepted: DEntryTaskScheduleTurn['messages'][number][] = [];
      for (const message of messages) {
        const native = await readProof(evidence, () =>
          readAcceptedMessage(
            session.nativeSessionId,
            message.messageId,
            evidence,
          ),
        );
        if (
          !native ||
          native.messageId !== message.messageId ||
          native.cursor > attempt.cursor
        )
          return denied();
        accepted.push({
          receiptId: message.digest,
          messageId: native.messageId,
          cursor: native.cursor,
          scheduleIds: [...message.scheduleIds],
        });
      }
      await assertHostCurrent(evidence);
      scheduleTurn = { turn: attempt.sourceTurn, messages: accepted };
    }
    if (scheduledOnly && source && scheduleTurn) {
      markStage?.('schedule_adoption');
      await queue.adoptDeliveredSchedule(
        key,
        session,
        scheduleTurn,
        attempt.cursor,
        (tx) =>
          withDEntryBusinessAuthority(
            { address: session, host: binding, source: source! },
            active,
            async (_scope, _tx, signal) => signal.throwIfAborted(),
            (use) => use(tx),
          ),
        active,
      );
    }
    markStage?.('account_task');
    let acceptedCursor: number = attempt.cursor;
    if (parent && subagentEpoch) {
      const accepted =
        prompted &&
        readAcceptedPrompt &&
        (await readProof(active, () => readAcceptedPrompt(prompted, active)));
      if (
        !accepted ||
        accepted.messageId !== messageId ||
        !Number.isSafeInteger(accepted.cursor) ||
        accepted.cursor < 0
      )
        return denied();
      // A4 accepts the prompt in the root journal. The child cursor attests
      // its own model attempt for A5 and cannot order that root receipt.
      acceptedCursor = accepted.cursor;
    }
    const readAdmission = async (tx?: BusinessTransaction) => {
      if (goal)
        return queue.readGoalModelAdmission(key, root.binding, goal, tx);
      try {
        return (
          (await queue.readModelAdmission(
            key,
            root.binding,
            sourceKind,
            messageId,
            acceptedCursor,
            tx,
            scheduleTurn,
          )) ??
          (sourceKind === 'prompt'
            ? await queue.readModelAdmission(
                key,
                root.binding,
                'delegation',
                messageId,
                acceptedCursor,
                tx,
                scheduleTurn,
              )
            : null)
        );
      } catch (error) {
        if (error instanceof DEntryDelegationIssuerRevoked) return denied();
        if (error instanceof DEntryA2WriteFrozenError)
          throw new AccountAuthorityLeaseBusy();
        throw error;
      }
    };
    // The native turn can reach Llm before the A4 dispatch callback persists
    // its genuine acceptance. Wait only for that original receipt.
    using receivingLink = createLinkedAbortSignal([active], {
      timeoutMs: 5_000,
    });
    const receiving = receivingLink.signal;
    async function readOriginalAcceptance() {
      receiving.throwIfAborted();
      try {
        return await readAdmission();
      } catch (error) {
        // A contended read is inconclusive while the original human receipt
        // is still allowed to arrive. Never retry a known refusal.
        if (
          !scheduledOnly &&
          !goal &&
          error instanceof Error &&
          error.name === 'PostgresError' &&
          'code' in error &&
          error.code === '55P03'
        )
          return null;
        throw error;
      }
    }
    let task = await readOriginalAcceptance();
    while (!task && !scheduledOnly && !goal) {
      await wait(30, undefined, { signal: receiving, ref: false });
      await assertHostCurrent(receiving);
      task = await readOriginalAcceptance();
    }
    receiving.throwIfAborted();
    if (
      !task ||
      (wanted.subagentGrantEpoch && task.source === 'delegation') ||
      (goal &&
        (task.id !== goal.scope.executionId ||
          task.attempt?.attemptId !== goal.scope.attemptId ||
          task.loginSessionId !== goal.scope.loginSessionId)) ||
      (prompted &&
        (task.requestId !== prompted.requestId || !task.loginSessionId)) ||
      (parent && subagentEpoch && task.attempt?.cursor !== acceptedCursor)
    )
      return denied();

    function verifyAdmittedSteers(
      targetTask: NonNullable<typeof task>,
    ): string[] {
      if (!hasExtraPrompts) return [];
      if (
        targetTask.source !== 'prompt' ||
        targetTask.input.brandMediaAi !== undefined ||
        targetTask.input.teamReturnToLead === true
      )
        return denied();
      const admitted = readAdmittedSteers(targetTask.input);
      const seenScopes = new Set<string>();
      const extraLogins = new Set<string>();
      for (const extra of extraPrompts) {
        if (
          typeof extra.scopeId !== 'string' ||
          !extra.scopeId ||
          seenScopes.has(extra.scopeId)
        )
          return denied();
        const match = admitted.find(
          (entry) =>
            entry.requestId === extra.requestId &&
            entry.scopeId === extra.scopeId,
        );
        if (!match) return denied();
        seenScopes.add(extra.scopeId);
        if (match.loginSessionId !== targetTask.loginSessionId) {
          extraLogins.add(match.loginSessionId);
        }
      }
      return [...extraLogins];
    }
    const steerLoginSessionIds = verifyAdmittedSteers(task);
    const pinnedModel = readAccountTaskModelSelection(task);
    if (
      pinnedModel &&
      (!pinnedModel.synced ||
        (pinnedModel.attemptId !== task.attempt?.attemptId &&
          task.attempt?.operation !== 'resume'))
    )
      return denied();

    async function assertSteerLoginSessionsActive(
      sql: BusinessTransaction,
      sessionIds: readonly string[],
    ) {
      if (sessionIds.length === 0) return;
      if (selector.actor.type !== 'user') return denied();
      const uniqueIds = [...new Set(sessionIds)];
      // O(1) batched verification across all distinct steer login sessions for
      // this same user; user/org/workspace/membership write authority is already
      // verified on the enclosing primary context check (D1).
      const [row] = await sql<{ active: number }[]>`
        select count(distinct id)::integer as active
        from allrice_sessions
        where id = any(${uniqueIds}::uuid[])
          and user_id = ${selector.actor.id}
          and revoked_at is null
          and expires_at > clock_timestamp()`;
      if ((row?.active ?? 0) !== uniqueIds.length) return denied();
    }

    markStage?.('account_authority');
    const acceptedTask = task;
    const taskTeamIntent = readDEntryAdmittedTeamIntent(
      task.input,
      root.binding.nativeSessionId,
    );
    const builtInTurn =
      wanted.teamGrantEpoch &&
      readBuiltInDelegationEvidence(task.input, root.binding, task);
    const returnAuthorization =
      task.input.teamReturnToLead === true
        ? DEntryTeamReturnAuthorizationSchema.parse(
            task.input.teamReturnAuthorization,
          )
        : undefined;
    const builtInReturn = returnAuthorization?.kind === 'built-in';
    const pinsTeamAdmission = Boolean(
      taskTeamIntent || builtInTurn || builtInReturn,
    );
    if (
      wanted.teamDelegationOffered &&
      (task.source !== 'prompt' ||
        parent ||
        rootRelay ||
        teamChild ||
        kind !== 'assistant' ||
        (!builtInTurn &&
          (!taskTeamIntent?.enabled ||
            taskTeamIntent.grantEpoch !== wanted.teamGrantEpoch)))
    )
      return denied();
    if (
      (teamRelay || teamChild) &&
      taskTeamIntent &&
      (!taskTeamIntent.enabled ||
        taskTeamIntent.grantEpoch !== wanted.teamGrantEpoch)
    )
      return denied();
    const { context, origin, runId, employee } = await withDatabaseShortRead(
      active,
      async (tx) => {
        const context = acceptedTask.loginSessionId
          ? await readCurrentWorkspaceWriteContext(
              { ...selector, sessionId: acceptedTask.loginSessionId },
              session.workspaceId,
              tx,
            )
          : selector;
        await assertSteerLoginSessionsActive(tx, steerLoginSessionIds);
        let origin: DEntryBusinessRequest['source'] =
          source ??
          (acceptedTask.source === 'delegation'
            ? {
                kind: 'delegation',
                issuer: DEntryDelegationOriginSchema.parse(
                  acceptedTask.input.delegation,
                ),
                loginSessionId: context.sessionId,
                executionId: acceptedTask.id,
              }
            : { kind: 'human', context });
        let runId =
          goal?.runId ??
          (rootRelay && attempt.delegated
            ? scheduledRunId([
                acceptedTask.id,
                session.nativeSessionId,
                attempt.sourceTurn,
              ])
            : acceptedTask.id);
        if (parent && prompted) {
          const inheritedRequestIds = attempt.prompts.map((p) => p.requestId);
          // The authenticated child carries the exact inherited native input.
          // Only a persisted A5 parent Run that used that source may authorize it.
          const parents = await tx<
            { run_id: string }[]
          >`select distinct e.run_id
            from allrice_run_events e join allrice_d_entry_business_run_origins origin on origin.run_id=e.run_id
            where e.organization_id=${key.organizationId} and e.workspace_id=${session.workspaceId}
              and e.event_type='step.started' and e.payload->>'sessionId'=${parent}
              and e.payload->>'kind'='assistant' and e.payload->>'vmInstanceId'=${key.instanceId}
              and e.payload->>'nativeInstanceId'=${guest.nativeInstanceId}
              and e.payload->>'leaseEpoch'=${String(key.leaseEpoch)}
              and (${parent !== root.binding.nativeSessionId} or e.run_id=${acceptedTask.id})
              and e.payload->'contributingRequestIds' ?& ${inheritedRequestIds}::text[]
              and origin.origin->'employee'->'session'->>'threadId'=${session.threadId}
              and origin.origin->'employee'->'session'->>'personId'=${key.personId} limit 2`;
          if (parents.length !== 1) return denied();
          origin = {
            kind: 'child',
            parentSessionId: parent,
            parentRunId: parents[0]!.run_id,
            inheritedRequestIds,
          };
          runId = scheduledRunId([
            acceptedTask.id,
            session.nativeSessionId,
            attempt.sourceTurn,
          ]);
        } else if (!goal && acceptedTask.attempt?.operation === 'resume') {
          const [previous] =
            await tx`select run_id from allrice_d_entry_business_run_origins where run_id=${acceptedTask.id}`;
          if (previous) origin = { kind: 'resume', runId: acceptedTask.id };
        }
        const employee = await getEmployeeInstance(
          {
            actor: selector.actor,
            organizationId: selector.organizationId,
            workspaceId: selector.workspaceId,
            ...((origin.kind === 'human' ||
              origin.kind === 'goal' ||
              origin.kind === 'delegation') && {
              sessionId: context.sessionId,
            }),
          },
          session.employeeInstanceId,
          tx,
        );
        return { context, origin, runId, employee };
      },
      getDatabase(),
    );
    const request = { address: session, host: binding, source: origin };
    const identity = {
      organizationId: session.organizationId,
      workspaceId: session.workspaceId,
      personId: session.personId,
      employeeInstanceId: session.employeeInstanceId,
      employeeVersionId: employee.source.employeeVersionId,
      employeeRevision: employee.revision,
      threadId: session.threadId,
    };
    const exactTaskId = task.id;
    const exactClaimId = task.claimId;
    const exactAttemptId = task.attempt?.attemptId;
    async function assertManagedAttempt(signal: AbortSignal) {
      await assertAdmission(signal);
      const current = await guest.readNativeAttemptFor(
        context,
        address,
        signal,
        kind,
        async (active) => assertLocalHostLifetime(active),
        true,
      );
      if (
        !current?.recipient ||
        !sameManagedRecipient(current.recipient, wanted.recipient) ||
        current.kind !== attempt!.kind ||
        current.id !== attempt!.id ||
        current.turn !== attempt!.turn ||
        current.cursor !== attempt!.cursor ||
        current.rootSessionId !== attempt!.rootSessionId ||
        current.sourceTurn !== attempt!.sourceTurn ||
        current.delegated !== attempt!.delegated ||
        !isDeepStrictEqual(current.prompts, attempt!.prompts) ||
        !isDeepStrictEqual(
          current.observation?.human,
          attempt!.observation?.human,
        ) ||
        !isDeepStrictEqual(current.scheduled, attempt!.scheduled) ||
        !isDeepStrictEqual(current.goal, attempt!.goal) ||
        !isDeepStrictEqual(
          current.inheritedPromptIndexes,
          attempt!.inheritedPromptIndexes,
        )
      )
        return denied();
      signal.throwIfAborted();
    }
    async function recheckAttempt(
      context: RequestContext,
      signal: AbortSignal,
      tx?: BusinessTransaction,
    ) {
      if (tx) {
        const pinned = firstWrite.getStore();
        if (pinned?.attempt === attempt) {
          using activeLink = createLinkedAbortSignal([signal, pinned.signal]);
          const active = activeLink.signal;
          await assertHostCurrent(active, tx);
          return attempt;
        }
        // Never perform remote Guest readNativeAttemptFor I/O inside an open
        // PG transaction on any first-write path.
        throw new AccountAuthorityLeaseBusy();
      }
      return readAttempt(context, signal);
    }
    async function withTeamFirstWrite(
      signal: AbortSignal,
      write: () => Promise<void>,
      warm = true,
    ) {
      const needsTeamFence =
        !pinsTeamAdmission && Boolean(wanted.teamGrantEpoch || teamReturnTask);
      let teamMutationVersion: number | undefined;
      if (needsTeamFence) {
        teamMutationVersion = readTeamTaskEmployeeVersion(teamEmployee);
        if ((teamMutationVersion & 1) !== 0)
          throw new AccountAuthorityLeaseBusy();
      }
      const readPreferenceOutsidePg = async (epoch: string) => {
        using preparingLink = createLinkedAbortSignal([signal], {
          timeoutMs: warm ? 2_500 : 500,
        });
        const preparing = preparingLink.signal;
        const read = warm
          ? readTeamReturnPreference!
          : (readTeamReturnPreference!.checkReady ?? readTeamReturnPreference!);
        let raw = await read(teamEmployee.nativeSessionId, epoch, preparing);
        preparing.throwIfAborted();
        if (
          teamMutationVersion !== undefined &&
          readTeamTaskEmployeeVersion(teamEmployee) !== teamMutationVersion
        ) {
          if (warm && readTeamReturnPreference!.checkReady) {
            teamMutationVersion = readTeamTaskEmployeeVersion(teamEmployee);
            if ((teamMutationVersion & 1) !== 0)
              throw new AccountAuthorityLeaseBusy();
            using recheckingLink = createLinkedAbortSignal([signal], {
              timeoutMs: 500,
            });
            const rechecking = recheckingLink.signal;
            raw = await readTeamReturnPreference!.checkReady(
              teamEmployee.nativeSessionId,
              epoch,
              rechecking,
            );
            rechecking.throwIfAborted();
            if (
              readTeamTaskEmployeeVersion(teamEmployee) !== teamMutationVersion
            )
              throw new AccountAuthorityLeaseBusy();
          } else {
            throw new AccountAuthorityLeaseBusy();
          }
        }
        return raw;
      };
      if (kind === 'session-title') {
        if (messages || wanted.managed || wanted.teamGrantEpoch)
          return denied();
        if (teamReturnTask) {
          if (pinsTeamAdmission) {
            using scope = createLinkedAbortSignal([signal]);
            return firstWrite.run(
              { attempt: attempt!, signal: scope.signal },
              write,
            );
          }
          if (!readTeamReturnPreference) return denied();
          const proof = DEntryTeamReturnAuthorizationSchema.parse(
            teamReturnTask.input.teamReturnAuthorization,
          );
          const teamReturnRaw = await readPreferenceOutsidePg(proof.grantEpoch);
          if (teamReturnRaw === null) throw new AccountAuthorityLeaseBusy();
          if (
            !teamReturnPreferenceMatches(
              teamReturnRaw,
              proof.preferenceRevision,
            )
          )
            return denied();
          const currentAttempt = await readAttempt(context, signal);
          if (
            currentAttempt?.id !== attempt?.id ||
            currentAttempt?.recipient !== wanted.recipient
          )
            return denied();
          const scope = new AbortController();
          using activeLink = createLinkedAbortSignal([signal, scope.signal]);
          try {
            await firstWrite.run(
              {
                attempt: attempt!,
                signal: activeLink.signal,
                teamMutationVersion,
                teamReturnPreferencePinned: true,
                teamReturnPreferenceSnapshot: teamReturnRaw,
              },
              write,
            );
          } finally {
            scope.abort();
          }
          return;
        }
        return write();
      }
      if (!guest.withNativeModelFirstWrite) {
        if (
          messages ||
          wanted.managed ||
          wanted.teamGrantEpoch ||
          teamReturnTask
        )
          return denied();
        return write();
      }
      let teamPreferenceRevision: number | undefined;
      let teamPreference: NativeTeamWritePreference | undefined;
      let teamGrantPreferencePinned = false;
      let teamReturnPreferencePinned = false;
      let teamReturnPreferenceSnapshot: unknown;
      if (
        returnAuthorization &&
        returnAuthorization.kind !== 'built-in' &&
        !taskTeamIntent
      ) {
        const proof = returnAuthorization;
        if (readTeamReturnPreference) {
          const raw = await readPreferenceOutsidePg(proof.grantEpoch);
          if (raw === null) throw new AccountAuthorityLeaseBusy();
          if (!teamReturnPreferenceMatches(raw, proof.preferenceRevision))
            return denied();
          teamReturnPreferenceSnapshot = raw;
          teamReturnPreferencePinned = true;
        }
        teamPreference = {
          rootSessionId: teamEmployee.nativeSessionId,
          grantEpoch: proof.grantEpoch,
          revision: proof.preferenceRevision,
          legacy: true,
        };
      }
      if (
        !pinsTeamAdmission &&
        wanted.teamGrantEpoch &&
        readTeamReturnPreference?.checkReady
      ) {
        const reuseReturnSnapshot =
          teamReturnPreferencePinned &&
          teamPreference?.grantEpoch === wanted.teamGrantEpoch;
        const raw = reuseReturnSnapshot
          ? teamReturnPreferenceSnapshot
          : await readPreferenceOutsidePg(wanted.teamGrantEpoch);
        if (raw === null) throw new AccountAuthorityLeaseBusy();
        const preference = enabledTeamPreference.safeParse(raw);
        if (!preference.success) return denied();
        teamPreferenceRevision = preference.data.revision;
        if (
          teamPreference &&
          (teamPreference.grantEpoch !== wanted.teamGrantEpoch ||
            !teamReturnPreferenceMatches(raw, teamPreference.revision))
        )
          return denied();
        // When live Team tools/history are active, pin exact enabled+revision
        // (legacy: false) so Guest pinWritePreference rejects any OFF toggle.
        teamPreference = {
          rootSessionId: teamEmployee.nativeSessionId,
          grantEpoch: wanted.teamGrantEpoch,
          revision: preference.data.revision,
          legacy: false,
        };
        if (teamReturnTask) {
          teamReturnPreferenceSnapshot = raw;
          teamReturnPreferencePinned = true;
        }
        teamGrantPreferencePinned = true;
      }
      return guest.withNativeModelFirstWrite(
        address,
        attempt!,
        signal,
        async (fenced) => {
          if (!fenced) {
            if (
              messages ||
              wanted.managed ||
              wanted.teamGrantEpoch ||
              teamReturnTask
            )
              return denied();
            return write();
          }
          if (
            teamMutationVersion !== undefined &&
            readTeamTaskEmployeeVersion(teamEmployee) !== teamMutationVersion
          )
            throw new AccountAuthorityLeaseBusy();
          const scope = new AbortController();
          using activeLink = createLinkedAbortSignal([fenced, scope.signal]);
          const active = activeLink.signal;
          try {
            await firstWrite.run(
              {
                attempt: attempt!,
                signal: active,
                teamMutationVersion,
                teamPreferenceRevision,
                teamGrantPreferencePinned,
                teamReturnPreferencePinned,
                teamReturnPreferenceSnapshot,
              },
              write,
            );
          } finally {
            scope.abort();
          }
        },
        teamPreference,
      );
    }
    const brandMediaAi = task.input.brandMediaAi;
    const brandMediaHistoryScope =
      (wanted.brandMediaGrant ||
        (task.source === 'prompt' &&
          wanted.brandMediaHistory?.every(isEmployeeMaterialHistoryProof))) &&
      request.source.kind === 'human' &&
      task.input.teamReturnToLead !== true &&
      !brandMediaAi &&
      !parent &&
      !rootRelay &&
      !messages &&
      !goalInput &&
      kind === 'assistant';
    if (wanted.brandMediaHistory && !brandMediaHistoryScope) return denied();
    const mentions = new Set(
      wanted.brandMediaHistory?.flatMap((proof) => {
        if (proof.kind === 'link') return ['material'];
        if (proof.kind !== 'quote') return [];
        try {
          const mention = decodeEmployeeFileMention(proof.encoded);
          if (mention) return [mention.pin.kind];
        } catch {
          return denied();
        }
        return denied();
      }),
    );
    if (mentions.has('material'))
      await modules.require(
        { moduleId: 'enterprise-materials', context, identity },
        active,
      );
    if (mentions.has('deliverable'))
      await modules.require(
        { moduleId: 'deliverables', context, identity },
        active,
      );
    if (
      brandMediaAi &&
      (!wanted.brandMediaGrant ||
        parent ||
        rootRelay ||
        messages ||
        goalInput ||
        kind !== 'assistant')
    ) {
      console.warn('[person-vm] BrandMedia AI model authorization denied', {
        purpose: kind,
        hasBrandMediaGrant: Boolean(wanted.brandMediaGrant),
      });
      return denied();
    }
    async function assertTask(
      signal: AbortSignal,
      tx?: BusinessTransaction,
      allowSucceededTerminal = false,
      pinSteerLogins = false,
    ) {
      if (
        allowSucceededTerminal &&
        kind === 'session-title' &&
        !goal &&
        !scheduledOnly &&
        exactAttemptId &&
        messageId &&
        (acceptedTask.source === 'prompt' ||
          acceptedTask.source === 'delegation')
      ) {
        try {
          await queue.assertSessionTitleTerminalDelivery(
            key,
            root.binding,
            {
              taskId: exactTaskId,
              claimId: exactClaimId,
              attemptId: exactAttemptId,
              source: acceptedTask.source,
              messageId,
              cursor: acceptedCursor,
            },
            tx,
          );
          if (steerLoginSessionIds.length > 0) {
            if (tx)
              await assertSteerLoginSessionsActive(tx, steerLoginSessionIds);
            else
              await withDatabaseShortRead(
                signal,
                (sql) =>
                  assertSteerLoginSessionsActive(sql, steerLoginSessionIds),
                getDatabase(),
              );
          }
        } catch (error) {
          if (error instanceof DEntryA2WriteFrozenError)
            throw new AccountAuthorityLeaseBusy();
          if (
            error instanceof DataAccessError &&
            (error.code === 'authorization_denied' ||
              error.code === 'authentication_required')
          )
            return denied();
          throw error;
        }
        signal.throwIfAborted();
        return;
      }
      const current = await readAdmission(tx);
      if (
        current?.id !== exactTaskId ||
        current.claimId !== exactClaimId ||
        !isDeepStrictEqual(
          taskTeamIntent,
          readDEntryAdmittedTeamIntent(
            current.input,
            root.binding.nativeSessionId,
          ),
        ) ||
        (builtInTurn &&
          !isDeepStrictEqual(
            builtInTurn,
            readBuiltInDelegationEvidence(current.input, root.binding, current),
          ))
      )
        return denied();
      const recheckedSteerLogins = verifyAdmittedSteers(current);
      if (pinSteerLogins) {
        if (!tx || !context.sessionId) return denied();
        const loginIds = [
          ...new Set([context.sessionId, ...recheckedSteerLogins]),
        ];
        const deadlines = await readDEntryLoginDispatchDeadlines(
          tx,
          identity.personId,
          loginIds,
        );
        if (deadlines.size !== loginIds.length) return denied();
        signal.throwIfAborted();
        return Math.min(...deadlines.values());
      }
      if (recheckedSteerLogins.length > 0) {
        if (tx) await assertSteerLoginSessionsActive(tx, recheckedSteerLogins);
        else
          await withDatabaseShortRead(
            signal,
            (sql) => assertSteerLoginSessionsActive(sql, recheckedSteerLogins),
            getDatabase(),
          );
      }
      signal.throwIfAborted();
    }
    const teamEmployee = root.binding;
    const teamReturnTask = task.input.teamReturnToLead === true ? task : null;
    const protectTeamHistory = Boolean(
      wanted.teamHistorySubjects?.length || wanted.teamHistoryReturns?.length,
    );
    const protectedDisclosure =
      teamReturnTask !== null ||
      protectTeamHistory ||
      Boolean(wanted.returnFileProofIds?.length);
    const teamMemberTask =
      task.source === 'delegation' &&
      !teamReturnTask &&
      task.input.teamReturnAuthorization !== undefined;
    let subagentGrantRetry: ModelDispatchRetryBudget | undefined;
    async function assertPluginGrants(
      signal: AbortSignal,
      tx?: BusinessTransaction,
      readLockedPrincipal?: () => Promise<ContentPrincipal | null>,
      pinnedLoginDeadline?: number,
    ) {
      let assertSourcesCurrent: (() => void) | undefined;
      if (brandMediaAi) {
        if (tx) {
          await lockBrandMediaAiSettlement(tx, exactTaskId);
          const ticket = await assertBrandMediaAiTicket(
            tx,
            context,
            brandMediaAi,
            signal,
            session,
            exactTaskId,
          );
          assertSourcesCurrent = await readBrandMediaAiSourceDeadline(
            tx,
            ticket,
          );
        } else
          await getDatabase().begin((locked) =>
            assertBrandMediaAiTicket(
              locked,
              context,
              brandMediaAi,
              signal,
              session,
              exactTaskId,
            ),
          );
      }
      const readGrants = async (
        sql: BusinessTransaction,
        active: AbortSignal,
      ) => {
        if (wanted.brandMediaGrant) {
          const grant = await readAccountBrandMediaGrant(
            sql,
            teamEmployee,
            tx !== undefined,
          );
          if (grant !== wanted.brandMediaGrant) return denied();
          active.throwIfAborted();
        }
        if (wanted.brandMediaHistory) {
          const history = await authorizeAccountBrandMediaHistory(
            sql,
            context,
            teamEmployee,
            wanted.brandMediaHistory,
            tx !== undefined,
            readLockedPrincipal,
          );
          if (history.allowed.length !== wanted.brandMediaHistory.length)
            return denied();
          assertSourcesCurrent = history.assertCurrent;
          active.throwIfAborted();
        }
        if (wanted.subagentGrantEpoch) {
          active.throwIfAborted();
          // The transport may have slept since the last contended attempt.
          subagentGrantRetry?.assertCurrent();
          const grant = await readSubagentPluginGrant(
            sql,
            teamEmployee,
            tx !== undefined,
          ).catch((error: unknown) => {
            active.throwIfAborted();
            if (error instanceof SubagentPluginReadBusy) {
              if (!subagentGrantRetry) {
                const stop = new AbortController();
                const unavailable = Error(
                  'D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_UNAVAILABLE',
                  { cause: error },
                );
                const expiresAt = performance.now() + 1_500;
                subagentGrantRetry = {
                  signal: stop.signal,
                  assertCurrent() {
                    if (performance.now() >= expiresAt) throw unavailable;
                  },
                };
                setTimeout(() => stop.abort(unavailable), 1_500).unref();
              }
              registerModelDispatchRetryBudget(subagentGrantRetry);
              subagentGrantRetry.assertCurrent();
              throw new AccountAuthorityLeaseBusy(subagentGrantRetry);
            }
            throw error;
          });
          active.throwIfAborted();
          if (grant !== wanted.subagentGrantEpoch) return denied();
          subagentGrantRetry?.assertCurrent();
        }
        await assertTeamGrant(active, sql, tx);
      };
      if (tx) await readGrants(tx, signal);
      else if (
        wanted.brandMediaGrant ||
        wanted.brandMediaHistory ||
        wanted.subagentGrantEpoch ||
        wanted.teamGrantEpoch
      )
        await withDatabaseShortRead(signal, readGrants, getDatabase());
      const assertHistoryCurrent =
        tx && (wanted.teamHistorySubjects || wanted.teamHistoryReturns)
          ? await assertTeamHistory(signal, tx, pinnedLoginDeadline)
          : undefined;
      if (teamReturnTask && tx) {
        const pinned = firstWrite.getStore();
        if (
          pinned?.attempt !== attempt ||
          (!pinsTeamAdmission &&
            (!pinned.teamReturnPreferencePinned ||
              pinned.teamMutationVersion === undefined))
        )
          throw new AccountAuthorityLeaseBusy();
        try {
          const members = await assertAccountTeamReturn(
            tx,
            key,
            teamEmployee,
            teamReturnTask,
            signal,
            pinned.teamMutationVersion === undefined
              ? undefined
              : {
                  snapshot: pinned.teamReturnPreferenceSnapshot,
                  mutationVersion: pinned.teamMutationVersion,
                  signal: pinned.signal,
                },
          );
          if (members && verifyTeamReturnHistory) {
            const { teamEpoch, runId } = accountTeamReturnHistoryProof(
              teamReturnTask,
              members,
            );
            verifyTeamReturnHistory(
              teamEmployee.nativeSessionId,
              teamEpoch,
              runId,
            );
          }
        } catch (error) {
          if (
            error instanceof DEntryA2WriteFrozenError ||
            error instanceof NativePromptReprepare
          )
            throw new AccountAuthorityLeaseBusy();
          if (
            error instanceof DataAccessError &&
            error.code === 'authorization_denied'
          )
            return denied();
          throw error;
        }
      }
      const pinned = firstWrite.getStore();
      if (!assertHistoryCurrent && !pinned) return assertSourcesCurrent;
      return () => {
        pinned?.signal.throwIfAborted();
        assertHistoryCurrent?.();
        assertSourcesCurrent?.();
      };
    }
    async function withProtectedDelivery(
      signal: AbortSignal,
      write: (active: AbortSignal) => Promise<void>,
      allowSucceededTerminal = false,
    ) {
      const allowSucceeded = allowSucceededTerminal && kind === 'session-title';
      let written: Promise<void> | undefined;
      let publishing = false;
      let retrying = false;
      const canceled = new AbortController();
      using responseSignalLink = createLinkedAbortSignal([
        signal,
        canceled.signal,
      ]);
      const responseSignal = responseSignalLink.signal;
      try {
        await awaitAccountAuthorityRead(
          signal,
          async (reading, remainingMs) => {
            const warm = retrying;
            retrying = true;
            const queueResponse = async () => {
              const disconnected = new AbortController();
              const pinned = firstWrite.getStore()?.signal;
              using activeLink = createLinkedAbortSignal([
                reading,
                disconnected.signal,
                guest.revoked,
                ...(pinned ? [pinned] : []),
              ]);
              const active = activeLink.signal;
              let locked: Promise<void> | undefined;
              try {
                active.throwIfAborted();
                remainingMs();
                const transaction = getDatabase().begin((tx) => {
                  // A queued BEGIN can arrive after its caller stopped waiting.
                  active.throwIfAborted();
                  remainingMs();
                  return (locked = authorize(tx));
                });
                await waitForDEntryAccountRead(transaction, active).catch(
                  (error: unknown) => {
                    // Once authorization starts, join it and its COMMIT or
                    // ROLLBACK, even if the read deadline has since expired.
                    if (locked) return transaction;
                    throw error;
                  },
                );
              } catch (error) {
                disconnected.abort(error);
                if (publishing) canceled.abort(error);
                await Promise.allSettled([locked]);
                throw error;
              }

              async function authorize(tx: BusinessTransaction) {
                const remaining = remainingMs();
                const [settings] = await tx<{ lifetime: string }[]>`
                  with limits as materialized (
                    select setting as lifetime from pg_catalog.pg_settings
                    where name='transaction_timeout'
                  ) select lifetime,
                    set_config('transaction_timeout', least(nullif(lifetime::int, 0), ${remaining}::int)::text, true),
                    set_config('lock_timeout', ${String(Math.min(500, remaining))}, true),
                    set_config('statement_timeout', ${String(Math.min(1500, remaining))}, true)
                  from limits`;
                if (!settings) return denied();
                active.throwIfAborted();
                // A follow-up that consumed Team history has the same source
                // disclosure obligation as the original Team return.
                let assertCurrent: (() => void) | undefined;
                let deadline: number | undefined;
                if (teamReturnTask || teamMemberTask || protectTeamHistory) {
                  if (
                    !(await readPersonVmWakeRoster(
                      tx,
                      binding,
                      [identity],
                      'dispatch',
                    ))
                  )
                    return denied();
                  if (teamReturnTask)
                    assertCurrent = await lockAdmission(
                      active,
                      tx,
                      undefined,
                      allowSucceeded,
                      'delivery',
                    );
                  else if (protectTeamHistory) {
                    deadline = await lockTaskAdmission(
                      active,
                      tx,
                      allowSucceeded,
                      true,
                    );
                    assertCurrent = await lockPluginModelDispatch(
                      active,
                      tx,
                      undefined,
                      'delivery',
                      deadline,
                    );
                  } else await lockTaskAdmission(active, tx, allowSucceeded);
                }
                if (
                  protectTeamHistory &&
                  !teamReturnTask &&
                  !(await lockDEntryTeamHistoryDeliveryRoot(tx, teamEmployee))
                )
                  return denied();
                active.throwIfAborted();
                const [running] = await tx`select id from allrice_runs
            where id=${runId} and organization_id=${identity.organizationId}
              and workspace_id=${identity.workspaceId} and owner_id=${identity.personId}
              and ${allowSucceeded ? tx`state in ('running', 'succeeded')` : tx`state='running'`} for share`;
                if (!running) return denied();
                active.throwIfAborted();
                deadline ??= await readDEntryLoginDispatchDeadline(tx, context);
                await assertSkillContext(active, tx);
                await assertReturnFileContext(tx);
                active.throwIfAborted();
                remainingMs();
                // A published frame's commit receipt has its original
                // lifetime. Restore it before the synchronous enqueue.
                await tx`select set_config('transaction_timeout', ${settings.lifetime}, true),
                  set_config('lock_timeout', '500ms', true),
                  set_config('statement_timeout', '1500ms', true)`;
                active.throwIfAborted();
                assertCurrent?.();
                if (performance.now() >= deadline) return denied();
                remainingMs();
                publishing = true;
                // The gateway calls response.write synchronously. Join any
                // downstream drain after releasing the disclosure row locks.
                written = write(responseSignal);
                void written.catch(() => {});
              }
            };
            if (teamReturnTask || protectTeamHistory)
              await withTeamFirstWrite(reading, queueResponse, warm);
            else await queueResponse();
          },
          (error) =>
            !publishing &&
            (error instanceof DEntryA2WriteFrozenError ||
              accountAuthorityTemporarilyUnavailable(error)),
        );
      } catch (error) {
        canceled.abort(error);
        await Promise.allSettled([written]);
        throw error;
      }
      await written;
    }
    async function assertTeamGrant(
      signal: AbortSignal,
      sql: BusinessTransaction,
      tx?: BusinessTransaction,
    ) {
      if (!wanted.teamGrantEpoch) return;
      const locked = tx !== undefined;
      const access = wanted.teamDelegationOffered
        ? await readDEntryTeamAccess(sql, teamEmployee, locked)
        : undefined;
      if (access && !access.available) return denied();
      const grant = access
        ? builtInTurn
          ? access.epoch
          : access.legacy
        : builtInTurn || builtInReturn
          ? await readDEntryTeamEpoch(sql, teamEmployee, locked)
          : await readTeamTaskPluginGrant(sql, teamEmployee, locked);
      if (grant !== wanted.teamGrantEpoch) return denied();
      if (tx) {
        if (
          !pinsTeamAdmission &&
          !(await lockTeamTaskEmployee(tx, teamEmployee))
        )
          return denied();
        const pinned = firstWrite.getStore();
        // All Team first-writes (scheduled and interactive) verify the Guest
        // preference outside PG and hold the Guest pinWritePreference fence +
        // per-employee seqlock. Never issue a remote Guest RPC while holding PG locks.
        if (
          pinned?.attempt !== attempt ||
          (!pinsTeamAdmission &&
            readTeamReturnPreference?.checkReady &&
            !pinned.teamGrantPreferencePinned) ||
          (pinned.teamMutationVersion !== undefined &&
            readTeamTaskEmployeeVersion(teamEmployee) !==
              pinned.teamMutationVersion)
        )
          throw new AccountAuthorityLeaseBusy();
        pinned.signal.throwIfAborted();
        await assertFirstWriteRecipient(signal, tx);
      }
      signal.throwIfAborted();
    }
    async function assertFirstWriteRecipient(
      signal: AbortSignal,
      tx: BusinessTransaction,
    ) {
      using checkingLink = createLinkedAbortSignal([signal], {
        timeoutMs: 1_000,
      });
      const checking = checkingLink.signal;
      const current = await recheckAttempt(context, checking, tx);
      checking.throwIfAborted();
      if (
        current?.id !== attempt?.id ||
        current?.recipient !== wanted.recipient
      )
        return denied();
    }
    async function assertTeamHistory(
      signal: AbortSignal,
      tx: BusinessTransaction,
      pinnedLoginDeadline?: number,
    ) {
      const epoch = wanted.teamGrantEpoch;
      if (!epoch) return denied();
      try {
        return await lockAccountTeamHistory(
          tx,
          key,
          teamEmployee,
          epoch,
          {
            subjects: wanted.teamHistorySubjects,
            returns: wanted.teamHistoryReturns,
          },
          signal,
          {
            deny: denied,
            currentLoginSessionId: acceptedTask.loginSessionId ?? undefined,
            pinnedLoginDeadline:
              acceptedTask.loginSessionId === context.sessionId
                ? pinnedLoginDeadline
                : undefined,
            exclude: (kind, id) =>
              excludeTeamHistory?.(
                teamEmployee.nativeSessionId,
                epoch,
                kind,
                id,
              ),
          },
        );
      } catch (error) {
        if (error instanceof DEntryA2WriteFrozenError)
          throw new AccountAuthorityLeaseBusy();
        throw error;
      }
    }
    await assertPluginGrants(active);
    async function assertAdmission(
      signal: AbortSignal,
      tx?: BusinessTransaction,
      allowSucceededTerminal = false,
    ) {
      if (ordinaryHuman && !tx) {
        // Permit retirement can queue for the VM while another lane persists
        // its native schedule. Let this exact VM/Host proof wait through that
        // window within the admission budget. This transaction only reads.
        const timeoutMs = 2_000;
        const deadline = performance.now() + timeoutMs;
        using proof = createLinkedAbortSignal([signal, guest.revoked], {
          timeoutMs,
        });
        const active = proof.signal;
        assertLocalHostLifetime(active);
        const reading = getDatabase().begin(async (tx) => {
          assertLocalHostLifetime(active);
          const remaining = Math.floor(deadline - performance.now());
          if (remaining <= 0)
            throw new DOMException(
              'Model admission proof deadline',
              'TimeoutError',
            );
          const budget = String(remaining);
          await tx`select set_config('lock_timeout', ${budget}, true),
            set_config('statement_timeout', ${budget}, true),
            set_config('transaction_timeout', ${budget}, true)`;
          assertLocalHostLifetime(active);
          await assertDEntryAccountHostWriter(tx, key, true);
          assertLocalHostLifetime(active);
          await boundBusinessFirstWrite(tx);
          await assertReadyHost(active, tx);
          await assertTask(active, tx, allowSucceededTerminal);
        });
        // A cancelled checkout is still owned by postgres. Its callback
        // checks the closed proof before issuing any SQL on that connection.
        await waitForDEntryAccountRead(reading, active);
        assertLocalHostLifetime(active);
        return;
      }
      await assertHostCurrent(signal, tx);
      await assertTask(signal, tx, allowSucceededTerminal);
    }
    async function lockTaskAdmission(
      signal: AbortSignal,
      tx: BusinessTransaction,
      allowSucceededTerminal = false,
      pinSteerLogins = false,
    ) {
      // Keep the exact admitted task and Guest pinned on this transaction.
      // The original model recipient may already be released by tool time.
      using activeLink = createLinkedAbortSignal([signal, guest.revoked]);
      const active = activeLink.signal;
      active.throwIfAborted();
      await assertDEntryAccountHostWriter(tx, key, true);
      return assertTask(active, tx, allowSucceededTerminal, pinSteerLogins);
    }
    async function lockVocationalAdmission(
      signal: AbortSignal,
      tx: BusinessTransaction,
    ) {
      await lockTaskAdmission(signal, tx, false);
    }
    async function assertReturnFileContext(
      tx: BusinessTransaction,
      refuse = denied,
    ) {
      const fileProofs = wanted.returnFileProofIds;
      if (
        fileProofs &&
        (await readDEntryReturnFileProofs(tx, root.binding, fileProofs, true))
          .length !== fileProofs.length
      )
        return refuse();
    }

    async function assertSkillContext(
      signal: AbortSignal,
      tx: BusinessTransaction,
      refuse = denied,
    ) {
      if (!wanted.skillHistoryFence) return;
      try {
        if (
          !(await matchesSkillDispatchFence(
            session,
            wanted.skillHistoryFence,
            signal,
            tx,
          ))
        )
          return refuse();
      } catch (error) {
        if (
          error instanceof SkillAuthorityError &&
          error.reason === 'lock_busy'
        )
          throw new AccountAuthorityLeaseBusy();
        throw error;
      }
    }
    async function lockPluginModelDispatch(
      signal: AbortSignal,
      tx: BusinessTransaction,
      readLockedPrincipal?: () => Promise<ContentPrincipal | null>,
      phase: 'first-write' | 'delivery' = 'first-write',
      pinnedLoginDeadline?: number,
    ) {
      const pinned = wanted.managed ? firstWrite.getStore() : undefined;
      if (wanted.managed && (!pinned || pinned.attempt !== attempt))
        return denied();
      pinned?.signal.throwIfAborted();
      const assertCurrent = await assertPluginGrants(
        signal,
        tx,
        readLockedPrincipal,
        pinnedLoginDeadline,
      );
      if (teamReturnTask && !wanted.teamGrantEpoch)
        await assertFirstWriteRecipient(signal, tx);
      // The Guest's catalog result is only a proposal. Compare it while
      // holding the relevant SQL locks through the existing socket gate.
      if (phase === 'first-write') {
        await assertSkillContext(signal, tx);
        await assertReturnFileContext(tx);
      }
      if (!pinned) return assertCurrent;
      return () => {
        pinned.signal.throwIfAborted();
        assertCurrent?.();
      };
    }
    async function lockAdmission(
      signal: AbortSignal,
      tx: BusinessTransaction,
      readLockedPrincipal?: () => Promise<ContentPrincipal | null>,
      allowSucceededTerminal = false,
      phase: 'first-write' | 'delivery' = 'first-write',
    ) {
      using authorization = createLinkedAbortSignal([signal, guest.revoked]);
      const active = authorization.signal;
      await lockTaskAdmission(active, tx, allowSucceededTerminal);
      const assertCurrent = await lockPluginModelDispatch(
        active,
        tx,
        readLockedPrincipal,
        phase,
      );
      if (!assertCurrent) return;
      return () => {
        signal.throwIfAborted();
        guest.revoked.throwIfAborted();
        assertCurrent();
      };
    }
    const dispatchProofSessions: typeof sessions = {
      ...proofSessions,
      async inspect(id, workspaceId, signal) {
        const prepared = preparedFirstWrite.getStore();
        if (
          prepared?.attempt === attempt &&
          prepared.inspectedSession &&
          prepared.inspectedSession.id === id &&
          prepared.inspectedSession.workspaceId === workspaceId
        ) {
          using linked = createLinkedAbortSignal([signal, prepared.signal]);
          await assertHostCurrent(linked.signal);
          if (prepared.scheduleWriteCurrent?.() === false)
            throw new AccountAuthorityLeaseBusy();
          return prepared.inspectedSession.observation;
        }
        return proofSessions.inspect(id, workspaceId, signal);
      },
    };
    const business = createProductionDEntryBusiness({
      host: binding,
      lifetime: guest.revoked,
      session: dispatchProofSessions,
      sessionForDispatch: () => ({
        ...sessions,
        async inspect(id, workspaceId, signal) {
          // Never issue a remote Guest sessions.inspect RPC inside an open PG
          // transaction. Consume only the out-of-PG prepared first-write snapshot.
          const prepared = preparedFirstWrite.getStore();
          const pinned = firstWrite.getStore();
          if (
            prepared?.attempt !== attempt ||
            (messages && pinned?.attempt !== attempt) ||
            !prepared.inspectedSession ||
            prepared.inspectedSession.id !== id ||
            prepared.inspectedSession.workspaceId !== workspaceId
          )
            throw new AccountAuthorityLeaseBusy();
          using activeLink = createLinkedAbortSignal(
            pinned?.attempt === attempt
              ? [signal, prepared.signal, pinned.signal]
              : [signal, prepared.signal],
          );
          assertLocalHostLifetime(activeLink.signal);
          if (prepared.scheduleWriteCurrent?.() === false)
            throw new AccountAuthorityLeaseBusy();
          // production-dentry-business.ts:224 already pinned the VM/Host
          // rows on this tx via assertAdmission before calling assertPreset.
          return prepared.inspectedSession.observation;
        },
      }),
      assertHostCurrent: assertAdmission,
      withHostWriter: (write, signal) =>
        store.withModelIssueWriter(key, write, signal),
      proof: {
        async assertSource(
          actual,
          selected,
          signal,
          tx,
          allowSucceededTerminal,
        ) {
          if (
            actual !== request.source ||
            selected.nativeSessionId !== session.nativeSessionId
          )
            return denied();
          // The ordinary path did this before reading the native preset
          // and repeats it under locks before using the result.
          if (!ordinaryHuman || tx)
            await assertAdmission(signal, tx, allowSucceededTerminal);
          if (messages) {
            const prepared = preparedFirstWrite.getStore();
            if (prepared?.attempt === attempt) {
              using activeLink = createLinkedAbortSignal([
                signal,
                prepared.signal,
              ]);
              assertLocalHostLifetime(activeLink.signal);
              if (prepared.scheduleWriteCurrent?.() === false)
                throw new AccountAuthorityLeaseBusy();
              if (!tx) await assertHostCurrent(activeLink.signal);
            } else if (tx) {
              // Never perform remote Guest schedule/catalog or history I/O
              // inside an open PG transaction.
              throw new AccountAuthorityLeaseBusy();
            } else {
              await assertOwnerSchedule(
                guest,
                (active) => assertHostCurrent(active),
                session.nativeSessionId,
                messages,
                signal,
              );
            }
          }
        },
        async assertBuiltinModule(module, _scope, _tx, signal) {
          await modules.require(
            {
              moduleId: module === 'memory' ? 'employee-memory' : module,
              context,
              identity,
            },
            signal,
          );
        },
        async assertScheduleAdmission() {
          return denied();
        },
      },
    });
    // A human root can carry the current subagent tool grant without being
    // a delegated or relayed turn. The grant still has its own first-write
    // lock and is checked again in the final observational snapshot.
    ordinaryHuman =
      kind === 'assistant' &&
      request.source.kind === 'human' &&
      !parent &&
      !rootRelay &&
      !messages &&
      !teamReturnTask &&
      !wanted.teamGrantEpoch &&
      !wanted.teamHistorySubjects &&
      !wanted.teamHistoryReturns &&
      !wanted.brandMediaGrant;
    const admitted = new WeakSet<NativeModelBusinessAdmission>();
    const sessionGate = createDEntryEmployeeSessionGate(proofSessions);

    async function withModelEvidence<T>(
      bound: NativeModelBusinessAdmission,
      signal: AbortSignal,
      persisted: boolean,
      read: (tx: BusinessTransaction, signal: AbortSignal) => Promise<T>,
    ) {
      if (!admitted.has(bound)) return denied();
      using proof = createLinkedAbortSignal([
        signal,
        guest.revoked,
        ...(taskRuntimeRevoked ? [taskRuntimeRevoked] : []),
      ]);
      const active = proof.signal;
      // Check the live native preset before entering PG. Inside the
      // transaction the canonical A5 gate must reproduce its exact binding.
      await assertHostCurrent(active);
      await sessionGate.assertPreset(session, active);
      const value = await withDEntryBusinessAuthority(
        request,
        active,
        async (scope, tx, current) => {
          if (
            !isDeepStrictEqual(scope.origin.session, session) ||
            scope.origin.rootNativeSessionId !==
              bound.root.rootNativeSessionId ||
            scope.currentEmployeeRelease !== bound.call.employeeRelease
          )
            return denied();
          await assertAdmission(current, tx);
          if (persisted)
            await assertDEntryBusinessRunOrigin(
              tx,
              scope,
              bound.call.execution.runId,
              request.source,
            );
          const value = await read(tx, current);
          assertLocalHostLifetime(current);
          return value;
        },
      );
      assertLocalHostLifetime(active);
      return value;
    }

    async function readAttemptWithModelEvidence(
      bound: NativeModelBusinessAdmission,
      signal: AbortSignal,
      readExecution?: (
        tx: BusinessTransaction,
        signal: AbortSignal,
      ) => Promise<void>,
    ) {
      if (readExecution)
        await withModelEvidence(bound, signal, true, readExecution);
      else {
        if (!admitted.has(bound)) return denied();
        // The reference is still being issued. Its later prepare step owns
        // the A5 locks, while this observation needs the live Host and login.
        await readAttemptHostAndLogin(signal, async () => {});
      }
      // The enclosing authorization must pair this current recipient read
      // with a fresh Host and login snapshot after revalidating the route.
      return guest.readNativeAttemptFor(
        bound.call.context,
        address,
        signal,
        kind,
        async (active) => assertLocalHostLifetime(active),
      );
    }

    function readAttemptHostAndLogin<T>(
      signal: AbortSignal,
      read: (tx: BusinessTransaction, signal: AbortSignal) => Promise<T>,
    ) {
      return readHostEvidence(signal, async (tx, active) => {
        await requireCurrentWorkspaceWriteAuthority(
          context,
          session.workspaceId,
          tx,
        );
        await assertSteerLoginSessionsActive(tx, steerLoginSessionIds);
        if (
          wanted.subagentGrantEpoch &&
          (await readSubagentPluginGrant(tx, teamEmployee, false, active)) !==
            wanted.subagentGrantEpoch
        )
          return denied();
        assertLocalHostLifetime(active);
        return read(tx, active);
      });
    }

    async function bind(call: ModelCallBinding, signal: AbortSignal) {
      const original = await business.bindModel(request, call, signal);
      if (!ordinaryHuman) return original;
      const bound: NativeModelBusinessAdmission = {
        ...original,
        async assertCanIssue(active) {
          await withModelEvidence(bound, active, false, async () => {});
        },
        async assertCurrent(active, transaction) {
          if (transaction) return original.assertCurrent(active, transaction);
          await withModelEvidence(bound, active, true, async () => {});
        },
      };
      admitted.add(bound);
      return bound;
    }

    const adoptedReturn = attempt.observation?.teamReturn;
    const teamReturnVocational =
      teamReturnTask &&
      origin.kind === 'delegation' &&
      kind === 'assistant' &&
      !brandMediaAi &&
      !parent &&
      !rootRelay &&
      !teamRelay &&
      !goal &&
      !messages &&
      !attempt.delegated &&
      attempt.prompts.length === 1 &&
      prompted &&
      adoptedReturn &&
      attempt.observation?.vocationalToolVersions?.length &&
      attempt.observation.proofState === 'adopted' &&
      !attempt.observation.human &&
      isDeepStrictEqual(adoptedReturn.occurrence, prompted) &&
      prompted.messageId === messageId &&
      prompted.turn === attempt.turn &&
      origin.issuer.runId !== runId &&
      origin.issuer.nativeSessionId === session.nativeSessionId &&
      origin.issuer.callId === dEntryTeamReturnRequestId(origin.issuer.runId) &&
      prompted.requestId === origin.issuer.callId &&
      runId === task.id
        ? {
            authority: DEntryTeamReturnToolAuthoritySchema.parse({
              issuer: origin.issuer,
              authorization: task.input.teamReturnAuthorization,
              messageId,
              memberIds: task.input.teamReturnDisclosedMemberIds,
            }),
            readPrompt: (signal: AbortSignal) =>
              guest.accountMemoryPrompt?.(prompted, signal),
            async prepareLock(signal: AbortSignal) {
              const preference = await prepareAccountTeamReturnPreference(
                teamEmployee,
                teamReturnTask,
                signal,
                readTeamReturnPreference,
              );
              const lock: NonNullable<
                DEntryDataAction['lockTeamReturn']
              > = async (tx, active, delivery) => {
                guest.revoked.throwIfAborted();
                taskRuntimeRevoked?.throwIfAborted();
                await assertAccountTeamReturn(
                  tx,
                  key,
                  teamEmployee,
                  teamReturnTask,
                  active,
                  preference,
                  false,
                  delivery,
                );
                const refuse = () => {
                  throw new RuntimePolicyError(
                    'd_entry_tool_authority_unavailable',
                  );
                };
                await assertSkillContext(active, tx, refuse);
                await assertReturnFileContext(tx, refuse);
                guest.revoked.throwIfAborted();
                taskRuntimeRevoked?.throwIfAborted();
              };
              return lock;
            },
          }
        : undefined;

    const readMemoryPrompt =
      kind === 'assistant' &&
      origin.kind === 'human' &&
      !brandMediaAi &&
      !messages &&
      !rootRelay &&
      prompted &&
      attempt.observation?.proofState === 'adopted'
        ? (signal: AbortSignal) => guest.accountMemoryPrompt?.(prompted, signal)
        : undefined;
    const memoryPrompt = wanted.managed
      ? undefined
      : await readMemoryPrompt?.(active);
    active.throwIfAborted();
    return {
      identity,
      context,
      loginSessionId: task.loginSessionId ?? undefined,
      liveDisclosureLoginIds:
        protectedDisclosure && context.sessionId
          ? [context.sessionId, ...steerLoginSessionIds]
          : undefined,
      offerModelRoute: pinnedModel?.route,
      vocationalSource: task.loginSessionId
        ? {
            instanceId: key.instanceId,
            leaseEpoch: key.leaseEpoch,
            generation: key.generation,
            taskId: exactTaskId,
            taskClaimId: exactClaimId,
            loginSessionId: task.loginSessionId,
          }
        : undefined,
      requiresCompleteModelRequest: Boolean(
        wanted.brandMediaGrant || wanted.brandMediaHistory,
      ),
      brandMediaAi: Boolean(brandMediaAi),
      session,
      root: root.binding,
      rootNativeSessionId: root.binding.nativeSessionId,
      requestId: prompted?.requestId ?? messageId,
      guest,
      taskRuntimeRevoked,
      openAiSolHigh,
      attempt,
      messages,
      scheduleTurn,
      goal,
      scheduledOnly: Boolean(scheduledOnly),
      toolDelegation: task.source === 'delegation',
      ...(teamReturnTask &&
        kind === 'assistant' && {
          teamReturnReport: {
            messageId,
            text: readAccountTeamReturnModelText(teamReturnTask),
            disclosure: accountTeamReturnHistoryProof(teamReturnTask),
          },
        }),
      ...(teamRelay && { teamRootRelay: true as const }),
      ...(rootRelay && { rootRelay: true as const }),
      subagentGrantEpoch: wanted.subagentGrantEpoch,
      address,
      assertHostCurrent,
      assertAdmission,
      lockAdmission,
      lockVocationalAdmission,
      lockPluginModelDispatch:
        wanted.managed ||
        brandMediaAi ||
        teamReturnTask ||
        teamMemberTask ||
        wanted.teamGrantEpoch ||
        wanted.brandMediaGrant ||
        wanted.brandMediaHistory ||
        wanted.subagentGrantEpoch ||
        wanted.skillHistoryFence ||
        wanted.returnFileProofIds?.length
          ? async (...args: Parameters<typeof lockPluginModelDispatch>) => {
              if (teamMemberTask) await lockTaskAdmission(args[0], args[1]);
              return lockPluginModelDispatch(...args);
            }
          : undefined,
      withTeamReturnDelivery: teamReturnTask
        ? withProtectedDelivery
        : undefined,
      withDelegationDelivery: teamMemberTask
        ? withProtectedDelivery
        : undefined,
      withTeamHistoryDelivery:
        protectTeamHistory && !teamReturnTask
          ? withProtectedDelivery
          : undefined,
      withSkillDelivery:
        (wanted.skillHistoryFence || wanted.returnFileProofIds?.length) &&
        !teamReturnTask
          ? withProtectedDelivery
          : undefined,
      withPreparedScheduleWrite: messages
        ? async (signal: AbortSignal, write: () => Promise<void>) => {
            const ids = new Set(
              messages.flatMap(({ scheduleIds }) => scheduleIds),
            );
            const guardLife = new AbortController();
            using activeLink = createLinkedAbortSignal([
              signal,
              guardLife.signal,
            ]);
            const active = activeLink.signal;
            try {
              const scheduleWriteCurrent = guest.scheduleWriteGuard?.(
                session.nativeSessionId,
                ids,
                guardLife.signal,
              );
              if (!scheduleWriteCurrent) denied();
              if (scheduleWriteCurrent() === false)
                throw new AccountAuthorityLeaseBusy();
              await withPreparedOwnerSchedule(
                guest,
                (checking) => assertHostCurrent(checking),
                session.nativeSessionId,
                messages,
                active,
                async () => {
                  if (scheduleWriteCurrent() === false)
                    throw new AccountAuthorityLeaseBusy();
                  const observation = await sessions.inspect(
                    session.nativeSessionId,
                    session.nativeWorkspaceId,
                    active,
                    (checking) => assertHostCurrent(checking),
                    true,
                  );
                  if (scheduleWriteCurrent() === false)
                    throw new AccountAuthorityLeaseBusy();
                  await preparedFirstWrite.run(
                    {
                      attempt,
                      scheduleWriteCurrent,
                      signal: active,
                      inspectedSession: {
                        id: session.nativeSessionId,
                        workspaceId: session.nativeWorkspaceId,
                        observation,
                      },
                    },
                    write,
                  );
                },
              );
            } finally {
              guardLife.abort();
            }
          }
        : undefined,
      withPreparedFirstWrite: !messages
        ? async <T>(
            signal: AbortSignal,
            write: () => Promise<T>,
          ): Promise<T> => {
            const scope = new AbortController();
            using activeLink = createLinkedAbortSignal([signal, scope.signal]);
            const active = activeLink.signal;
            try {
              const observation = await sessions.inspect(
                session.nativeSessionId,
                session.nativeWorkspaceId,
                active,
                (checking) => assertHostCurrent(checking),
                true,
              );
              return await preparedFirstWrite.run(
                {
                  attempt,
                  signal: active,
                  inspectedSession: {
                    id: session.nativeSessionId,
                    workspaceId: session.nativeWorkspaceId,
                    observation,
                  },
                },
                write,
              );
            } finally {
              scope.abort();
            }
          }
        : undefined,
      readPreparedScheduleWrite: messages
        ? () => {
            const prepared = preparedFirstWrite.getStore();
            return prepared?.attempt === attempt ? prepared : undefined;
          }
        : undefined,
      withTeamFirstWrite:
        wanted.managed || wanted.teamGrantEpoch || messages || teamReturnTask
          ? withTeamFirstWrite
          : undefined,
      assertManagedAttempt: wanted.managed ? assertManagedAttempt : undefined,
      readAttempt: recheckAttempt,
      withModelEvidence: ordinaryHuman ? withModelEvidence : undefined,
      ordinaryAttemptEvidence: ordinaryHuman
        ? {
            read: readAttemptWithModelEvidence,
            readHostAndLogin: readAttemptHostAndLogin,
          }
        : undefined,
      memoryPrompt,
      teamReturnVocational,
      readManagedMemoryPrompt: wanted.managed ? readMemoryPrompt : undefined,
      execution: {
        runId,
        executionId: scheduledRunId([runId, kind, attempt.id]),
      },
      bind,
    };
  };
}
