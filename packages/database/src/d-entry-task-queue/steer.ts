import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  UuidSchema,
  type DEntryEmployeeSessionBinding,
  type DEntryTaskQueueAttachmentSummary,
  type DEntryTaskQueueState,
  type RequestContext,
} from '@allrice/contracts';
import { readContentPrincipal } from '../content-maintenance.ts';
import { DataAccessError } from '../data.ts';
import { assertDEntryA2WriteOpen } from '../d-entry-a2-write-revocation.ts';
import { readDEntryEmployeeSessionOrigin } from '../d-entry-employee-session.ts';
import { deny } from './errors.ts';
import { assertDEntryTaskNativeAcceptance } from './receipts.ts';
import { lockQuota, sqlStateList, visible } from './sql.ts';
import type { QueueTransactions } from './transactions.ts';
import { active, queueTransitions } from './transitions.ts';
import type {
  DEntryTaskHost,
  DEntryTaskHostAuthority,
  DEntryTaskNativeAcceptance,
  Row,
} from './types.ts';
import { stageDEntryTaskWake } from './wakeups.ts';

export const steerAttemptKey = 'steerAttempt';
export const steeredIntoKey = 'steeredInto';
export const admittedSteersKey = 'admittedSteers';

/** Maximum additional steered prompts allowed within one running root turn
 * (prompts[0] + up to 15 steers = 16 total prompts). */
export const MAX_ADMITTED_STEERS_PER_TURN = 15;

export const DEntrySteerAttemptSchema = z.strictObject({
  attemptId: UuidSchema,
  targetTaskId: UuidSchema,
  targetGeneration: UuidSchema,
  targetMessageId: z.string().min(1).max(256),
  loginSessionId: UuidSchema,
});
export type DEntrySteerAttempt = z.infer<typeof DEntrySteerAttemptSchema>;

export const DEntryAdmittedSteerSchema = z.strictObject({
  taskId: UuidSchema,
  requestId: z.string().min(1).max(256),
  scopeId: UuidSchema,
  loginSessionId: UuidSchema,
});
export type DEntryAdmittedSteer = z.infer<typeof DEntryAdmittedSteerSchema>;

export const DEntrySteeredIntoSchema = z.strictObject({
  taskId: UuidSchema,
  messageId: z.string().min(1).max(256),
  cursor: z.number().int().nonnegative(),
});
export type DEntrySteeredInto = z.infer<typeof DEntrySteeredIntoSchema>;

export function readSteerAttempt(
  input: Record<string, unknown>,
): DEntrySteerAttempt | null {
  const parsed = DEntrySteerAttemptSchema.safeParse(input[steerAttemptKey]);
  return parsed.success ? parsed.data : null;
}

export function readSteeredInto(
  input: Record<string, unknown>,
): DEntrySteeredInto | null {
  const parsed = DEntrySteeredIntoSchema.safeParse(input[steeredIntoKey]);
  return parsed.success ? parsed.data : null;
}

export function readAdmittedSteers(
  input: Record<string, unknown>,
): DEntryAdmittedSteer[] {
  const raw = input[admittedSteersKey];
  if (!Array.isArray(raw)) return [];
  const parsed = z.array(DEntryAdmittedSteerSchema).safeParse(raw);
  return parsed.success ? parsed.data : [];
}

/** Extract minimal display preview text and non-sensitive attachment summaries
 * from the projected prompt content parts. Never surfaces base64 image data
 * or internal staged file receiptIds. */
export function extractContentSummary(parts: unknown): {
  previewText: string | null;
  attachments: DEntryTaskQueueAttachmentSummary[] | null;
} {
  if (!Array.isArray(parts) || parts.length === 0) {
    return { previewText: null, attachments: null };
  }
  const texts: string[] = [];
  const attachments: DEntryTaskQueueAttachmentSummary[] = [];
  for (const part of parts) {
    if (!part || typeof part !== 'object' || Array.isArray(part)) continue;
    const record = part as Record<string, unknown>;
    if (record.type === 'text' && typeof record.text === 'string') {
      texts.push(record.text);
    } else if (record.type === 'image') {
      const name =
        typeof record.name === 'string' && record.name.trim().length > 0
          ? record.name.trim().slice(0, 255)
          : undefined;
      attachments.push({ kind: 'image', ...(name !== undefined && { name }) });
    } else if (record.type === 'file') {
      const name =
        typeof record.name === 'string' && record.name.trim().length > 0
          ? record.name.trim().slice(0, 255)
          : undefined;
      const bytes =
        typeof record.bytes === 'number' &&
        Number.isSafeInteger(record.bytes) &&
        record.bytes >= 0
          ? record.bytes
          : undefined;
      attachments.push({
        kind: 'file',
        ...(name !== undefined && { name }),
        ...(bytes !== undefined && { bytes }),
      });
    }
  }
  const joined = texts.join('');
  return {
    previewText: joined.trim().length > 0 ? joined : null,
    attachments: attachments.length > 0 ? attachments : null,
  };
}

