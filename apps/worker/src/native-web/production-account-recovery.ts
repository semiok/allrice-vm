import {
  DEntryDelegationOriginSchema,
  isNativeContinuationRequest,
  UuidSchema,
  type DEntryAccountExecutionFence,
  type DEntryAccountHostKey,
  type DEntryEmployeeSessionBinding,
  type RequestContext,
} from '@allrice/contracts';
import {
  assertDEntryMemberDelegationGrant,
  createDEntryTaskQueue,
  databaseErrorCode,
  DataAccessError,
  DEntryA2WriteFrozenError,
  DEntryAccountHostFenceError,
  dEntryTeamReturnRequestId,
  getDatabase,
  hasUnsettledDEntryRootEffects,
  readContentPrincipal,
  readCurrentPersonVmWakeEmployee,
  withDEntryBusinessAuthority,
  type DEntryAccountHostStore,
  type DEntryTaskCheckpoint,
  type DEntryTaskClaim,
  type DEntryTaskHostWriter,
} from '@allrice/database';
import type { PendingAccountRecovery } from './account-pending-recovery.js';
import {
  accountTaskContinuation,
  accountTaskContinuationCut,
  accountTaskInboxAcceptance,
} from './account-task-observer.js';
import {
  NativePromptReprepare,
  type EmployeeInboxTransaction,
} from './employee-session-authority.js';
import {
  usesDelegationRecoveryCut,
  type DEntryTaskRecoveryAuthority,
} from './employee-task-queue.js';
import { deferredPromptFact, waitForPromptFact } from './prompt-observation.js';
import {
  assertAccountTeamReturn,
  AccountTeamReturnRevoked,
  prepareAccountTeamReturnPreference,
  type ReadTeamReturnPreference,
} from './account-team-return-authority.js';

const denied = () => new DataAccessError('authorization_denied');

function accountSkipRequest(task: DEntryTaskClaim) {
  const request = task.input.ownerSkipRequest;
  if (
    task.source !== 'prompt' ||
    !task.attempt ||
    !request ||
    typeof request !== 'object' ||
    Array.isArray(request) ||
    request.attemptId !== task.attempt.attemptId
  )
    return null;
  const login = UuidSchema.safeParse(request.loginSessionId);
  return login.success
    ? {
        loginSessionId: login.data,
        recorded: request.admittedLoginSessionId === login.data,
        hasAdmission: UuidSchema.safeParse(request.admittedLoginSessionId)
          .success,
      }
    : null;
}

export function accountSkipRequested(task: DEntryTaskClaim) {
  return accountSkipRequest(task) !== null;
}

