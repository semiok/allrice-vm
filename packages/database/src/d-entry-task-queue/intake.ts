import { isDeepStrictEqual } from 'node:util';
import type { TransactionSql } from 'postgres';
import {
  D_ENTRY_DEFAULT_ACTIVE_TASK_LIMIT,
  DEntryDelegationOriginSchema,
  DEntryTaskActiveLimitSchema,
  DEntryTaskEnqueueSchema,
  DEntryTaskQueueCursorSchema,
  DEntryTaskQueueViewSchema,
  UuidSchema,
  type DEntryAccountHostKey,
  type DEntryEmployeeSessionAddress,
  type DEntryEmployeeSessionBinding,
  type DEntryTaskEnqueue,
  type DEntryTaskQueueState,
  type RequestContext,
} from '@allrice/contracts';
import { accountBrandMediaRoot } from '../brand-media/account-root.ts';
import { readCurrentPersonVmWakeEmployee } from '../capabilities/person-vm-scheduled-wake.ts';
import { readContentPrincipal } from '../content-maintenance.ts';
import { DataAccessError } from '../data.ts';
import type { DEntryTeamReturn } from '../d-entry-team-returns.ts';
import { deny } from './errors.ts';
import { lockQuota, sqlState, visible } from './sql.ts';
import type { QueueTransactions } from './transactions.ts';
import { active, queueTransitions } from './transitions.ts';
import type { DEntryTaskHost, Row, Source } from './types.ts';

/** Schedule callers provide the A5 transactional check of the exact occurrence.
 * No browser claims, guessed login sessions or native side effects in this callback. */
import { stageDEntryTaskWake } from './wakeups.ts';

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
  const [
    { dEntryTeamReturnContext },
    { EmployeeInstanceError, getEmployeeInstance },
    { readDEntryEmployeeSessionOrigin },
    { assertDEntryA2WriteOpen, DEntryA2WriteFrozenError },
  ] = await Promise.all([
    import('../d-entry-team-returns.ts'),
    import('../employees/employee-instances.ts'),
    import('../d-entry-employee-session.ts'),
    import('../d-entry-a2-write-revocation.ts'),
  ]);
  const context = dEntryTeamReturnContext(host, delivery);
  const authorized: string[] = [];
  const workspaces = new Set<string>();
  for (const id of disclosedMemberIds) {
    signal.throwIfAborted();
    const member = delivery.members.find((candidate) => candidate.id === id);
    if (
      !member ||
      !isDeepStrictEqual(member.authorization, delivery.authorization)
    )
      return deny();
    try {
      const scope = { ...context, workspaceId: member.workspaceId };
      if (!workspaces.has(member.workspaceId)) {
        if (!(await readContentPrincipal(scope, tx, true))?.writable) deny();
        workspaces.add(member.workspaceId);
      }
      signal.throwIfAborted();
      await getEmployeeInstance(scope, member.employeeInstanceId, tx);
      signal.throwIfAborted();
      const origin = await readDEntryEmployeeSessionOrigin(
        { ...host, nativeSessionId: member.nativeSessionId },
        tx,
      );
      if (
        !origin ||
        origin.binding.threadId !== member.threadId ||
        origin.binding.workspaceId !== member.workspaceId ||
        origin.binding.employeeInstanceId !== member.employeeInstanceId ||
        origin.binding.parentNativeSessionId !== null
      )
        deny();
      await assertDEntryA2WriteOpen(tx, origin.binding);
      signal.throwIfAborted();
      const [thread] = await tx`select t.id from allrice_chat_sessions t
      join allrice_employee_instances e on e.id=t.employee_instance_id and e.archived_at is null
      join allrice_employee_assignments a on a.id=e.assignment_id and a.active
      where t.id=${member.threadId} and t.organization_id=${host.organizationId}
        and t.workspace_id=${member.workspaceId} and t.owner_id=${host.personId}
        and t.employee_instance_id=${member.employeeInstanceId}
        and t.archived_at is null and t.visibility='private' and t.execution_generation='4.0'
      for share of t,e,a`;
      if (!thread) deny();
      authorized.push(id);
    } catch (error) {
      if (
        !allowRedaction ||
        error instanceof DEntryA2WriteFrozenError ||
        !(
          (error instanceof DataAccessError &&
            ['authorization_denied', 'not_found'].includes(error.code)) ||
          (error instanceof EmployeeInstanceError &&
            error.code === 'instance_archived')
        )
      )
        throw error;
    }
  }
  return authorized;
}

