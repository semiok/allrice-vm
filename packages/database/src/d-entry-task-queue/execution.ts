import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { DEntryTaskTerminalOutcome } from '@allrice/contracts';
import type { ISql, TransactionSql } from 'postgres';
import {
  D_ENTRY_DELEGATION_ACTIVE_TASK_LIMIT,
  D_ENTRY_DELEGATION_RESERVE_THRESHOLD,
  UuidSchema,
} from '@allrice/contracts';
import {
  assertDEntryTaskNativeAcceptance,
  claim,
  isCurrentDEntryInboxDispatch,
  matchesCurrentUncertainDispatch,
  matchesUncertainContinuationResume,
  matchesStoredAcceptance,
  recoverableDelegationAttempt,
} from './receipts.ts';
import {
  advance,
  countsAgainstQuota,
  currentStopLease,
  lockQuota,
  lockTransitionRow,
  sqlState,
  sqlStateList,
  writeTransitionRow,
  type TransitionOptions,
} from './sql.ts';
import type { QueueTransactions } from './transactions.ts';
import {
  active,
  queueTransitions,
  type QueueTransition,
} from './transitions.ts';
import type {
  DEntryQueuedNativeAttempt,
  DEntryTaskCheckpoint,
  DEntryTaskClaim,
  DEntryTaskHost,
  DEntryTaskHostAuthority,
  DEntryTaskHostWriter,
  DEntryTaskNativeAcceptance,
  DEntryTaskNoAcceptance,
  Row,
} from './types.ts';

import { dispatchReplayedKey } from './types.ts';
import {
  readAdmittedSteers,
  readSteerAttempt,
  readSteeredInto,
  steerAttemptKey,
  steeredIntoKey,
} from './steer.ts';
import { stageDEntryTaskWake } from './wakeups.ts';

type TerminalDeferred =
  | 'already-settled'
  | 'evidence-changed'
  | 'a5-or-external-effects-pending'
  | 'a2-writes-pending';

type InterruptedSteer = {
  taskId: string;
  requestId: string;
  scopeId: string;
  messageId: string;
  cursor: number;
};

function predecessorTasks(sql: ISql, host: DEntryTaskHost) {
  return sql`from allrice_d_entry_task_queue
    where person_id=${host.personId} and organization_id=${host.organizationId}
      and vm_id=${host.vmId} and claim_generation<>${host.generation}
      and source<>'goal' and state in ('reserved','dispatching','running','recovering','uncertain')`;
}

function unacceptedDispatch(sql: ISql, host: DEntryTaskHost) {
  return sql`from allrice_d_entry_task_queue q
    where q.person_id=${host.personId} and q.organization_id=${host.organizationId}
      and q.vm_id=${host.vmId} and q.claim_generation=${host.generation}
      and q.source<>'goal' and q.state in ('dispatching','recovering','uncertain')
      and q.native_operation='dispatch' and q.no_acceptance_retryable is not null`;
}

function nextRetry(sql: ISql, host: DEntryTaskHost) {
  return sql`select ceil(extract(epoch from (min(q.eligible_at)-statement_timestamp()))*1000)::float8
    from allrice_d_entry_task_queue q
    where q.person_id=${host.personId} and q.organization_id=${host.organizationId}
      and q.vm_id=${host.vmId} and q.source<>'goal' and q.state='queued'
      and not (q.input ? ${steerAttemptKey})
      and q.eligible_at>statement_timestamp()`;
}

function activeAttempts(sql: ISql, host: DEntryTaskHost) {
  return sql`from allrice_d_entry_task_queue
    where person_id=${host.personId} and organization_id=${host.organizationId}
      and vm_id=${host.vmId} and claim_generation=${host.generation}
      and source<>'goal' and state in ('reserved','dispatching','running','recovering','uncertain')
      and native_attempt_id is not null`;
}

async function readHostActivityCounts(
  tx: TransactionSql,
  host: DEntryTaskHost,
) {
  const [row] = await tx<
    { queued: number; active: number; uncertain: number }[]
  >`
    select (count(*) filter (where state='queued'
        and (source<>'goal' or native_attempt_id is not null
          or native_message_id is not null or checkpoint is not null)))::integer as queued,
      (count(*) filter (where state<>'queued'))::integer as active,
      (count(*) filter (where state='uncertain'))::integer as uncertain
    from allrice_d_entry_task_queue where person_id=${host.personId}
      and organization_id=${host.organizationId} and vm_id=${host.vmId}
      and state in ('queued','reserved','dispatching','running','recovering','uncertain')`;
  await tx`set local statement_timeout = '1500ms'`;
  const { readDEntryTeamReturns } = await import('../d-entry-team-returns.ts');
  const pendingReturn =
    (await readDEntryTeamReturns(tx, host, undefined, { limit: 1 })).length > 0;
  return { ...row!, queued: row!.queued + Number(pendingReturn) };
}