export async function settleRequestedAccountSkip(
  store: DEntryAccountHostStore,
  host: DEntryAccountHostKey,
  task: DEntryTaskClaim,
  signal: AbortSignal,
  discard: (
    target: PendingAccountRecovery,
    signal: AbortSignal,
    admission: {
      loginSessionId: string;
      send<T>(
        deadline: number,
        active: AbortSignal,
        invoke: (beforeSend: () => void) => Promise<T>,
      ): Promise<T | null>;
    },
  ) => Promise<{
    messageId: string;
    cursor: number;
    checkpointId: string;
  } | null>,
) {
  const request = accountSkipRequest(task);
  const receipt = accountTaskInboxAcceptance(task);
  const continuation = accountTaskContinuationCut(task);
  if (
    (task.state !== 'uncertain' &&
      !(
        (task.state === 'dispatching' || task.state === 'recovering') &&
        task.attempt?.operation === 'resume' &&
        task.checkpoint &&
        task.noAcceptance?.retryable === false &&
        task.noAcceptance.receiptId === task.checkpoint.checkpointId
      )) ||
    !request ||
    !receipt ||
    (accountTaskContinuation(task).continuation && !continuation)
  )
    return false;
  const { loginSessionId, recorded } = request;
  let hasAdmission = request.hasAdmission;
  const queue = createDEntryTaskQueue();
  const current = () => signal.throwIfAborted();
  current();
  try {
    const proof = await discard(
      {
        requestId: task.requestId,
        nativeSessionId: task.nativeSessionId,
        messageId: receipt.messageId,
        cursor: receipt.cursor,
        ...(continuation ??
          (task.checkpoint?.source.operation === 'dispatch'
            ? { scopeId: task.checkpoint.source.attemptId }
            : {})),
      },
      signal,
      {
        loginSessionId,
        async send(deadline, active, invoke) {
          const assertDeadline = () => {
            active.throwIfAborted();
            if (performance.now() >= deadline) throw denied();
          };
          const authorize = (
            writer: DEntryTaskHostWriter,
            phase: 'record' | 'dispatch',
          ) =>
            queue.authorizeUncertainSkip(
              writer,
              host,
              task,
              loginSessionId,
              deadline,
              phase,
            );
          if (
            !recorded &&
            !(await store.withWriter(
              host,
              (writer) => authorize(writer, 'record'),
              assertDeadline,
            ))
          )
            return null;
          hasAdmission = true;
          assertDeadline();
          const pending = await store.withWriter(
            host,
            async (writer) => {
              if (!(await authorize(writer, 'dispatch'))) return null;
              assertDeadline();
              const localSend = deferredPromptFact<void>();
              const release = () => localSend.resolve();
              const reply = invoke(() => {
                assertDeadline();
                // The hook and request.end share one synchronous stack.
                // Release the row locks before waiting for the Guest.
                queueMicrotask(release);
              });
              void reply.then(release, release);
              await waitForPromptFact(
                localSend.promise,
                AbortSignal.any([
                  active,
                  AbortSignal.timeout(
                    Math.max(1, Math.ceil(deadline - performance.now())),
                  ),
                ]),
              );
              return { reply };
            },
            current,
          );
          return pending ? await pending.reply : null;
        },
      },
    );
    if (!proof) return false;
    current();
    return await store.withWriter(
      host,
      (writer) =>
        queue.settleUncertainSkip(
          writer,
          host,
          task,
          proof,
          hasAdmission ? undefined : loginSessionId,
        ),
      current,
    );
  } catch (error) {
    current();
    if (
      error instanceof DataAccessError ||
      error instanceof DEntryAccountHostFenceError ||
      ['55P03', '57014'].includes(databaseErrorCode(error) ?? '')
    )
      return false;
    throw error;
  }
}

function login(
  binding: DEntryEmployeeSessionBinding,
  requestId: string,
  sessionId: string,
): RequestContext {
  return {
    requestId,
    sessionId,
    actor: { type: 'user', id: binding.personId },
    organizationId: binding.organizationId,
    workspaceId: binding.workspaceId,
    memberships: [],
    authenticatedAt: new Date().toISOString(),
  };
}

async function teamReturnLeadCurrent(
  binding: DEntryEmployeeSessionBinding,
  context: RequestContext,
) {
  return getDatabase().begin(
    'isolation level repeatable read read only',
    async (tx) => {
      await tx`set local statement_timeout = '1500ms'`;
      if (!(await readContentPrincipal(context, tx))?.writable) return false;
      const employee = await readCurrentPersonVmWakeEmployee(
        tx,
        binding,
        binding.employeeInstanceId,
      );
      if (employee?.workspaceId !== binding.workspaceId) return false;
      const [thread] = await tx`select id from allrice_chat_sessions
        where id=${binding.threadId} and organization_id=${binding.organizationId}
          and workspace_id=${binding.workspaceId} and owner_id=${binding.personId}
          and employee_instance_id=${binding.employeeInstanceId} and archived_at is null
          and visibility='private' and execution_generation='4.0'`;
      return Boolean(thread);
    },
  );
}

