import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ISql, TransactionSql } from 'postgres';
import {
  DEntryGoalCloseReceiptSchema,
  DEntryGoalModelReceiptSchema,
  DEntryGoalMutationReceiptSchema,
  DEntryGoalMutationSchema,
  DEntryGoalRoundReceiptSchema,
  DEntryTaskEnqueueSchema,
  D_ENTRY_DELEGATION_RESERVE_THRESHOLD,
  sameDEntryAccountHost,
  type DEntryEmployeeSessionAddress,
  type DEntryEmployeeSessionBinding,
  type DEntryGoalCloseReceipt,
  type DEntryGoalModelReceipt,
  type DEntryGoalMutation,
  type DEntryGoalMutationReceipt,
  type DEntryGoalRoundReceipt,
  type DEntryGoalScope,
  type RequestContext,
} from '@allrice/contracts';
import {
  appendsGoalRound,
  closedGoalEvidence,
  goalEvidence,
  goalPauseIntent,
  matchesGoalMutation,
  newGoalEvidence,
  sameGoalScope,
  type DEntryGoalPauseIntent,
  type GoalEvidence,
} from '../d-entry-goal-evidence.ts';
import { DataAccessError } from '../data.ts';
import { deny } from './errors.ts';
import {
  assertGoalLogin,
  exactGoalClaim,
  exactGoalScope,
  readGoalModelRow,
  readLockedDEntryGoalModelAdmission,
} from './goal-admission.ts';
import {
  goalActivation,
  goalScope,
  hasGoalFirstAcceptance,
  hasGoalRetirement,
} from './receipts.ts';
import { advance, countsAgainstQuota, lockQuota, sqlState } from './sql.ts';
import type { QueueTransactions } from './transactions.ts';
import { active, queueTransitions } from './transitions.ts';
import type {
  DEntryGoalActivation,
  DEntryGoalSettlement,
  DEntryTaskHost,
  DEntryTaskHostAuthority,
  Row,
} from './types.ts';

import { stageDEntryTaskWake } from './wakeups.ts';

function goalCandidates(sql: ISql, host: DEntryTaskHost) {
  return sql`from allrice_d_entry_task_queue q
    where q.source='goal' and q.person_id=${host.personId}
      and q.organization_id=${host.organizationId} and q.native_attempt_id is not null
      and q.state in ('reserved','dispatching','running','recovering','uncertain')`;
}

function retiredGoalEvidence(sql: ISql) {
  return sql`q.state<>'reserved'
    and (q.input ? 'retired' or jsonb_typeof(q.input->'goal'->'close')='object')`;
}

async function lockGoal(tx: TransactionSql, scope: DEntryGoalScope) {
  const [row] = await tx<Row[]>`select q.* from allrice_d_entry_task_queue q
    where ${exactGoalScope(tx, scope)} and ${exactGoalClaim(tx, scope)}
      and q.state in ${tx(queueTransitions.deferGoalSettlement.from)} for update`;
  return row ?? null;
}

async function writeGoalEvidence(
  tx: TransactionSql,
  row: Row,
  evidence: GoalEvidence,
) {
  await tx`update allrice_d_entry_task_queue
    set input=jsonb_set(input, '{goal}', ${tx.json(evidence)}), updated_at=clock_timestamp()
    where id=${row.id}`;
  await stageDEntryTaskWake(tx, { personId: row.person_id, kind: 'goal' });
}

