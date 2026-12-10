import {
  DEntryDelegationOriginSchema,
  UuidSchema,
  type DEntryAccountExecutionFence,
  type DEntryAccountHostKey,
  type DEntryEmployeeSessionBinding,
  type RequestContext,
} from '@allrice/contracts';
import {
  assertDEntryAccountHostWriter,
  createDEntryTaskQueue,
  databaseErrorCode,
  DataAccessError,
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
import type { DEntryTaskRecoveryAuthority } from './employee-task-queue.js';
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
  const attempt = task.attempt;
  if (
    task.state !== 'uncertain' ||
    !request ||
    !attempt?.messageId ||
    attempt.cursor === null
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
        messageId: attempt.messageId,
        cursor: attempt.cursor,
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
  const [original] = await getDatabase()<
    {
      request_id: string;
      login_session_id: string;
      team_return: boolean;
      issuer: unknown;
    }[]
  >`
    select q.request_id,q.login_session_id,
      (q.source='delegation' and q.input->>'teamReturnToLead'='true') is true as team_return,
      q.input->'delegation' as issuer
    from allrice_d_entry_task_queue q
    where q.id=${prior.executionId} and q.person_id=${binding.personId}
      and q.organization_id=${binding.organizationId} and q.vm_id=${binding.vmId}
      and q.workspace_id=${binding.workspaceId} and q.thread_id=${binding.threadId}
      and q.employee_instance_id=${binding.employeeInstanceId}
      and q.native_session_id=${binding.nativeSessionId} and q.source in ('prompt','delegation')
      and q.state='running' and q.claim_generation=${prior.generation}
      and q.native_generation=${prior.generation} and q.native_operation='dispatch'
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
    task.source === 'schedule' ||
    !attempt ||
    attempt.operation !== 'dispatch' ||
    attempt.generation === host.generation ||
    attempt.cursor === null ||
    !attempt.messageId
  )
    return false;
  const [prior] = await getDatabase()`
    select execution_id from allrice_d_entry_account_execution_fences
    where person_id=${host.personId} and organization_id=${host.organizationId}
      and vm_id=${host.vmId} and execution_id=${task.id}
      and native_session_id=${task.nativeSessionId}
      and generation=${attempt.generation} and stage='accepted'
      and recovery='resume-native' and recovery_generation=${host.generation}
      and superseded_by=${host.generation}
      and message_id=${attempt.messageId} and recovery_cursor=${attempt.cursor}`;
  return Boolean(prior);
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
        source.operation !== 'dispatch' ||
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
          const [arm] = await tx`
            select q.id from allrice_d_entry_task_queue q
            join allrice_d_entry_account_execution_fences f
              on f.person_id=q.person_id and f.organization_id=q.organization_id
              and f.execution_id=q.id and f.vm_id=q.vm_id
              and f.native_session_id=q.native_session_id and f.generation=q.claim_generation
            where q.id=${task.id} and q.person_id=${host.personId}
              and q.organization_id=${host.organizationId} and q.vm_id=${host.vmId}
              and q.claim_id=${task.claimId} and q.claim_generation=${host.generation}
              and q.native_attempt_id=${task.attempt!.attemptId}
              and q.native_session_id=${binding.nativeSessionId}
              and q.state='dispatching' and q.native_operation='resume'
              and q.native_message_id is null
              and q.checkpoint->>'checkpointId'=${checkpoint.checkpointId}
              and f.stage='dispatching' and f.superseded_by is null
              and f.message_id=${source.messageId} and f.cursor=${source.cursor}
              and not exists (select 1 from allrice_runs r where r.id=q.id)
              and not exists (
                select 1 from allrice_model_gateway_calls g
                where g.person_id=q.person_id and g.organization_id=q.organization_id
                  and g.binding->'execution'->>'runId'=q.id::text)
            for share of q,f`;
          if (!arm || (await hasUnsettledDEntryRootEffects(tx, binding)))
            throw denied();
          await assertAccountTeamReturn(
            tx,
            host,
            binding,
            task,
            active,
            verifiedTeamReturnPreference,
          );
          // Team return has no A3 write in this callback. Only the final
          // exact Guest resume needs the shared Host fence.
          if (teamReturn)
            await assertDEntryAccountHostWriter(tx, host, true, true);
          active.throwIfAborted();
          return operation(active, tx);
        },
        teamReturn
          ? undefined
          : (use) => store.withWriter(host, ({ tx }) => use(tx)),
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
