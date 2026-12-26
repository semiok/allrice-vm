import { createHash, randomUUID } from 'node:crypto';
import { nativePromptAccepted } from '../d-entry-first-prompt.ts';
import { dispatchReplayedKey, terminalTurnKey } from './types.ts';
import { isDeepStrictEqual } from 'node:util';
import type { TransactionSql } from 'postgres';
import { z } from 'zod';
import {
  D_ENTRY_DEFAULT_ACTIVE_TASK_LIMIT,
  D_ENTRY_DELEGATION_RESERVE_THRESHOLD,
  dEntryTaskModelSelectionKey,
  dEntryDraftModelKey,
  dEntryDraftSkillsKey,
  DEntryDraftSkillsSchema,
  isNativeContinuationRequest,
  type DEntryDraftModel,
  type DEntryDraftSkill,
  dEntryBuiltInDelegationKey,
  readBuiltInDelegationEvidence,
  dEntryAdmittedTeamIntentKey,
  DEntryAdmittedTeamIntentSchema,
  type DEntryAdmittedTeamIntent,
  DEntryDelegationOriginSchema,
  DEntryTeamReturnAuthorizationSchema,
  DEntryPromptReceiptSchema,
  DEntryPromptRequestIdSchema,
  DEntryTaskActiveLimitSchema,
  DEntryTaskEditTextSchema,
  DEntryTaskEnqueueSchema,
  DEntryTaskQueueCursorSchema,
  DEntryTaskQueueViewSchema,
  UuidSchema,
  type DEntryAccountHostKey,
  type DEntryEmployeeSessionAddress,
  type DEntryEmployeeSessionBinding,
  type DEntryTaskEditOutcome,
  type DEntryTaskEnqueue,
  type DEntryTaskQueueState,
  type RequestContext,
} from '@allrice/contracts';
import { accountBrandMediaRoot } from '../brand-media/account-root.ts';
import { readContentPrincipal } from '../content-maintenance.ts';
import { DataAccessError } from '../data.ts';
import { hasUnfinishedDEntryTaskWrites } from '../d-entry-a2-write-revocation.ts';
import {
  DEntryAccountModelPolicyBusy,
  lockDEntryAccountModelSelection,
  readDEntryAccountModelSelection,
  readDEntryLoginDispatchDeadline,
} from '../d-entry-account-model-selection.ts';
import { hasUnsettledDEntryRootEffects } from '../d-entry-business-authority.ts';
import { accountDiskPurgeRecorded } from '../d-entry.ts';
import type { DEntryTeamReturn } from '../d-entry-team-returns.ts';
import { deny } from './errors.ts';
import { promptInboxAcceptance, unofferedPromptResume } from './receipts.ts';
import {
  allocateQuotaPosition,
  lockJoinedUncertainFence,
  lockQuota,
  lockTransitionRow,
  sqlState,
  authorizedQueueThread,
  visible,
  writeTransitionRow,
} from './sql.ts';
import type { QueueTransactions } from './transactions.ts';
import { active, queueTransitions } from './transitions.ts';
import type {
  DEntryTaskClaim,
  DEntryTaskHost,
  DEntryTaskHostWriter,
  Row,
  Source,
} from './types.ts';

/** Schedule callers provide the A5 transactional check of the exact occurrence.
 * No browser claims, guessed login sessions or native side effects in this callback. */
import {
  admittedSteersKey,
  extractContentSummary,
  steerAttemptKey,
  steeredIntoKey,
} from './steer.ts';
import { stageDEntryTaskWake } from './wakeups.ts';

export class DEntryDraftPromptConflict extends Error {
  constructor() {
    super('D_ENTRY_DRAFT_PROMPT_CONFLICT');
  }
}
type DraftAdmission = {
  model?: DEntryDraftModel;
  skills?: readonly DEntryDraftSkill[];
};

const jsonValue = z.json();
const singleTextPrompt = z.tuple([
  z.strictObject({ type: z.literal('text'), text: z.string() }),
]);
const ownerSkipKey = 'ownerSkipRequest';
const dismissedPromptKey = 'dismissedUnconfirmedPrompt';
const reservedInputKeys = [
  ownerSkipKey,
  dismissedPromptKey,
  dEntryTaskModelSelectionKey,
  dEntryDraftModelKey,
  dEntryDraftSkillsKey,
  dEntryAdmittedTeamIntentKey,
  dEntryBuiltInDelegationKey,
  steerAttemptKey,
  steeredIntoKey,
  admittedSteersKey,
] as const;

function purgedPromptRoot(tx: TransactionSql) {
  return tx`(v.vm_id<>n.vm_id or (v.phase='deleted' and not v.disk_retained))
    and ${accountDiskPurgeRecorded(tx, tx`n.vm_id`, tx`n.organization_id`, tx`n.person_id`)}`;
}

function unconfirmedDispatch(tx: TransactionSql) {
  return tx`q.state in ('dispatching', 'recovering', 'uncertain', 'failed')
    and q.native_message_id is null and not q.native_prompt_not_accepted`;
}

function closedUnconfirmedPrompt(tx: TransactionSql) {
  return tx`q.state='failed' and q.native_operation='dispatch'
    and q.native_attempt_id is not null and q.native_message_id is null
    and q.native_receipt_id is null and q.native_cursor is null
    and q.no_acceptance_retryable is null and not q.native_prompt_not_accepted
    and q.input->>${dismissedPromptKey} is distinct from 'true'
    and exists (select 1 from allrice_d_entry_account_execution_fences f
      where f.execution_id=q.id and f.person_id=q.person_id and f.organization_id=q.organization_id
        and f.vm_id=q.vm_id and f.native_session_id=q.native_session_id and f.generation=q.native_generation
        and f.stage='finished' and f.message_id is null and f.superseded_by is null)`;
}

function currentQueueRoot(tx: TransactionSql, allowPurgedReceipt = false) {
  return tx`exists (
    select 1 from allrice_d_entry_employee_sessions n
    join person_virtual_machines v on v.person_id=n.person_id
      and v.organization_id=n.organization_id
    where n.thread_id=q.thread_id and n.vm_id=q.vm_id
      and n.organization_id=q.organization_id and n.person_id=q.person_id
      and n.workspace_id=q.workspace_id and n.employee_instance_id=q.employee_instance_id
      and n.native_session_id=q.native_session_id and n.parent_native_session_id is null
      and ((v.vm_id=n.vm_id and v.disk_retained and v.phase<>'deleted')
        ${
          allowPurgedReceipt
            ? tx`or (${purgedPromptRoot(tx)}
              and (${nativePromptAccepted(tx)} or q.native_prompt_not_accepted
                or q.state='cancelled' or (${unconfirmedDispatch(tx)})))`
            : tx``
        })
  )`;
}

function promptPosition(tx: TransactionSql) {
  return tx`q.source='prompt' and not (q.input ? 'brandMediaAi')
    and q.input->>${dismissedPromptKey} is distinct from 'true'
    and q.input->'request'->>'requestId'=q.request_id
    and jsonb_typeof(q.input->'request'->'content')='array'
    and q.input->'request'->'content'<>'[]'::jsonb
    and (q.state<>'cancelled' or ${nativePromptAccepted(tx)})`;
}

function lacksNativePromptHistory(
  tx: TransactionSql,
  root: ReturnType<typeof nativePromptAccepted>,
) {
  return tx`not exists (
    select 1 from allrice_d_entry_task_queue q
    where ${root} and ${promptPosition(tx)} and ${nativePromptAccepted(tx)}
  )`;
}

type FirstPromptProjection = {
  requestId: string;
  state: DEntryTaskQueueState;
  nativeAccepted: boolean;
  nativeNotAccepted: true | null;
  canDismissUnconfirmed: true | null;
  text: string;
};

function firstPromptSql(
  tx: TransactionSql,
  context: RequestContext,
  thread: string,
) {
  // Negative native receipts and cancellations do not consume the first
  // question. If all attempts were rejected, restore the latest draft.
  return tx`(
    select row_to_json(prompt) from (
        select first.request_id as "requestId", first.state,
          first.native_accepted as "nativeAccepted",
          nullif(first.native_prompt_not_accepted, false) as "nativeNotAccepted",
          nullif(first.can_dismiss, false) as "canDismissUnconfirmed",
          left(coalesce((select string_agg(part->>'text', E'\\n' order by ord)
            from jsonb_array_elements(case
              when jsonb_typeof(first.content)='array' then first.content
              else '[]'::jsonb end) with ordinality parts(part, ord)
            where part->>'type'='text' and jsonb_typeof(part->'text')='string'), ''), 131072) as text
        from (
          select q.request_id, q.state, ${nativePromptAccepted(tx)} as native_accepted,
            q.vm_id, q.native_session_id,
            q.input->'request'->'content' as content, q.native_prompt_not_accepted,
            (${closedUnconfirmedPrompt(tx)}) as can_dismiss
          from allrice_d_entry_task_queue q
          where q.thread_id=${thread} and ${promptPosition(tx)}
            and q.login_session_id=${context.sessionId} and ${visible(tx, context)}
            and ${currentQueueRoot(tx)}
            and exists (
              select 1 from allrice_sessions login
              join allrice_users person on person.id=login.user_id and person.status='active'
              join allrice_organizations org on org.id=q.organization_id and org.archived_at is null
              where login.id=${context.sessionId} and login.user_id=q.person_id
                and login.revoked_at is null and login.expires_at>clock_timestamp()
            )
          order by q.native_prompt_not_accepted,
            case when q.native_prompt_not_accepted then -q.position else q.position end
          limit 1
        ) first
        where (first.state in ('failed', 'uncertain')
          or (first.state not in ('succeeded', 'cancelled') and not first.native_accepted))
          and (case when first.state='failed' and not first.native_accepted
             and first.native_prompt_not_accepted is not true
            then ${lacksNativePromptHistory(
              tx,
              tx`q.thread_id=${thread}
              and q.person_id=${context.actor.id} and q.organization_id=${context.organizationId}
              and q.vm_id=first.vm_id and q.native_session_id=first.native_session_id`,
            )}
            else true end)
    ) prompt
  )`;
}