export type BeginSteerQueuedResult =
  | {
      kind: 'armed';
      attempt: DEntrySteerAttempt;
      task: {
        id: string;
        requestId: string;
        input: Row['input'];
        workspaceId: string;
        employeeInstanceId: string;
        threadId: string;
        nativeSessionId: string;
      };
      target: {
        id: string;
        messageId: string;
        cursor: number;
      };
      binding: DEntryEmployeeSessionBinding;
    }
  | {
      kind: 'in_flight';
      attempt: DEntrySteerAttempt;
      task: {
        id: string;
        requestId: string;
        input: Row['input'];
        workspaceId: string;
        employeeInstanceId: string;
        threadId: string;
        nativeSessionId: string;
      };
      targetState: DEntryTaskQueueState | null;
      binding: DEntryEmployeeSessionBinding;
    }
  | { kind: 'already_steered' }
  | { kind: 'already_started' }
  | { kind: 'steer_unavailable' };

export type PendingSteerAttempt = Readonly<{
  taskId: string;
  requestId: string;
  workspaceId: string;
  employeeInstanceId: string;
  threadId: string;
  nativeSessionId: string;
  attempt: DEntrySteerAttempt;
  targetState: DEntryTaskQueueState | null;
}>;

export function createSteerMethods(
  { hostTransaction, readSnapshot }: QueueTransactions,
  authority: DEntryTaskHostAuthority | undefined,
) {
  return {
    /** Phase 1 short PG transaction: verify authorization, lock (R, Q) in a
     * single ORDER BY id FOR UPDATE statement after VM -> Host -> Quota,
     * verify R's active execution fence FOR SHARE, fence Q via
     * eligible_at='infinity' + input.steerAttempt, and register Q in
     * R.input.admittedSteers. Performs zero external I/O. */
    async beginSteerQueued(
      host: DEntryTaskHost,
      context: RequestContext,
      id: string,
      threadId: string,
    ): Promise<BeginSteerQueuedResult> {
      if (!authority) throw Error('D_ENTRY_TASK_HOST_FENCE_REQUIRED');
      if (
        !context.sessionId ||
        context.actor.type !== 'user' ||
        context.actor.id !== host.personId ||
        context.organizationId !== host.organizationId
      )
        return deny();
      const taskId = UuidSchema.parse(id);
      const thread = UuidSchema.parse(threadId);
      return authority.withWriter(host, async (writer) => {
        const { tx } = writer;
        await tx`select set_config('lock_timeout', '500ms', true),
          set_config('statement_timeout', '1500ms', true)`;
        const [address] = await tx<
          {
            workspace_id: string;
            employee_instance_id: string;
            native_session_id: string;
          }[]
        >`
          select q.workspace_id, q.employee_instance_id, q.native_session_id
          from allrice_d_entry_task_queue q
          where q.id=${taskId} and q.thread_id=${thread}
            and q.person_id=${host.personId} and q.organization_id=${host.organizationId}
            and (${context.workspaceId}::uuid is null or q.workspace_id=${context.workspaceId})
            and q.source<>'goal' and not (q.input ? 'brandMediaAi')`;
        if (!address) throw new DataAccessError('not_found');

        const scope: RequestContext = {
          ...context,
          workspaceId: address.workspace_id,
        };
        if (!(await readContentPrincipal(scope, tx, true))?.writable)
          return deny();
        const [allowed] = await tx<{ id: string }[]>`
          select q.id from allrice_d_entry_task_queue q
          where q.id=${taskId} and q.thread_id=${thread} and ${visible(tx, scope, true)}`;
        if (!allowed) throw new DataAccessError('not_found');

        const origin = await readDEntryEmployeeSessionOrigin(
          {
            personId: host.personId,
            organizationId: host.organizationId,
            vmId: host.vmId,
            nativeSessionId: address.native_session_id,
          },
          tx,
        );
        if (
          !origin ||
          origin.binding.parentNativeSessionId !== null ||
          origin.binding.threadId !== thread ||
          origin.binding.workspaceId !== address.workspace_id ||
          origin.binding.employeeInstanceId !== address.employee_instance_id ||
          origin.binding.vmId !== host.vmId
        )
          return deny();
        await assertDEntryA2WriteOpen(tx, origin.binding);

        if ((await lockQuota(tx, host.personId)) === null)
          throw new DataAccessError('not_found');

        // Canonical A4 lock order: single ORDER BY id FOR UPDATE locks both
        // the queued row Q and any active row R on this native session.
        const rows = await tx<Row[]>`
          select q.* from allrice_d_entry_task_queue q
          where q.person_id=${host.personId}
            and q.organization_id=${host.organizationId}
            and q.vm_id=${host.vmId}
            and q.native_session_id=${origin.binding.nativeSessionId}
            and (
              q.id=${taskId}
              or q.state in ${sqlStateList(tx, active)}
            )
          order by q.id
          for update of q`;

        const queued = rows.find((row) => row.id === taskId);
        if (!queued) throw new DataAccessError('not_found');
        if (queued.state === 'cancelled')
          throw new DataAccessError('not_found');
        if (queued.state === 'succeeded' && readSteeredInto(queued.input))
          return { kind: 'already_steered' as const };
        if (queued.state !== 'queued')
          return { kind: 'already_started' as const };
        if (
          queued.source !== 'prompt' ||
          queued.input.brandMediaAi !== undefined ||
          queued.input.teamReturnToLead === true
        )
          return { kind: 'steer_unavailable' as const };

        const existingAttempt = readSteerAttempt(queued.input);
        if (existingAttempt) {
          let targetState: DEntryTaskQueueState | null =
            rows.find((row) => row.id === existingAttempt.targetTaskId)
              ?.state ?? null;
          if (targetState === null) {
            const [targetRow] = await tx<{ state: DEntryTaskQueueState }[]>`
              select state from allrice_d_entry_task_queue
              where id=${existingAttempt.targetTaskId}
                and person_id=${host.personId}
                and organization_id=${host.organizationId}`;
            targetState = targetRow?.state ?? null;
          }
          return {
            kind: 'in_flight' as const,
            attempt: existingAttempt,
            task: {
              id: queued.id,
              requestId: queued.request_id,
              input: queued.input,
              workspaceId: queued.workspace_id,
              employeeInstanceId: queued.employee_instance_id,
              threadId: queued.thread_id,
              nativeSessionId: queued.native_session_id,
            },
            targetState,
            binding: origin.binding,
          };
        }

        const activeRows = rows.filter(
          (row) => row.id !== taskId && active.some((s) => s === row.state),
        );
        const running = activeRows.length === 1 ? activeRows[0]! : null;
        if (
          !running ||
          running.state !== 'running' ||
          running.source !== 'prompt' ||
          running.input.brandMediaAi !== undefined ||
          running.input.teamReturnToLead === true ||
          running.claim_generation !== host.generation ||
          running.claim_instance_id !== host.instanceId ||
          Number(running.claim_epoch) !== host.leaseEpoch ||
          running.native_generation !== host.generation ||
          running.native_instance_id !== host.instanceId ||
          Number(running.native_epoch) !== host.leaseEpoch ||
          running.native_receipt_id === null ||
          running.native_message_id === null ||
          running.native_cursor === null
        )
          return { kind: 'steer_unavailable' as const };

        const admitted = readAdmittedSteers(running.input);
        if (admitted.length >= MAX_ADMITTED_STEERS_PER_TURN)
          return { kind: 'steer_unavailable' as const };

        // Canonical order: Queue -> Fence FOR SHARE.
        const [fence] = await tx<{ generation: string }[]>`
          select f.generation from allrice_d_entry_account_execution_fences f
          where f.person_id=${host.personId}
            and f.organization_id=${host.organizationId}
            and f.execution_id=${running.id}
            and f.generation=${host.generation}
            and f.vm_id=${host.vmId}
            and f.native_session_id=${origin.binding.nativeSessionId}
            and f.message_id=${running.native_message_id}
            and f.cursor=${running.native_cursor}
            and f.stage in ('accepted', 'streaming')
            and f.superseded_by is null
          for share of f`;
        if (!fence) return { kind: 'steer_unavailable' as const };

        const attemptId = randomUUID();
        const steerAttempt: DEntrySteerAttempt = {
          attemptId,
          targetTaskId: running.id,
          targetGeneration: host.generation,
          targetMessageId: running.native_message_id,
          loginSessionId: scope.sessionId!,
        };
        const nextAdmitted: DEntryAdmittedSteer[] = [
          ...admitted,
          {
            taskId: queued.id,
            requestId: queued.request_id,
            scopeId: attemptId,
            loginSessionId: scope.sessionId!,
          },
        ];
        await tx`update allrice_d_entry_task_queue
          set eligible_at='infinity',
              input=jsonb_set(input, array[${steerAttemptKey}]::text[], ${tx.json(steerAttempt)}, true),
              updated_at=clock_timestamp()
          where id=${queued.id}`;
        await tx`update allrice_d_entry_task_queue
          set input=jsonb_set(input, array[${admittedSteersKey}]::text[], ${tx.json(nextAdmitted)}, true),
              updated_at=clock_timestamp()
          where id=${running.id}`;
        writer.touch();
        return {
          kind: 'armed' as const,
          attempt: steerAttempt,
          task: {
            id: queued.id,
            requestId: queued.request_id,
            input: queued.input,
            workspaceId: queued.workspace_id,
            employeeInstanceId: queued.employee_instance_id,
            threadId: queued.thread_id,
            nativeSessionId: queued.native_session_id,
          },
          target: {
            id: running.id,
            messageId: running.native_message_id,
            cursor: Number(running.native_cursor),
          },
          binding: origin.binding,
        };
      });
    },

    /** Phase 3a short PG transaction: converge Q to succeeded with native
     * receipts and teamReturnDismissed:true, then notify receipt waiters. */
    async commitSteerQueued(
      host: DEntryTaskHost,
      id: string,
      attemptId: string,
      acceptance: DEntryTaskNativeAcceptance,
    ): Promise<boolean> {
      const taskId = UuidSchema.parse(id);
      const attemptUuid = UuidSchema.parse(attemptId);
      assertDEntryTaskNativeAcceptance(acceptance);
      const committed = await hostTransaction(host, async ({ tx }) => {
        await tx`select set_config('lock_timeout', '500ms', true),
          set_config('statement_timeout', '1500ms', true)`;
        const [queued] = await tx<Row[]>`
          select * from allrice_d_entry_task_queue
          where id=${taskId}
            and person_id=${host.personId}
            and organization_id=${host.organizationId}
            and vm_id=${host.vmId}
          for update`;
        if (!queued) return false;
        if (queued.state === queueTransitions.steerCommit.to) {
          const steered = readSteeredInto(queued.input);
          return steered?.messageId === acceptance.messageId;
        }
        if (queued.state !== queueTransitions.steerCommit.from[0]) return false;
        const attempt = readSteerAttempt(queued.input);
        if (!attempt || attempt.attemptId !== attemptUuid) return false;

        const patch = {
          [steeredIntoKey]: {
            taskId: attempt.targetTaskId,
            messageId: acceptance.messageId,
            cursor: acceptance.cursor,
          },
          teamReturnDismissed: true,
        };
        await tx`update allrice_d_entry_task_queue
          set state=${queueTransitions.steerCommit.to},
              eligible_at='-infinity',
              claim_id=null,
              claim_instance_id=null,
              claim_epoch=null,
              claim_generation=null,
              native_attempt_id=${attemptUuid},
              native_operation='dispatch',
              native_instance_id=${host.instanceId},
              native_epoch=${host.leaseEpoch},
              native_generation=${host.generation},
              native_receipt_id=${acceptance.receiptId},
              native_message_id=${acceptance.messageId},
              native_cursor=${acceptance.cursor},
              no_acceptance_retryable=null,
              no_acceptance_receipt=null,
              checkpoint=null,
              input=(input - ${steerAttemptKey} - 'requeuedPromptRequestId') || ${tx.json(patch)}::jsonb,
              updated_at=clock_timestamp()
          where id=${queued.id}`;
        await stageDEntryTaskWake(tx, {
          personId: host.personId,
          kind: 'receipt',
          taskId: queued.id,
        });
        return true;
      });
      return committed === true;
    },

    /** Phase 3b short PG transaction: clear only the matching steerAttempt
     * fence, restore eligible_at='-infinity' in place (preserving original
     * position and request_id), remove attemptId from R.input.admittedSteers,
     * and wake the dispatcher. */
    async rollbackSteerQueued(
      host: DEntryTaskHost,
      id: string,
      attemptId: string,
    ): Promise<boolean> {
      const taskId = UuidSchema.parse(id);
      const attemptUuid = UuidSchema.parse(attemptId);
      const rolledBack = await hostTransaction(host, async ({ tx }) => {
        await tx`select set_config('lock_timeout', '500ms', true),
          set_config('statement_timeout', '1500ms', true)`;
        const [meta] = await tx<{ target_task_id: string | null }[]>`
          select input->${steerAttemptKey}->>'targetTaskId' as target_task_id
          from allrice_d_entry_task_queue
          where id=${taskId}
            and person_id=${host.personId}
            and organization_id=${host.organizationId}
            and vm_id=${host.vmId}`;
        if (!meta) return false;
        const targetId = UuidSchema.safeParse(meta.target_task_id).success
          ? meta.target_task_id!
          : null;
        const lockIds =
          targetId && targetId !== taskId ? [taskId, targetId] : [taskId];
        const locked = await tx<Row[]>`
          select * from allrice_d_entry_task_queue
          where person_id=${host.personId}
            and organization_id=${host.organizationId}
            and vm_id=${host.vmId}
            and id in ${tx(lockIds)}
          order by id
          for update`;
        const queued = locked.find((row) => row.id === taskId);
        if (!queued || queued.state !== 'queued') return false;
        const attempt = readSteerAttempt(queued.input);
        if (!attempt || attempt.attemptId !== attemptUuid) return false;

        await tx`update allrice_d_entry_task_queue
          set eligible_at='-infinity',
              input=input - ${steerAttemptKey},
              updated_at=clock_timestamp()
          where id=${queued.id}`;

        const target = locked.find((row) => row.id === attempt.targetTaskId);
        if (target) {
          const currentAdmitted = readAdmittedSteers(target.input);
          const filtered = currentAdmitted.filter(
            (entry) => entry.scopeId !== attemptUuid,
          );
          if (filtered.length !== currentAdmitted.length) {
            if (filtered.length === 0) {
              await tx`update allrice_d_entry_task_queue
                set input=input - ${admittedSteersKey},
                    updated_at=clock_timestamp()
                where id=${target.id}`;
            } else {
              await tx`update allrice_d_entry_task_queue
                set input=jsonb_set(input, array[${admittedSteersKey}]::text[], ${tx.json(filtered)}, true),
                    updated_at=clock_timestamp()
                where id=${target.id}`;
            }
          }
        }
        await stageDEntryTaskWake(tx, {
          personId: host.personId,
          kind: 'ready',
          taskId: queued.id,
        });
        return true;
      });
      return rolledBack === true;
    },

    /** Bounded read of queued prompt rows currently holding a steerAttempt
     * fence for background orphan reconciliation. */
    async readPendingSteerAttempts(
      host: DEntryTaskHost,
      signal: AbortSignal,
    ): Promise<PendingSteerAttempt[]> {
      return readSnapshot(signal, async (tx) => {
        const rows = await tx<
          (Pick<
            Row,
            | 'id'
            | 'request_id'
            | 'workspace_id'
            | 'employee_instance_id'
            | 'thread_id'
            | 'native_session_id'
            | 'input'
          > & { target_state: DEntryTaskQueueState | null })[]
        >`
          select q.id, q.request_id, q.workspace_id, q.employee_instance_id,
            q.thread_id, q.native_session_id, q.input,
            target.state as target_state
          from allrice_d_entry_task_queue q
          left join allrice_d_entry_task_queue target
            on target.id = (q.input->${steerAttemptKey}->>'targetTaskId')::uuid
            and target.person_id = q.person_id
            and target.organization_id = q.organization_id
          where q.person_id=${host.personId}
            and q.organization_id=${host.organizationId}
            and q.vm_id=${host.vmId}
            and q.source='prompt'
            and q.state='queued'
            and q.input ? ${steerAttemptKey}
          order by q.position
          limit 32`;
        const pending: PendingSteerAttempt[] = [];
        for (const row of rows) {
          const attempt = readSteerAttempt(row.input);
          if (!attempt) continue;
          pending.push({
            taskId: row.id,
            requestId: row.request_id,
            workspaceId: row.workspace_id,
            employeeInstanceId: row.employee_instance_id,
            threadId: row.thread_id,
            nativeSessionId: row.native_session_id,
            attempt,
            targetState: row.target_state,
          });
        }
        return pending;
      });
    },
  };
}
