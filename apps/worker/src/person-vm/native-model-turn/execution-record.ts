import type {
  BusinessTransaction,
  NativeModelBusinessAdmission,
} from '../production-dentry-business.js';
import type { AccountModelEvidenceReader } from '../model-authorization/account-model.js';
import { isDeepStrictEqual } from 'node:util';
import type {
  DEntryGoalModelReceipt,
  DEntryTeamReturnToolAuthority,
} from '@allrice/contracts';
import {
  dEntryGoalRoundFromModelReceipt,
  type DEntryTaskScheduleTurn,
  getDEntryNativeRootPin,
  getDatabase,
  withRetryableTransaction,
  readDEntryLoginDispatchDeadline,
  readDEntryNativeExecution,
} from '@allrice/database';
import type { ModelCallBinding } from '@allrice/model-gateway';
import {
  type NativePromptOccurrence,
  type NativeRequestObservation,
} from '../../native-web/prompt-observation.js';
import {
  recordNativeExecutionRequest,
  type NativeExecutionBuild,
} from '../production-native-execution-evidence.js';
import type { NativeModelSelection, PromptOwner } from './types.js';
import { reject } from './reference-request.js';

export type NativeExecutionProjection = Awaited<
  ReturnType<typeof readDEntryNativeExecution>
>;