export function createIntakeMethods(
  transaction: QueueTransactions['transaction'],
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
    ) => Promise<string | null>,
    signal: AbortSignal,
    teamReturnHost?: DEntryTaskHost,
    accountPromptHost?: DEntryAccountHostKey,
  ) {
    signal.throwIfAborted();
    const input = DEntryTaskEnqueueSchema.parse(submitted);
    return transaction(async (tx) => {
      if (accountPromptHost) {
        await tx`select set_config('lock_timeout','500ms',true),
          set_config('statement_timeout','1500ms',true)`;
      }
      if (options.requireCutover) {
        const { assertDEntryCutoverAdmission } =
          await import('../d-entry-account-cutover.ts');
        await assertDEntryCutoverAdmission(tx, 'account');
      }
      if (accountPromptHost) {
        // Match the A4 writer's physical VM → Host → quota order.
        const { assertDEntryAccountHostWriter } =
          await import('../d-entry-account-host.ts');
        await assertDEntryAccountHostWriter(tx, accountPromptHost);
        signal.throwIfAborted();
      }
      const { readDEntryEmployeeSessionOrigin } =
        await import('../d-entry-employee-session.ts');
      const origin = await readDEntryEmployeeSessionOrigin(address, tx);
      if (!origin || origin.binding.parentNativeSessionId !== null)
        return deny();
      const binding = origin.binding;
      const login = await authorize(tx, binding, input.requestId);
      // Ordered against publication of the physical idle-stop owner. A task
      // that commits first is seen by the stop guard. A later submit retries
      // the same request after the lifecycle owner leaves.
      if (!accountPromptHost) {
        const [vm] = await tx<
          { lease_owner: string | null }[]
        >`select lease_owner
          from person_virtual_machines where person_id=${binding.personId}
            and organization_id=${binding.organizationId} and vm_id=${binding.vmId}
            and disk_retained and phase<>'deleted' for share`;
        if (!vm) return deny();
        if (vm.lease_owner !== null) throw Error('D_ENTRY_TASK_VM_TRANSITION');
      }
      const [available] = await tx`select s.id from allrice_chat_sessions s
        join allrice_employee_instances e on e.id=s.employee_instance_id
        ${
          accountPromptHost
            ? tx`join allrice_d_entry_employee_sessions r on r.thread_id=s.id
          and r.vm_id=${binding.vmId} and r.native_session_id=${binding.nativeSessionId}
          and r.native_workspace_id=${binding.nativeWorkspaceId} and r.cwd=${binding.cwd}
          and r.preset_id=${binding.preset.agentPreset} and r.parent_native_session_id is null`
            : tx``
        }
        where s.id=${binding.threadId} and s.organization_id=${binding.organizationId}
          and s.workspace_id=${binding.workspaceId} and s.owner_id=${binding.personId}
          and s.employee_instance_id=${binding.employeeInstanceId} and s.archived_at is null
          and s.visibility='private' and s.execution_generation='4.0' and e.archived_at is null
          and ${source === 'prompt' && input.input.brandMediaAi !== undefined}
            = ${accountBrandMediaRoot(tx)}
        for share of s,e ${accountPromptHost ? tx`for share of r` : tx``}`;
      if (!available) return deny();
      await tx`insert into allrice_d_entry_task_quotas(person_id)
        values (${binding.personId}) on conflict (person_id) do nothing`;
      // Allocate a cursor within the account; a queue reader cannot infer
      // submissions in unrelated accounts from gaps in a global sequence.
      const [quota] = await tx<
        { next_position: string }[]
      >`update allrice_d_entry_task_quotas
        set next_position=next_position+1 where person_id=${binding.personId} returning next_position`;
      if (!quota) return deny();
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

      // Member, Session and quota contention precede the Host fence.
      // Do not wait on a Host writer already holding the usual lock order.
      if (teamReturnHost) {
        const { assertDEntryAccountHostWriter } =
          await import('../d-entry-account-host.ts');
        await assertDEntryAccountHostWriter(tx, teamReturnHost, false, true);
      }
      if (accountPromptHost) {
        // A valid login can expire while waiting for the quota row.
        const [live] = await tx`select id from allrice_sessions
          where id=${login} and user_id=${binding.personId}
            and revoked_at is null and expires_at>clock_timestamp()`;
        if (!live) return deny();
      }
      signal.throwIfAborted();
      const [inserted] = await tx<
        { id: string; state: DEntryTaskQueueState }[]
      >`
        insert into allrice_d_entry_task_queue
          (person_id,position,dispatch_position,organization_id,workspace_id,employee_instance_id,thread_id,vm_id,native_session_id,
           source,request_id,login_session_id,input,state)
        values (${binding.personId},${quota.next_position},${quota.next_position},${binding.organizationId},${binding.workspaceId},
          ${binding.employeeInstanceId},${binding.threadId},${binding.vmId},${binding.nativeSessionId},
          ${source},${input.requestId},${login},${tx.json(input.input)},${queueTransitions.enqueue.to})
        on conflict (person_id,organization_id,source,request_id) do nothing
        returning id,state`;
      if (inserted) {
        await stageDEntryTaskWake(tx, {
          personId: binding.personId,
          kind: 'ready',
          taskId: inserted.id,
        });
        if (accountPromptHost) signal.throwIfAborted();
        return inserted;
      }
      const [prior] = await tx<{ id: string; state: DEntryTaskQueueState }[]>`
        select id,state from allrice_d_entry_task_queue where person_id=${binding.personId}
          and organization_id=${binding.organizationId} and source=${source} and request_id=${input.requestId}
          and vm_id=${binding.vmId} and native_session_id=${binding.nativeSessionId}
          and ${
            source === 'delegation'
              ? tx`((input - 'nativeDispatchScopeId' - 'teamReturnAuthorization' - 'teamReturnDisclosedMemberIds') #- '{delegation,callId}') =
                ((${tx.json(input.input)}::jsonb - 'teamReturnAuthorization') #- '{delegation,callId}')`
              : source === 'prompt'
                ? tx`input - 'teamReturnDismissed' = ${tx.json(input.input)}::jsonb`
                : tx`input=${tx.json(input.input)}`
          }`;
      if (!prior) throw Error('D_ENTRY_TASK_REQUEST_CONFLICT');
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
          const [alreadyArmed] = await tx<
            { count: number }[]
          >`select count(*)::integer as count
            from allrice_d_entry_task_queue where person_id=${id}
              and (state in ${tx(['dispatching', 'running', 'recovering', 'uncertain'])}
                or (source='goal' and state=${sqlState(tx, queueTransitions.refreshReservation.from[0])}))`;
          const keep = Math.max(0, limit - (alreadyArmed?.count ?? 0));
          await tx`update allrice_d_entry_task_queue set state=${queueTransitions.releaseReservation.to},
            claim_id=null, claim_instance_id=null, claim_epoch=null, claim_generation=null,
            updated_at=clock_timestamp()
            where id in (select id from allrice_d_entry_task_queue where person_id=${id}
              and source<>'goal' and state=${sqlState(tx, queueTransitions.releaseReservation.from[0])} order by position offset ${keep})`;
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
      accountPrompt?: {
        host: DEntryAccountHostKey;
        binding: DEntryEmployeeSessionBinding;
      },
    ) {
      const accountHost = accountPrompt?.host;
      if (
        !context.sessionId ||
        context.actor.type !== 'user' ||
        context.actor.id !== address.personId ||
        context.organizationId !== address.organizationId ||
        (accountHost &&
          (accountHost.personId !== address.personId ||
            accountHost.organizationId !== address.organizationId ||
            accountHost.vmId !== address.vmId)) ||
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
            (accountPrompt &&
              !isDeepStrictEqual(accountPrompt.binding, binding)) ||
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
          if (accountHost) {
            // The dispatch roster pins the active assignment, its current
            // revision and release policy. No employee display projection is
            // needed to authorize this enqueue.
            const roster = await readCurrentPersonVmWakeEmployee(
              tx,
              accountHost,
              binding.employeeInstanceId,
              'dispatch',
            );
            if (roster?.workspaceId !== binding.workspaceId) return deny();
          } else {
            const { getEmployeeInstance } =
              await import('../employees/employee-instances.ts');
            await getEmployeeInstance(
              { ...context, workspaceId: binding.workspaceId },
              binding.employeeInstanceId,
              tx,
            );
          }
          await authorizeBrandMedia?.(tx, binding);
          return context.sessionId;
        },
        signal,
        undefined,
        accountHost,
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
      ) => Promise<void>,
    ) {
      const origin = DEntryDelegationOriginSchema.parse(input.input.delegation);
      return enqueue(
        address,
        input,
        'delegation',
        async (tx, binding) => {
          const [
            { assertDEntryAccountHostWriter },
            { requireDEntryDelegationIssuer },
            { getEmployeeInstance },
          ] = await Promise.all([
            import('../d-entry-account-host.ts'),
            import('../d-entry-delegation.ts'),
            import('../employees/employee-instances.ts'),
          ]);
          await assertDEntryAccountHostWriter(tx, host, options.requireCutover);
          const issuer = await requireDEntryDelegationIssuer(tx, host, origin);
          await authorizeIssuer?.(tx, issuer.binding);
          if (
            binding.vmId !== host.vmId ||
            binding.organizationId !== host.organizationId ||
            binding.personId !== host.personId ||
            binding.employeeInstanceId === issuer.binding.employeeInstanceId
          )
            return deny();
          const context = {
            ...issuer.context,
            workspaceId: binding.workspaceId,
          };
          if (!(await readContentPrincipal(context, tx, true))?.writable)
            return deny();
          await getEmployeeInstance(context, binding.employeeInstanceId, tx);
          return context.sessionId;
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
      const {
        dEntryTeamReturnRequestId,
        dEntryTeamReturnContext,
        readDEntryTeamReturns,
      } = await import('../d-entry-team-returns.ts');
      const requestId = dEntryTeamReturnRequestId(delivery.runId);
      return enqueue(
        { ...host, nativeSessionId: delivery.nativeSessionId },
        {
          requestId,
          input: {
            teamReturnToLead: true,
            teamReturnAuthorization: delivery.authorization,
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
          await tx`set local lock_timeout = '500ms'`;
          await tx`set local statement_timeout = '1500ms'`;
          const [
            {
              lockTeamTaskEmployee,
              readTeamTaskPluginGrant,
              TeamTaskPluginConflict,
            },
            { assertDEntryA2WriteOpen },
            { getEmployeeInstance },
          ] = await Promise.all([
            import('../team-task-plugin.ts'),
            import('../d-entry-a2-write-revocation.ts'),
            import('../employees/employee-instances.ts'),
          ]);
          if (!(await lockTeamTaskEmployee(tx, binding)))
            throw new TeamTaskPluginConflict();
          // Check the Guest preference before taking the Host row fence.
          if (
            !(await confirmPreference(
              AbortSignal.any([signal, AbortSignal.timeout(500)]),
            ))
          )
            return deny();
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
            (await readTeamTaskPluginGrant(tx, binding, true)) !== grantEpoch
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
          return current.loginSessionId;
        },
        signal,
        host,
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
        const [dismissed] = await tx`update allrice_d_entry_task_queue
          set input=jsonb_set(input,'{teamReturnDismissed}','true'::jsonb)
          where id=${runId} and person_id=${host.personId} and organization_id=${host.organizationId}
            and vm_id=${host.vmId} and source='prompt' and state in ('succeeded','failed')
            and input->>'teamReturnDismissed' is distinct from 'true' returning id`;
        if (dismissed)
          await stageDEntryTaskWake(tx, {
            personId: host.personId,
            kind: 'settled',
            taskId: runId,
          });
        const { assertDEntryAccountHostWriter } =
          await import('../d-entry-account-host.ts');
        await assertDEntryAccountHostWriter(tx, host, false, true);
        signal.throwIfAborted();
      });
    },

    /** Return only acknowledgement state for the original current login.
     * An A4 ticket by itself is not an rc.2 inbox acknowledgement. */
    readPromptAcceptance(
      context: RequestContext,
      address: DEntryEmployeeSessionAddress,
      id: string,
      requestId?: string,
    ) {
      if (
        !context.sessionId ||
        context.actor.type !== 'user' ||
        address.organizationId !== context.organizationId ||
        address.personId !== context.actor.id
      )
        return deny();
      const taskId = UuidSchema.parse(id);
      return transaction(async (tx) => {
        if (options.requireCutover) {
          const { assertDEntryCutoverAdmission } =
            await import('../d-entry-account-cutover.ts');
          await assertDEntryCutoverAdmission(tx, 'account');
        }
        // A resume clears the current attempt's receipt before invoking the
        // Guest. A3 keeps the exact original message and cursor for that ticket.
        const [row] = await tx<
          {
            workspace_id: string;
            state: DEntryTaskQueueState;
            native_accepted: boolean;
          }[]
        >`
          select q.workspace_id,q.state,(
            (q.native_attempt_id is not null and q.native_receipt_id is not null
              and q.native_message_id is not null and q.native_cursor is not null)
            or (q.native_operation='resume' and exists (
              select 1 from allrice_d_entry_account_execution_fences f
              where f.person_id=q.person_id and f.organization_id=q.organization_id
                and f.vm_id=q.vm_id and f.native_session_id=q.native_session_id
                and f.execution_id=q.id and f.message_id is not null and f.cursor is not null
            ))
          ) is true as native_accepted from allrice_d_entry_task_queue q
          where q.id=${taskId} and q.source='prompt' and q.vm_id=${address.vmId}
            and q.native_session_id=${address.nativeSessionId}
            and q.login_session_id=${context.sessionId} and ${visible(tx, context)}
            ${requestId === undefined ? tx`` : tx`and q.request_id=${requestId}`}`;
        if (
          !row ||
          !(
            await readContentPrincipal(
              { ...context, workspaceId: row.workspace_id },
              tx,
              true,
            )
          )?.writable
        )
          return deny();
        return {
          state: row.state,
          nativeAccepted: row.native_accepted,
        };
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
          return null;
        },
        signal,
      );
    },

    read(context: RequestContext, cursor?: string, threadId?: string) {
      if (!context.sessionId || context.actor.type !== 'user') return deny();
      const after =
        cursor === undefined ? '0' : DEntryTaskQueueCursorSchema.parse(cursor);
      const thread = threadId === undefined ? null : UuidSchema.parse(threadId);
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
          Pick<
            Row,
            | 'id'
            | 'workspace_id'
            | 'employee_instance_id'
            | 'thread_id'
            | 'source'
            | 'state'
            | 'enqueued_at'
            | 'position'
          >[]
        >`
          select id,workspace_id,employee_instance_id,thread_id,source,state,enqueued_at,position
          from allrice_d_entry_task_queue q where ${visible(tx, context)}
            and (${thread}::uuid is null or q.thread_id=${thread})
            and q.state in ${tx(['queued', ...active])} and q.position>${after}::bigint
          order by q.position limit 101`;
        // Check the whole page at a fresh read snapshot. Account views can
        // span other workspaces, so a valid login scope alone does not suffice.
        if (!(await readContentPrincipal(access, tx))) return deny();
        // The lookahead row authorizes the presence of the next cursor.
        if (tasks.length) {
          const current = await tx`
            select q.id from allrice_d_entry_task_queue q
            where q.id in ${tx(tasks.map(({ id }) => id))} and ${visible(tx, context)}
              and exists (
                select 1 from allrice_sessions login
                join allrice_users person on person.id=login.user_id and person.status='active'
                join allrice_organizations organization on organization.id=q.organization_id
                  and organization.archived_at is null
                where login.id=${context.sessionId} and login.user_id=q.person_id
                  and login.revoked_at is null and login.expires_at>clock_timestamp()
              )`;
          if (current.length !== tasks.length) return deny();
        }
        const page = tasks.slice(0, 100);
        return DEntryTaskQueueViewSchema.parse({
          activeLimit: quota?.active_limit ?? D_ENTRY_DEFAULT_ACTIVE_TASK_LIMIT,
          tasks: page.map((row) => ({
            id: row.id,
            workspaceId: row.workspace_id,
            employeeInstanceId: row.employee_instance_id,
            threadId: row.thread_id,
            source: row.source,
            state: row.state,
            enqueuedAt: row.enqueued_at.toISOString(),
          })),
          nextCursor: tasks.length > 100 ? page.at(-1)!.position : null,
        });
      });
    },

    cancel(context: RequestContext, id: string) {
      if (!context.sessionId || context.actor.type !== 'user') return deny();
      const taskId = UuidSchema.parse(id);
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
        const [row] = await tx<{ state: DEntryTaskQueueState }[]>`select state
          from allrice_d_entry_task_queue q where q.id=${taskId} and ${visible(tx, context)}`;
        if (!row) throw new DataAccessError('not_found');
        if (row.state === queueTransitions.cancel.to)
          return 'cancelled' as const;
        if (row.state !== queueTransitions.cancel.from[0])
          return 'already_started' as const;
        const [cancelled] =
          await tx`update allrice_d_entry_task_queue set state=${queueTransitions.cancel.to}, updated_at=clock_timestamp()
          where id=${taskId} and source<>'goal' and state=${sqlState(tx, queueTransitions.cancel.from[0])} returning id`;
        if (!cancelled) throw new DataAccessError('not_found');
        await stageDEntryTaskWake(tx, {
          personId: context.actor.id,
          kind: 'settled',
          taskId,
        });
        return 'cancelled' as const;
      });
    },
  };
}