async function currentGoal(
  tx: TransactionSql,
  host: DEntryTaskHost,
  scope: DEntryGoalScope,
) {
  if (!sameDEntryAccountHost(host, scope.host)) return null;
  const row = await lockGoal(tx, scope);
  if (!row || (row.state !== 'dispatching' && row.state !== 'running'))
    return null;
  const evidence = goalEvidence.safeParse(row.input.goal).data;
  if (!evidence || evidence.close || !hasGoalFirstAcceptance(row, evidence))
    return null;
  const [fence] =
    await tx`select execution_id from allrice_d_entry_account_execution_fences
    where person_id=${host.personId} and organization_id=${host.organizationId}
      and vm_id=${host.vmId} and generation=${host.generation}
      and execution_id=${scope.executionId} and native_session_id=${scope.nativeSessionId}
      and superseded_by is null
      and stage in ${tx(row.state === 'dispatching' ? ['dispatching'] : ['accepted', 'streaming'])}
      and message_id is not distinct from ${row.native_message_id}
      and cursor is not distinct from ${row.native_cursor}::bigint
    for share`;
  if (!fence) return null;
  await assertGoalRowLogin(tx, host, scope, row);
  return { row, evidence };
}

async function assertGoalRowLogin(
  tx: TransactionSql,
  host: DEntryTaskHost,
  scope: DEntryGoalScope,
  row: Row,
) {
  const { readDEntryEmployeeSessionOrigin } =
    await import('../d-entry-employee-session.ts');
  const origin = await readDEntryEmployeeSessionOrigin(
    { ...host, nativeSessionId: scope.nativeSessionId },
    tx,
  );
  if (
    !origin ||
    origin.binding.workspaceId !== row.workspace_id ||
    origin.binding.employeeInstanceId !== row.employee_instance_id ||
    origin.binding.threadId !== row.thread_id
  )
    return deny();
  await assertGoalLogin(tx, host, origin.binding, scope.loginSessionId);
}

/** The current writer can retire the original fence with positive scope-bound
 * evidence. The claim and native attempt never move to the successor. */
async function settleGoalEvidence(
  tx: TransactionSql,
  host: DEntryTaskHost,
  row: Row,
  scope: DEntryGoalScope,
  evidence: GoalEvidence | null,
): Promise<Exclude<DEntryGoalSettlement, 'unverified'> | null> {
  const first = evidence?.rounds[0];
  const root = {
    ...scope.host,
    nativeSessionId: row.native_session_id,
    workspaceId: row.workspace_id,
    threadId: row.thread_id,
  };
  const [{ hasUnsettledDEntryRootEffects }, { hasUnfinishedDEntryGoalWrites }] =
    await Promise.all([
      import('../d-entry-business-authority.ts'),
      import('../d-entry-a2-write-revocation.ts'),
    ]);
  const release =
    !(await hasUnsettledDEntryRootEffects(tx, root)) &&
    !(await hasUnfinishedDEntryGoalWrites(tx, scope.host));
  const receiptId = first?.receiptId ?? row.native_receipt_id;
  const messageId = first?.messageId ?? row.native_message_id;
  const cursor = first?.cursor ?? row.native_cursor;
  const oldGeneration = scope.host.generation !== host.generation;
  const [fence] = await tx`update allrice_d_entry_account_execution_fences
    set stage=${release ? 'finished' : 'effect-unknown'},
      message_id=${messageId}, cursor=${cursor}
      ${
        release && oldGeneration
          ? tx`, recovery='finished', recovery_generation=${host.generation}, recovery_cursor=null`
          : tx``
      }
    where person_id=${root.personId} and organization_id=${root.organizationId}
      and vm_id=${root.vmId} and native_session_id=${root.nativeSessionId}
      and execution_id=${scope.executionId} and generation=${scope.host.generation}
      and superseded_by is null and stage in ('dispatching','accepted','streaming','effect-unknown')
      and message_id is not distinct from ${row.native_message_id}
      and cursor is not distinct from ${row.native_cursor}::bigint
    returning execution_id`;
  if (!fence) {
    // A purged A1 root cascades the original A3 fence. Its exact retired
    // address can account for the absence when positive Goal close also exists.
    const [purged] =
      await tx`select 1 from allrice_d_entry_retired_session_addresses a
      where a.person_id=${root.personId} and a.organization_id=${root.organizationId}
        and a.vm_id=${root.vmId} and a.native_session_id=${root.nativeSessionId}
        and a.workspace_id=${root.workspaceId} and a.employee_instance_id=${row.employee_instance_id}
        and not exists (select 1 from allrice_d_entry_account_execution_fences
          where person_id=a.person_id and execution_id=${scope.executionId})
        and not exists (select 1 from allrice_d_entry_employee_sessions
          where vm_id=a.vm_id and native_session_id=a.native_session_id)`;
    if (!purged) return null;
  }
  const outcome = evidence?.close?.completion
    ? queueTransitions.completeGoal.to
    : queueTransitions.failGoal.to;
  await tx`update allrice_d_entry_task_queue set state=${release ? outcome : queueTransitions.deferGoalSettlement.to},
    ${
      release
        ? tx`claim_id=null, claim_generation=null, claim_epoch=null, claim_instance_id=null,
        no_acceptance_retryable=null, no_acceptance_receipt=null,`
        : tx``
    }
    ${evidence ? tx`input=jsonb_set(input, '{goal}', ${tx.json(evidence)}),` : tx``}
    native_receipt_id=${receiptId}, native_message_id=${messageId}, native_cursor=${cursor},
    updated_at=clock_timestamp()
    where id=${scope.executionId}`;
  if (release)
    await stageDEntryTaskWake(tx, {
      personId: host.personId,
      kind: 'settled',
      taskId: row.id,
    });
  return release ? 'settled' : 'pending';
}