export async function persistExecution(
  call: ModelCallBinding,
  prompt: Pick<
    PromptOwner,
    | 'identity'
    | 'requestId'
    | 'adapterId'
    | 'forkedFromNativeSessionId'
    | 'scheduled'
  >,
  contributingRequestIds: readonly string[],
  directRequestIds: readonly string[],
  delegated: boolean,
  provenance: {
    build: NativeExecutionBuild;
    observation: NativeRequestObservation | null;
    prompts: readonly NativePromptOccurrence[];
    moduleConfigRevisionRef?: string;
    recoveredOriginalRequestId?: string;
    accountDelegated?: true;
    toolDelegation?: boolean;
    accountSchedule?: DEntryTaskScheduleTurn;
    accountGoal?: DEntryGoalModelReceipt;
    managedTools?: Parameters<typeof recordNativeExecutionRequest>[7];
    teamReturnAuthority?: DEntryTeamReturnToolAuthority;
  },
  signal: AbortSignal,
  business?: NativeModelBusinessAdmission,
) {
  const { context, vm, native, execution } = call;
  const identity = prompt.identity;
  const pin =
    business?.root ??
    (prompt.scheduled
      ? await prompt.scheduled.readPin(signal)
      : await getDEntryNativeRootPin(
          context,
          {
            workspaceId: identity.workspaceId,
            employeeInstanceId: identity.employeeInstanceId,
            threadId: call.allriceThreadRef,
          },
          { signal },
        ));
  if (
    pin.vmId !== vm.vmId ||
    pin.rootNativeSessionId !== native.rootSessionId ||
    pin.forkedFromNativeSessionId !== prompt.forkedFromNativeSessionId
  )
    return reject();
  const scheduled = prompt.scheduled || native.scheduledOnly;
  const accountSchedule = provenance.accountSchedule;
  const accountGoal =
    provenance.accountGoal &&
    dEntryGoalRoundFromModelReceipt(provenance.accountGoal);
  if (
    accountSchedule &&
    !isDeepStrictEqual(
      native.scheduledMessageIds,
      accountSchedule.messages.map(({ messageId }) => messageId),
    )
  )
    return reject();
  const runSource = {
    generation: '4.0',
    source: accountGoal
      ? 'dsh-native-goal'
      : scheduled
        ? 'dsh-native-schedule'
        : delegated
          ? 'dsh-native-delegation'
          : 'dsh-native-prompt',
    threadId: call.allriceThreadRef,
    employeeInstanceId: call.employeeInstanceId,
    employeeRelease: call.employeeRelease,
    personId: vm.personId,
    vmId: vm.vmId,
    rootSessionId: native.rootSessionId,
    adapterId: prompt.adapterId,
    ...(scheduled
      ? {
          // Later steps may adopt more native messages in the same turn.
          // The Run's original scheduling anchor remains stable.
          scheduledMessageIds: accountSchedule
            ? [accountSchedule.messages[0]!.messageId]
            : native.scheduledMessageIds,
        }
      : { loginSessionId: context.sessionId }),
    nativeRequestId: provenance.recoveredOriginalRequestId ?? prompt.requestId,
    ...(accountGoal && { accountGoal }),
    ...(pin.forkedFromNativeSessionId && {
      forkedFromNativeSessionId: pin.forkedFromNativeSessionId,
    }),
  };
  const invocation = {
    source: 'dsh-native-attempt',
    profile: native.profile,
    sessionId: native.sessionId,
    parentSessionId: native.parentSessionId,
    nativeInstanceId: native.instanceId,
    vmInstanceId: vm.instanceId,
    leaseEpoch: vm.leaseEpoch,
    attemptId: native.attemptId!,
    kind: native.attemptKind!,
    cursor: native.attemptCursor!,
    turn: native.attemptTurn ?? null,
    contributingRequestIds,
    ...(business?.recovering && { recoveredAccount: true }),
    ...(provenance.accountDelegated && { accountDelegated: true }),
    ...(native.scheduledMessageIds && {
      scheduledMessageIds: native.scheduledMessageIds,
    }),
    ...(accountSchedule && {
      accountScheduleTurn: accountSchedule.turn,
      accountScheduleContributors: accountSchedule.messages,
    }),
    ...(accountGoal && { goalReceiptId: accountGoal.receiptId }),
    ...(delegated && directRequestIds.length ? { directRequestIds } : {}),
  };
  signal.throwIfAborted();
  const write = async (tx: BusinessTransaction, active: AbortSignal) => {
    active.throwIfAborted();
    const canCreate =
      !provenance.recoveredOriginalRequestId && !business?.recovering;
    // Targetless ON CONFLICT DO NOTHING lets PostgreSQL arbitrate both pkey(id)
    // and the superkey unique(organization_id, workspace_id, id) during concurrent
    // Run creation; the locked readback below enforces full scope and execution_spec match.
    const [created] = canCreate
      ? await tx`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec,started_at)
        values (${execution.runId},${vm.organizationId},${identity.workspaceId},${vm.personId},'running',${tx.json(runSource)},clock_timestamp())
        on conflict do nothing returning id`
      : [];
    if (!created) {
      // The insert owns a new Run. Existing Runs need the sequence writer
      // lock, compatible with a child's key lock on its parent's identity.
      const [run] =
        await tx`select id from allrice_runs where id=${execution.runId}
        and organization_id=${vm.organizationId} and workspace_id=${identity.workspaceId} and owner_id=${vm.personId}
        and (${business?.recovering === true} or execution_spec=${tx.json(runSource)})
        and (${canCreate} or state='running') for no key update`;
      if (!run) return reject();
    }
    // Use a new statement snapshot after acquiring the Run lock. A preceding
    // writer may have committed a step or a replay witness while we waited.
    const payload = tx.json(invocation);
    const [event] = await tx<{ existed: boolean; conflict: boolean }[]>`
      with facts as materialized (
        select exists (
          select 1 from allrice_run_events where id=${execution.executionId}
          and run_id=${execution.runId} and event_type='step.started' and payload=${payload}
        ) as existed,
        case when ${business?.recovering === true} then exists (
          select 1 from allrice_run_events
          where run_id=${execution.runId} and event_type='step.started' and id<>${execution.executionId}
            and payload->>'sessionId'=${native.sessionId}
            and payload->>'attemptId'=${native.attemptId ?? ''}
            and payload->>'kind'=${native.attemptKind ?? ''}
        ) else false end as conflict
      ), appended as (
        insert into allrice_run_events(id,organization_id,workspace_id,run_id,sequence,event_type,payload)
        select ${execution.executionId},${vm.organizationId},${identity.workspaceId},${execution.runId},
          (select coalesce(max(sequence)+1,0) from allrice_run_events where run_id=${execution.runId}),
          'step.started',${payload}
        from facts where not existed and not conflict
      )
      select existed, conflict from facts`;
    if (!event || event.conflict) return reject();
    const observed = provenance.observation;
    // A delegated input can still prove the actual model configuration.
    // Its receipt cannot attest to a human statement or inherit one.
    const humanObservation = provenance.toolDelegation
      ? undefined
      : observed?.human;
    const claimed = humanObservation?.occurrence;
    const adopted =
      claimed &&
      provenance.prompts.find(
        (candidate) =>
          candidate.sessionId === claimed.sessionId &&
          candidate.scopeId === claimed.scopeId &&
          candidate.requestId === claimed.requestId &&
          candidate.messageId === claimed.messageId &&
          candidate.turn === claimed.turn &&
          candidate.parentSessionId === claimed.parentSessionId,
      );
    const human =
      claimed &&
      adopted &&
      claimed.sessionId === native.rootSessionId &&
      claimed.parentSessionId === undefined &&
      claimed.turn === native.attemptTurn &&
      observed?.proofState === 'adopted' &&
      humanObservation.sequence <= native.attemptCursor!
        ? humanObservation
        : null;
    const teamReturn = provenance.teamReturnAuthority && observed?.teamReturn;
    if (
      teamReturn &&
      (!provenance.toolDelegation ||
        delegated ||
        !isDeepStrictEqual(provenance.prompts, [teamReturn.occurrence]) ||
        teamReturn.occurrence.sessionId !== native.rootSessionId ||
        teamReturn.occurrence.parentSessionId !== undefined ||
        teamReturn.occurrence.turn !== native.attemptTurn ||
        teamReturn.sequence > native.attemptCursor!)
    )
      return reject();
    const config = observed?.request;
    const adoptedModelConfiguration =
      config?.provider === call.provider && config.model === call.model
        ? config
        : null;
    const evidence =
      !accountGoal &&
      !scheduled &&
      !delegated &&
      native.attemptKind === 'assistant' &&
      native.sessionId === native.rootSessionId &&
      native.parentSessionId === null
        ? await recordNativeExecutionRequest(
            tx,
            {
              runId: execution.runId,
              organizationId: vm.organizationId,
              workspaceId: identity.workspaceId,
              ownerId: vm.personId,
            },
            call,
            {
              originalRequestId: runSource.nativeRequestId,
              rootOriginRef: pin.rootOriginDigest,
              rootSessionRef: native.rootSessionId,
              nativeOwnerRef: native.instanceId,
              nativeProfileRef: native.profile,
              applicationBuild: provenance.build,
              ...(human?.kind === 'ordinary-human-message' &&
                observed?.proofState === 'adopted' &&
                observed.firstMemoryAttempt &&
                adoptedModelConfiguration && {
                  moduleConfigRevisionRef: provenance.moduleConfigRevisionRef,
                }),
              employeeInstanceId: identity.employeeInstanceId,
              employeeRelease: identity.employeeVersionId,
              employeeRevision: identity.employeeRevision,
              threadId: call.allriceThreadRef,
              vm,
              human,
              adoptedModelConfiguration,
            },
            contributingRequestIds,
            event.existed,
            provenance.toolDelegation ? undefined : observed?.originalHuman,
            provenance.managedTools,
            teamReturn && {
              teamReturn,
              teamReturnAuthority: provenance.teamReturnAuthority,
            },
          )
        : null;
    active.throwIfAborted();
    return evidence;
  };
  const receipt = business
    ? await business.persist(signal, write)
    : await withRetryableTransaction(getDatabase(), (tx) => write(tx, signal), {
        site: 'd_entry_execution_record',
        signal,
      });
  signal.throwIfAborted();
  return receipt;
}