export async function readAccountRecoveryPrompt(
  binding: DEntryEmployeeSessionBinding,
  prior: DEntryAccountExecutionFence,
  signal: AbortSignal,
) {
  if (prior.stage !== 'accepted' || prior.cursor === null || !prior.messageId)
    return null;
  signal.throwIfAborted();
  // A succession of A3 adoptions can leave A4's original accepted dispatch
  // intact. The adopted fence and original marked handoff must agree.
  const [original] = await getDatabase()<
    {
      request_id: string;
      login_session_id: string;
      team_return: boolean;
      issuer: unknown;
      request: unknown;
      scope_id: string | null;
    }[]
  >`
    select q.request_id,q.login_session_id,
      (q.source='delegation' and q.input->>'teamReturnToLead'='true') is true as team_return,
      q.input->'delegation' as issuer, q.input->'request' as request,
      case when q.native_operation='dispatch' then q.native_attempt_id::text
        else q.input->>'nativeDispatchScopeId' end as scope_id
    from allrice_d_entry_task_queue q
    where q.id=${prior.executionId} and q.person_id=${binding.personId}
      and q.organization_id=${binding.organizationId} and q.vm_id=${binding.vmId}
      and q.workspace_id=${binding.workspaceId} and q.thread_id=${binding.threadId}
      and q.employee_instance_id=${binding.employeeInstanceId}
      and q.native_session_id=${binding.nativeSessionId} and q.source in ('prompt','delegation')
      and q.claim_generation=${prior.generation}
      and (q.native_operation='dispatch' or (
        q.native_operation='resume' and q.source='prompt'
        and q.input ? 'nativeDispatchScopeId'))
      and (
        (q.state='running' and q.native_generation=${prior.generation})
        or (q.state='recovering' and q.native_generation<>${prior.generation}
          and ((q.source='delegation' and (
            q.input ? 'teamReturnAuthorization' or q.input->>'teamReturnToLead'='true'
          )) or (q.source='prompt' and q.input->'request'->>'mode'='queue'
            and q.input->'request'->'content'='[]'::jsonb
          ))
          and exists (
            select 1 from allrice_d_entry_account_execution_fences original
            where original.person_id=q.person_id and original.organization_id=q.organization_id
              and original.vm_id=q.vm_id and original.execution_id=q.id
              and original.native_session_id=q.native_session_id and original.generation=q.native_generation
              and original.stage='accepted' and original.recovery='resume-native'
              and original.message_id=q.native_message_id and original.cursor=q.native_cursor
              and original.recovery_cursor=q.native_cursor
              and original.superseded_by=original.recovery_generation
          ))
      )
      and q.native_message_id=${prior.messageId} and q.native_cursor=${prior.cursor}
      and q.native_receipt_id=q.native_message_id and q.login_session_id is not null
      and not exists (select 1 from allrice_runs r where r.id=q.id)
      and not exists (
        select 1 from allrice_model_gateway_calls g
        where g.person_id=q.person_id and g.organization_id=q.organization_id
          and g.binding->'execution'->>'runId'=q.id::text)`;
  if (
    !original ||
    (await getDatabase().begin((tx) =>
      hasUnsettledDEntryRootEffects(tx, binding),
    ))
  )
    return null;
  // Empty business ledgers do not settle an accepted native input. Without
  // its live authority, the owner can later skip the joined uncertain task.
  // A team return still needs this cut to retire its input after logout.
  if (original.team_return) {
    const issuer = DEntryDelegationOriginSchema.safeParse(original.issuer);
    if (
      !issuer.success ||
      issuer.data.nativeSessionId !== binding.nativeSessionId ||
      original.request_id !== dEntryTeamReturnRequestId(issuer.data.runId)
    )
      return null;
  } else if (
    !(
      await readContentPrincipal(
        login(binding, prior.executionId, original.login_session_id),
      )
    )?.writable
  ) {
    return null;
  }
  signal.throwIfAborted();
  if (isNativeContinuationRequest(original.request)) {
    const scopeId = UuidSchema.safeParse(original.scope_id);
    return scopeId.success
      ? {
          requestId: original.request_id,
          continuation: true as const,
          scopeId: scopeId.data,
        }
      : null;
  }
  return {
    requestId: original.request_id,
    ...(original.team_return && { teamReturn: true as const }),
  };
}