export function createExecutionMethods(
  { transaction, hostTransaction, readHint, readSnapshot }: QueueTransactions,
  authority: DEntryTaskHostAuthority | undefined,
) {
  function change(
    host: DEntryTaskHost,
    ticket: DEntryTaskClaim,
    { from, to }: QueueTransition,
    options: TransitionOptions = {},
    deferTerminal?: (stage: TerminalDeferred) => void,
  ) {
    return hostTransaction(host, async (writer, quotaLimit) => {
      const { tx } = writer;
      const release = !active.some((state) => state === to);
      // hostTransaction already holds lockQuota(tx, host.personId); pass its
      // active_limit into lockTransitionRow so quotas -> queue ordering is
      // structurally enforced (including postpone: true / retryUnsent).
      const previous = await lockTransitionRow(
        tx,
        host,
        ticket,
        from,
        options,
        quotaLimit,
      );
      if (!previous) {
        if (deferTerminal && ticket.attempt) {
          const [settled] = await tx`select 1 from allrice_d_entry_task_queue
            where id=${ticket.id} and person_id=${host.personId}
              and organization_id=${host.organizationId} and vm_id=${host.vmId}
              and native_session_id=${ticket.nativeSessionId}
              and native_attempt_id=${ticket.attempt.attemptId}
              and native_generation=${ticket.attempt.generation}
              and state in ('succeeded','failed','cancelled')`;
          if (settled) deferTerminal('already-settled');
        }
        return null;
      }
      if (
        options.unconfirmedDispatch &&
        ((previous.source !== 'prompt' && previous.source !== 'delegation') ||
          previous.native_operation !== 'dispatch' ||
          previous.native_generation !== host.generation ||
          previous.native_instance_id !== host.instanceId ||
          Number(previous.native_epoch) !== host.leaseEpoch ||
          previous.native_message_id !== null ||
          previous.no_acceptance_retryable !== null)
      )
        return null;
      // Delegation and retry resume can reconcile their original receipt
      // under their own witness checks. Other prompts require a dispatch.
      if (
        options.delegationAcceptance &&
        (previous.source !== 'delegation' ||
          previous.no_acceptance_retryable !== null)
      )
        return null;
      if (
        previous.state === 'uncertain' &&
        to === 'running' &&
        !options.delegationAcceptance &&
        !matchesCurrentUncertainDispatch(previous, host) &&
        !matchesUncertainContinuationResume(
          previous,
          host,
          options.acceptance ?? null,
        )
      )
        return null;
      if (
        options.matchAttemptOnly &&
        options.acceptance &&
        previous.source === 'prompt' &&
        !isDeepStrictEqual(
          readAdmittedSteers(previous.input),
          readAdmittedSteers(ticket.input),
        )
      )
        return null;
      if (
        to === 'cancelled' &&
        (previous.source !== 'delegation' ||
          previous.input.teamReturnToLead === true ||
          (previous.native_operation !== 'dispatch' &&
            previous.native_operation !== 'resume') ||
          previous.native_attempt_id == null ||
          !UuidSchema.safeParse(previous.input.nativeDispatchScopeId).success ||
          (previous.native_operation === 'dispatch' &&
            previous.input.nativeDispatchScopeId !==
              previous.native_attempt_id) ||
          previous.native_message_id == null ||
          previous.native_cursor == null ||
          previous.native_receipt_id !== previous.native_message_id ||
          options.receiptId !== previous.native_receipt_id ||
          options.acceptance?.messageId !== previous.native_message_id ||
          options.acceptance.cursor !== Number(previous.native_cursor) ||
          options.terminalTurn === undefined)
      )
        return null;
      if (options.confirmExternalEffects) {
        const [
          { hasUnsettledDEntryRootEffects },
          { hasUnfinishedDEntryTaskWrites },
        ] = await Promise.all([
          import('../d-entry-business-authority.ts'),
          import('../d-entry-a2-write-revocation.ts'),
        ]);
        const current = claim(previous);
        // A witnessed rejection before the inbox could accept this input
        // owns no namespace work. Preserve the existing failure settlement
        // even while the same Session independently has an open page PTY.
        const rejectedBeforeAcceptance =
          to === 'failed' &&
          !options.acceptance &&
          previous.native_message_id === null &&
          current.noAcceptance?.retryable === false &&
          current.noAcceptance.receiptId === options.receiptId;
        if (
          await hasUnsettledDEntryRootEffects(
            tx,
            current,
            to === 'succeeded' &&
              (previous.source === 'prompt' ||
                previous.source === 'delegation') &&
              previous.state === 'running',
          )
        ) {
          deferTerminal?.('a5-or-external-effects-pending');
          return null;
        }
        if (
          !rejectedBeforeAcceptance &&
          (await hasUnfinishedDEntryTaskWrites(
            tx,
            host,
            current,
            options.closeUnconfirmedDispatch === true ||
              isCurrentDEntryInboxDispatch(host, current),
          ))
        ) {
          deferTerminal?.('a2-writes-pending');
          return null;
        }
      }
      if (
        options.acceptance &&
        !matchesStoredAcceptance(previous, options.acceptance)
      )
        throw Error('D_ENTRY_TASK_RECEIPT_MISMATCH');
      const row = await writeTransitionRow(
        tx,
        host,
        previous,
        to,
        options,
        release,
      );
      await advance(
        writer,
        previous,
        row,
        options.notAcceptedReceiptId,
        options.acceptance,
        options.closeUnconfirmedDispatch,
      );
      const acknowledged =
        options.acceptance &&
        (previous.native_message_id === null ||
          (previous.state !== 'running' &&
            previous.native_operation === 'resume'));
      const becameUncertain =
        to === 'uncertain' && previous.state !== 'uncertain';
      // Watch the first prompt intake even if both ACK and uncertainty
      // writes fail. Resume keeps its existing observation backoff.
      if (options.arm === 'dispatch' && row.source === 'prompt')
        await stageDEntryTaskWake(tx, {
          personId: host.personId,
          kind: 'observe',
          taskId: row.id,
        });
      else if (release || acknowledged || becameUncertain)
        await stageDEntryTaskWake(tx, {
          personId: host.personId,
          kind: release
            ? 'settled'
            : row.source === 'delegation' &&
                row.native_operation === 'resume' &&
                row.no_acceptance_retryable
              ? 'retry'
              : row.source === 'prompt'
                ? 'receipt'
                : 'observe',
          taskId: row.id,
          ...(acknowledged &&
            row.source === 'prompt' && { acceptedThreadId: row.thread_id }),
        });
      return row;
    });
  }

  async function reserve(
    host: DEntryTaskHost,
    { tx }: DEntryTaskHostWriter,
    limit: number,
  ) {
    // Under A3's exact current VM fence, an old VM identifier cannot
    // write on this account. Retire only work that never reached intake.
    const retired =
      await tx`update allrice_d_entry_task_queue set state=${queueTransitions.retireReplacedVm.to},
      claim_id=null,claim_instance_id=null,claim_epoch=null,claim_generation=null,
      updated_at=clock_timestamp()
      where person_id=${host.personId} and organization_id=${host.organizationId}
        and vm_id<>${host.vmId} and source<>'goal'
        and state in ${sqlStateList(tx, queueTransitions.retireReplacedVm.from)}`;
    if (retired.count)
      await stageDEntryTaskWake(tx, {
        personId: host.personId,
        kind: 'settled',
      });
    const [count] = await tx<
      { main: number; delegation: number }[]
    >`select count(*) filter (where source<>'delegation')::integer as main,
        count(*) filter (where source='delegation')::integer as delegation
      from allrice_d_entry_task_queue where person_id=${host.personId} and state in ${tx(active)}
        and ${countsAgainstQuota(tx, host)}`;
    const hasReserve = limit >= D_ENTRY_DELEGATION_RESERVE_THRESHOLD;
    const mainAvailable =
      count!.main + (hasReserve ? 0 : count!.delegation) < limit;
    // Only a running human prompt can issue a delegation. Delegated turns
    // and their return turns drain independently of the human prompt limit.
    const delegationAvailable = hasReserve
      ? count!.delegation < D_ENTRY_DELEGATION_ACTIVE_TASK_LIMIT
      : mainAvailable;
    const newClaim = randomUUID();
    if (mainAvailable || delegationAvailable) {
      const [next] = await tx<Row[]>`update allrice_d_entry_task_queue set
        state=${queueTransitions.reserve.to}, claim_id=${newClaim}, claim_instance_id=${host.instanceId},
        claim_epoch=${host.leaseEpoch}, claim_generation=${host.generation},
        updated_at=clock_timestamp()
        where state=${sqlState(tx, queueTransitions.reserve.from[0])} and id=(
          select q.id from allrice_d_entry_task_queue q
          where q.person_id=${host.personId} and q.organization_id=${host.organizationId}
            and q.vm_id=${host.vmId} and q.source<>'goal'
            and case when q.source='delegation' then ${delegationAvailable} else ${mainAvailable} end
            and q.state=${sqlState(tx, queueTransitions.reserve.from[0])} and q.eligible_at<=clock_timestamp()
            and not exists (select 1 from allrice_d_entry_task_queue incoming
              where incoming.vm_id=q.vm_id and incoming.native_session_id=q.native_session_id
                and (incoming.state in ${tx(active)}
                  or (incoming.state='queued' and incoming.position<q.position
                    and (incoming.source<>'goal' or incoming.native_message_id is not null
                      or incoming.checkpoint is not null))))
          order by q.dispatch_position limit 1
        ) returning *`;
      if (next) return claim(next);
    }
    // The old ticket can no longer arm after this CAS. No native call can
    // have started while the exclusive row is still reserved.
    const [reserved] = await tx<Row[]>`update allrice_d_entry_task_queue
      set claim_id=${newClaim},updated_at=clock_timestamp()
      where id=(select id from allrice_d_entry_task_queue
        where person_id=${host.personId} and organization_id=${host.organizationId}
          and vm_id=${host.vmId} and source<>'goal'
          and claim_generation=${host.generation} and state=${sqlState(tx, queueTransitions.refreshReservation.from[0])}
        order by position limit 1) returning *`;
    return reserved ? claim(reserved) : null;
  }

  async function dispatchEvidence(tx: TransactionSql, host: DEntryTaskHost) {
    const [result] = await tx<
      { unaccepted: Row | null; retry_after_ms: number | null }[]
    >`
      select (
        select row_to_json(q) ${unacceptedDispatch(tx, host)}
        order by q.dispatch_position limit 1
      ) as unaccepted, (${nextRetry(tx, host)}) as retry_after_ms`;
    return {
      unaccepted: result?.unaccepted ? claim(result.unaccepted) : null,
      retryAfterMs: result?.retry_after_ms ?? null,
    };
  }

  return {
    /** Only steers a periodic scan. Quota, session order and authority must
     * be rechecked by the existing writer even when a hint finds work. */
    async readDispatchHint(host: DEntryTaskHost, signal: AbortSignal) {
      const [hint] = await readHint(
        signal,
        (sql) =>
          sql<
            {
              recover: boolean;
              dispatch: boolean;
              retryAfterMs: number | null;
            }[]
          >`
          select exists (select 1 ${predecessorTasks(sql, host)}) as recover,
            (exists (select 1 ${unacceptedDispatch(sql, host)})
              or exists (select 1 from allrice_d_entry_task_queue q
                where q.person_id=${host.personId} and q.organization_id=${host.organizationId}
                  and q.source<>'goal' and q.state in ('queued','reserved')
                  and (q.vm_id<>${host.vmId}
                    or (q.state='queued' and not (q.input ? ${steerAttemptKey}) and q.eligible_at<=statement_timestamp())
                    or (q.state='reserved' and q.claim_generation=${host.generation})))
            ) as dispatch, (${nextRetry(sql, host)}) as "retryAfterMs"`,
      );
      return hint!;
    },

    async hasActiveAttemptHint(
      host: DEntryTaskHost,
      signal: AbortSignal,
      ids?: readonly string[],
    ) {
      const [hint] = await readHint(
        signal,
        (sql) =>
          sql<{ pending: boolean }[]>`select exists (
          select 1 ${activeAttempts(sql, host)}
          ${ids ? sql`and id in ${sql(ids)}` : sql``}
        ) as pending`,
      );
      return hint?.pending === true;
    },

    reserve(host: DEntryTaskHost) {
      return hostTransaction(host, (writer, limit) =>
        reserve(host, writer, limit),
      );
    },

    /** Read positive no-intake evidence and reserve under one A3/quota
     * transaction. A delayed retry uses the same scan as the evidence. */
    prepareDispatch(host: DEntryTaskHost) {
      return hostTransaction(
        host,
        async (writer, limit) => {
          const { unaccepted, retryAfterMs } = await dispatchEvidence(
            writer.tx,
            host,
          );
          if (unaccepted)
            return { kind: 'unaccepted', task: unaccepted } as const;
          const task = await reserve(host, writer, limit);
          if (task) return { kind: 'reserved', task } as const;
          return { kind: 'idle', retryAfterMs } as const;
        },
        { shouldTouch: (result) => result.kind !== 'idle' },
      );
    },

    /** Record positive no-intake evidence without changing any authority,
     * queue state or quota. The task stays active until the A3 writer can
     * settle it. This CAS can run while the physical VM lease is frozen. */
    async noteNoAcceptance(
      host: DEntryTaskHost,
      ticket: DEntryTaskClaim,
      proof: DEntryTaskNoAcceptance,
      signal?: AbortSignal,
    ) {
      if (
        typeof proof.retryable !== 'boolean' ||
        (proof.receiptId !== null &&
          (typeof proof.receiptId !== 'string' ||
            !proof.receiptId ||
            proof.receiptId.length > 256))
      )
        throw Error('D_ENTRY_TASK_INVALID_RECEIPT');
      if (!ticket.attempt) throw Error('D_ENTRY_TASK_INVALID_ATTEMPT');
      const attempt = ticket.attempt.attemptId;
      if (!authority) throw Error('D_ENTRY_TASK_HOST_FENCE_REQUIRED');
      try {
        return await authority.withEvidenceWriter(
          host,
          async (tx) => {
            if ((await lockQuota(tx, host.personId)) === null) return false;
            signal?.throwIfAborted();
            const [result] = await tx`update allrice_d_entry_task_queue
          set no_acceptance_retryable=${proof.retryable},no_acceptance_receipt=${proof.receiptId},
            updated_at=clock_timestamp()
          where id=${ticket.id} and person_id=${host.personId}
            and organization_id=${host.organizationId} and vm_id=${host.vmId}
            and claim_generation=${host.generation} and claim_id=${ticket.claimId}
            and source<>'goal' and state in ('dispatching','recovering','uncertain') and native_attempt_id=${attempt}
            and no_acceptance_retryable is null
            and (native_message_id is null or (
              source='prompt' and native_operation='resume'
              and input->'request'->>'mode'='queue' and input->'request'->'content'='[]'::jsonb
              and checkpoint->>'checkpointId'=${proof.receiptId}
              and checkpoint->'source'->>'messageId'=native_message_id
              and checkpoint->'source'->>'cursor'=native_cursor::text
              and native_receipt_id=native_message_id
            ))
          returning id`;
            if (result)
              await stageDEntryTaskWake(tx, {
                personId: host.personId,
                kind:
                  ticket.source === 'delegation' &&
                  ticket.attempt?.operation === 'resume' &&
                  proof.retryable
                    ? 'retry'
                    : 'observe',
                taskId: ticket.id,
              });
            return Boolean(result);
          },
          signal,
        );
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === 'D_ENTRY_ACCOUNT_HOST_FENCE'
        )
          return false;
        throw error;
      }
    },

    readUnacceptedDispatch(host: DEntryTaskHost) {
      return hostTransaction(
        host,
        async ({ tx }) => (await dispatchEvidence(tx, host)).unaccepted,
      );
    },

    async arm(
      host: DEntryTaskHost,
      ticket: DEntryTaskClaim,
      operation: DEntryQueuedNativeAttempt['operation'],
      checkpoint?: DEntryTaskCheckpoint,
      notAcceptedReceiptId?: string,
    ) {
      if ((operation === 'resume') !== Boolean(checkpoint))
        throw Error('D_ENTRY_TASK_INVALID_CHECKPOINT');
      const recoveredDelegation =
        operation === 'resume' &&
        ticket.source === 'delegation' &&
        ticket.attempt?.operation === 'dispatch' &&
        ticket.attempt.generation !== host.generation &&
        ticket.attempt.messageId === null;
      const transition = recoveredDelegation
        ? queueTransitions.resumeDelegation
        : operation === 'dispatch'
          ? queueTransitions.dispatch
          : queueTransitions.resume;
      const row = await change(host, ticket, transition, {
        arm: operation,
        checkpoint,
        notAcceptedReceiptId,
        ...(recoveredDelegation && { missingAcceptance: true }),
      });
      return row ? claim(row) : null;
    },

    async accepted(
      host: DEntryTaskHost,
      ticket: DEntryTaskClaim,
      acceptance: DEntryTaskNativeAcceptance,
    ) {
      assertDEntryTaskNativeAcceptance(acceptance);
      return Boolean(
        await change(host, ticket, queueTransitions.accept, {
          acceptance,
          receiptId: acceptance.receiptId,
          clearCheckpoint: true,
        }),
      );
    },

    async recoverDelegationAcceptance(
      host: DEntryTaskHost,
      ticket: DEntryTaskClaim,
      acceptance: DEntryTaskNativeAcceptance,
      proof: { terminal: boolean; claimed?: boolean },
    ) {
      assertDEntryTaskNativeAcceptance(acceptance);
      const attempt = recoverableDelegationAttempt(ticket, acceptance, proof);
      if (!attempt) return null;
      const transition =
        attempt.generation !== host.generation && !proof.terminal
          ? queueTransitions.observeDelegation
          : queueTransitions.acceptDelegation;
      const row = await change(host, ticket, transition, {
        acceptance,
        receiptId: acceptance.receiptId,
        missingAcceptance: true,
        delegationAcceptance: true,
        clearCheckpoint: true,
      });
      return row ? claim(row) : null;
    },

    async uncertain(
      host: DEntryTaskHost,
      ticket: DEntryTaskClaim,
      notAcceptedReceiptId?: string,
    ) {
      return Boolean(
        await change(host, ticket, queueTransitions.uncertain, {
          notAcceptedReceiptId,
        }),
      );
    },

    /** Only the owner with positive proof of no native acceptance calls this. */
    async unsent(
      host: DEntryTaskHost,
      ticket: DEntryTaskClaim,
      retry: boolean,
      notAcceptedReceiptId?: string,
    ) {
      if (
        notAcceptedReceiptId !== undefined &&
        (!notAcceptedReceiptId || notAcceptedReceiptId.length > 256)
      )
        throw Error('D_ENTRY_TASK_INVALID_RECEIPT');
      return Boolean(
        await change(
          host,
          ticket,
          retry ? queueTransitions.retryUnsent : queueTransitions.failUnsent,
          {
            resetAttempt: retry ? true : undefined,
            postpone: retry ? true : undefined,
            promptNotAccepted: retry ? undefined : true,
            notAcceptedReceiptId,
          },
        ),
      );
    },

    /** The original scope joined and the Guest proved no intake for this
     * request. The retry budget is committed with the requeue and survives
     * Host replacement. The new claim will reuse the original request ID. */
    async requeueVerifiedDispatch(
      host: DEntryTaskHost,
      ticket: DEntryTaskClaim,
      proof: { receiptId: string; retryable: boolean },
    ) {
      if (!proof.receiptId || proof.receiptId.length > 256)
        throw Error('D_ENTRY_TASK_INVALID_RECEIPT');
      const retry =
        proof.retryable && ticket.input[dispatchReplayedKey] !== true;
      return Boolean(
        await change(
          host,
          ticket,
          retry ? queueTransitions.retryUnsent : queueTransitions.failUnsent,
          {
            unconfirmedDispatch: true,
            notAcceptedReceiptId: proof.receiptId,
            ...(retry
              ? {
                  markDispatchReplayed: true,
                  resetAttempt: true,
                  postpone: true,
                }
              : { promptNotAccepted: true }),
          },
        ),
      );
    },

    /** Retire this delivery without fabricating a Guest rejection or receipt.
     * A later offer with the same idempotency key still resolves this row. */
    async closeUnconfirmedDispatch(
      host: DEntryTaskHost,
      ticket: DEntryTaskClaim,
    ) {
      return Boolean(
        await change(host, ticket, queueTransitions.failUnsent, {
          unconfirmedDispatch: true,
          closeUnconfirmedDispatch: true,
          confirmExternalEffects: true,
        }),
      );
    },

    async terminal(
      host: DEntryTaskHost,
      ticket: DEntryTaskClaim,
      outcome: DEntryTaskTerminalOutcome,
      receiptId: string,
      acceptance?: DEntryTaskNativeAcceptance,
      terminalTurn?: number | null,
      onDeferred?: (stage: TerminalDeferred) => void,
    ) {
      if (
        terminalTurn != null &&
        (!acceptance || !Number.isSafeInteger(terminalTurn) || terminalTurn < 0)
      )
        throw Error('D_ENTRY_TASK_INVALID_RECEIPT');
      if (
        (outcome === 'cancelled' &&
          (!acceptance || terminalTurn === undefined)) ||
        (terminalTurn === null && outcome !== 'cancelled')
      )
        throw Error('D_ENTRY_TASK_INVALID_RECEIPT');
      if (!ticket.attempt || !receiptId || receiptId.length > 256)
        throw Error('D_ENTRY_TASK_INVALID_RECEIPT');
      if (acceptance) assertDEntryTaskNativeAcceptance(acceptance);
      let deferred: TerminalDeferred = 'evidence-changed';
      const settled = Boolean(
        await change(
          host,
          ticket,
          queueTransitions[outcome],
          {
            receiptId,
            acceptance,
            matchAttemptOnly: true,
            confirmExternalEffects: true,
            clearCheckpoint: true,
            ...(terminalTurn !== undefined && {
              terminalTurn,
            }),
          },
          onDeferred &&
            ((stage) => {
              deferred = stage;
            }),
        ),
      );
      if (!settled) onDeferred?.(deferred);
      return settled;
    },

    /** Return a witnessed unclaimed steer to its original queue item. The
     * stopped parent still owns the Session slot until normal A4 settlement. */
    async requeueInterruptedSteers(
      host: DEntryTaskHost,
      ticket: DEntryTaskClaim,
      receipts: readonly InterruptedSteer[],
      signal: AbortSignal,
    ) {
      signal.throwIfAborted();
      const original = ticket.attempt;
      if (
        ticket.source !== 'prompt' ||
        !original?.messageId ||
        !receipts.length ||
        receipts.some(({ taskId }) => taskId === ticket.id)
      )
        return false;
      const ids = [ticket.id, ...receipts.map(({ taskId }) => taskId)];
      const result = await hostTransaction(
        host,
        async ({ tx }) => {
          const rows = await tx<Row[]>`select * from allrice_d_entry_task_queue
          where id in ${tx(ids)} and person_id=${host.personId}
            and organization_id=${host.organizationId} and vm_id=${host.vmId}
            and native_session_id=${ticket.nativeSessionId} and source='prompt'
          order by id for update`;
          const byId = new Map(rows.map((row) => [row.id, row]));
          const target = byId.get(ticket.id);
          if (
            !target ||
            target.claim_id !== ticket.claimId ||
            target.claim_generation !== host.generation ||
            target.claim_instance_id !== host.instanceId ||
            Number(target.claim_epoch) !== host.leaseEpoch ||
            target.native_attempt_id !== original.attemptId ||
            target.native_generation !== original.generation ||
            target.native_instance_id !== original.instanceId ||
            Number(target.native_epoch) !== original.leaseEpoch ||
            target.native_message_id !== original.messageId ||
            target.native_cursor === null ||
            Number(target.native_cursor) !== original.cursor
          )
            return null;
          const admitted = readAdmittedSteers(target.input);
          const restore: string[] = [];
          for (const proof of receipts) {
            const row = byId.get(proof.taskId);
            const admission = admitted.find(
              (item) =>
                item.taskId === proof.taskId &&
                item.requestId === proof.requestId &&
                item.scopeId === proof.scopeId,
            );
            if (
              !row ||
              row.request_id !== proof.requestId ||
              !admission ||
              !row.login_session_id
            )
              return null;
            const pending = readSteerAttempt(row.input);
            const committed = readSteeredInto(row.input);
            if (
              row.state === 'cancelled' ||
              (row.state === 'queued' && !pending && !row.native_attempt_id)
            )
              continue;
            if (
              !(
                row.state === 'queued' &&
                pending?.attemptId === proof.scopeId &&
                pending.targetTaskId === ticket.id &&
                pending.targetGeneration === original.generation &&
                pending.loginSessionId === admission.loginSessionId &&
                pending.targetMessageId === original.messageId
              ) &&
              // A successor writer can commit an orphaned steer ACK. The
              // original admission scope and native splice still own it.
              !(
                row.state === 'succeeded' &&
                row.native_attempt_id === proof.scopeId &&
                committed?.taskId === ticket.id &&
                committed.messageId === proof.messageId &&
                committed.cursor === proof.cursor &&
                row.native_message_id === proof.messageId &&
                Number(row.native_cursor) === proof.cursor
              )
            )
              return null;
            restore.push(row.id);
          }
          if (!restore.length) return 'unchanged';
          await tx`update allrice_d_entry_task_queue set state='queued', eligible_at='-infinity',
            native_attempt_id=null, native_operation=null, native_instance_id=null, native_epoch=null,
            native_generation=null, native_receipt_id=null, native_message_id=null, native_cursor=null,
            input=input - ${steerAttemptKey}::text - ${steeredIntoKey}::text - 'teamReturnDismissed',
            updated_at=clock_timestamp()
          where id in ${tx(restore)}`;
          await stageDEntryTaskWake(tx, {
            personId: host.personId,
            kind: 'ready',
          });
          return 'restored';
        },
        {
          assertCommit: () => signal.throwIfAborted(),
          shouldTouch: (result) => result === 'restored',
        },
      );
      return result !== null;
    },

    /** A3 has fenced the predecessor before publishing this Host generation.
     * Pure reservations have never entered the inbox. */
    recoverNext(host: DEntryTaskHost) {
      return hostTransaction(host, async (writer) => {
        const { tx } = writer;
        const [row] = await tx<Row[]>`select * ${predecessorTasks(tx, host)}
          order by position limit 1`;
        if (!row) return null;
        if (row.state === queueTransitions.releaseReservation.from[0]) {
          await tx`update allrice_d_entry_task_queue set state=${queueTransitions.releaseReservation.to}, claim_id=null,
            claim_instance_id=null, claim_epoch=null, claim_generation=null, updated_at=clock_timestamp() where id=${row.id}`;
          await stageDEntryTaskWake(tx, {
            personId: host.personId,
            kind: 'ready',
            taskId: row.id,
          });
          return { kind: 'requeued', id: row.id } as const;
        }
        const [adopted] = await tx<Row[]>`update allrice_d_entry_task_queue
          set state=${queueTransitions.adoptPredecessor.to}, claim_id=${randomUUID()}, claim_instance_id=${host.instanceId},
            claim_epoch=${host.leaseEpoch}, claim_generation=${host.generation}, updated_at=clock_timestamp() where id=${row.id} returning *`;
        if (!adopted) throw Error('D_ENTRY_TASK_QUEUE_LOST_RECOVERY');
        await advance(writer, row, adopted);
        await stageDEntryTaskWake(tx, {
          personId: host.personId,
          kind: 'observe',
          taskId: adopted.id,
        });
        return { kind: 'reconcile', task: claim(adopted) } as const;
      });
    },

    /** Supervisors can rebuild observers after joining the previous Worker.
     * Listing an attempt only identifies it. It grants no replay permission. */
    async readActiveAttempts(
      host: DEntryTaskHost,
      evidenceSignal?: AbortSignal,
      filter?: { ticket: DEntryTaskClaim } | { ids: readonly string[] },
    ) {
      const ticket = filter && 'ticket' in filter ? filter.ticket : undefined;
      const wantedIds = filter && 'ids' in filter ? filter.ids : undefined;
      if (!authority) throw Error('D_ENTRY_TASK_HOST_FENCE_REQUIRED');
      async function read(tx: TransactionSql) {
        const rows = await tx<Row[]>`select * ${activeAttempts(tx, host)}
            ${
              ticket
                ? tx`and id=${ticket.id} and claim_id=${ticket.claimId}
              and native_attempt_id=${ticket.attempt?.attemptId ?? null}`
                : tx``
            }
            ${wantedIds ? tx`and id in ${tx(wantedIds)}` : tx``}
          order by position`;
        return rows.map(claim);
      }
      return evidenceSignal
        ? authority.withEvidenceWriter(host, read, evidenceSignal)
        : authority.withWriter(host, ({ tx }) => read(tx));
    },

    /** Discard a late observation after another writer moved its ticket.
     * This short snapshot grants no A3 authority. Each applied transition
     * still acquires the real writer, then rechecks the claim and attempt. */
    async readObservationAttempt(
      host: DEntryTaskHost,
      ticket: DEntryTaskClaim,
      signal: AbortSignal,
    ) {
      signal.throwIfAborted();
      return transaction(async (tx) => {
        await tx`select set_config('lock_timeout', '500ms', true),
          set_config('statement_timeout', '1500ms', true)`;
        const [row] = await tx<Row[]>`select * from allrice_d_entry_task_queue
          where id=${ticket.id} and person_id=${host.personId}
            and organization_id=${host.organizationId} and vm_id=${host.vmId}
            and claim_generation=${host.generation} and claim_epoch=${host.leaseEpoch}
            and claim_instance_id=${host.instanceId} and claim_id=${ticket.claimId}
            and native_attempt_id=${ticket.attempt?.attemptId ?? null}
            and source<>'goal' and state in ${tx(active)}`;
        signal.throwIfAborted();
        return row ? claim(row) : null;
      });
    },

    reconcileUncertain(
      host: DEntryTaskHost,
      id: string,
      joined?: DEntryTaskClaim,
    ) {
      const taskId = UuidSchema.parse(id);
      const [dispatching, running, recovering, uncertain] =
        queueTransitions.reconcile.from;
      return hostTransaction(host, async (writer) => {
        const { tx } = writer;
        const [previous] = await tx<
          Row[]
        >`select * from allrice_d_entry_task_queue
          where id=${taskId} and person_id=${host.personId} and organization_id=${host.organizationId}
            and vm_id=${host.vmId} and claim_instance_id=${host.instanceId} and claim_epoch=${host.leaseEpoch}
            and claim_generation=${host.generation} and source<>'goal'
            and (state=${sqlState(tx, uncertain)}
              or (state in ${sqlStateList(tx, [dispatching, recovering])} and no_acceptance_retryable is not null)
              ${
                joined
                  ? tx`or (state in ${sqlStateList(tx, [dispatching, running, recovering])} and claim_id=${joined.claimId}
                and native_attempt_id=${joined.attempt?.attemptId ?? null})`
                  : tx``
              })
          for update`;
        if (!previous) return null;
        const [row] = await tx<Row[]>`update allrice_d_entry_task_queue
          set state=${queueTransitions.reconcile.to}, claim_id=${randomUUID()}, updated_at=clock_timestamp()
          where id=${previous.id} returning *`;
        if (!row) throw Error('D_ENTRY_TASK_QUEUE_LOST_RECOVERY');
        await advance(writer, previous, row);
        return claim(row);
      });
    },

    /** Idle inspection normally uses the live A3 writer fence. During the
     * physical idle-stop callback, pass its exact private freeze owner token. */
    /** Idle pre-sampling only. A stop still rechecks under its physical lease. */
    readHostActivitySnapshot(host: DEntryTaskHost, signal: AbortSignal) {
      return readSnapshot(signal, (tx) => readHostActivityCounts(tx, host));
    },

    readHostActivity(host: DEntryTaskHost, freezeOwner?: string) {
      if (!freezeOwner) {
        if (!authority) throw Error('D_ENTRY_TASK_HOST_FENCE_REQUIRED');
        return authority.withWriter(host, ({ tx }) =>
          readHostActivityCounts(tx, host),
        );
      }
      return transaction(async (tx) =>
        (await currentStopLease(tx, host, freezeOwner))
          ? readHostActivityCounts(tx, host)
          : null,
      );
    },
  };
}