export async function assertPersistedExecution(
  call: ModelCallBinding,
  signal: AbortSignal,
  scheduled?: NativeModelSelection['scheduled'],
  business?: NativeModelBusinessAdmission,
  accountSchedule?: DEntryTaskScheduleTurn,
  accountGoal?: DEntryGoalModelReceipt,
  transaction?: BusinessTransaction,
  allowSucceededTerminal = false,
) {
  const allowSucceeded =
    allowSucceededTerminal && call.native.attemptKind === 'session-title';
  const projection = await readDEntryNativeExecution(
    call.context,
    call.execution,
    signal,
    business ? undefined : scheduled?.readPin,
    business &&
      ((active) =>
        business.assertCurrent(
          active,
          transaction,
          allowSucceeded ? { allowSucceededTerminal: true } : undefined,
        )),
    transaction,
  );
  assertExecutionProjection(
    call,
    projection,
    scheduled,
    business?.recovering,
    accountSchedule,
    accountGoal,
    allowSucceeded,
    Boolean(business),
  );
}

function assertExecutionProjection(
  call: ModelCallBinding,
  { state, prompt, attempt }: NativeExecutionProjection,
  scheduled?: NativeModelSelection['scheduled'],
  recovering?: boolean,
  accountSchedule?: DEntryTaskScheduleTurn,
  accountGoal?: DEntryGoalModelReceipt,
  allowSucceededTerminal = false,
  accountAttributed = false,
) {
  if (
    (accountGoal
      ? prompt.source !== 'dsh-native-goal' ||
        !isDeepStrictEqual(
          prompt.accountGoal,
          dEntryGoalRoundFromModelReceipt(accountGoal),
        ) ||
        attempt.goalReceiptId !== accountGoal.receiptId ||
        attempt.turn !== accountGoal.nativeTurn ||
        attempt.cursor !== accountGoal.nativeAttemptCursor
      : prompt.source === 'dsh-native-goal') ||
    (scheduled || call.native.scheduledOnly
      ? !isDeepStrictEqual(
          prompt.scheduledMessageIds,
          accountSchedule
            ? [accountSchedule.messages[0]!.messageId]
            : call.native.scheduledMessageIds,
        )
      : !recovering && prompt.loginSessionId !== call.context.sessionId) ||
    (accountSchedule &&
      (attempt.kind !== call.native.attemptKind ||
        attempt.turn !== (call.native.attemptTurn ?? null) ||
        attempt.cursor !== call.native.attemptCursor ||
        attempt.accountScheduleTurn !== accountSchedule.turn ||
        !isDeepStrictEqual(
          attempt.accountScheduleContributors,
          accountSchedule.messages,
        ))) ||
    prompt.threadId !== call.allriceThreadRef ||
    (!recovering && prompt.employeeRelease !== call.employeeRelease) ||
    prompt.vmId !== call.vm.vmId ||
    prompt.rootSessionId !== call.native.rootSessionId ||
    attempt.vmInstanceId !== call.vm.instanceId ||
    attempt.leaseEpoch !== call.vm.leaseEpoch ||
    JSON.stringify(attempt.scheduledMessageIds) !==
      JSON.stringify(call.native.scheduledMessageIds) ||
    attempt.nativeInstanceId !== call.native.instanceId ||
    attempt.profile !== call.native.profile ||
    attempt.sessionId !== call.native.sessionId ||
    attempt.attemptId !== call.native.attemptId ||
    (state !== 'running' &&
      !(
        call.native.attemptKind === 'session-title' &&
        state === 'succeeded' &&
        (allowSucceededTerminal || !accountAttributed)
      ))
  )
    return reject();
}