export async function readAccountRecoveryDecision(
  host: DEntryAccountHostKey,
  task: DEntryTaskClaim,
) {
  const attempt = task.attempt;
  if (
    task.state !== 'recovering' ||
    task.generation !== host.generation ||
    task.source === 'schedule' ||
    !attempt ||
    (attempt.operation !== 'dispatch' && !accountTaskContinuationCut(task)) ||
    attempt.generation === host.generation ||
    attempt.cursor === null ||
    !attempt.messageId
  )
    return false;
  // A3 only inherits the accepted stage after recording a resume-native
  // decision. The current unsuperseded fence can carry that original cut.
  const [prior] = await getDatabase()`
    select original.execution_id from allrice_d_entry_account_execution_fences original
    where original.person_id=${host.personId} and original.organization_id=${host.organizationId}
      and original.vm_id=${host.vmId} and original.execution_id=${task.id}
      and original.native_session_id=${task.nativeSessionId}
      and original.generation=${attempt.generation} and original.stage='accepted'
      and original.recovery='resume-native' and original.superseded_by=original.recovery_generation
      and original.message_id=${attempt.messageId} and original.recovery_cursor=${attempt.cursor}
      and (original.superseded_by=${host.generation} or (
        ${
          (usesDelegationRecoveryCut(task) ||
            Boolean(accountTaskContinuationCut(task))) &&
          attempt.receiptId === attempt.messageId
        }
        and original.cursor=${attempt.cursor}
        and exists (
          select 1 from allrice_d_entry_account_execution_fences adopted
          where adopted.person_id=original.person_id and adopted.organization_id=original.organization_id
            and adopted.vm_id=original.vm_id and adopted.execution_id=original.execution_id
            and adopted.native_session_id=original.native_session_id and adopted.generation=${host.generation}
            and adopted.stage='accepted' and adopted.superseded_by is null
            and adopted.message_id=original.message_id and adopted.cursor=original.recovery_cursor
        )
      ))`;
  return Boolean(prior);
}

export async function assertAccountRecoveryArm(
  tx: EmployeeInboxTransaction,
  host: DEntryAccountHostKey,
  binding: DEntryEmployeeSessionBinding,
  task: DEntryTaskClaim,
  checkpoint: DEntryTaskCheckpoint,
  operation: 'resume' | 'discard',
) {
  const { source } = checkpoint;
  const continuation = accountTaskContinuationCut(task);
  if (
    task.attempt?.operation !== 'resume' ||
    (source.operation !== 'dispatch' && !continuation) ||
    source.generation === host.generation ||
    !source.messageId ||
    source.receiptId !== source.messageId ||
    source.cursor === null ||
    (operation === 'discard' &&
      task.source !== 'prompt' &&
      !usesDelegationRecoveryCut(task))
  )
    throw denied();
  const [arm] = await tx`
    select q.id from allrice_d_entry_task_queue q
    join allrice_d_entry_account_execution_fences f
      on f.person_id=q.person_id and f.organization_id=q.organization_id
      and f.execution_id=q.id and f.vm_id=q.vm_id
      and f.native_session_id=q.native_session_id and f.generation=q.claim_generation
    where q.id=${task.id} and q.person_id=${host.personId}
      and q.organization_id=${host.organizationId} and q.vm_id=${host.vmId}
      and q.claim_id=${task.claimId} and q.claim_generation=${host.generation}
      and q.claim_instance_id=${host.instanceId} and q.claim_epoch=${host.leaseEpoch}
      and q.native_attempt_id=${task.attempt.attemptId}
      and q.native_session_id=${binding.nativeSessionId}
      and q.workspace_id=${binding.workspaceId} and q.thread_id=${binding.threadId}
      and q.employee_instance_id=${binding.employeeInstanceId}
      and q.source=${task.source} and q.request_id=${task.requestId}
      and q.native_operation='resume' and q.native_message_id is null
      ${continuation ? tx`and q.input->>'nativeDispatchScopeId'=${continuation.scopeId}` : tx``}
      and q.checkpoint=${tx.json(checkpoint)}
      and f.superseded_by is null and f.message_id=${source.messageId} and f.cursor=${source.cursor}
      ${
        operation === 'discard'
          ? tx`and q.state in ('dispatching','recovering','uncertain')
            and q.no_acceptance_retryable=false and q.no_acceptance_receipt=${checkpoint.checkpointId}
            and f.stage in ('dispatching','effect-unknown')`
          : tx`and q.state='dispatching' and f.stage='dispatching'`
      }
      and not exists (select 1 from allrice_runs r where r.id=q.id)
      and not exists (
        select 1 from allrice_model_gateway_calls g
        where g.person_id=q.person_id and g.organization_id=q.organization_id
          and g.binding->'execution'->>'runId'=q.id::text)
    for share of q,f`;
  if (!arm || (await hasUnsettledDEntryRootEffects(tx, binding)))
    throw denied();
}