export function createGoalMethods(
  { transaction, hostTransaction, readHint }: QueueTransactions,
  authority: DEntryTaskHostAuthority | undefined,
  options: { requireCutover?: boolean },
) {
  return {
    /** Empty scans need neither the A3 writer nor a quota lock. A positive
     * hint still runs the original activation or retirement transaction. */
    async readGoalWorkHint(
      host: DEntryTaskHost,
      signal: AbortSignal,
      previousGenerations?: true,
    ) {
      const [hint] = await readHint(
        signal,
        (sql) =>
          sql<{ retired: boolean; active: boolean }[]>`select
          exists (select 1 ${goalCandidates(sql, host)}
            and ${retiredGoalEvidence(sql)}) as retired,
          exists (select 1 ${goalCandidates(sql, host)}
            ${previousGenerations ? sql`` : sql`and q.claim_generation=${host.generation} and q.vm_id=${host.vmId}`}
          ) as active`,
      );
      return hint!;
    },

    /** Commit exactly one A4 slot and its A3 fence before the Guest can mutate. */
    async reserveGoal(
      host: DEntryTaskHost,
      context: RequestContext,
      address: DEntryEmployeeSessionAddress,
      submitted: { requestId: string; mutation: DEntryGoalMutation },
      signal: AbortSignal,
    ): Promise<DEntryGoalActivation | null> {
      if (
        !authority ||
        !context.sessionId ||
        context.actor.type !== 'user' ||
        context.actor.id !== host.personId ||
        context.organizationId !== host.organizationId ||
        address.personId !== host.personId ||
        address.organizationId !== host.organizationId ||
        address.vmId !== host.vmId
      )
        return deny();
      const loginSessionId = context.sessionId;
      const { requestId } = DEntryTaskEnqueueSchema.parse({
        requestId: submitted.requestId,
        input: {},
      });
      const mutation = DEntryGoalMutationSchema.parse(submitted.mutation);
      signal.throwIfAborted();
      return authority.withWriter(host, async (writer) => {
        const { tx } = writer;
        if (options.requireCutover) {
          const { assertDEntryCutoverAdmission } =
            await import('../d-entry-account-cutover.ts');
          await assertDEntryCutoverAdmission(tx, 'account');
        }
        const { readDEntryEmployeeSessionOrigin } =
          await import('../d-entry-employee-session.ts');
        const origin = await readDEntryEmployeeSessionOrigin(address, tx);
        if (
          !origin ||
          (context.workspaceId !== null &&
            context.workspaceId !== origin.binding.workspaceId)
        )
          return deny();
        const { binding } = origin;
        await assertGoalLogin(tx, host, binding, loginSessionId);
        await tx`insert into allrice_d_entry_task_quotas(person_id)
          values (${host.personId}) on conflict (person_id) do nothing`;
        const limit = await lockQuota(tx, host.personId);
        if (limit === null) return null;
        const [capacity] = await tx<{ used: number; busy: boolean }[]>`
          select count(*) filter (where (${limit < D_ENTRY_DELEGATION_RESERVE_THRESHOLD} or source<>'delegation')
            and state in ${tx(active)})::int as used,
            coalesce(bool_or(vm_id=${host.vmId}
              and native_session_id=${binding.nativeSessionId}), false) as busy
          from allrice_d_entry_task_queue
          where person_id=${host.personId} and ${countsAgainstQuota(tx, host)}
            and (state in ${tx(active)} or (state='queued' and (source<>'goal'
              or native_attempt_id is not null or native_message_id is not null or checkpoint is not null)))`;
        if (!capacity || capacity.used >= limit || capacity.busy) return null;
        // A repeated request may observe the old activation, but it cannot arm
        // a second mutation, even after its original activation has finished.
        const [duplicate] = await tx`select id from allrice_d_entry_task_queue
          where person_id=${host.personId} and organization_id=${host.organizationId}
            and source='goal' and request_id=${requestId}`;
        if (duplicate) return null;
        const [quota] = await tx<{ next_position: string }[]>`
          update allrice_d_entry_task_quotas set next_position=next_position+1
          where person_id=${host.personId} returning next_position`;
        if (!quota) return deny();
        const id = randomUUID();
        signal.throwIfAborted();
        const [row] = await tx<Row[]>`insert into allrice_d_entry_task_queue
          (person_id,position,dispatch_position,organization_id,workspace_id,employee_instance_id,thread_id,
           vm_id,native_session_id,source,request_id,login_session_id,input,state,
           claim_id,claim_instance_id,claim_epoch,claim_generation,native_attempt_id,
           native_operation,native_instance_id,native_epoch,native_generation)
          values (${host.personId},${quota.next_position},${quota.next_position},
            ${host.organizationId},${binding.workspaceId},${binding.employeeInstanceId},
            ${binding.threadId},${host.vmId},${binding.nativeSessionId},'goal',
            ${requestId},${loginSessionId},${tx.json({ goal: newGoalEvidence(mutation) })},${queueTransitions.reserveGoal.to},
            ${id},${host.instanceId},${host.leaseEpoch},${host.generation},
            ${id},'dispatch',${host.instanceId},${host.leaseEpoch},${host.generation})
          returning *`;
        const activation = row && goalActivation(row);
        if (!activation) throw Error('D_ENTRY_TASK_QUEUE_LOST_TRANSITION');
        await advance(
          writer,
          { ...row, state: queueTransitions.reserve.to },
          row,
        );
        signal.throwIfAborted();
        writer.touch();
        await stageDEntryTaskWake(tx, {
          personId: host.personId,
          kind: 'goal',
        });
        return activation;
      });
    },

    /** Recheck the original login before issuing its single-use native permit. */
    async assertGoalActivationCurrent(
      host: DEntryTaskHost,
      activation: DEntryGoalActivation,
      signal: AbortSignal,
    ) {
      signal.throwIfAborted();
      const allowed = await hostTransaction(host, async ({ tx }) => {
        const current = await currentGoal(tx, host, activation.scope);
        signal.throwIfAborted();
        return (
          current?.row.state === 'dispatching' && !current.evidence.mutation
        );
      });
      if (!allowed) return deny();
    },

    async readGoalActivationCurrent(
      host: DEntryTaskHost,
      activation: DEntryGoalActivation,
      signal: AbortSignal,
    ) {
      if (!authority) throw Error('D_ENTRY_TASK_HOST_FENCE_REQUIRED');
      signal.throwIfAborted();
      try {
        const current = await authority.withWriter(host, ({ tx }) =>
          currentGoal(tx, host, activation.scope),
        );
        signal.throwIfAborted();
        return Boolean(current);
      } catch (error) {
        // A temporary physical lease is no evidence that the Goal was revoked.
        // Let the observer leave this activation alone until its next read.
        const { DEntryAccountHostLeaseBusy } =
          await import('../d-entry-account-host.ts');
        if (error instanceof DEntryAccountHostLeaseBusy) throw error;
        if (
          (error instanceof Error &&
            error.message === 'D_ENTRY_ACCOUNT_HOST_FENCE') ||
          (error instanceof DataAccessError &&
            error.code === 'authorization_denied')
        )
          return false;
        throw error;
      }
    },

    async recordGoalMutation(
      host: DEntryTaskHost,
      activation: DEntryGoalActivation,
      proof: DEntryGoalMutationReceipt,
      signal?: AbortSignal,
    ) {
      const receipt = DEntryGoalMutationReceiptSchema.parse(proof);
      if (
        !sameGoalScope(receipt.scope, activation.scope) ||
        !sameDEntryAccountHost(host, receipt.scope.host)
      )
        return false;
      signal?.throwIfAborted();
      return Boolean(
        await hostTransaction(
          host,
          async ({ tx }) => {
            // A mutation may have committed immediately before the login was
            // revoked. This receipt alone cannot authorize a Goal input or model.
            const row = await lockGoal(tx, receipt.scope);
            const evidence = row && goalEvidence.safeParse(row.input.goal).data;
            if (
              !row ||
              !evidence ||
              !matchesGoalMutation(receipt.scope, evidence.request, receipt)
            )
              return false;
            signal?.throwIfAborted();
            if (evidence.mutation)
              return isDeepStrictEqual(evidence.mutation, receipt);
            if (evidence.close) return false;
            await writeGoalEvidence(tx, row, {
              ...evidence,
              mutation: receipt,
            });
            signal?.throwIfAborted();
            return true;
          },
          { reportLeaseBusy: true },
        ),
      );
    },

    /** First input mirrors a native acceptance onto A3. Later rounds keep
     * that anchor and the original A4 slot. */
    async recordGoalRound(
      host: DEntryTaskHost,
      activation: DEntryGoalActivation,
      proof: DEntryGoalRoundReceipt,
      signal?: AbortSignal,
    ) {
      const receipt = DEntryGoalRoundReceiptSchema.parse(proof);
      if (!sameGoalScope(receipt.scope, activation.scope)) return false;
      signal?.throwIfAborted();
      return Boolean(
        await hostTransaction(host, async (writer) => {
          const { tx } = writer;
          const current = await currentGoal(tx, host, receipt.scope);
          if (!current?.evidence.mutation) return false;
          const { row, evidence } = current;
          const prior = evidence.rounds.find(
            (round) => round.round === receipt.round,
          );
          if (prior) return isDeepStrictEqual(prior, receipt);
          if (
            !appendsGoalRound(
              current.evidence.mutation,
              evidence.rounds,
              receipt,
            )
          )
            return false;
          signal?.throwIfAborted();
          const updated = {
            ...evidence,
            rounds: [...evidence.rounds, receipt],
          };
          if (evidence.rounds.length) {
            await writeGoalEvidence(tx, row, updated);
            return true;
          }
          const [accepted] = await tx<Row[]>`
          update allrice_d_entry_task_queue set state=${queueTransitions.firstGoalRound.to},
            input=jsonb_set(input, '{goal}', ${tx.json(updated)}),
            native_receipt_id=${receipt.receiptId}, native_message_id=${receipt.messageId},
            native_cursor=${receipt.cursor}, updated_at=clock_timestamp()
          where id=${row.id} and state=${sqlState(tx, queueTransitions.firstGoalRound.from[0])} returning *`;
          if (!accepted) throw Error('D_ENTRY_TASK_QUEUE_LOST_TRANSITION');
          await advance(writer, row, accepted, null, receipt);
          await stageDEntryTaskWake(tx, {
            personId: host.personId,
            kind: 'goal',
          });
          return true;
        }),
      );
    },

    async recordGoalModelAttempt(
      host: DEntryTaskHost,
      binding: DEntryEmployeeSessionBinding,
      proof: DEntryGoalModelReceipt,
      signal: AbortSignal,
    ) {
      const receipt = DEntryGoalModelReceiptSchema.parse(proof);
      signal.throwIfAborted();
      return Boolean(
        await hostTransaction(host, async ({ tx }) => {
          const current = await readGoalModelRow(
            tx,
            host,
            binding,
            receipt,
            true,
          );
          if (!current) return false;
          signal.throwIfAborted();
          if (!current.recorded) {
            await writeGoalEvidence(tx, current.row, {
              ...current.evidence,
              modelAttempts: [
                ...current.evidence.modelAttempts,
                current.attempt,
              ],
            });
          }
          return true;
        }),
      );
    },

    readGoalModelAdmission(
      host: DEntryTaskHost,
      binding: DEntryEmployeeSessionBinding,
      receipt: DEntryGoalModelReceipt,
      tx?: TransactionSql,
    ) {
      if (!authority) throw Error('D_ENTRY_TASK_HOST_FENCE_REQUIRED');
      const read = (sql: TransactionSql) =>
        readLockedDEntryGoalModelAdmission(
          sql,
          host,
          binding,
          receipt,
          options.requireCutover,
        );
      return tx ? read(tx) : transaction(read);
    },

    /** Disable further admission while the original Guest joins out of band. */
    async fenceGoalClose(
      host: DEntryTaskHost,
      activation: DEntryGoalActivation,
      pause?: Omit<DEntryGoalPauseIntent, 'scope'>,
      requireMissingMutation = false,
      intentSignal?: AbortSignal,
    ) {
      const { scope } = activation;
      if (!sameDEntryAccountHost(host, scope.host)) return false;
      const intent = pause && goalPauseIntent.parse({ ...pause, scope });
      intentSignal?.throwIfAborted();
      return Boolean(
        await hostTransaction(
          host,
          async (writer) => {
            const { tx } = writer;
            const row = await lockGoal(tx, scope);
            if (!row) return false;
            const evidence = goalEvidence.safeParse(row.input.goal).data;
            if (requireMissingMutation && (!evidence || evidence.mutation))
              return false;
            if (evidence?.pause)
              return isDeepStrictEqual(evidence.pause, intent);
            if (row.state === queueTransitions.fenceGoal.to) return !intent;
            if (intent) {
              if (
                (row.state !== 'dispatching' && row.state !== 'running') ||
                !evidence ||
                evidence.close ||
                evidence.mutation?.goalId !== intent.expected.id ||
                evidence.mutation.revision !== intent.expected.revision
              )
                return false;
              await assertGoalRowLogin(tx, host, scope, row);
            }
            intentSignal?.throwIfAborted();
            const [fenced] = await tx<Row[]>`
          update allrice_d_entry_task_queue set state=${queueTransitions.fenceGoal.to}, updated_at=clock_timestamp()
            ${
              intent && evidence
                ? tx`, input=jsonb_set(input, '{goal}', ${tx.json({ ...evidence, pause: intent })})`
                : tx``
            }
          where id=${row.id} and state in ${tx(queueTransitions.fenceGoal.from)} returning *`;
            if (!fenced) throw Error('D_ENTRY_TASK_QUEUE_LOST_TRANSITION');
            await advance(writer, row, fenced);
            await stageDEntryTaskWake(tx, {
              personId: host.personId,
              kind: 'goal',
            });
            intentSignal?.throwIfAborted();
            return true;
          },
          { assertCommit: () => intentSignal?.throwIfAborted() },
        ),
      );
    },

    listGoalActivations(
      host: DEntryTaskHost,
      filters: { nativeSessionId?: string; previousGenerations?: boolean } = {},
      transaction?: TransactionSql,
    ) {
      if (!authority) throw Error('D_ENTRY_TASK_HOST_FENCE_REQUIRED');
      const list = async (tx: TransactionSql) => {
        const rows = await tx<Row[]>`
          select q.* ${goalCandidates(tx, host)}
            ${filters.previousGenerations ? tx`` : tx`and claim_generation=${host.generation} and vm_id=${host.vmId}`}
            ${filters.nativeSessionId === undefined ? tx`` : tx`and native_session_id=${filters.nativeSessionId}`}
          order by position`;
        return rows.flatMap((row) => {
          const activation = goalActivation(row);
          return activation ? [activation] : [];
        });
      };
      return transaction
        ? list(transaction)
        : authority.withWriter(host, ({ tx }) => list(tx));
    },

    /** Preserve a positive close while business effects settle. A later
     * observer can finish the same activation even if the Guest has exited. */
    async settleGoal(
      host: DEntryTaskHost,
      activation: DEntryGoalActivation,
      proof: DEntryGoalCloseReceipt,
      disposition?: 'natural' | 'pause' | 'revoke',
    ): Promise<DEntryGoalSettlement> {
      const receipt = DEntryGoalCloseReceiptSchema.parse(proof);
      const { scope } = receipt;
      if (
        !sameGoalScope(scope, activation.scope) ||
        host.personId !== scope.host.personId ||
        host.organizationId !== scope.host.organizationId
      )
        return 'unverified';
      const result = await hostTransaction(host, async ({ tx }) => {
        const row = await lockGoal(tx, scope);
        if (!row) {
          const [finished] = await tx`
            select q.id from allrice_d_entry_task_queue q
            where ${exactGoalScope(tx, scope)} and q.state in ('succeeded','failed')
              and (${disposition === 'pause'} or jsonb_typeof(q.input->'goal'->'pause') is distinct from 'object')
              and q.input->'goal'->'close'=${tx.json(receipt)}`;
          return finished ? ('settled' as const) : null;
        }
        const evidence = goalEvidence.safeParse(row.input.goal).data;
        if (
          !evidence ||
          !hasGoalFirstAcceptance(row, evidence) ||
          (evidence.pause && disposition !== 'pause')
        )
          return null;
        const closed = closedGoalEvidence(scope, evidence, receipt);
        return closed ? settleGoalEvidence(tx, host, row, scope, closed) : null;
      });
      return result ?? 'unverified';
    },

    /** A current writer may release original slots with durable positive
     * family-join or A3 job/VM retirement evidence after A2 and A5 settle. */
    async settleRetiredGoals(host: DEntryTaskHost, signal: AbortSignal) {
      signal.throwIfAborted();
      const settled = await hostTransaction(host, async ({ tx }) => {
        const rows = await tx<Row[]>`
          select q.* ${goalCandidates(tx, host)}
            and ${retiredGoalEvidence(tx)}
          order by q.position, q.id for update`;
        let released = 0;
        for (const row of rows) {
          signal.throwIfAborted();
          const scope = goalScope(row);
          if (
            !scope ||
            row.claim_id !== scope.attemptId ||
            row.claim_generation !== scope.host.generation ||
            row.claim_instance_id !== scope.host.instanceId ||
            Number(row.claim_epoch) !== scope.host.leaseEpoch
          )
            continue;
          const evidence = goalEvidence.safeParse(row.input.goal).data;
          const closed =
            evidence?.close && hasGoalFirstAcceptance(row, evidence)
              ? closedGoalEvidence(scope, evidence, evidence.close)
              : null;
          if (!closed && !hasGoalRetirement(row, scope)) continue;
          if (
            (await settleGoalEvidence(tx, host, row, scope, closed)) ===
            'settled'
          )
            released += 1;
        }
        signal.throwIfAborted();
        return released;
      });
      return settled ?? 0;
    },
  };
}