/** Observe the committed Run/step on the connection holding fresh A5
 * authority. The old two independent short-read transactions were needed
 * when the authority check happened between them on a separate connection. */
export async function readAccountExecutionInTransaction(
  call: ModelCallBinding,
  tx: BusinessTransaction,
  signal: AbortSignal,
) {
  const projection = await readDEntryNativeExecution(
    call.context,
    call.execution,
    signal,
    undefined,
    async (active) => active.throwIfAborted(),
    tx,
  );
  assertExecutionProjection(
    call,
    projection,
    undefined,
    undefined,
    undefined,
    undefined,
    false,
    true,
  );
  return projection;
}

export async function readAccountExecutionProjection(
  call: ModelCallBinding,
  business: NativeModelBusinessAdmission,
  signal: AbortSignal,
  evidenceReader?: AccountModelEvidenceReader,
  reserve?: (tx: BusinessTransaction) => Promise<void>,
) {
  const read = async (tx: BusinessTransaction, active: AbortSignal) => {
    const projection = await readAccountExecutionInTransaction(
      call,
      tx,
      active,
    );
    const loginDeadline = await readDEntryLoginDispatchDeadline(
      tx,
      call.context,
    );
    if (reserve) {
      active.throwIfAborted();
      await reserve(tx);
      active.throwIfAborted();
      if (performance.now() >= loginDeadline) return reject();
    }
    return { projection, loginDeadline };
  };
  return evidenceReader
    ? evidenceReader(business, signal, true, read)
    : business.withDispatch(signal, read);
}

/** Every Gateway check proves the exact durable Run and step under fresh A5
 * authority. The prior projection represents only the expected bytes. */
export function assertAccountExecutionProjection(
  call: ModelCallBinding,
  projection: NativeExecutionProjection,
  business: NativeModelBusinessAdmission,
  signal: AbortSignal,
  allowSucceededTerminal = false,
) {
  const allowSucceeded =
    allowSucceededTerminal && call.native.attemptKind === 'session-title';
  return business.withDispatch(
    signal,
    (tx, active) =>
      assertAccountExecutionInTransaction(
        call,
        projection,
        tx,
        active,
        allowSucceeded,
      ),
    undefined,
    allowSucceeded ? { allowSucceededTerminal: true } : undefined,
  );
}

export async function assertAccountExecutionInTransaction(
  call: ModelCallBinding,
  projection: NativeExecutionProjection,
  tx: BusinessTransaction,
  signal: AbortSignal,
  allowSucceededTerminal = false,
) {
  const allowSucceeded =
    allowSucceededTerminal && call.native.attemptKind === 'session-title';
  const [row] = await tx`select 1
      from allrice_runs r
      join allrice_run_events e on e.run_id=r.id and e.id=${call.execution.executionId}
        and e.event_type='step.started'
      where r.id=${call.execution.runId} and r.organization_id=${call.context.organizationId}
        and r.workspace_id=${call.context.workspaceId} and r.owner_id=${call.vm.personId}
        and ${allowSucceeded ? tx`r.state in ('running', 'succeeded')` : tx`r.state='running'`}
        and r.execution_spec=${tx.json(projection.prompt)}
        and e.payload=${tx.json(projection.attempt)}`;
  signal.throwIfAborted();
  if (!row) return reject();
}

export type EvidenceReceipt = NonNullable<
  Awaited<ReturnType<typeof persistExecution>>
>;