export function createAccountRecoveryAuthority(
  store: DEntryAccountHostStore,
  readTeamReturnPreference?: ReadTeamReturnPreference,
): DEntryTaskRecoveryAuthority {
  return {
    async withCurrent(host, binding, task, checkpoint, signal, operation) {
      const source = checkpoint.source;
      if (
        task.state !== 'dispatching' ||
        task.source === 'schedule' ||
        !task.loginSessionId ||
        !task.attempt ||
        task.attempt.operation !== 'resume' ||
        task.attempt.generation !== host.generation ||
        (source.operation !== 'dispatch' &&
          !accountTaskContinuationCut(task)) ||
        source.generation === host.generation ||
        !source.messageId ||
        source.receiptId !== source.messageId ||
        source.cursor === null ||
        !sameCheckpoint(task.checkpoint, checkpoint)
      )
        throw denied();
      const teamReturn = task.input.teamReturnToLead === true;
      if (
        teamReturn &&
        !(await teamReturnLeadCurrent(
          binding,
          login(binding, task.id, task.loginSessionId),
        ))
      )
        throw new AccountTeamReturnRevoked();
      const verifiedTeamReturnPreference = teamReturn
        ? await prepareAccountTeamReturnPreference(
            binding,
            task,
            signal,
            readTeamReturnPreference,
            { warm: Boolean(readTeamReturnPreference?.checkReady) },
          )
        : undefined;
      return withDEntryBusinessAuthority(
        {
          address: binding,
          host,
          source:
            task.source === 'delegation'
              ? {
                  kind: 'delegation',
                  issuer: DEntryDelegationOriginSchema.parse(
                    task.input.delegation,
                  ),
                  loginSessionId: task.loginSessionId,
                  executionId: task.id,
                }
              : {
                  kind: 'human',
                  context: login(binding, task.id, task.loginSessionId),
                },
        },
        signal,
        async (_scope, tx, active) => {
          await assertAccountRecoveryArm(
            tx,
            host,
            binding,
            task,
            checkpoint,
            'resume',
          );
          if (task.source === 'delegation')
            await assertDEntryMemberDelegationGrant(
              tx,
              binding,
              task.input,
              task.loginSessionId,
            ).catch((error: unknown) => {
              if (error instanceof DEntryA2WriteFrozenError)
                throw new NativePromptReprepare(undefined, { cause: error });
              throw error;
            });
          await assertAccountTeamReturn(
            tx,
            host,
            binding,
            task,
            active,
            verifiedTeamReturnPreference,
          );
          active.throwIfAborted();
          return operation(active, tx);
        },
        (use) => store.withWriter(host, ({ tx }) => use(tx)),
      );
    },
  };
}

function sameCheckpoint(
  actual: DEntryTaskCheckpoint | null,
  expected: DEntryTaskCheckpoint,
) {
  return (
    actual?.checkpointId === expected.checkpointId &&
    actual.evidenceId === expected.evidenceId &&
    actual.source.attemptId === expected.source.attemptId &&
    actual.source.generation === expected.source.generation &&
    actual.source.messageId === expected.source.messageId &&
    actual.source.cursor === expected.source.cursor
  );
}
