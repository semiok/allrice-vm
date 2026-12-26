import type { McpModelHistoryPin } from '@allrice/contracts/d-entry-model-disclosure-wire';
import {
  lockMcpRuntimeConnections,
  mcpDisclosureKey,
  mcpServiceScope,
  readMcpRuntimeDisclosure,
} from '@allrice/database/mcp-services';
import { deliverAccountModel } from './account-model-delivery.js';
import { assertTeamModelGrant } from './account-model-team.js';
import {
  assertMaterialModelHistory,
  assertReturnFileHistory,
  assertSkillModelHistory,
  assertTeamModelHistory,
} from './account-model-history.js';
import { createAccountSubagentModelCheck } from './account-model-subagent.js';
import {
  createTeamFirstWrite,
  prepareAccountFirstWrite,
  type AccountFirstWriteProof,
  type AccountPreparedFirstWrite,
} from './account-model-first-write.js';
import { readAccountTaskModelSelection } from '../../native-web/account-model-selection.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  accountModelCapabilities,
  accountModelCapabilitySource,
  assertExactModelAttempt,
  denied,
  type AccountModelSelection,
} from './account-model-evidence.js';
export type { AccountModelEvidenceReader } from './account-model-evidence.js';

import {
  DEntryDelegationOriginSchema,
  DEntryDraftSkillsSchema,
  dEntryDraftSkillsKey,
  dEntryDelegatedFileProofId,
  DEntryGoalModelReceiptSchema,
  DEntryTeamReturnAuthorizationSchema,
  DEntryTeamReturnToolAuthoritySchema,
  isNativeContinuationRequest,
  readDEntryAdmittedTeamIntent,
  readBuiltInDelegationEvidence,
  readModelDeliverableMention,
  sameDEntryAccountHost,
  sameDEntryAccountVm,
  type ContentPrincipal,
  type ModelSourceHistoryProof,
  type DEntryGoalModelReceipt,
  type RequestContext,
} from '@allrice/contracts';
import {
  assertDEntryBusinessRunOrigin,
  assertDEntryAccountHostWriter,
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
  readAdmittedSteers,
  readSteeredInto,
  readCurrentWorkspaceWriteContext,
  readDEntryEmployeeSessionOrigin,
  readDEntryEmployeeSessionRoot,
  readDEntryLoginDispatchDeadline,
  readDEntryLoginDispatchDeadlines,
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
import { readSubagentPluginGrant } from '@allrice/database/subagent-plugin';
import { createDEntryEmployeeSessionGate } from '@allrice/d-entry-principal/policy';
import { type ModelCallBinding } from '@allrice/model-gateway';
import {
  createLinkedAbortSignal,
  PostgresPersonVmStore,
  type PersonVmBinding,
} from '@allrice/person-vm';
import type { SessionAddress } from '@deepseek-ai/dsh-api-session-controller/types';
import { SessionId } from '@deepseek-ai/dsh-session';
import type { NativeModelAttemptKind } from '../../native-web/owner.js';
import {
  boundBusinessFirstWrite,
  createProductionDEntryBusiness,
  type BusinessTransaction,
  type NativeModelBusinessAdmission,
} from '../production-dentry-business.js';
import {
  assertOwnerSchedule,
  scheduledRunId,
} from '../production-scheduled-model.js';
import { AccountAuthorityLeaseBusy } from './authority-read.js';
import {
  accountTeamReturnHistoryProof,
  assertAccountTeamReturn,
  prepareAccountTeamReturnPreference,
  readAccountTeamReturnModelText,
} from '../../native-web/account-team-return-authority.js';
import { NativePromptReprepare } from '../../native-web/employee-session-authority.js';
import { readAccountMemberDelegationGrant } from '../../native-web/account-host/tasks.js';
import { accountTaskContinuationCut } from '../../native-web/account-task-observer.js';
import { sameManagedRecipient } from '../native-model-turn/managed-stream.js';
import type {
  AccountModelAdmissionStage,
  ProductionAccountModelOwner,
} from './contracts.js';

const modules = createApplicationBuiltinModuleAuthority('worker');
/** Model ingress uses native attempt/recipient proof and the account's A1/A3/A4
 * evidence before passing the same immutable source to A5 and the gateway. */
export function createProductionAccountModel(
  owner: ProductionAccountModelOwner,
) {
  const firstWrite = new AsyncLocalStorage<AccountFirstWriteProof>();
  const preparedFirstWrite = new AsyncLocalStorage<AccountPreparedFirstWrite>();
  const store = createDEntryAccountHostStore(undefined, undefined, {
    requireCutover: true,
  });
  const queue = createDEntryTaskQueue(undefined, store, {
    requireCutover: true,
  });
  return async function authorize(
    binding: PersonVmBinding,
    wanted: AccountModelSelection,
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
      platformApi,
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
    const capabilities = accountModelCapabilities(wanted);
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
        (goalInput || messages || capabilities.grant || wanted.managed)) ||
      (!goalInput && !messages && attempt.prompts.length < 1) ||
      (parent
        ? !allInherited
        : !rootRelay && attempt.inheritedPromptIndexes.length !== 0)
    )
      return denied();
    const prompted = attempt.prompts[0];
    if (
      capabilities.grant &&
      (parent ||
        rootRelay ||
        teamChild ||
        goalInput ||
        messages ||
        !prompted ||
        hasExtraPrompts ||
        kind === 'session-title')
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

    const continuedTurns = attempt.continuedTurns;
    const continuedPromptMessageIds: string[] = [];
    if (continuedTurns) {
      const retry = accountTaskContinuationCut(task);
      if (
        !retry ||
        !prompted ||
        retry.scopeId !== prompted.scopeId ||
        parent ||
        rootRelay ||
        kind === 'session-title' ||
        wanted.managed
      )
        return denied();
      // The historical occurrence is for file input only. The current retry
      // retains its own admission and supplies the current file authority.
      const priorIds = continuedTurns.flat().map(({ requestId }) => requestId);
      const issued = await readHostEvidence(
        active,
        (tx) => tx<
          {
            id: string;
            input: Record<string, unknown>;
            request_id: string;
            native_message_id: string;
            native_attempt_id: string;
            native_operation: string;
            native_cursor: string;
            state: string;
          }[]
        >`select id,input,request_id,native_message_id,
          native_attempt_id,native_operation,native_cursor,state
        from allrice_d_entry_task_queue
        where person_id=${root.binding.personId} and organization_id=${root.binding.organizationId}
          and vm_id=${root.binding.vmId} and workspace_id=${root.binding.workspaceId}
          and employee_instance_id=${root.binding.employeeInstanceId} and thread_id=${root.binding.threadId}
          and native_session_id=${root.binding.nativeSessionId}
          and request_id=any(${priorIds}::text[])
          and source='prompt' and state in ('failed','succeeded') and login_session_id is not null
          and native_receipt_id=native_message_id
          and native_cursor<${task.attempt?.cursor ?? attempt.cursor}`,
      );
      const rows = new Map(issued.map((row) => [row.request_id, row]));
      if (rows.size !== priorIds.length) return denied();
      for (const [i, round] of continuedTurns.entries()) {
        const [original, ...steers] = round;
        const root = original && rows.get(original.requestId);
        const originalRetry = isNativeContinuationRequest(root?.input.request);
        const inheritedRetry = i > 0;
        if (
          !root ||
          root.state !== 'failed' ||
          root.native_message_id !== original.messageId ||
          originalRetry !== inheritedRetry ||
          (root.native_operation === 'dispatch'
            ? root.native_attempt_id !== original.scopeId
            : root.native_operation !== 'resume' ||
              (originalRetry &&
                root.input.nativeDispatchScopeId !== original.scopeId))
        )
          return denied();
        if (!originalRetry) continuedPromptMessageIds.push(original.messageId);
        const allowed = readAdmittedSteers(root.input);
        for (const steer of steers) {
          const row = rows.get(steer.requestId);
          const target = row && readSteeredInto(row.input);
          if (
            !row ||
            row.state !== 'succeeded' ||
            row.native_message_id !== steer.messageId ||
            row.native_attempt_id !== steer.scopeId ||
            target?.taskId !== root.id ||
            target.messageId !== steer.messageId ||
            target.cursor !== Number(row.native_cursor) ||
            // A4 binds the admitted actor to the steer scope on the target
            // task. The steer row keeps the login that first queued it.
            !allowed.some(
              (entry) =>
                entry.taskId === row.id &&
                entry.requestId === steer.requestId &&
                entry.scopeId === steer.scopeId,
            )
          )
            return denied();
          continuedPromptMessageIds.push(steer.messageId);
        }
      }
    }

    function verifyAdmittedSteers(
      targetTask: NonNullable<typeof task>,
    ): string[] {
      if (!hasExtraPrompts) return [];
      if (
        targetTask.source !== 'prompt' ||
        accountModelCapabilitySource(targetTask.input) !== undefined ||
        targetTask.input.teamReturnToLead === true
      )
        return denied();
      if (
        kind === 'assistant' &&
        !parent &&
        !rootRelay &&
        !accountTaskContinuationCut(targetTask) &&
        (attempt?.observation?.proofState !== 'adopted' ||
          !adoption ||
          !isDeepStrictEqual(
            attempt.observation.originalHuman?.occurrence,
            prompted,
          ) ||
          (adoption.kind === 'ordinary-human-message'
            ? !isDeepStrictEqual(adoption.occurrence, prompted)
            : !extraPrompts.some((extra) =>
                isDeepStrictEqual(extra, adoption.occurrence),
              )))
      )
        return denied();
      const admitted = readAdmittedSteers(targetTask.input);
      const seenScopes = new Set([prompted?.scopeId]);
      const seenRequests = new Set([prompted?.requestId]);
      const seenMessages = new Set([prompted?.messageId]);
      const extraLogins = new Set<string>();
      for (const extra of extraPrompts) {
        if (
          typeof extra.scopeId !== 'string' ||
          !extra.scopeId ||
          seenScopes.has(extra.scopeId) ||
          seenRequests.has(extra.requestId) ||
          seenMessages.has(extra.messageId)
        )
          return denied();
        const match = admitted.find(
          (entry) =>
            entry.requestId === extra.requestId &&
            entry.scopeId === extra.scopeId,
        );
        if (!match) return denied();
        seenScopes.add(extra.scopeId);
        seenRequests.add(extra.requestId);
        seenMessages.add(extra.messageId);
        if (match.loginSessionId !== targetTask.loginSessionId) {
          extraLogins.add(match.loginSessionId);
        }
      }
      return [...extraLogins];
    }
    if (
      prompted &&
      kind === 'assistant' &&
      !parent &&
      !rootRelay &&
      !messages &&
      !accountTaskContinuationCut(task) &&
      attempt.observation?.proofState === 'competing-inbox-input'
    )
      return denied();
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
    const draftSkills =
      kind === 'assistant' &&
      !parent &&
      !rootRelay &&
      attempt.priorAssistantSequence === undefined &&
      task.source === 'prompt'
        ? DEntryDraftSkillsSchema.optional().parse(
            task.input[dEntryDraftSkillsKey],
          )
        : undefined;
    if (draftSkills && !wanted.skillHistoryFence) return denied();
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
      assertExactModelAttempt(attempt!, current, wanted.recipient);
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
    const specialSource = Boolean(
      task.input.teamReturnToLead ||
      parent ||
      rootRelay ||
      messages ||
      goalInput,
    );
    const capability = await capabilities.prepare({
      source: accountModelCapabilitySource(task.input),
      context,
      identity,
      session,
      taskId: exactTaskId,
      signal: active,
      human: request.source.kind === 'human',
      special: specialSource,
      kind,
    });
    const materialHistory = capabilities.material;
    const admitsMaterialSources =
      !capability?.isolated &&
      !specialSource &&
      kind !== 'session-title' &&
      task.source === 'prompt' &&
      request.source.kind === 'human';
    const acceptsCurrentMaterial =
      admitsMaterialSources && kind === 'assistant';
    if (materialHistory) {
      if (!admitsMaterialSources) return denied();
      const sourceModules = new Set(
        materialHistory.map((proof) =>
          readModelDeliverableMention(proof)
            ? ('deliverables' as const)
            : ('enterprise-materials' as const),
        ),
      );
      for (const moduleId of sourceModules)
        await modules.require({ moduleId, context, identity }, active);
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
    const withTeamFirstWrite = createTeamFirstWrite({
      firstWrite,
      pinsTeamAdmission,
      wanted,
      teamEmployee,
      readTeamReturnPreference,
      kind,
      messages,
      teamReturnTask: teamReturnTask !== null,
      returnAuthorization,
      taskTeamIntent,
      readCurrentAttempt: (signal) => readAttempt(context, signal),
      attempt,
      guest,
      address,
    });
    const protectTeamHistory = Boolean(
      wanted.teamHistorySubjects?.length || wanted.teamHistoryReturns?.length,
    );
    const protectMaterialHistory = Boolean(materialHistory?.length);
    const teamMemberTask =
      task.source === 'delegation' &&
      !teamReturnTask &&
      task.input.teamReturnAuthorization !== undefined;
    const forwardedFiles =
      teamMemberTask && acceptedTask.input.returnFileProofIds !== undefined;
    const forwardedProof = forwardedFiles
      ? dEntryDelegatedFileProofId(acceptedTask.requestId)
      : undefined;
    if (forwardedFiles && kind === 'session-title') return denied();
    if (forwardedProof && !wanted.returnFileProofIds?.includes(forwardedProof))
      return denied();
    const protectedDisclosure =
      teamReturnTask !== null ||
      protectTeamHistory ||
      protectMaterialHistory ||
      Boolean(wanted.mcpHistory?.length) ||
      capability !== undefined ||
      forwardedFiles ||
      Boolean(wanted.returnFileProofIds?.length);
    const assertSubagentGrant = createAccountSubagentModelCheck();
    const offeredMcp = wanted.mcpTools ?? [];
    if (
      offeredMcp.length &&
      (teamReturnTask ||
        offeredMcp.some(
          (pin) =>
            pin.workspaceId !== session.workspaceId ||
            pin.employeeInstanceId !== session.employeeInstanceId,
        ))
    )
      return denied();
    const mcpHistory = wanted.mcpHistory ?? [];
    const mcpAtFirstWrite = [...offeredMcp, ...mcpHistory];
    async function assertMcpAccess(
      tx: BusinessTransaction,
      pins: readonly McpModelHistoryPin[],
      locked: boolean,
    ) {
      if (!pins.length) return;
      const scope = mcpServiceScope(context);
      if (locked)
        await lockMcpRuntimeConnections(
          tx,
          scope,
          [...new Set(pins.map((pin) => pin.employeeInstanceId))],
          [...new Set(pins.map((pin) => pin.appKey))],
          false,
          [...new Set(pins.map((pin) => pin.workspaceId))],
        );
      const allowed = await readMcpRuntimeDisclosure(tx, scope, pins);
      if (!pins.every((pin) => allowed.has(mcpDisclosureKey(pin))))
        return denied();
    }
    async function assertPluginGrants(
      signal: AbortSignal,
      tx?: BusinessTransaction,
      readLockedPrincipal?: () => Promise<ContentPrincipal | null>,
      pinnedLoginDeadline?: number,
      sources: readonly ModelSourceHistoryProof[] | undefined = materialHistory,
      mcpPins: readonly McpModelHistoryPin[] = mcpAtFirstWrite,
    ) {
      const checks: (() => void)[] = [];
      const readGrants = async (
        sql: BusinessTransaction,
        active: AbortSignal,
      ) => {
        if (sources?.length)
          checks.push(
            await assertMaterialModelHistory(
              sql,
              context,
              teamEmployee.threadId,
              sources,
              active,
              tx !== undefined,
              readLockedPrincipal,
            ),
          );
        const assertCapability = await capability?.assertCurrent(
          sql,
          active,
          tx !== undefined,
          readLockedPrincipal,
        );
        if (assertCapability) checks.push(assertCapability);
        if (wanted.subagentGrantEpoch)
          await assertSubagentGrant(
            sql,
            teamEmployee,
            wanted.subagentGrantEpoch,
            active,
            tx !== undefined,
          );
        await assertTeamGrant(active, sql, tx);
        await assertMcpAccess(sql, mcpPins, tx !== undefined);
      };
      if (tx) await readGrants(tx, signal);
      else if (capability?.locksOnRead)
        await getDatabase().begin((locked) => readGrants(locked, signal));
      else if (
        capability ||
        sources?.length ||
        wanted.subagentGrantEpoch ||
        wanted.teamGrantEpoch ||
        mcpPins.length
      )
        await withDatabaseShortRead(signal, readGrants, getDatabase());
      const assertHistoryCurrent =
        tx && (wanted.teamHistorySubjects || wanted.teamHistoryReturns)
          ? await assertTeamModelHistory(
              tx,
              signal,
              {
                key,
                teamEmployee,
                epoch: wanted.teamGrantEpoch,
                subjects: wanted.teamHistorySubjects,
                returns: wanted.teamHistoryReturns,
                currentLoginSessionId: acceptedTask.loginSessionId ?? undefined,
                exclude: (kind, id) =>
                  excludeTeamHistory?.(
                    teamEmployee.nativeSessionId,
                    wanted.teamGrantEpoch!,
                    kind,
                    id,
                  ),
              },
              acceptedTask.loginSessionId === context.sessionId
                ? pinnedLoginDeadline
                : undefined,
            )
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
            false,
            undefined,
            (check) => checks.push(check),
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
      if (!assertHistoryCurrent && !pinned && !checks.length) return;
      return () => {
        pinned?.signal.throwIfAborted();
        assertHistoryCurrent?.();
        for (const check of checks) check();
      };
    }
    function withProtectedDelivery(
      signal: AbortSignal,
      write: (active: AbortSignal) => Promise<void>,
      allowSucceededTerminal = false,
      currentMaterial?: readonly ModelSourceHistoryProof[],
    ) {
      const sourcesProtected = Boolean(
        capability ||
        materialHistory?.length ||
        currentMaterial?.length ||
        wanted.mcpHistory?.length ||
        wanted.returnFileProofIds?.length,
      );
      const allowSucceeded = allowSucceededTerminal && kind === 'session-title';
      const sources = currentMaterial
        ? [
            ...new Map(
              [...(materialHistory ?? []), ...currentMaterial].map((pin) => [
                JSON.stringify(pin),
                pin,
              ]),
            ).values(),
          ]
        : materialHistory;
      return deliverAccountModel(
        signal,
        write,
        async (reading, remainingMs, warm, publish, abortPublished) => {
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
              abortPublished(error);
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
                    sources,
                  );
                } else if (!sourcesProtected)
                  await lockTaskAdmission(active, tx, allowSucceeded);
              }
              if (sourcesProtected && !teamReturnTask && !protectTeamHistory)
                deadline = await lockTaskAdmission(
                  active,
                  tx,
                  allowSucceeded,
                  true,
                );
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
              if (sourcesProtected && !teamReturnTask && !protectTeamHistory) {
                const assertMaterial = sources?.length
                  ? await assertMaterialModelHistory(
                      tx,
                      context,
                      teamEmployee.threadId,
                      sources,
                      active,
                      true,
                    )
                  : undefined;
                const assertCapability = await capability?.assertCurrent(
                  tx,
                  active,
                  true,
                );
                await assertMcpAccess(tx, mcpHistory, true);
                assertCurrent = () => {
                  assertMaterial?.();
                  assertCapability?.();
                };
              }
              await assertSkillContext(active, tx);
              const assertFilesCurrent = await assertReturnFileContext(
                active,
                tx,
              );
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
              assertFilesCurrent?.();
              publish();
            }
          };
          if (teamReturnTask || protectTeamHistory)
            await withTeamFirstWrite(reading, queueResponse, warm);
          else await queueResponse();
        },
      );
    }
    async function assertTeamGrant(
      signal: AbortSignal,
      sql: BusinessTransaction,
      tx?: BusinessTransaction,
    ) {
      if (!wanted.teamGrantEpoch) return;
      await assertTeamModelGrant(sql, signal, {
        teamEmployee,
        wanted: wanted.teamGrantEpoch,
        teamDelegationOffered: wanted.teamDelegationOffered === true,
        builtIn: Boolean(builtInTurn || builtInReturn),
        builtInTurn: Boolean(builtInTurn),
        locked: tx !== undefined,
        pinsTeamAdmission,
        checkPreference: Boolean(readTeamReturnPreference?.checkReady),
        pinned: firstWrite.getStore(),
        attempt: attempt!,
        assertFirstWriteRecipient,
      });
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
    // VM → Host → Queue on the same connection. The SQL domain checks
    // receive this transaction after the admitted Task has been pinned.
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
      office?: { currentSources?: readonly ModelSourceHistoryProof[] },
    ): Promise<void | {
      fileProofIds?: readonly string[];
      derivedFiles?: Awaited<
        ReturnType<typeof assertMaterialModelHistory>
      >['derivedFiles'];
    }> {
      await lockTaskAdmission(
        signal,
        tx,
        false,
        steerLoginSessionIds.length > 0,
      );
      if (!office) return;
      const history = wanted.teamHistoryReturns?.length
        ? await assertTeamModelHistory(tx, signal, {
            key,
            teamEmployee,
            epoch: wanted.teamGrantEpoch,
            returns: wanted.teamHistoryReturns,
            currentLoginSessionId: acceptedTask.loginSessionId ?? undefined,
          })
        : undefined;
      const quotes = [
        ...(materialHistory ?? []),
        ...(office.currentSources ?? []),
      ].filter(readModelDeliverableMention);
      const material = quotes.length
        ? await assertMaterialModelHistory(
            tx,
            context,
            teamEmployee.threadId,
            quotes,
            signal,
            true,
          )
        : undefined;
      history?.();
      material?.();
      return {
        fileProofIds: history?.fileProofIds,
        derivedFiles: material?.derivedFiles,
      };
    }
    async function assertReturnFileContext(
      signal: AbortSignal,
      tx: BusinessTransaction,
      refuse = denied,
    ) {
      const forwarded =
        forwardedFiles && !forwardedProof
          ? await readAccountMemberDelegationGrant(
              tx,
              key,
              acceptedTask,
              signal,
              true,
            )
          : undefined;
      const check = await assertReturnFileHistory(
        tx,
        root.binding,
        wanted.returnFileProofIds,
        refuse,
      );
      if (!forwarded && !check) return;
      return () => {
        forwarded?.assertFileSources?.();
        check?.();
      };
    }
    const assertSkillContext = (
      signal: AbortSignal,
      tx: BusinessTransaction,
      refuse = denied,
    ) =>
      assertSkillModelHistory(
        tx,
        session,
        wanted.skillHistoryFence,
        signal,
        refuse,
      );
    async function lockPluginModelDispatch(
      signal: AbortSignal,
      tx: BusinessTransaction,
      readLockedPrincipal?: () => Promise<ContentPrincipal | null>,
      phase: 'first-write' | 'delivery' = 'first-write',
      pinnedLoginDeadline?: number,
      sources?: readonly ModelSourceHistoryProof[],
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
        sources,
        phase === 'first-write' ? mcpAtFirstWrite : mcpHistory,
      );
      if (teamReturnTask && !wanted.teamGrantEpoch)
        await assertFirstWriteRecipient(signal, tx);
      // The Guest's catalog result is only a proposal. Compare it while
      // holding the relevant SQL locks through the existing socket gate.
      if (phase === 'first-write') await assertSkillContext(signal, tx);
      const assertFilesCurrent =
        phase === 'first-write'
          ? await assertReturnFileContext(signal, tx)
          : undefined;
      if (!pinned && !assertFilesCurrent) return assertCurrent;
      return () => {
        pinned?.signal.throwIfAborted();
        assertCurrent?.();
        assertFilesCurrent?.();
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
      !mcpAtFirstWrite.length &&
      !capability;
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
      !capability?.isolated &&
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
                let assertFilesCurrent: (() => void) | undefined;
                await assertAccountTeamReturn(
                  tx,
                  key,
                  teamEmployee,
                  teamReturnTask,
                  active,
                  preference,
                  false,
                  delivery,
                  (check) => {
                    assertFilesCurrent = check;
                  },
                );
                const refuse = () => {
                  throw new RuntimePolicyError(
                    'd_entry_tool_authority_unavailable',
                  );
                };
                await assertSkillContext(active, tx, refuse);
                (await assertReturnFileContext(active, tx, refuse))?.();
                guest.revoked.throwIfAborted();
                taskRuntimeRevoked?.throwIfAborted();
                assertFilesCurrent?.();
              };
              return lock;
            },
          }
        : undefined;

    const readMemoryPrompt =
      kind === 'assistant' &&
      origin.kind === 'human' &&
      !capability?.isolated &&
      !messages &&
      !rootRelay &&
      prompted &&
      adoption &&
      attempt.observation?.proofState === 'adopted'
        ? (signal: AbortSignal) =>
            isDeepStrictEqual(adoption.occurrence, prompted)
              ? guest.accountMemoryPrompt?.(prompted, signal)
              : guest.accountMemoryPrompt?.(
                  adoption.occurrence,
                  signal,
                  prompted,
                )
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
      ...capability?.nativeFlags,
      ...(draftSkills && {
        draftSkillInput: { messageId, skills: draftSkills },
      }),
      requiresCompleteModelRequest: Boolean(
        draftSkills ||
        protectMaterialHistory ||
        wanted.mcpHistory?.length ||
        capability?.requiresCompleteModelRequest ||
        forwardedFiles ||
        wanted.returnFileProofIds?.length,
      ),
      ...(wanted.returnFileProofIds?.length && {
        returnFileProofIds: wanted.returnFileProofIds,
      }),
      session,
      root: root.binding,
      rootNativeSessionId: root.binding.nativeSessionId,
      requestId: prompted?.requestId ?? messageId,
      continuedPromptMessageIds,
      guest,
      taskRuntimeRevoked,
      openAiSolHigh,
      platformApi,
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
        capability ||
        teamReturnTask ||
        teamMemberTask ||
        wanted.teamGrantEpoch ||
        materialHistory ||
        wanted.subagentGrantEpoch ||
        wanted.skillHistoryFence ||
        wanted.returnFileProofIds?.length ||
        mcpAtFirstWrite.length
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
      withSourceDelivery:
        (capability ||
          protectMaterialHistory ||
          wanted.skillHistoryFence ||
          wanted.returnFileProofIds?.length ||
          wanted.mcpHistory?.length) &&
        !teamReturnTask
          ? withProtectedDelivery
          : undefined,
      withCurrentMaterialDelivery: acceptsCurrentMaterial
        ? withProtectedDelivery
        : undefined,
      currentMaterialLoginIds:
        acceptsCurrentMaterial && context.sessionId
          ? [context.sessionId, ...steerLoginSessionIds]
          : undefined,
      ...prepareAccountFirstWrite({
        guest,
        session,
        sessions,
        preparedFirstWrite,
        attempt,
        messages,
        assertHostCurrent: (signal) => assertHostCurrent(signal),
      }),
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