function editableContentSql(tx: TransactionSql) {
  return tx`case
    when q.state=${sqlState(tx, queueTransitions.edit.from[0])}
      and q.source='prompt'
      and not (q.input ? 'brandMediaAi')
      and not (q.input ? ${steerAttemptKey})
      and jsonb_typeof(q.input->'request')='object'
    then case
      when jsonb_typeof(q.input->'request'->'content')='array'
      then case
        when jsonb_array_length(q.input->'request'->'content')>0
          and not exists (
            select 1
            from jsonb_array_elements(q.input->'request'->'content') elem
            where case
              when jsonb_typeof(elem)='object'
              then elem->>'type' is distinct from 'text'
                or jsonb_typeof(elem->'text') is distinct from 'string'
                or (select count(*) from jsonb_object_keys(elem))<>2
              else true
            end
          )
        then q.input->'request'->'content'
        else null
      end
      else null
    end
    else null
  end`;
}

function contentSummarySql(tx: TransactionSql) {
  return tx`case
    when q.state=${sqlState(tx, queueTransitions.edit.from[0])}
      and q.source='prompt'
      and not (q.input ? 'brandMediaAi')
      and jsonb_typeof(q.input->'request')='object'
      and jsonb_typeof(q.input->'request'->'content')='array'
    then (
      select jsonb_agg(
        case
          when jsonb_typeof(elem)='object'
            and elem->>'type'='text'
            and jsonb_typeof(elem->'text')='string'
            then jsonb_build_object('type', 'text', 'text', elem->'text')
          when jsonb_typeof(elem)='object' and elem->>'type'='image'
            then jsonb_build_object('type', 'image', 'name', elem->'name')
          when jsonb_typeof(elem)='object' and elem->>'type'='file'
            then jsonb_build_object(
              'type', 'file',
              'name', coalesce(elem->'name', elem->'filename'),
              'bytes', coalesce(elem->'bytes', elem->'size')
            )
          else jsonb_build_object('type', 'other')
        end
        order by ord
      )
      from jsonb_array_elements(q.input->'request'->'content')
        with ordinality as parts(elem, ord)
    )
    else null
  end`;
}

function extractEditableContent(content: unknown): string | null {
  if (!Array.isArray(content) || content.length === 0) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object' || Array.isArray(block))
      return null;
    const record = block as Record<string, unknown>;
    if (
      Object.keys(record).length !== 2 ||
      record.type !== 'text' ||
      typeof record.text !== 'string'
    )
      return null;
    parts.push(record.text);
  }
  const text = parts.join('');
  return text.trim().length > 0 ? text : null;
}

function readOwnerSkipRequest(task: Row) {
  const request = task.input[ownerSkipKey];
  if (
    !request ||
    typeof request !== 'object' ||
    Array.isArray(request) ||
    request.attemptId !== task.native_attempt_id ||
    !UuidSchema.safeParse(request.loginSessionId).success
  )
    return null;
  return request;
}

function ownerSkipScope(
  host: DEntryTaskHost,
  snapshot: DEntryTaskClaim,
  loginSessionId: string,
): RequestContext {
  return {
    actor: { type: 'user', id: host.personId },
    organizationId: host.organizationId,
    workspaceId: snapshot.workspaceId,
    sessionId: loginSessionId,
    requestId: snapshot.id,
    authenticatedAt: new Date().toISOString(),
    memberships: [],
  };
}

async function lockVisibleTask(
  tx: TransactionSql,
  scope: RequestContext,
  taskId: string,
  threadId: string,
) {
  if (!(await readContentPrincipal(scope, tx, true))?.writable) return deny();
  // Take the same identity, Session, quota and task locks as ordinary intake.
  const [allowed] = await tx`select q.id from allrice_d_entry_task_queue q
    where q.id=${taskId} and q.thread_id=${threadId} and ${visible(tx, scope, true)}`;
  if (!allowed || (await lockQuota(tx, scope.actor.id)) === null)
    throw new DataAccessError('not_found');
  const [task] = await tx<Row[]>`select q.* from allrice_d_entry_task_queue q
    where q.id=${taskId} and q.thread_id=${threadId} and ${visible(tx, scope)}
      and exists (select 1 from allrice_sessions login
        where login.id=${scope.sessionId ?? null} and login.user_id=q.person_id
          and login.revoked_at is null and login.expires_at>clock_timestamp())
    for update of q`;
  if (!task) throw new DataAccessError('not_found');
  return task;
}

function promptInboxReceipt(snapshot: DEntryTaskClaim) {
  if (snapshot.attempt?.messageId) return snapshot.attempt;
  return snapshot.checkpoint?.source;
}

/** A3 holds VM and Host. Admission adds identity and the visible Session,
 * then both paths lock A4 quota → task → fence. Guest I/O runs after commit. */
async function lockUncertainSkip(
  tx: TransactionSql,
  host: DEntryTaskHost,
  snapshot: DEntryTaskClaim,
  scope?: RequestContext,
) {
  if (
    !['uncertain', 'dispatching', 'recovering'].includes(snapshot.state) ||
    snapshot.source !== 'prompt' ||
    snapshot.generation !== host.generation ||
    snapshot.vmId !== host.vmId ||
    snapshot.organizationId !== host.organizationId ||
    snapshot.personId !== host.personId ||
    !snapshot.attempt
  )
    return null;
  await tx`select set_config('lock_timeout', '500ms', true),
    set_config('statement_timeout', '1500ms', true)`;
  let task: Row | undefined;
  if (scope) {
    task = await lockVisibleTask(tx, scope, snapshot.id, snapshot.threadId);
  } else {
    const quotaLimit = await lockQuota(tx, host.personId);
    if (quotaLimit !== null) {
      task = await lockTransitionRow(
        tx,
        host,
        snapshot,
        [snapshot.state],
        {},
        quotaLimit,
      );
    }
  }
  const receipt = task && promptInboxAcceptance(task);
  const observed = promptInboxReceipt(snapshot);
  if (
    !task ||
    task.state !== snapshot.state ||
    (task.state !== 'uncertain' && !unofferedPromptResume(task)) ||
    task.source !== 'prompt' ||
    task.claim_id !== snapshot.claimId ||
    task.claim_generation !== host.generation ||
    task.claim_instance_id !== host.instanceId ||
    Number(task.claim_epoch) !== host.leaseEpoch ||
    task.vm_id !== host.vmId ||
    task.workspace_id !== snapshot.workspaceId ||
    task.employee_instance_id !== snapshot.employeeInstanceId ||
    task.thread_id !== snapshot.threadId ||
    task.native_session_id !== snapshot.nativeSessionId ||
    task.native_attempt_id !== snapshot.attempt.attemptId ||
    !receipt ||
    receipt.messageId !== observed?.messageId ||
    receipt.cursor !== observed?.cursor
  )
    return null;
  const request = readOwnerSkipRequest(task);
  if (
    !request ||
    (scope
      ? request.loginSessionId !== scope.sessionId
      : !UuidSchema.safeParse(request.admittedLoginSessionId).success) ||
    !(await lockJoinedUncertainFence(tx, task))
  )
    return null;
  const root = {
    ...host,
    workspaceId: task.workspace_id,
    employeeInstanceId: task.employee_instance_id,
    threadId: task.thread_id,
    nativeSessionId: task.native_session_id,
  };
  if (
    (await hasUnsettledDEntryRootEffects(tx, root)) ||
    (await hasUnfinishedDEntryTaskWrites(tx, host, root, false))
  )
    return null;
  return { task, request };
}

export type AuthorizeQueuedSchedule = (
  tx: TransactionSql,
  binding: DEntryEmployeeSessionBinding,
  requestId: string,
) => Promise<void>;

export async function assertDEntryTeamReturnDisclosures(
  tx: TransactionSql,
  host: DEntryAccountHostKey,
  delivery: DEntryTeamReturn,
  disclosedMemberIds: readonly string[],
  signal: AbortSignal,
  allowRedaction = false,
) {
  signal.throwIfAborted();
  if (!disclosedMemberIds.length) return [];
  const [
    { dEntryTeamReturnContext },
    { readDEntryDelegationRoots, readDEntryActiveDelegationSessions },
    { DEntryA2WriteFrozenError },
  ] = await Promise.all([
    import('../d-entry-team-returns.ts'),
    import('../d-entry-delegation.ts'),
    import('../d-entry-a2-write-revocation.ts'),
  ]);
  const context = dEntryTeamReturnContext(host, delivery);
  if (!(await readContentPrincipal(context, tx, true))?.writable) return deny();
  const byId = new Map(delivery.members.map((member) => [member.id, member]));
  const members = disclosedMemberIds.map((id) => {
    const member = byId.get(id);
    if (
      !member ||
      !isDeepStrictEqual(member.authorization, delivery.authorization)
    )
      return deny();
    return member;
  });
  const workspaces = [
    ...new Set(members.map(({ workspaceId }) => workspaceId)),
  ];
  await tx`select id from allrice_memberships where organization_id=${host.organizationId}
    and user_id=${host.personId} and active
    and (workspace_id is null or workspace_id=any(${workspaces}::uuid[]))
    order by id for share nowait`;
  const nativeIds = members.map(({ nativeSessionId }) => nativeSessionId);
  const roots = await readDEntryDelegationRoots(
    tx,
    host,
    nativeIds,
    'team',
    true,
  );
  // A revoker that was ahead of the locks may have committed a freeze or
  // changed a membership. Re-evaluate the exact roots after acquiring them.
  const { allowedIds, frozenIds } = await readDEntryActiveDelegationSessions(
    tx,
    host,
    nativeIds,
    signal,
  );
  if (frozenIds.length) throw new DEntryA2WriteFrozenError();
  const allowed = new Set(allowedIds);
  const authorized = members.flatMap((member) => {
    const root = roots.get(member.nativeSessionId);
    return allowed.has(member.nativeSessionId) &&
      root?.threadId === member.threadId &&
      root.workspaceId === member.workspaceId &&
      root.employeeInstanceId === member.employeeInstanceId
      ? [member.id]
      : [];
  });
  if (!allowRedaction && authorized.length !== members.length) return deny();
  signal.throwIfAborted();
  return authorized;
}

export function createIntakeMethods(
  {
    transaction,
    readSnapshot,
  }: Pick<QueueTransactions, 'transaction' | 'readSnapshot'>,
  options: { requireCutover?: boolean },
) {
  async function enqueue(
    address: DEntryEmployeeSessionAddress,
    submitted: DEntryTaskEnqueue,
    source: Exclude<Source, 'goal'>,
    authorize: (
      tx: TransactionSql,
      binding: DEntryEmployeeSessionBinding,
      requestId: string,
    ) => Promise<{
      loginSessionId: string | null;
      recheckIssuer?: () => Promise<void | (() => void)>;
    }>,
    signal: AbortSignal,
    teamReturn?: { host: DEntryTaskHost; builtInLeadId?: string },
    guardFirstPrompt = false,
    admittedTeamIntent?: DEntryAdmittedTeamIntent,
    draft?: DraftAdmission,
  ): Promise<{
    id: string;
    state: DEntryTaskQueueState;
    unresolvedFirstPrompt?: true;
    originalRequestId?: string;
  }> {
    signal.throwIfAborted();
    const input = DEntryTaskEnqueueSchema.parse(submitted);
    const draftSkills = DEntryDraftSkillsSchema.optional().parse(draft?.skills);
    const continuation =
      source === 'prompt' && isNativeContinuationRequest(input.input.request);
    if (
      reservedInputKeys.some((key) => key in input.input) ||
      (draftSkills !== undefined &&
        (source !== 'prompt' || !guardFirstPrompt)) ||
      (continuation &&
        (draft || admittedTeamIntent || input.input.brandMediaAi)) ||
      (source === 'prompt' &&
        ['delegation', 'teamReturnToLead', 'teamReturnAuthorization'].some(
          (key) => key in input.input,
        ))
    )
      return deny();
    return transaction(async (tx) => {
      if (source === 'delegation') {
        await tx`set local lock_timeout = '500ms'`;
        await tx`set local statement_timeout = '1500ms'`;
      }
      if (options.requireCutover) {
        const { assertDEntryCutoverAdmission } =
          await import('../d-entry-account-cutover.ts');
        await assertDEntryCutoverAdmission(tx, 'account');
      }
      const { readDEntryEmployeeSessionOrigin } =
        await import('../d-entry-employee-session.ts');
      const origin = await readDEntryEmployeeSessionOrigin(address, tx);
      if (!origin || origin.binding.parentNativeSessionId !== null)
        return deny();
      const binding = origin.binding;
      // Team returns pin the disclosed members before taking VM and Host,
      // so a busy member session cannot stall unrelated work on the account.
      const submissionAuthority =
        source !== 'delegation' || teamReturn
          ? await authorize(tx, binding, input.requestId)
          : undefined;
      // Ordered against publication of the physical idle-stop owner. A task
      // that commits first is seen by the stop guard. A later submit retries
      // the same request after the lifecycle owner leaves.
      const [vm] = await tx<{ lease_owner: string | null }[]>`select lease_owner
        from person_virtual_machines where person_id=${binding.personId}
          and organization_id=${binding.organizationId} and vm_id=${binding.vmId}
          and disk_retained and phase<>'deleted' for share`;
      if (!vm) return deny();
      if (vm.lease_owner !== null) throw Error('D_ENTRY_TASK_VM_TRANSITION');
      const { loginSessionId: login, recheckIssuer } =
        submissionAuthority ?? (await authorize(tx, binding, input.requestId));
      const [available] = await tx`select s.id from allrice_chat_sessions s
        join allrice_employee_instances e on e.id=s.employee_instance_id
        where s.id=${binding.threadId} and s.organization_id=${binding.organizationId}
          and s.workspace_id=${binding.workspaceId} and s.owner_id=${binding.personId}
          and s.employee_instance_id=${binding.employeeInstanceId} and s.archived_at is null
          and s.visibility='private' and s.execution_generation='4.0' and e.archived_at is null
          and ${source === 'prompt' && input.input.brandMediaAi !== undefined}
            = ${accountBrandMediaRoot(tx)}
        for share of s,e`;
      if (!available) return deny();
      if (teamReturn) {
        const { assertDEntryAccountHostWriter } =
          await import('../d-entry-account-host.ts');
        await assertDEntryAccountHostWriter(tx, teamReturn.host, false, true);
      }
      const priorPrompt = async () => {
        const [prior] = await tx<
          {
            id: string;
            state: DEntryTaskQueueState;
            same_request: boolean;
          }[]
        >`
          select id,state,(vm_id=${binding.vmId}
            and native_session_id=${binding.nativeSessionId} and login_session_id=${login}
            and ((state='cancelled' and native_prompt_not_accepted and input='{}'::jsonb)
              or input - ${terminalTurnKey} - ${dispatchReplayedKey} - 'teamReturnDismissed'
              - 'nativeDispatchScopeId' - 'requeuedPromptRequestId'
              - ${dEntryTaskModelSelectionKey} - ${dEntryAdmittedTeamIntentKey} - ${dEntryBuiltInDelegationKey} - ${dEntryDraftModelKey}
              - ${ownerSkipKey} - ${dismissedPromptKey} - ${steerAttemptKey} - ${steeredIntoKey} - ${admittedSteersKey}
              - ${dEntryDraftSkillsKey} = ${tx.json(input.input)}::jsonb
              and (input->${dEntryDraftSkillsKey}) is not distinct from ${draftSkills ? tx.json(draftSkills) : null}::jsonb)) is true as same_request
          from allrice_d_entry_task_queue where person_id=${binding.personId}
            and organization_id=${binding.organizationId} and source='prompt'
            and request_id=${input.requestId}`;
        if (prior && !prior.same_request)
          throw Error('D_ENTRY_TASK_REQUEST_CONFLICT');
        if (prior) return { id: prior.id, state: prior.state };
      };
      const stored =
        source === 'prompt' && !draft ? await priorPrompt() : undefined;
      if (stored) return stored;
      let assertIssuerCurrent: void | (() => void) = undefined;
      if (recheckIssuer) {
        if ((await lockQuota(tx, binding.personId)) === null) return deny();
        assertIssuerCurrent = await recheckIssuer();
      } else {
        await tx`insert into allrice_d_entry_task_quotas(person_id)
          values (${binding.personId}) on conflict (person_id) do nothing`;
      }
      // Allocate a cursor within the account; a queue reader cannot infer
      // submissions in unrelated accounts from gaps in a global sequence.
      const nextPosition = await allocateQuotaPosition(tx, binding.personId);
      if (nextPosition === null) return deny();
      if (teamReturn?.builtInLeadId) {
        // Pin the Lead only after the VM, Host and account quota. A concurrent
        // cancellation or dismissal follows the same Queue lock order.
        const [lead] = await tx<
          { id: string; requestId: string; input: Record<string, unknown> }[]
        >`select id, request_id as "requestId", input from allrice_d_entry_task_queue
          where id=${teamReturn.builtInLeadId} and source='prompt'
            and person_id=${binding.personId} and organization_id=${binding.organizationId}
            and workspace_id=${binding.workspaceId} and employee_instance_id=${binding.employeeInstanceId}
            and thread_id=${binding.threadId} and native_session_id=${binding.nativeSessionId}
            and vm_id=${binding.vmId} and login_session_id=${login}
            and state in ('succeeded','failed') and native_message_id is not null
            and input->>'teamReturnDismissed' is distinct from 'true' for share nowait`;
        if (
          !lead ||
          !readBuiltInDelegationEvidence(lead.input, binding, {
            ...lead,
            loginSessionId: login,
          })
        )
          return deny();
      }
      if (draft) {
        // The quota row serializes submitters. A concurrent exact replay must
        // see the original before a stale model revision can cause a rejection.
        const stored = await priorPrompt();
        if (stored) return stored;
      }
      if (guardFirstPrompt) {
        // The quota lock serializes simultaneous browser submissions to a
        // blank root, including separate documents with different request IDs.
        const root = tx`q.thread_id=${binding.threadId} and q.vm_id=${binding.vmId}
          and q.native_session_id=${binding.nativeSessionId}
          and q.person_id=${binding.personId} and q.organization_id=${binding.organizationId}`;
        const [first] = await tx<
          {
            id: string;
            request_id: string;
            login_session_id: string | null;
            state: DEntryTaskQueueState;
            native_accepted: boolean;
            lacks_native_history: boolean;
          }[]
        >`
          select first.*, (case when ${draftSkills !== undefined} or (first.state='failed' and not first.native_accepted)
            then ${lacksNativePromptHistory(tx, root)} else true end) as lacks_native_history
          from (
            select q.id,q.request_id,q.login_session_id,q.state,
              ${nativePromptAccepted(tx)} as native_accepted
            from allrice_d_entry_task_queue q
            where ${root} and ${promptPosition(tx)} and not q.native_prompt_not_accepted
            order by q.position limit 1
          ) first`;
        if (draftSkills && first && !first.lacks_native_history)
          throw new DEntryDraftPromptConflict();
        if (
          first &&
          first.request_id !== input.requestId &&
          !first.native_accepted &&
          first.lacks_native_history &&
          !['succeeded', 'cancelled'].includes(first.state)
        ) {
          return {
            id: first.id,
            state: first.state,
            unresolvedFirstPrompt: true as const,
            ...(first.login_session_id === login && {
              originalRequestId: first.request_id,
            }),
          };
        }
      }
      if (source === 'delegation') {
        const issuer = DEntryDelegationOriginSchema.parse(
          input.input.delegation,
        );
        const [conflict] = await tx`select id from allrice_d_entry_task_queue
          where person_id=${binding.personId} and organization_id=${binding.organizationId}
            and source='delegation' and input->'delegation'->>'runId'=${issuer.runId}
            and input->'delegation'->>'callId'=${issuer.callId} and request_id<>${input.requestId}`;
        if (conflict) throw Error('D_ENTRY_TASK_REQUEST_CONFLICT');
      }

      const admittedInput = { ...input.input };
      const taskId = randomUUID();
      if (
        source === 'prompt' &&
        guardFirstPrompt &&
        !continuation &&
        login &&
        !admittedTeamIntent &&
        !input.input.brandMediaAi
      ) {
        admittedInput[dEntryBuiltInDelegationKey] = {
          kind: 'built-in',
          taskId,
          requestId: input.requestId,
          loginSessionId: login,
          binding,
        };
      }
      if (admittedTeamIntent) {
        const intent = DEntryAdmittedTeamIntentSchema.parse(admittedTeamIntent);
        if (
          (source !== 'prompt' &&
            !(teamReturn && input.input.teamReturnToLead === true)) ||
          intent.rootSessionId !== binding.nativeSessionId
        )
          return deny();
        if (intent.grantEpoch) {
          const { readTeamTaskPluginGrant } =
            await import('../team-task-plugin.ts');
          if (
            (await readTeamTaskPluginGrant(tx, binding, true)) !==
            intent.grantEpoch
          ) {
            return deny();
          }
        }
        admittedInput[dEntryAdmittedTeamIntentKey] = intent;
      }
      if (draftSkills) admittedInput[dEntryDraftSkillsKey] = draftSkills;
      if (draft?.model) {
        await lockDEntryAccountModelSelection(tx, binding).catch(
          (error: unknown) => {
            // The account quota lock has already fenced an exact replay. This
            // busy result is known before the new prompt can be inserted.
            if (error instanceof DEntryAccountModelPolicyBusy)
              throw new DEntryDraftPromptConflict();
            throw error;
          },
        );
        const { revision, ...selected } = draft.model;
        const saved = await readDEntryAccountModelSelection(binding, tx, true);
        if (
          saved?.revision !== revision ||
          !isDeepStrictEqual(saved.selected, selected)
        )
          throw new DEntryDraftPromptConflict();
        admittedInput[dEntryDraftModelKey] = draft.model;
      }

      signal.throwIfAborted();
      const [inserted] = await tx<
        { id: string; state: DEntryTaskQueueState }[]
      >`
        insert into allrice_d_entry_task_queue
          (id,person_id,position,dispatch_position,organization_id,workspace_id,employee_instance_id,thread_id,vm_id,native_session_id,
           source,request_id,login_session_id,input,state)
        values (${taskId},${binding.personId},${nextPosition},${nextPosition},${binding.organizationId},${binding.workspaceId},
          ${binding.employeeInstanceId},${binding.threadId},${binding.vmId},${binding.nativeSessionId},
          ${source},${input.requestId},${login},${tx.json(admittedInput)},${queueTransitions.enqueue.to})
        on conflict (person_id,organization_id,source,request_id) do nothing
        returning id,state`;
      if (inserted) {
        await stageDEntryTaskWake(tx, {
          personId: binding.personId,
          kind: 'ready',
          taskId: inserted.id,
        });
        assertIssuerCurrent?.();
        return inserted;
      }
      if (source === 'prompt') {
        const prior = await priorPrompt();
        if (!prior) throw Error('D_ENTRY_TASK_REQUEST_CONFLICT');
        return prior;
      }
      const [prior] = await tx<{ id: string; state: DEntryTaskQueueState }[]>`
        select id,state from allrice_d_entry_task_queue where person_id=${binding.personId}
          and organization_id=${binding.organizationId} and source=${source} and request_id=${input.requestId}
          and vm_id=${binding.vmId} and native_session_id=${binding.nativeSessionId}
          and ${
            source === 'delegation'
              ? tx`((input - ${terminalTurnKey} - ${dispatchReplayedKey} - 'nativeDispatchScopeId' - ${dEntryTaskModelSelectionKey} - 'teamReturnAuthorization' - 'teamReturnDisclosedMemberIds' - ${dEntryAdmittedTeamIntentKey}) #- '{delegation,callId}') =
                ((${tx.json(input.input)}::jsonb - 'teamReturnAuthorization') #- '{delegation,callId}')`
              : tx`input=${tx.json(admittedInput)}`
          }`;
      if (!prior) throw Error('D_ENTRY_TASK_REQUEST_CONFLICT');
      assertIssuerCurrent?.();
      return prior;
    });
  }

  return {
    /** Existing inbox attempts drain after a reduction. Return excess
     * unarmed reservations to the queue before they can start new work. */
    async configureAccount(personId: string, requestedLimit: number) {
      const id = UuidSchema.parse(personId);
      const limit = DEntryTaskActiveLimitSchema.parse(requestedLimit);
      await transaction(async (tx) => {
        const [created] =
          await tx`insert into allrice_d_entry_task_quotas(person_id,active_limit)
          values (${id},${limit}) on conflict (person_id) do nothing returning person_id`;
        if (created) {
          await stageDEntryTaskWake(tx, { personId: id, kind: 'ready' });
          return;
        }
        const previous = await lockQuota(tx, id);
        if (previous === limit) return;
        if (previous !== null && previous > limit) {
          const hasReserve = limit >= D_ENTRY_DELEGATION_RESERVE_THRESHOLD;
          const [alreadyArmed] = await tx<
            { count: number }[]
          >`select count(*)::integer as count
            from allrice_d_entry_task_queue where person_id=${id}
              and (not ${hasReserve} or source<>'delegation')
              and (state in ${tx(['dispatching', 'running', 'recovering', 'uncertain'])}
                or (source='goal' and state=${sqlState(tx, queueTransitions.refreshReservation.from[0])}))`;
          const keep = Math.max(0, limit - (alreadyArmed?.count ?? 0));
          await tx`update allrice_d_entry_task_queue set state=${queueTransitions.releaseReservation.to},
            claim_id=null, claim_instance_id=null, claim_epoch=null, claim_generation=null,
            updated_at=clock_timestamp()
            where id in (select id from allrice_d_entry_task_queue where person_id=${id}
              and source<>'goal' and (not ${hasReserve} or source<>'delegation')
              and state=${sqlState(tx, queueTransitions.releaseReservation.from[0])} order by position offset ${keep})`;
        }
        await tx`update allrice_d_entry_task_quotas set active_limit=${limit} where person_id=${id}`;
        await stageDEntryTaskWake(tx, { personId: id, kind: 'ready' });
      });
    },

    enqueuePrompt(
      context: RequestContext,
      address: DEntryEmployeeSessionAddress,
      input: DEntryTaskEnqueue,
      signal: AbortSignal,
      authorizeBrandMedia?: (
        tx: TransactionSql,
        binding: DEntryEmployeeSessionBinding,
      ) => Promise<void>,
      promptOptions?: {
        guardFirstPrompt?: true;
        admittedTeamIntent?: DEntryAdmittedTeamIntent;
        draft?: DraftAdmission;
      },
    ) {
      if (
        !context.sessionId ||
        context.actor.type !== 'user' ||
        context.actor.id !== address.personId ||
        context.organizationId !== address.organizationId ||
        input.input.requeuedPromptRequestId !== undefined ||
        (input.input.brandMediaAi !== undefined) !==
          Boolean(authorizeBrandMedia)
      )
        return deny();
      return enqueue(
        address,
        input,
        'prompt',
        async (tx, binding) => {
          if (
            (context.workspaceId &&
              context.workspaceId !== binding.workspaceId) ||
            !(
              await readContentPrincipal(
                { ...context, workspaceId: binding.workspaceId },
                tx,
                true,
              )
            )?.writable
          )
            return deny();
          const { getEmployeeInstance } =
            await import('../employees/employee-instances.ts');
          await getEmployeeInstance(
            { ...context, workspaceId: binding.workspaceId },
            binding.employeeInstanceId,
            tx,
          );
          await authorizeBrandMedia?.(tx, binding);
          return { loginSessionId: context.sessionId };
        },
        signal,
        undefined,
        promptOptions?.guardFirstPrompt,
        promptOptions?.admittedTeamIntent,
        promptOptions?.draft,
      );
    },

    enqueueDelegation(
      host: DEntryAccountHostKey,
      address: DEntryEmployeeSessionAddress,
      input: DEntryTaskEnqueue,
      signal: AbortSignal,
      authorizeIssuer?: (
        tx: TransactionSql,
        issuer: DEntryEmployeeSessionBinding,
      ) => Promise<void | (() => void)>,
    ) {
      const origin = DEntryDelegationOriginSchema.parse(input.input.delegation);
      return enqueue(
        address,
        input,
        'delegation',
        async (tx, binding) => {
          const [
            { assertDEntryAccountHostWriter },
            { prepareDEntryDelegationIssuer },
          ] = await Promise.all([
            import('../d-entry-account-host.ts'),
            import('../d-entry-delegation.ts'),
          ]);
          if (
            binding.vmId !== host.vmId ||
            binding.organizationId !== host.organizationId ||
            binding.personId !== host.personId
          )
            return deny();
          await assertDEntryAccountHostWriter(tx, host, options.requireCutover);
          const issuer = await prepareDEntryDelegationIssuer(
            tx,
            host,
            origin,
            binding,
          );
          return {
            loginSessionId: issuer.context.sessionId,
            async recheckIssuer() {
              await issuer.lockQueue();
              // Historical Team proofs can take other Queue row locks too.
              // They run under the same bounded Quota -> Queue order.
              return authorizeIssuer?.(tx, issuer.binding);
            },
          };
        },
        signal,
      );
    },

    async enqueueTeamReturn(
      host: DEntryTaskHost,
      delivery: DEntryTeamReturn,
      text: string,
      grantEpoch: string,
      disclosedMemberIds: readonly string[],
      confirmPreference: (signal: AbortSignal) => Promise<boolean>,
      signal: AbortSignal,
    ) {
      const [
        {
          dEntryTeamReturnRequestId,
          dEntryTeamReturnContext,
          readDEntryTeamReturns,
        },
        {
          lockTeamTaskEmployee,
          readTeamTaskEmployeeVersion,
          matchesDEntryTeamAuthorization,
          TeamTaskPluginConflict,
        },
      ] = await Promise.all([
        import('../d-entry-team-returns.ts'),
        import('../team-task-plugin.ts'),
      ]);
      const employee = {
        organizationId: host.organizationId,
        personId: host.personId,
        workspaceId: delivery.workspaceId,
        employeeInstanceId: delivery.employeeInstanceId,
      };
      // Verify the Guest preference strictly outside PostgreSQL and bind it to
      // the employee's in-process mutation seqlock before opening the tx.
      let mutationVersion: number | undefined;
      if (
        delivery.authorization.kind !== 'built-in' &&
        !delivery.admittedTeamIntent
      ) {
        mutationVersion = readTeamTaskEmployeeVersion(employee);
        if ((mutationVersion & 1) !== 0) throw new TeamTaskPluginConflict();
        const checking = AbortSignal.any([signal, AbortSignal.timeout(500)]);
        const preferenceConfirmed = await confirmPreference(checking);
        checking.throwIfAborted();
        if (readTeamTaskEmployeeVersion(employee) !== mutationVersion)
          throw new TeamTaskPluginConflict();
        if (!preferenceConfirmed) return deny();
      }

      const requestId = dEntryTeamReturnRequestId(delivery.runId);
      return enqueue(
        { ...host, nativeSessionId: delivery.nativeSessionId },
        {
          requestId,
          input: {
            teamReturnToLead: true,
            teamReturnAuthorization: jsonValue.parse(delivery.authorization),
            teamReturnMemberIds: [...disclosedMemberIds],
            delegation: {
              runId: delivery.runId,
              nativeSessionId: delivery.nativeSessionId,
              callId: requestId,
            },
            request: {
              requestId,
              sessionId: delivery.nativeSessionId,
              mode: 'queue',
              content: [{ type: 'text', text }],
            },
          },
        },
        'delegation',
        async (tx, binding) => {
          const [{ assertDEntryA2WriteOpen }, { getEmployeeInstance }] =
            await Promise.all([
              import('../d-entry-a2-write-revocation.ts'),
              import('../employees/employee-instances.ts'),
            ]);
          if (
            binding.workspaceId !== employee.workspaceId ||
            binding.employeeInstanceId !== employee.employeeInstanceId
          )
            return deny();
          if (
            mutationVersion !== undefined &&
            (!(await lockTeamTaskEmployee(tx, binding)) ||
              readTeamTaskEmployeeVersion(binding) !== mutationVersion)
          )
            throw new TeamTaskPluginConflict();
          const [current] = await readDEntryTeamReturns(
            tx,
            host,
            delivery.runId,
          );
          if (
            !current ||
            !isDeepStrictEqual(current, delivery) ||
            binding.threadId !== current.threadId ||
            binding.workspaceId !== current.workspaceId ||
            binding.employeeInstanceId !== current.employeeInstanceId ||
            grantEpoch !== current.authorization.grantEpoch
          )
            return deny();
          const context = dEntryTeamReturnContext(host, current);
          if (
            !(await readContentPrincipal(context, tx, true))?.writable ||
            !(await matchesDEntryTeamAuthorization(
              tx,
              binding,
              current.authorization,
              true,
            ))
          )
            return deny();
          await assertDEntryA2WriteOpen(tx, binding);
          await getEmployeeInstance(context, binding.employeeInstanceId, tx);
          await assertDEntryTeamReturnDisclosures(
            tx,
            host,
            current,
            disclosedMemberIds,
            signal,
          );
          return { loginSessionId: current.loginSessionId };
        },
        signal,
        {
          host,
          ...(delivery.authorization.kind === 'built-in' && {
            builtInLeadId: delivery.runId,
          }),
        },
        false,
        delivery.admittedTeamIntent ?? undefined,
      );
    },

    async dismissTeamReturn(
      host: DEntryTaskHost,
      runId: string,
      signal: AbortSignal,
    ) {
      return transaction(async (tx) => {
        await tx`set local lock_timeout = '500ms'`;
        await tx`set local statement_timeout = '1500ms'`;
        if (options.requireCutover) {
          const { assertDEntryCutoverAdmission } =
            await import('../d-entry-account-cutover.ts');
          await assertDEntryCutoverAdmission(tx, 'account');
        }
        signal.throwIfAborted();
        const { assertDEntryAccountHostWriter } =
          await import('../d-entry-account-host.ts');
        await assertDEntryAccountHostWriter(tx, host, false, true);
        const [dismissed] = await tx`with candidate as (
          select id from allrice_d_entry_task_queue
          where id=${runId} and person_id=${host.personId} and organization_id=${host.organizationId}
            and vm_id=${host.vmId} and source='prompt' and state in ('succeeded','failed')
            and input->>'teamReturnDismissed' is distinct from 'true'
          for update nowait
        ) update allrice_d_entry_task_queue q
          set input=jsonb_set(q.input,'{teamReturnDismissed}','true'::jsonb)
          from candidate where q.id=candidate.id returning q.id`;
        if (dismissed)
          await stageDEntryTaskWake(tx, {
            personId: host.personId,
            kind: 'settled',
            taskId: runId,
          });
        signal.throwIfAborted();
      });
    },

    /** Return only acknowledgement state for the original current login.
     * An A4 ticket by itself is not an rc.2 inbox acknowledgement. */
    readPromptAcceptance(
      context: RequestContext,
      address: DEntryEmployeeSessionAddress,
      id: string | undefined,
      requestId?: string,
      signal?: AbortSignal,
    ) {
      if (
        (!id && !requestId) ||
        !context.sessionId ||
        context.actor.type !== 'user' ||
        address.organizationId !== context.organizationId ||
        address.personId !== context.actor.id
      )
        return deny();
      const taskId = id === undefined ? undefined : UuidSchema.parse(id);
      const receipt = async (tx: TransactionSql) => {
        await tx`set local lock_timeout = '500ms'`;
        await tx`set local statement_timeout = '1500ms'`;
        if (options.requireCutover) {
          const { assertDEntryCutoverAdmission } =
            await import('../d-entry-account-cutover.ts');
          await assertDEntryCutoverAdmission(tx, 'account');
        }
        const [row] = await tx<
          {
            id: string;
            workspace_id: string;
            state: DEntryTaskQueueState;
            native_accepted: boolean;
            native_prompt_not_accepted: boolean;
          }[]
        >`
          select q.id,q.workspace_id,q.state,${nativePromptAccepted(tx)}
            as native_accepted,q.native_prompt_not_accepted from allrice_d_entry_task_queue q
          where q.source='prompt' and q.vm_id=${address.vmId}
            ${taskId === undefined ? tx`` : tx`and q.id=${taskId}`}
            and q.native_session_id=${address.nativeSessionId}
            and q.login_session_id=${context.sessionId} and ${visible(tx, context)}
            ${requestId === undefined ? tx`` : tx`and q.request_id=${requestId}`}`;
        if (!row) return taskId === undefined ? null : deny();
        if (
          !(
            await readContentPrincipal(
              { ...context, workspaceId: row.workspace_id },
              tx,
              !signal,
            )
          )?.writable
        )
          return deny();
        return {
          ...(taskId === undefined && { taskId: row.id }),
          state: row.state,
          nativeAccepted: row.native_accepted,
          ...(row.native_prompt_not_accepted && {
            nativeNotAccepted: true as const,
          }),
        };
      };
      return signal ? readSnapshot(signal, receipt) : transaction(receipt);
    },

    /** Allow the same login to retire an exact request that has never joined
     * the queue. The cancelled receipt fences any delayed POST, even on a
     * different Worker. Existing tickets remain under their original owner. */
    async retireUnrecordedPrompt(
      context: RequestContext,
      threadId: string,
      originalRequestId: string,
      {
        dismissClosedDispatch = false,
      }: { dismissClosedDispatch?: boolean } = {},
    ) {
      const { actor, sessionId, organizationId, workspaceId } = context;
      if (!sessionId || !workspaceId || actor.type !== 'user') return deny();
      const thread = UuidSchema.parse(threadId);
      const requestId = DEntryPromptRequestIdSchema.parse(originalRequestId);
      await transaction(async (tx) => {
        if (options.requireCutover) {
          const { assertDEntryCutoverAdmission } =
            await import('../d-entry-account-cutover.ts');
          await assertDEntryCutoverAdmission(tx, 'account');
        }
        if (!(await readContentPrincipal(context, tx, true))?.writable)
          return deny();
        const [root] = await tx<
          {
            vm_id: string;
            native_session_id: string;
            employee_instance_id: string;
            lease_owner: string | null;
            on_current_disk: boolean;
          }[]
        >`
          select n.vm_id,n.native_session_id,n.employee_instance_id,v.lease_owner,
            (v.vm_id=n.vm_id and v.disk_retained and v.phase<>'deleted') as on_current_disk
          from allrice_d_entry_employee_sessions n
          join person_virtual_machines v on v.person_id=n.person_id
            and v.organization_id=n.organization_id
          join allrice_chat_sessions s on s.id=n.thread_id
            and s.employee_instance_id=n.employee_instance_id
          where n.thread_id=${thread} and n.organization_id=${organizationId}
            and n.workspace_id=${workspaceId} and n.person_id=${actor.id}
            and n.parent_native_session_id is null
            and ((v.vm_id=n.vm_id and v.disk_retained and v.phase<>'deleted')
              or (${purgedPromptRoot(tx)}))
            and not ${accountBrandMediaRoot(tx)}
          order by on_current_disk desc, n.vm_id
          limit 1
          for share of v`;
        if (
          !root ||
          !(
            await tx`select 1 where ${authorizedQueueThread(tx, context, thread, true)}`
          ).length
        )
          return deny();
        if (root.on_current_disk && root.lease_owner !== null)
          throw Error('D_ENTRY_TASK_VM_TRANSITION');
        await tx`insert into allrice_d_entry_task_quotas(person_id)
          values (${actor.id}) on conflict (person_id) do nothing`;
        if ((await lockQuota(tx, actor.id)) === null) return deny();
        if (dismissClosedDispatch) {
          // Retire only a fenced terminal dispatch on this disk. Its native
          // outcome remains unknown and its original request stays unique.
          if (!root.on_current_disk) return;
          const [dismissed] = await tx<
            { id: string }[]
          >`update allrice_d_entry_task_queue q
            set input=jsonb_set(q.input, array[${dismissedPromptKey}]::text[], 'true'::jsonb),
                updated_at=clock_timestamp()
            where q.person_id=${actor.id} and q.organization_id=${organizationId}
              and q.workspace_id=${workspaceId} and q.employee_instance_id=${root.employee_instance_id}
              and q.thread_id=${thread} and q.vm_id=${root.vm_id} and q.native_session_id=${root.native_session_id}
              and q.login_session_id=${sessionId} and q.request_id=${requestId}
              and q.source='prompt' and ${promptPosition(tx)} and ${closedUnconfirmedPrompt(tx)}
            returning q.id`;
          if (dismissed)
            await stageDEntryTaskWake(tx, {
              personId: actor.id,
              kind: 'settled',
              taskId: dismissed.id,
            });
          return;
        }
        if (
          (
            await tx`select 1 from allrice_d_entry_task_queue
          where person_id=${actor.id} and organization_id=${organizationId}
            and source='prompt' and request_id=${requestId}`
          ).length
        )
          return;
        const position = await allocateQuotaPosition(tx, actor.id);
        if (position === null) return deny();
        await tx`insert into allrice_d_entry_task_queue
          (person_id,position,dispatch_position,organization_id,workspace_id,employee_instance_id,
           thread_id,vm_id,native_session_id,source,request_id,login_session_id,input,state,native_prompt_not_accepted)
          values (${actor.id},${position},${position},${organizationId},${workspaceId},
            ${root.employee_instance_id},${thread},${root.vm_id},${root.native_session_id},
            'prompt',${requestId},${sessionId},'{}'::jsonb,'cancelled',true)
          on conflict (person_id,organization_id,source,request_id) do nothing`;
      });
    },

    async readThreadPublicationSource(
      context: RequestContext,
      threadId: string,
    ) {
      if (!context.sessionId || context.actor.type !== 'user') return deny();
      const thread = UuidSchema.parse(threadId);
      return transaction(async (tx) => {
        const [source] = await tx<
          { workspaceId: string; employeeInstanceId: string }[]
        >`
          select s.workspace_id as "workspaceId", s.employee_instance_id as "employeeInstanceId"
          from allrice_chat_sessions s where s.id=${thread}
            and ${authorizedQueueThread(tx, context, thread)}`;
        if (!source) return deny();
        return source;
      });
    },

    /** Recover the original prompt receipt after losing the HTTP response.
     * An absent row supplies no evidence that a concurrent enqueue failed. */
    readPromptReceipt(
      context: RequestContext,
      threadId: string,
      originalRequestId: string,
      { includeTextDigest = false }: { includeTextDigest?: boolean } = {},
    ) {
      if (
        !context.sessionId ||
        !context.workspaceId ||
        context.actor.type !== 'user'
      )
        return deny();
      const thread = UuidSchema.parse(threadId);
      const requestId = DEntryPromptRequestIdSchema.parse(originalRequestId);
      return transaction(async (tx) => {
        if (!(await readContentPrincipal(context, tx))) return deny();
        const [receipt] = await tx<
          {
            thread_visible: boolean;
            state: DEntryTaskQueueState | null;
            native_accepted: boolean | null;
            native_prompt_not_accepted: boolean | null;
            purged_failure: boolean | null;
            can_dismiss: boolean | null;
            dismissed: boolean | null;
            content?: unknown;
          }[]
        >`
          select ${authorizedQueueThread(tx, context, thread)} as thread_visible,
                 admitted.state, admitted.native_accepted, admitted.native_prompt_not_accepted,
                 admitted.purged_failure, admitted.can_dismiss, admitted.dismissed
                 ${includeTextDigest ? tx`, admitted.content` : tx``}
          from (select 1) request
          left join lateral (
            select q.state, ${nativePromptAccepted(tx)} as native_accepted, q.native_prompt_not_accepted,
              case when ${unconfirmedDispatch(tx)}
                then not ${currentQueueRoot(tx)} else false end as purged_failure,
              (${promptPosition(tx)} and ${closedUnconfirmedPrompt(tx)} and ${currentQueueRoot(tx)}) as can_dismiss,
              (q.input->>${dismissedPromptKey}='true') as dismissed
                ${includeTextDigest ? tx`, q.input->'request'->'content' as content` : tx``}
            from allrice_d_entry_task_queue q
            where q.request_id=${requestId} and q.source='prompt'
              and q.thread_id=${thread} and q.login_session_id=${context.sessionId}
              and ${visible(tx, context)} and ${currentQueueRoot(tx, true)}
          ) admitted on true
          where exists (select 1 from allrice_sessions login
            join allrice_users person on person.id=login.user_id and person.status='active'
            join allrice_organizations org on org.id=${context.organizationId} and org.archived_at is null
            where login.id=${context.sessionId} and login.user_id=${context.actor.id}
              and login.revoked_at is null and login.expires_at>clock_timestamp())`;
        if (!receipt?.thread_visible) return deny();
        // Queue edits are serialized with dispatch and cannot change the
        // prompt after native acceptance. Only certify an exact text block.
        const content =
          includeTextDigest && receipt.native_accepted
            ? singleTextPrompt.safeParse(receipt.content)
            : undefined;
        return receipt.state === null
          ? null
          : DEntryPromptReceiptSchema.parse({
              requestId,
              state: receipt.state,
              nativeAccepted: receipt.native_accepted,
              ...(receipt.native_prompt_not_accepted && {
                nativeNotAccepted: true,
              }),
              ...(receipt.purged_failure &&
                !receipt.native_accepted && {
                  purgedFailure: true,
                }),
              ...(receipt.can_dismiss && { canDismissUnconfirmed: true }),
              ...(receipt.dismissed && { dismissedUnconfirmed: true }),
              ...(content?.success && {
                textDigest: createHash('sha256')
                  .update(content.data[0].text)
                  .digest('hex'),
              }),
            });
      });
    },

    /** One bounded account read for all pending HTTP waits after a lost
     * hint. Returned tickets still require the full per-login receipt read. */
    async readWaitingPromptIds(host: DEntryTaskHost, ids: readonly string[]) {
      if (!ids.length) return new Set<string>();
      const rows = await transaction(async (tx) => {
        await tx`select set_config('lock_timeout', '500ms', true),
          set_config('statement_timeout', '1500ms', true)`;
        return tx<{ id: string }[]>`
        select q.id from allrice_d_entry_task_queue q
        join allrice_sessions login on login.id=q.login_session_id and login.user_id=q.person_id
        join allrice_users u on u.id=q.person_id and u.status='active'
        join allrice_organizations o on o.id=q.organization_id and o.archived_at is null
        where q.id in ${tx(ids)} and q.source='prompt' and q.vm_id=${host.vmId}
          and q.state not in ('uncertain','failed','cancelled','succeeded')
          and q.native_message_id is null and q.checkpoint is null
          and login.revoked_at is null and login.expires_at>clock_timestamp()
          and exists (select 1 from allrice_memberships m
            where m.user_id=q.person_id and m.organization_id=q.organization_id
              and m.active and m.role in ('admin','member')
              and (m.workspace_id is null or m.workspace_id=q.workspace_id))
          and ${visible(tx, { actor: { type: 'user', id: host.personId }, organizationId: host.organizationId, workspaceId: null })}`;
      });
      return new Set(rows.map(({ id }) => id));
    },

    enqueueSchedule(
      address: DEntryEmployeeSessionAddress,
      input: DEntryTaskEnqueue,
      authorize: AuthorizeQueuedSchedule,
      signal: AbortSignal,
    ) {
      return enqueue(
        address,
        input,
        'schedule',
        async (tx, binding, requestId) => {
          await authorize(tx, binding, requestId);
          return { loginSessionId: null };
        },
        signal,
      );
    },

    read(
      context: RequestContext,
      cursor?: string,
      threadId?: string,
      skipTaskId?: string,
    ) {
      if (!context.sessionId || context.actor.type !== 'user') return deny();
      const after =
        cursor === undefined ? '0' : DEntryTaskQueueCursorSchema.parse(cursor);
      const thread = threadId === undefined ? null : UuidSchema.parse(threadId);
      const skip =
        skipTaskId === undefined ? null : UuidSchema.parse(skipTaskId);
      return transaction(async (tx) => {
        let access = context;
        if (!context.workspaceId) {
          // An account can read across workspace-only memberships. Select a
          // valid login scope; each task still checks its own workspace.
          const [scope] = await tx<{ workspace_id: string | null }[]>`
            select m.workspace_id from allrice_memberships m
            where m.user_id=${context.actor.id} and m.organization_id=${context.organizationId}
              and m.active and (m.workspace_id is null or exists (
                select 1 from allrice_workspaces w where w.id=m.workspace_id
                  and w.organization_id=m.organization_id and w.archived_at is null))
            order by m.workspace_id nulls first limit 1`;
          if (!scope) return deny();
          access = { ...context, workspaceId: scope.workspace_id };
        }
        if (!(await readContentPrincipal(access, tx))) return deny();
        const [quota] = await tx<{ active_limit: number }[]>`select active_limit
          from allrice_d_entry_task_quotas where person_id=${context.actor.id}`;
        const tasks = await tx<
          (Pick<
            Row,
            | 'id'
            | 'workspace_id'
            | 'employee_instance_id'
            | 'thread_id'
            | 'source'
            | 'state'
            | 'enqueued_at'
            | 'position'
          > & {
            request_id: string | null;
            editable_content: unknown;
            content_summary: unknown;
            steering: boolean;
          })[]
        >`
          select id,workspace_id,employee_instance_id,thread_id,source,state,enqueued_at,position,
            case when ${thread}::uuid is not null and q.source='prompt' then q.request_id else null end as request_id,
            case when ${thread}::uuid is not null then ${editableContentSql(tx)} else null end as editable_content,
            case when ${thread}::uuid is not null then ${contentSummarySql(tx)} else null end as content_summary,
            (${thread}::uuid is not null and q.source='prompt' and q.state=${sqlState(tx, queueTransitions.edit.from[0])} and (q.input ? ${steerAttemptKey})) as steering
          from allrice_d_entry_task_queue q where ${visible(tx, context)}
            and (${thread}::uuid is null or q.thread_id=${thread})
            and q.state in ${tx(['queued', ...active])} and q.position>${after}::bigint
          order by q.position limit 101`;
        // Check the whole page at a fresh read snapshot. Account views can
        // span other workspaces, so a valid login scope alone does not suffice.
        if (!(await readContentPrincipal(access, tx))) return deny();
        // The lookahead row authorizes the cursor. Read its fresh authority,
        // idle state and first prompt in the same bounded final statement.
        const firstPage = thread !== null && cursor === undefined;
        const [verified] =
          tasks.length || firstPage
            ? await tx<
                {
                  visible_count: number;
                  idle: boolean;
                  first_prompt: FirstPromptProjection | null;
                }[]
              >`
            select
              ${
                tasks.length
                  ? tx`(select count(*)::integer from allrice_d_entry_task_queue q
                where q.id in ${tx(tasks.map(({ id }) => id))}
                  and ${visible(tx, context)}
                  and exists (
                    select 1 from allrice_sessions login
                    join allrice_users person on person.id=login.user_id and person.status='active'
                    join allrice_organizations organization on organization.id=q.organization_id
                      and organization.archived_at is null
                    where login.id=${context.sessionId} and login.user_id=q.person_id
                      and login.revoked_at is null and login.expires_at>clock_timestamp()
                  ))`
                  : tx`0`
              } as visible_count,
              ${
                firstPage && !tasks.length
                  ? tx`(
                ${authorizedQueueThread(tx, context, thread)} and not exists (
                  select 1 from allrice_d_entry_task_queue q
                  where q.thread_id=${thread} and q.person_id=${context.actor.id}
                    and q.organization_id=${context.organizationId}
                    and q.state in ${tx(['queued', ...active])}
                ))`
                  : tx`false`
              } as idle,
              ${
                firstPage && context.workspaceId && !skip
                  ? firstPromptSql(tx, context, thread)
                  : tx`null`
              } as first_prompt`
            : [];
        if (tasks.length && verified?.visible_count !== tasks.length)
          return deny();
        const continuationIdle = firstPage
          ? verified?.idle === true
          : undefined;
        const firstPrompt = verified?.first_prompt;
        const page = tasks.slice(0, 100);
        const view = DEntryTaskQueueViewSchema.parse({
          activeLimit: quota?.active_limit ?? D_ENTRY_DEFAULT_ACTIVE_TASK_LIMIT,
          ...(continuationIdle !== undefined && { continuationIdle }),
          ...(firstPrompt && {
            firstPrompt: {
              ...firstPrompt,
              nativeNotAccepted: firstPrompt.nativeNotAccepted ?? undefined,
              canDismissUnconfirmed:
                firstPrompt.canDismissUnconfirmed ?? undefined,
            },
          }),
          tasks: page.map((row) => {
            const editableText =
              thread !== null
                ? extractEditableContent(row.editable_content)
                : null;
            const summary =
              thread !== null
                ? extractContentSummary(row.content_summary)
                : { previewText: null, attachments: null };
            return {
              id: row.id,
              workspaceId: row.workspace_id,
              employeeInstanceId: row.employee_instance_id,
              threadId: row.thread_id,
              source: row.source,
              state: row.state,
              enqueuedAt: row.enqueued_at.toISOString(),
              ...(row.request_id !== null && { requestId: row.request_id }),
              ...(editableText !== null && { editableText }),
              ...(summary.previewText !== null && {
                previewText: summary.previewText,
              }),
              ...(summary.attachments !== null && {
                attachments: summary.attachments,
              }),
              ...(row.steering && { steering: true }),
            };
          }),
          nextCursor: tasks.length > 100 ? page.at(-1)!.position : null,
        });
        if (!skip) return view;
        const [status] = await tx<{ state: DEntryTaskQueueState }[]>`
          select q.state from allrice_d_entry_task_queue q where q.id=${skip}
            and q.thread_id=${thread} and ${visible(tx, context)}
            and exists (select 1 from allrice_sessions login
              join allrice_users person on person.id=login.user_id and person.status='active'
              join allrice_organizations organization on organization.id=q.organization_id
                and organization.archived_at is null
              where login.id=${context.sessionId} and login.user_id=q.person_id
                and login.revoked_at is null and login.expires_at>clock_timestamp())`;
        const skipOutcome = !status
          ? 'withdrawn'
          : ['succeeded', 'failed', 'cancelled'].includes(status.state)
            ? 'settled'
            : 'pending';
        return { ...view, skipOutcome };
      });
    },

    async cancel(context: RequestContext, id: string, teamThreadId?: string) {
      if (!context.sessionId || context.actor.type !== 'user') return deny();
      const taskId = UuidSchema.parse(id);
      const leadThread =
        teamThreadId === undefined ? undefined : UuidSchema.parse(teamThreadId);
      const leadWorkspace = context.workspaceId;
      if (leadThread && !leadWorkspace) return deny();
      const teamPlugin = leadThread
        ? await import('../team-task-plugin.ts')
        : undefined;
      const scope = leadThread ? { ...context, workspaceId: null } : context;
      return transaction(async (tx) => {
        if (leadThread)
          await tx`select set_config('lock_timeout','500ms',true),
            set_config('statement_timeout','1500ms',true)`;
        const [target] = await tx<
          { workspace_id: string; source: Source }[]
        >`select workspace_id, source
          from allrice_d_entry_task_queue q where q.id=${taskId} and ${visible(tx, scope)}`;
        if (!target) throw new DataAccessError('not_found');
        if (Boolean(leadThread) !== (target.source === 'delegation'))
          return deny();
        if (
          !(
            await readContentPrincipal(
              { ...context, workspaceId: target.workspace_id },
              tx,
              true,
            )
          )?.writable ||
          (leadThread &&
            leadWorkspace !== target.workspace_id &&
            !(await readContentPrincipal(context, tx, true))?.writable)
        )
          return deny();
        if ((await lockQuota(tx, context.actor.id)) === null)
          throw new DataAccessError('not_found');
        const [row] = await tx<
          (Pick<
            Row,
            | 'state'
            | 'source'
            | 'input'
            | 'login_session_id'
            | 'vm_id'
            | 'native_session_id'
            | 'employee_instance_id'
          > & { steering: boolean })[]
        >`select q.state, q.source, q.input, q.login_session_id, q.vm_id,
            q.native_session_id, q.employee_instance_id, (q.input ? ${steerAttemptKey}) as steering
          from allrice_d_entry_task_queue q where q.id=${taskId} and ${visible(tx, scope, !!leadThread)}
            ${leadThread ? tx`and ${currentQueueRoot(tx)}` : tx``}
          for update of q`;
        if (!row) throw new DataAccessError('not_found');
        if (leadThread && leadWorkspace && teamPlugin) {
          const origin = DEntryDelegationOriginSchema.safeParse(
            row.input.delegation,
          );
          if (
            row.source !== 'delegation' ||
            row.input.teamReturnToLead === true ||
            row.login_session_id !== context.sessionId ||
            !origin.success ||
            origin.data.nativeSessionId === row.native_session_id
          )
            return deny();
          // The task's recorded issuing Run must belong to the exact lead
          // root and login. A member or another private root cannot cancel it.
          const [lead] = await tx<
            {
              employee_instance_id: string;
              input: Record<string, unknown>;
            }[]
          >`
            select q.employee_instance_id,q.input from allrice_d_entry_task_queue q
            where q.id=${origin.data.runId} and q.thread_id=${leadThread}
              and q.workspace_id=${leadWorkspace} and q.vm_id=${row.vm_id}
              and q.native_session_id=${origin.data.nativeSessionId}
              and q.employee_instance_id<>${row.employee_instance_id}
              and q.source='prompt' and q.login_session_id=${row.login_session_id}
              and q.native_message_id is not null
              and ${visible(tx, context, true)} and ${currentQueueRoot(tx)}
            for share of q nowait`;
          if (!lead) return deny();
          const authorization = DEntryTeamReturnAuthorizationSchema.safeParse(
            row.input.teamReturnAuthorization,
          );
          if (
            row.input.teamReturnAuthorization !== undefined &&
            !authorization.success
          )
            return deny();
          const employee = {
            organizationId: context.organizationId,
            personId: context.actor.id,
            workspaceId: leadWorkspace,
            employeeInstanceId: lead.employee_instance_id,
          };
          if (authorization.success) {
            if (
              !(await teamPlugin.matchesDEntryTeamAuthorization(
                tx,
                employee,
                authorization.data,
                true,
              ))
            )
              return deny();
            if (
              authorization.data.kind === 'built-in' &&
              !lead.input[dEntryBuiltInDelegationKey]
            )
              return deny();
          } else if (
            !(await teamPlugin.readTeamTaskPluginGrant(tx, employee, true))
          )
            return deny();
        } else if (row.source === 'delegation') return deny();
        const settled =
          row.state === queueTransitions.cancel.to
            ? ('cancelled' as const)
            : row.state !== queueTransitions.cancel.from[0] || row.steering
              ? ('already_started' as const)
              : undefined;
        if (!leadThread && settled) return settled;
        const [receipt] = await tx<{ authorized: boolean; changed: boolean }[]>`
          with authority as materialized (
            select ${
              leadThread
                ? tx`exists (select 1 from allrice_sessions
                    where id=${context.sessionId} and user_id=${context.actor.id}
                      and revoked_at is null and expires_at>clock_timestamp())`
                : tx`true`
            } as authorized
          ), changed as (
            update allrice_d_entry_task_queue
            set state=${queueTransitions.cancel.to}, updated_at=clock_timestamp()
          where id=${taskId} and source<>'goal' and state=${sqlState(tx, queueTransitions.cancel.from[0])}
              and not (input ? ${steerAttemptKey})
              and (select authorized from authority)
            returning id
          )
          select authorized, exists (select 1 from changed) as changed from authority`;
        if (!receipt?.authorized) return deny();
        if (!receipt.changed) return settled ?? 'already_started';
        await stageDEntryTaskWake(tx, {
          personId: context.actor.id,
          kind: 'settled',
          taskId,
        });
        return 'cancelled' as const;
      });
    },

    async editQueued(
      context: RequestContext,
      id: string,
      text: string,
    ): Promise<DEntryTaskEditOutcome> {
      if (!context.sessionId || context.actor.type !== 'user') return deny();
      const taskId = UuidSchema.parse(id);
      const nextText = DEntryTaskEditTextSchema.parse(text);
      return transaction(async (tx) => {
        const [target] = await tx<
          { workspace_id: string }[]
        >`select workspace_id
          from allrice_d_entry_task_queue q where q.id=${taskId} and ${visible(tx, context)}`;
        if (!target) throw new DataAccessError('not_found');
        if (
          !(
            await readContentPrincipal(
              { ...context, workspaceId: target.workspace_id },
              tx,
              true,
            )
          )?.writable
        )
          return deny();
        if ((await lockQuota(tx, context.actor.id)) === null)
          throw new DataAccessError('not_found');
        const [row] = await tx<
          {
            state: DEntryTaskQueueState;
            source: Source;
            steering: boolean;
            editable_content: unknown;
          }[]
        >`select q.state, q.source, (q.input ? ${steerAttemptKey}) as steering, ${editableContentSql(tx)} as editable_content
          from allrice_d_entry_task_queue q
          where q.id=${taskId} and ${visible(tx, context)}
          for update of q`;
        if (!row) throw new DataAccessError('not_found');
        if (row.state !== queueTransitions.edit.from[0] || row.steering)
          return 'already_started' as const;
        if (row.source !== 'prompt') return 'not_editable' as const;
        const currentText = extractEditableContent(row.editable_content);
        if (currentText === null) return 'not_editable' as const;
        if (currentText === nextText) return 'edited' as const;
        const [updated] = await tx<{ id: string }[]>`
          update allrice_d_entry_task_queue
          set input=jsonb_set(
                input,
                '{request,content}',
                ${tx.json([{ type: 'text', text: nextText }])},
                false
              ),
              updated_at=clock_timestamp()
          where id=${taskId}
            and state=${sqlState(tx, queueTransitions.edit.from[0])}
            and source='prompt'
            and not (input ? 'brandMediaAi')
            and not (input ? ${steerAttemptKey})
          returning id`;
        if (!updated) return 'already_started' as const;
        return 'edited' as const;
      });
    },

    skipUncertain(context: RequestContext, id: string, threadId: string) {
      if (!context.sessionId || context.actor.type !== 'user') return deny();
      const taskId = UuidSchema.parse(id);
      const thread = UuidSchema.parse(threadId);
      return transaction(async (tx) => {
        await tx`select set_config('lock_timeout', '500ms', true),
          set_config('statement_timeout', '1500ms', true)`;
        const [address] = await tx<{ workspace_id: string }[]>`
          select q.workspace_id from allrice_d_entry_task_queue q
          where q.id=${taskId} and q.thread_id=${thread}
            and q.person_id=${context.actor.id} and q.organization_id=${context.organizationId}
            and (${context.workspaceId}::uuid is null or q.workspace_id=${context.workspaceId})
            and q.source<>'goal' and not (q.input ? 'brandMediaAi')`;
        if (!address) throw new DataAccessError('not_found');
        const scope = { ...context, workspaceId: address.workspace_id };
        const task = await lockVisibleTask(tx, scope, taskId, thread);
        const { from } = queueTransitions.skipUncertain;
        if (
          task.state !== from[0] &&
          !(
            (task.state === 'dispatching' || task.state === 'recovering') &&
            unofferedPromptResume(task)
          )
        )
          return task.state === 'succeeded' ||
            task.state === 'failed' ||
            task.state === 'cancelled'
            ? ('already_settled' as const)
            : ('not_ready' as const);

        if (
          task.source !== 'prompt' ||
          !task.native_attempt_id ||
          !promptInboxAcceptance(task) ||
          !(await lockJoinedUncertainFence(tx, task))
        )
          return 'not_ready' as const;
        const previous = readOwnerSkipRequest(task);
        const request = {
          ...previous,
          attemptId: task.native_attempt_id,
          loginSessionId: scope.sessionId!,
        };
        if (!isDeepStrictEqual(task.input[ownerSkipKey], request)) {
          await tx`update allrice_d_entry_task_queue
            set input=jsonb_set(input, array[${ownerSkipKey}]::text[], ${tx.json(request)}),
              updated_at=clock_timestamp() where id=${task.id}`;
          await stageDEntryTaskWake(tx, {
            personId: task.person_id,
            kind: 'observe',
            taskId: task.id,
          });
        }
        return 'requested' as const;
      });
    },

    async authorizeUncertainSkip(
      { tx }: DEntryTaskHostWriter,
      host: DEntryTaskHost,
      snapshot: DEntryTaskClaim,
      loginSessionId: string,
      dispatchDeadline: number,
      phase: 'record' | 'dispatch',
    ) {
      const scope = ownerSkipScope(host, snapshot, loginSessionId);
      const candidate = await lockUncertainSkip(tx, host, snapshot, scope);
      if (
        !candidate ||
        performance.now() >= dispatchDeadline ||
        (await readDEntryLoginDispatchDeadline(tx, scope)) < dispatchDeadline
      )
        return false;
      const { task, request } = candidate;
      if (request.admittedLoginSessionId === loginSessionId) return true;
      if (phase === 'dispatch') return false;
      // Record the exact admission before a send so a lost reply can only
      // recover this attempt's durable Guest cancellation.
      await tx`update allrice_d_entry_task_queue set
        input=jsonb_set(input, array[${ownerSkipKey}]::text[],
          ${tx.json({ ...request, admittedLoginSessionId: loginSessionId })})
        where id=${task.id}`;
      return true;
    },

    async settleUncertainSkip(
      writer: DEntryTaskHostWriter,
      host: DEntryTaskHost,
      snapshot: DEntryTaskClaim,
      proof: { messageId: string; cursor: number; checkpointId: string },
      currentLoginSessionId?: string,
    ) {
      const { tx } = writer;
      // A pre-existing durable cancellation needs the current owner's
      // approval, but never requires sending a new Guest mutation.
      const scope = currentLoginSessionId
        ? ownerSkipScope(host, snapshot, currentLoginSessionId)
        : undefined;
      const candidate = await lockUncertainSkip(tx, host, snapshot, scope);
      const receipt = candidate && promptInboxAcceptance(candidate.task);
      if (
        !candidate ||
        receipt?.messageId !== proof.messageId ||
        receipt.cursor !== proof.cursor ||
        !/^[a-f0-9]{64}$/.test(proof.checkpointId) ||
        (unofferedPromptResume(candidate.task) &&
          candidate.task.no_acceptance_receipt !== proof.checkpointId)
      )
        return false;
      const { task, request } = candidate;
      await writeTransitionRow(
        tx,
        host,
        task,
        queueTransitions.skipUncertain.to,
        {
          clearCheckpoint: true,
          receiptId: proof.messageId,
          acceptance: {
            receiptId: proof.messageId,
            messageId: proof.messageId,
            cursor: proof.cursor,
          },
          input: {
            ...task.input,
            [ownerSkipKey]: {
              ...request,
              checkpointId: proof.checkpointId,
              ...(currentLoginSessionId && {
                reconciledByLoginSessionId: currentLoginSessionId,
              }),
            },
          },
        },
        true,
      );
      await tx`update allrice_d_entry_account_execution_fences
        set stage='finished', recovery=null, recovery_generation=null, recovery_cursor=null
        where person_id=${host.personId} and organization_id=${host.organizationId}
          and execution_id=${task.id} and vm_id=${host.vmId}
          and native_session_id=${task.native_session_id} and generation=${host.generation}`;
      await stageDEntryTaskWake(tx, {
        personId: host.personId,
        kind: 'settled',
        taskId: task.id,
      });
      writer.touch();
      return true;
    },
  };
}
