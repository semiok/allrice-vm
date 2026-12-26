import {
  unsettledDEntryModelAttempts,
  unsettledDEntryToolOperations,
} from './d-entry-business-authority.ts';
import { z } from 'zod';
import type { TransactionSql } from 'postgres';
import type { DEntryNativeDeliveryClaim } from './d-entry-native-delivery.ts';
import {
  DEntryGoalRoundReceiptSchema,
  RunStatusSchema,
  UuidSchema,
  type DEntryAccountHostKey,
  type RequestContext,
} from '@allrice/contracts';
import { readContentPrincipal } from './content-maintenance.ts';
import { pinDEntryBrowserSettlement } from './d-entry-browser-continuation.ts';
import { getDatabase, withDatabaseShortRead } from './core/client.ts';
import { continuingProjectServiceIds } from './project-services.ts';
import { DataAccessError } from './data.ts';
import {
  assertDEntryAccountHostWriter,
  DEntryAccountHostFenceError,
} from './d-entry-account-host.ts';
import { EmployeeInstanceError } from './employees/employee-instances.ts';
import { IdentityError } from './identity.ts';
import {
  getDEntryNativeRootPin,
  type DEntryHistoryRootPin,
} from './d-entry-native-root.ts';
import { requireDEntryNativeIdentity } from './d-entry.ts';
import { readDEntryOrganizationRelease } from './d-entry-release-policy.ts';
import { mapEvent, type EventRow, type RunRow } from './queue/row-mappers.ts';

const ids = z.object({ runId: UuidSchema, executionId: UuidSchema }).strict();
const runSource = z.object({
  generation: z.literal('4.0'),
  threadId: UuidSchema,
  employeeInstanceId: UuidSchema,
  employeeRelease: UuidSchema,
  personId: UuidSchema,
  vmId: z.string().min(1),
  rootSessionId: z.string().min(1),
  adapterId: z.string().min(1),
  nativeRequestId: z.string().min(1),
  forkedFromNativeSessionId: z.string().min(1).optional(),
});
const prompt = z.discriminatedUnion('source', [
  runSource
    .extend({
      source: z.enum(['dsh-native-prompt', 'dsh-native-delegation']),
      loginSessionId: UuidSchema,
      scheduledMessageIds: z.never().optional(),
    })
    .strict(),
  runSource
    .extend({
      source: z.literal('dsh-native-schedule'),
      loginSessionId: z.never().optional(),
      scheduledMessageIds: z.array(z.string().min(1).max(256)).min(1).max(64),
    })
    .strict(),
  runSource
    .extend({
      source: z.literal('dsh-native-goal'),
      loginSessionId: UuidSchema,
      scheduledMessageIds: z.never().optional(),
      accountGoal: DEntryGoalRoundReceiptSchema,
    })
    .strict(),
]);
const attempt = z
  .object({
    source: z.literal('dsh-native-attempt'),
    profile: z.string().min(1),
    sessionId: z.string().min(1),
    parentSessionId: z.string().nullable(),
    nativeInstanceId: z.string().min(1),
    vmInstanceId: z.string().min(1),
    leaseEpoch: z.number().int().positive(),
    attemptId: z.string().min(1),
    kind: z.enum(['assistant', 'compaction', 'session-title']),
    cursor: z.number().int().nonnegative(),
    turn: z.number().int().nullable(),
    contributingRequestIds: z.array(z.string().min(1)),
    scheduledMessageIds: z
      .array(z.string().min(1).max(256))
      .min(1)
      .max(64)
      .optional(),
    accountScheduleTurn: z.number().int().positive().optional(),
    goalReceiptId: z.string().min(1).max(256).optional(),
    accountScheduleContributors: z
      .array(
        z
          .object({
            receiptId: z.string().regex(/^[a-f0-9]{64}$/),
            messageId: z.string().min(1).max(256),
            cursor: z.number().int().nonnegative(),
            scheduleIds: z.array(z.string().min(1).max(256)).min(1),
          })
          .strict(),
      )
      .min(1)
      .max(64)
      .optional(),
    directRequestIds: z.array(z.string().min(1)).optional(),
    recoveredAccount: z.literal(true).optional(),
    accountDelegated: z.literal(true).optional(),
  })
  .strict()
  .refine(
    ({
      accountScheduleContributors,
      accountScheduleTurn,
      cursor,
      scheduledMessageIds,
    }) =>
      accountScheduleContributors
        ? accountScheduleTurn !== undefined &&
          scheduledMessageIds?.length === accountScheduleContributors.length &&
          accountScheduleContributors.every(
            (entry, index) =>
              entry.messageId === scheduledMessageIds[index] &&
              entry.cursor <= cursor,
          )
        : accountScheduleTurn === undefined,
  );

/** The two IDs stored by the model ledger refer to an actual DSH prompt
 * projection and its observed execution event. The 3.x Run/Job reader is
 * intentionally independent of this 4.0 audit path. */
export async function readDEntryNativeExecution(
  context: RequestContext,
  input: z.infer<typeof ids>,
  signal: AbortSignal,
  readScheduledPin?: (signal: AbortSignal) => Promise<DEntryHistoryRootPin>,
  /** The account Host has already bound the persisted Run and A1 root in its
   * own authority. A caller cannot supply both kinds of root authority. */
  assertAccountOrigin?: (signal: AbortSignal) => Promise<void>,
  transaction?: TransactionSql,
) {
  const { runId, executionId } = ids.parse(input);
  if (context.actor.type !== 'user' || !context.workspaceId)
    throw new DataAccessError('authorization_denied');
  const scope = { workspaceId: context.workspaceId, userId: context.actor.id };
  signal.throwIfAborted();
  async function read(tx: TransactionSql) {
    const [row] =
      await tx`select r.state, r.execution_spec as prompt, e.payload as attempt
      from allrice_runs r
      join allrice_run_events e on e.run_id=r.id and e.id=${executionId} and e.event_type='step.started'
      where r.id=${runId} and r.organization_id=${context.organizationId}
        and r.workspace_id=${scope.workspaceId} and r.owner_id=${scope.userId}
        and r.execution_spec->>'generation'='4.0'
        and r.execution_spec->>'source' in ('dsh-native-prompt','dsh-native-delegation','dsh-native-schedule','dsh-native-goal')`;
    if (!row) throw new DataAccessError('not_found');
    return {
      state: String(row.state),
      prompt: prompt.parse(row.prompt),
      attempt: attempt.parse(row.attempt),
    };
  }
  const query = () =>
    transaction
      ? read(transaction)
      : withDatabaseShortRead(signal, read, getDatabase());
  const before = await query();
  if (
    before.prompt.source === 'dsh-native-goal' &&
    (!assertAccountOrigin ||
      before.prompt.accountGoal.runId !== runId ||
      !matchesRunScope(before.prompt, before.attempt, true))
  )
    throw new DataAccessError('authorization_denied');
  if (assertAccountOrigin) {
    if (readScheduledPin) throw new DataAccessError('authorization_denied');
    await assertAccountOrigin(signal);
  } else {
    if (
      (before.prompt.source === 'dsh-native-schedule') !==
      Boolean(readScheduledPin)
    )
      throw new DataAccessError('authorization_denied');
    const root = readScheduledPin
      ? await readScheduledPin(signal)
      : await getDEntryNativeRootPin(
          context,
          {
            workspaceId: scope.workspaceId,
            employeeInstanceId: before.prompt.employeeInstanceId,
            threadId: before.prompt.threadId,
          },
          { signal },
        );
    if (
      root.identity.threadId !== before.prompt.threadId ||
      root.identity.employeeInstanceId !== before.prompt.employeeInstanceId ||
      root.vmId !== before.prompt.vmId ||
      root.rootNativeSessionId !== before.prompt.rootSessionId ||
      root.forkedFromNativeSessionId !==
        before.prompt.forkedFromNativeSessionId ||
      root.identity.employeeVersionId !== before.prompt.employeeRelease
    )
      throw new DataAccessError('authorization_denied');
  }
  signal.throwIfAborted();
  const current = await query();
  signal.throwIfAborted();
  if (
    JSON.stringify(current.prompt) !== JSON.stringify(before.prompt) ||
    JSON.stringify(current.attempt) !== JSON.stringify(before.attempt)
  )
    throw new DataAccessError('authorization_denied');
  return Object.freeze({ runId, executionId, ...current });
}

export type NativeRunPublicationSource = {
  employeeInstanceId: string;
  threadId: string;
  employeeVersionId?: string;
};

/** Public 4.0 projection. Callers resolve current workspace membership first.
 * The immutable execution and login proof stays on the model-audit path. */
export async function readDEntryNativeRunSnapshot(
  context: RequestContext,
  workspaceId: string,
  runId: string,
  publicationSource?: (source: NativeRunPublicationSource) => void,
) {
  if (context.actor.type !== 'user') return undefined;
  const sql = getDatabase();
  const [row] = await sql<
    (RunRow & { account_attributed: boolean; account_matches: boolean })[]
  >`
    select r.*, b.run_id is not null as account_attributed,
      ${accountRunRootScope(sql)} as account_matches
    from allrice_runs r
    join allrice_chat_sessions t on t.id::text=r.execution_spec->>'threadId'
      and t.organization_id=r.organization_id and t.workspace_id=r.workspace_id
      and t.owner_id=r.owner_id
    left join allrice_d_entry_business_run_origins b on b.run_id=r.id
    where r.id=${runId} and r.organization_id=${context.organizationId}
      and r.workspace_id=${workspaceId} and r.owner_id=${context.actor.id}
      and r.visibility='private'
      and r.execution_spec->>'generation'='4.0'
      and r.execution_spec->>'source' in ('dsh-native-prompt','dsh-native-delegation','dsh-native-schedule','dsh-native-goal')
  `;
  if (!row) return undefined;
  const source = prompt.parse(row.execution_spec);
  const { threadId, employeeInstanceId, employeeRelease } = source;
  if (source.source === 'dsh-native-goal' && !row.account_attributed)
    return undefined;
  if (row.account_attributed && !row.account_matches) return undefined;
  const selection = { workspaceId, threadId, employeeInstanceId };
  const current = await (
    row.account_attributed
      ? requireDEntryNativeIdentity(context, selection)
      : getDEntryNativeRootPin(context, selection)
  ).catch((error: unknown) => {
    if (
      (error instanceof DataAccessError &&
        ['not_found', 'authorization_denied'].includes(error.code)) ||
      (error instanceof IdentityError &&
        [
          'authentication_failed',
          'authorization_denied',
          'tenant_context_invalid',
        ].includes(error.code)) ||
      (error instanceof EmployeeInstanceError &&
        error.code === 'instance_archived') ||
      (error instanceof Error &&
        error.message === 'NATIVE_QUERY_BINDING_UNAVAILABLE')
    )
      return null;
    throw error;
  });
  if (
    !current ||
    (!row.account_attributed &&
      (!('identity' in current) ||
        current.vmId !== source.vmId ||
        current.rootNativeSessionId !== source.rootSessionId ||
        current.identity.employeeVersionId !== employeeRelease))
  )
    return undefined;
  publicationSource?.({
    employeeInstanceId,
    threadId,
    ...(!row.account_attributed && { employeeVersionId: employeeRelease }),
  });
  return {
    generation: '4.0' as const,
    id: row.id,
    organizationId: row.organization_id,
    workspaceId: row.workspace_id,
    ownerId: row.owner_id,
    status: RunStatusSchema.parse(row.state),
    threadId,
    employeeInstanceId,
    employeeRelease,
    startedAt: row.started_at?.toISOString() ?? null,
    completedAt: row.completed_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/** Publish the native audit events through the ordinary Run cursor and
 * envelope, with the original event ID and no internal adapter or login IDs. */
export function mapDEntryNativeRunEvent(row: EventRow, threadId: string) {
  const payload =
    row.payload &&
    typeof row.payload === 'object' &&
    !Array.isArray(row.payload)
      ? (row.payload as Record<string, unknown>)
      : {};
  const evidence = Object.fromEntries(
    ['executionId', 'kind', 'sessionId', 'turn', 'nativeSequence', 'reason']
      .filter(
        (key) =>
          typeof payload[key] === 'string' || typeof payload[key] === 'number',
      )
      .map((key) => [key, payload[key]]),
  );
  return mapEvent({
    ...row,
    payload: {
      ...evidence,
      source: 'dsh',
      executionGeneration: '4.0',
      conversationId: threadId,
    },
  });
}

export type DEntryNativeRunCandidate = Readonly<{
  runId: string;
  executionId: string;
  organizationId: string;
  workspaceId: string;
  ownerId: string;
  accountAttributed?: boolean;
  prompt: z.infer<typeof prompt>;
  attempt: z.infer<typeof attempt>;
}>;

export const DEntryNativeTurnEndSchema = z
  .object({
    sessionId: z.string().min(1),
    turn: z.number().int().positive(),
    sequence: z.number().int().positive(),
    reason: z.enum([
      'completed',
      'aborted',
      'interrupted',
      'blocked',
      'error',
      'max-tokens',
    ]),
    occurredAt: z.iso.datetime(),
  })
  .strict();
export type DEntryNativeTurnEnd = z.infer<typeof DEntryNativeTurnEndSchema>;

export type DEntryNativeRunJournalOwner = Readonly<{
  organizationId: string;
  workspaceId: string;
  personId: string;
  vmId: string;
  vmInstanceId: string;
  leaseEpoch: number;
  employeeInstanceId: string;
  employeeRelease: string;
}>;

function matchesRunScope(
  run: DEntryNativeRunCandidate['prompt'],
  execution: DEntryNativeRunCandidate['attempt'],
  accountAttributed = false,
) {
  if (
    (!accountAttributed && run.adapterId !== execution.profile) ||
    !execution.contributingRequestIds.includes(run.nativeRequestId)
  )
    return false;
  const root = execution.sessionId === run.rootSessionId;
  if (run.source === 'dsh-native-goal') {
    const round = run.accountGoal;
    return (
      accountAttributed &&
      root &&
      execution.parentSessionId === null &&
      execution.kind !== 'session-title' &&
      execution.turn === round.nativeTurn &&
      execution.cursor >= round.cursor &&
      execution.goalReceiptId === round.receiptId &&
      execution.contributingRequestIds.length === 1 &&
      execution.scheduledMessageIds === undefined &&
      !execution.recoveredAccount &&
      !execution.accountDelegated &&
      round.nativeTurnStartSequence < round.cursor &&
      round.messageId === run.nativeRequestId &&
      round.scope.nativeSessionId === run.rootSessionId &&
      round.scope.employeeInstanceId === run.employeeInstanceId &&
      round.scope.loginSessionId === run.loginSessionId &&
      round.scope.host.personId === run.personId &&
      round.scope.host.vmId === run.vmId &&
      round.scope.host.instanceId === execution.vmInstanceId &&
      round.scope.host.leaseEpoch === execution.leaseEpoch
    );
  }
  if (execution.goalReceiptId !== undefined) return false;
  if (run.source !== 'dsh-native-delegation')
    return root && execution.parentSessionId === null;
  return (
    execution.kind !== 'session-title' &&
    execution.turn !== null &&
    (root
      ? execution.parentSessionId === null
      : !!execution.parentSessionId &&
        execution.parentSessionId !== execution.sessionId)
  );
}

function isDeliveryAttempt(
  run: DEntryNativeRunCandidate['prompt'],
  execution: DEntryNativeRunCandidate['attempt'],
  accountAttributed = false,
) {
  return (
    (run.source !== 'dsh-native-schedule' ||
      (accountAttributed &&
        (execution.accountScheduleContributors
          ? run.scheduledMessageIds?.length === 1 &&
            run.scheduledMessageIds[0] === execution.scheduledMessageIds?.[0]
          : JSON.stringify(run.scheduledMessageIds) ===
            JSON.stringify(execution.scheduledMessageIds)))) &&
    execution.kind === 'assistant' &&
    execution.turn !== null &&
    execution.turn > 0 &&
    matchesRunScope(run, execution, accountAttributed)
  );
}

/** Recheck the original stored capture evidence without requiring a live VM. */
export function isDEntryNativeDeliveryAttempt(
  run: unknown,
  execution: unknown,
  accountAttributed = false,
) {
  const source = prompt.safeParse(run);
  const step = attempt.safeParse(execution);
  return (
    source.success &&
    step.success &&
    isDeliveryAttempt(source.data, step.data, accountAttributed)
  );
}

function belongsToRetainedDisk(
  execution: DEntryNativeRunCandidate['attempt'],
  owner: DEntryNativeRunJournalOwner,
) {
  return (
    execution.leaseEpoch < owner.leaseEpoch ||
    (execution.leaseEpoch === owner.leaseEpoch &&
      execution.vmInstanceId === owner.vmInstanceId)
  );
}

type JournalSql = ReturnType<typeof getDatabase> | TransactionSql;

function currentJournalScope(
  sql: JournalSql,
  owner: DEntryNativeRunJournalOwner,
  leaseOwner?: string,
) {
  return sql`
    v.vm_id=${owner.vmId} and v.organization_id=${owner.organizationId}
    and v.person_id=${owner.personId} and v.instance_id=${owner.vmInstanceId}
    and v.lease_epoch=${owner.leaseEpoch} and v.phase='running'
    and v.disk_retained and v.native_created
    and v.lease_owner is not distinct from ${leaseOwner ?? null}::uuid
    and t.workspace_id=${owner.workspaceId} and t.execution_generation='4.0'
    and t.archived_at is null
    and coalesce(t.employee_instance_id,t.employee_assignment_id)=${owner.employeeInstanceId}
  `;
}

/** Persistent A1/A5 proof for the Run and its owned thread. For a delivery,
 * also require the original capture step to name the same native Session. */
export function accountRunRootScope(sql: JournalSql, capture = false) {
  return sql`(
    b.run_id is not null
    and t.execution_generation='4.0' and t.visibility='private'
    and r.execution_spec->>'personId'=t.owner_id::text
    and r.execution_spec->>'employeeInstanceId'=t.employee_instance_id::text
    and r.execution_spec->>'threadId'=t.id::text
    and r.execution_spec->>'forkedFromNativeSessionId' is null
    and exists (
      select 1 from allrice_d_entry_employee_sessions a
      join allrice_d_entry_employee_sessions root on root.vm_id=a.vm_id
        and root.thread_id=a.thread_id and root.parent_native_session_id is null
      where a.native_session_id=b.origin#>>'{employee,session,nativeSessionId}'
        and a.vm_id::text=r.execution_spec->>'vmId'
        and a.thread_id=t.id and a.organization_id=t.organization_id
        and a.workspace_id=t.workspace_id and a.person_id=t.owner_id
        and a.employee_instance_id=t.employee_instance_id
        and b.origin#>>'{employee,subject,employeeInstanceId}'=a.employee_instance_id::text
        and b.origin#>>'{employee,rootNativeSessionId}'=root.native_session_id
        and root.native_session_id=r.execution_spec->>'rootSessionId'
        ${
          capture
            ? sql`
          and a.native_session_id=e.payload->>'sessionId'
          and a.parent_native_session_id is not distinct from (e.payload->>'parentSessionId')
        `
            : sql``
        }
    )
  )`;
}

function journalRootScope(
  sql: JournalSql,
  owner: DEntryNativeRunJournalOwner,
  candidate?: DEntryNativeRunCandidate,
) {
  const runId = candidate ? sql`${candidate.runId}::uuid` : sql`r.id`;
  const root = candidate
    ? sql`${candidate.prompt.rootSessionId}`
    : sql`r.execution_spec->>'rootSessionId'`;
  const fork = candidate
    ? sql`${candidate.prompt.forkedFromNativeSessionId ?? null}::text`
    : sql`r.execution_spec->>'forkedFromNativeSessionId'`;
  const nativeSession = candidate
    ? sql`${candidate.attempt.sessionId}`
    : sql`e.payload->>'sessionId'`;
  const parentSession = candidate
    ? sql`${candidate.attempt.parentSessionId}::text`
    : sql`e.payload->>'parentSessionId'`;
  return sql`(
    (
      ${candidate ? candidate.accountAttributed !== true : sql`b.run_id is null`}
      and ${candidate ? sql`${candidate.prompt.employeeRelease}=${owner.employeeRelease}` : sql`r.execution_spec->>'employeeRelease'=${owner.employeeRelease}`}
      and t.d_entry_native_root->>'nativeSessionId'=(${root})
      and (t.d_entry_native_root->>'forkedFromNativeSessionId') is not distinct from (${fork})
      and t.d_entry_native_root#>>'{host,binding,vmId}'=${owner.vmId}
      and t.d_entry_native_root#>>'{host,binding,organizationId}'=${owner.organizationId}
      and t.d_entry_native_root#>>'{host,binding,personId}'=${owner.personId}
      and t.d_entry_native_root#>>'{identity,organizationId}'=${owner.organizationId}
      and t.d_entry_native_root#>>'{identity,workspaceId}'=${owner.workspaceId}
      and t.d_entry_native_root#>>'{identity,personId}'=${owner.personId}
      and t.d_entry_native_root#>>'{identity,employeeInstanceId}'=${owner.employeeInstanceId}
      and t.d_entry_native_root#>>'{identity,threadId}'=t.id::text
    ) or (
      (${fork}) is null and exists (
        select 1 from allrice_d_entry_business_run_origins b
        join allrice_d_entry_employee_sessions a on a.vm_id=v.vm_id
          and a.native_session_id=b.origin#>>'{employee,session,nativeSessionId}'
        join allrice_d_entry_employee_sessions root on root.vm_id=a.vm_id
          and root.thread_id=a.thread_id and root.parent_native_session_id is null
        where b.run_id=(${runId}) and a.thread_id=t.id
          and a.organization_id=${owner.organizationId} and a.workspace_id=${owner.workspaceId}
          and a.person_id=${owner.personId} and a.employee_instance_id=${owner.employeeInstanceId}
          and b.origin#>>'{employee,subject,employeeInstanceId}'=a.employee_instance_id::text
          and b.origin#>>'{employee,rootNativeSessionId}'=root.native_session_id
          and root.native_session_id=(${root})
          and a.native_session_id=(${nativeSession})
          and a.parent_native_session_id is not distinct from (${parentSession})
      )
    )
  )`;
}

// The fixed on-disk employee namespace must still match a current assignment.
// This projection intentionally has no account session or browser token.
function retainedJournalProfile(sql: JournalSql, lock = false) {
  return sql`
    select i.id,i.organization_id,i.workspace_id,i.owner_id,a.employee_version_id
    from allrice_employee_instances i
    join allrice_employee_assignments a on a.id=i.assignment_id and a.active
      and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id
      and a.user_id=i.owner_id
    join allrice_employees e on e.id=a.employee_id and e.status='active'
      and e.organization_id=a.organization_id and e.workspace_id=a.workspace_id
    join allrice_workspaces w on w.id=i.workspace_id and w.archived_at is null
      and w.organization_id=i.organization_id
    join allrice_organizations o on o.id=i.organization_id and o.archived_at is null
    join allrice_users u on u.id=i.owner_id and u.status='active'
    where i.archived_at is null
      and exists (
        select 1 from allrice_memberships m
        where m.organization_id=i.organization_id and m.user_id=i.owner_id
          and m.active and m.role in ('admin','member')
          and (m.workspace_id is null or m.workspace_id=i.workspace_id)
        ${lock ? sql`for share of m` : sql``}
      )
      and not exists (
        select 1 from allrice_platform_employee_tenant_assignments d
        where d.organization_id=i.organization_id and d.workspace_id=i.workspace_id
          and d.tenant_employee_id=e.id and not d.active
      )
      ${lock ? sql`for share of i,a,e,w,o,u` : sql``}
  `;
}

/** Retry selectors from existing Run and VM rows. The actual guest read still
 * requires the exclusive current lease and an attached running disk. */
export async function nextRetainedDEntryNativeRunJournalOwner(
  after?: DEntryNativeRunJournalOwner,
): Promise<DEntryNativeRunJournalOwner | undefined> {
  const sql = getDatabase();
  const [row] = await sql<
    {
      organization_id: string;
      workspace_id: string;
      person_id: string;
      vm_id: string;
      instance_id: string;
      lease_epoch: number | string;
      employee_instance_id: string;
      employee_version_id: string;
    }[]
  >`
    select distinct v.organization_id, t.workspace_id, v.person_id,
      v.vm_id, v.instance_id, v.lease_epoch, i.id as employee_instance_id,
      i.employee_version_id
    from person_virtual_machines v
    join allrice_chat_sessions t on t.organization_id=v.organization_id
      and t.owner_id=v.person_id and t.execution_generation='4.0'
      and t.d_entry_native_root#>>'{host,binding,vmId}'=v.vm_id::text
    join (${retainedJournalProfile(sql)}) i on i.id=coalesce(t.employee_instance_id,t.employee_assignment_id)
      and i.organization_id=t.organization_id and i.workspace_id=t.workspace_id and i.owner_id=t.owner_id
    join allrice_runs r on r.organization_id=t.organization_id and r.workspace_id=t.workspace_id
      and r.owner_id=t.owner_id and r.state='running' and r.visibility='private'
      and r.execution_spec->>'generation'='4.0'
      and r.execution_spec->>'source' in ('dsh-native-prompt','dsh-native-delegation','dsh-native-schedule','dsh-native-goal')
      and r.execution_spec->>'employeeInstanceId'=i.id::text
      and r.execution_spec->>'employeeRelease'=i.employee_version_id::text
      and r.execution_spec->>'vmId'=v.vm_id::text
      and r.execution_spec->>'threadId'=t.id::text
      and r.execution_spec->>'rootSessionId'=t.d_entry_native_root->>'nativeSessionId'
    where v.phase='running' and v.disk_retained and v.lease_owner is null and v.holds='[]'
      and not exists (
        select 1 from person_vm_admission_permits p
        where p.person_id=v.person_id and p.disposition<>'deferred'
      )
      ${after ? sql`and (v.vm_id,t.workspace_id,i.id) > (${after.vmId}::uuid,${after.workspaceId}::uuid,${after.employeeInstanceId}::uuid)` : sql``}
    order by v.vm_id,t.workspace_id,i.id
    limit 1
  `;
  if (!row) return undefined;
  return {
    organizationId: row.organization_id,
    workspaceId: row.workspace_id,
    personId: row.person_id,
    vmId: row.vm_id,
    vmInstanceId: row.instance_id,
    leaseEpoch: Number(row.lease_epoch),
    employeeInstanceId: row.employee_instance_id,
    employeeRelease: row.employee_version_id,
  };
}

type ScanCursor = { runId: string; sequence: number };

export type DEntryRetiredGoalJournalReader = Readonly<{
  host: DEntryAccountHostKey;
  jobId: string;
}>;

/** The original Job is gone, but the current account Guest retains its sealed
 * journal on the same work disk. The original round and attempt stay on A4. */
function retiredGoalRunRows(sql: JournalSql) {
  return sql`
    from allrice_runs r
    join allrice_run_events e on e.run_id=r.id and e.event_type='step.started'
      and e.organization_id=r.organization_id and e.workspace_id=r.workspace_id
    join allrice_d_entry_business_run_origins b on b.run_id=r.id
      and b.origin#>>'{source,kind}'='goal'
      and b.origin#>'{source,round}'=r.execution_spec->'accountGoal'
    join allrice_d_entry_task_queue q on q.id::text=r.execution_spec#>>'{accountGoal,scope,executionId}'
      and q.source='goal' and q.organization_id=r.organization_id and q.workspace_id=r.workspace_id
      and q.person_id=r.owner_id and q.thread_id::text=r.execution_spec->>'threadId'
      and q.vm_id::text=r.execution_spec->>'vmId'
      and q.employee_instance_id::text=r.execution_spec->>'employeeInstanceId'
      and q.native_session_id=e.payload->>'sessionId'
      and q.native_attempt_id::text=r.execution_spec#>>'{accountGoal,scope,attemptId}'
      and q.native_operation='dispatch'
      and q.native_generation::text=r.execution_spec#>>'{accountGoal,scope,host,generation}'
      and q.native_epoch::text=e.payload->>'leaseEpoch'
      and q.native_instance_id::text=e.payload->>'vmInstanceId'
      and q.login_session_id::text=r.execution_spec#>>'{accountGoal,scope,loginSessionId}'
      and q.claim_generation=q.native_generation and q.claim_id=q.native_attempt_id
      and q.claim_instance_id=q.native_instance_id and q.claim_epoch=q.native_epoch
      and q.state in ('running','uncertain')
      and q.input#>>'{retired,kind}' in ('job-joined','vm-stopped')
      and q.input#>>'{retired,jobId}'=e.payload->>'nativeInstanceId'
      and q.input#>>'{retired,generation}'=q.native_generation::text
      and q.input#>>'{retired,instanceId}'=q.native_instance_id::text
      and q.input#>>'{retired,leaseEpoch}'=q.native_epoch::text
      and q.input#>>'{retired,vmId}'=q.vm_id::text
      and nullif(q.input#>>'{retired,receiptId}','') is not null
      and q.input#>'{goal,rounds}' @> jsonb_build_array(r.execution_spec->'accountGoal')
      and q.input#>'{goal,modelAttempts}' @> jsonb_build_array(jsonb_build_object(
        'round',r.execution_spec#>'{accountGoal,round}',
        'nativeAttemptId',e.payload->>'attemptId',
        'nativeAttemptCursor',e.payload->'cursor',
        'nativeInstanceId',e.payload->>'nativeInstanceId'))
    join allrice_d_entry_account_execution_fences f
      on f.execution_id=q.id and f.organization_id=q.organization_id and f.person_id=q.person_id
      and f.vm_id=q.vm_id and f.native_session_id=q.native_session_id
      and f.generation=q.native_generation and f.superseded_by is null
      and f.stage in ('accepted','streaming','effect-unknown')
      and f.message_id=q.native_message_id and f.cursor=q.native_cursor
    join person_virtual_machines v on v.person_id=q.person_id and v.organization_id=q.organization_id and v.vm_id=q.vm_id
    join allrice_chat_sessions t on t.id=q.thread_id
      and t.organization_id=q.organization_id and t.workspace_id=q.workspace_id and t.owner_id=q.person_id
    join allrice_d_entry_account_hosts h on h.person_id=q.person_id and h.organization_id=q.organization_id
      and h.vm_id=v.vm_id and h.lease_epoch=v.lease_epoch and h.instance_id=v.instance_id
      and h.generation<>q.native_generation and h.job_id<>e.payload->>'nativeInstanceId' and h.phase='running'
    where r.state='running' and r.visibility='private' and r.execution_spec->>'generation'='4.0'
      and r.execution_spec->>'source'='dsh-native-goal' and e.payload->>'source'='dsh-native-attempt'
      and v.phase='running' and v.disk_retained and v.native_created and v.lease_owner is null
      and ${accountRunRootScope(sql, true)}
  `;
}

/** Locate exact retired work independently of which employees the new Guest
 * has already opened. These candidates confer no execution authority. */
export async function listDEntryRetiredGoalRunCandidates(after?: ScanCursor) {
  const sql = getDatabase();
  const limit = 16;
  const rows = await sql<
    {
      run_id: string;
      execution_id: string;
      sequence: number;
      organization_id: string;
      workspace_id: string;
      person_id: string;
      vm_id: string;
      instance_id: string;
      lease_epoch: string | number;
      prompt: unknown;
      attempt: unknown;
    }[]
  >`
    select r.id as run_id,e.id as execution_id,e.sequence,q.organization_id,q.workspace_id,q.person_id,
      v.vm_id,v.instance_id,v.lease_epoch,r.execution_spec as prompt,e.payload as attempt
    ${retiredGoalRunRows(sql)}
    ${after ? sql`and (r.id,e.sequence) > (${after.runId}::uuid,${after.sequence}::integer)` : sql``}
    order by r.id,e.sequence limit ${limit}`;
  const candidates = rows.flatMap((row) => {
    const run = prompt.safeParse(row.prompt);
    const step = attempt.safeParse(row.attempt);
    if (
      !run.success ||
      run.data.source !== 'dsh-native-goal' ||
      !step.success ||
      run.data.accountGoal.runId !== row.run_id ||
      run.data.accountGoal.scope.host.organizationId !== row.organization_id ||
      !matchesRunScope(run.data, step.data, true)
    )
      return [];
    return [
      {
        candidate: {
          runId: row.run_id,
          executionId: row.execution_id,
          organizationId: row.organization_id,
          workspaceId: row.workspace_id,
          ownerId: row.person_id,
          accountAttributed: true,
          prompt: run.data,
          attempt: step.data,
        } satisfies DEntryNativeRunCandidate,
        owner: {
          organizationId: row.organization_id,
          workspaceId: row.workspace_id,
          personId: row.person_id,
          vmId: row.vm_id,
          vmInstanceId: row.instance_id,
          leaseEpoch: Number(row.lease_epoch),
          employeeInstanceId: run.data.employeeInstanceId,
          employeeRelease: run.data.employeeRelease,
        } satisfies DEntryNativeRunJournalOwner,
      },
    ];
  });
  const last = rows.at(-1);
  return {
    candidates,
    next:
      last && rows.length === limit
        ? { runId: last.run_id, sequence: last.sequence }
        : undefined,
  };
}

async function checkRetiredGoalJournal(
  sql: JournalSql,
  candidate: DEntryNativeRunCandidate,
  owner: DEntryNativeRunJournalOwner,
  reader: DEntryRetiredGoalJournalReader,
  signal: AbortSignal,
  lock = false,
) {
  signal.throwIfAborted();
  if (
    candidate.prompt.source !== 'dsh-native-goal' ||
    candidate.prompt.accountGoal.runId !== candidate.runId ||
    candidate.prompt.accountGoal.scope.host.organizationId !==
      owner.organizationId ||
    candidate.workspaceId !== owner.workspaceId ||
    candidate.ownerId !== owner.personId ||
    reader.host.organizationId !== owner.organizationId ||
    reader.host.personId !== owner.personId ||
    reader.host.vmId !== owner.vmId ||
    reader.host.instanceId !== owner.vmInstanceId ||
    reader.host.leaseEpoch !== owner.leaseEpoch ||
    !belongsToRetainedDisk(candidate.attempt, owner) ||
    !matchesRunScope(
      candidate.prompt,
      candidate.attempt,
      candidate.accountAttributed,
    )
  )
    return false;
  if (lock) {
    try {
      await assertDEntryAccountHostWriter(sql as TransactionSql, reader.host);
    } catch (error) {
      if (error instanceof DEntryAccountHostFenceError) return false;
      throw error;
    }
  }
  const [row] = await sql`select q.id
    ${retiredGoalRunRows(sql)}
    and r.id=${candidate.runId} and e.id=${candidate.executionId}
    and q.person_id=${owner.personId} and q.organization_id=${owner.organizationId} and q.workspace_id=${owner.workspaceId}
    and q.employee_instance_id=${owner.employeeInstanceId}
    and r.execution_spec=${sql.json(candidate.prompt)} and e.payload=${sql.json(candidate.attempt)}
    and h.generation=${reader.host.generation} and h.job_id=${reader.jobId}
    and not ${unsettledDEntryModelAttempts(sql as TransactionSql, { ...owner, runId: candidate.runId, retiredGoal: true })}
    ${lock ? sql`for share of q,f,b` : sql``}`;
  signal.throwIfAborted();
  return !!row;
}

export function isDEntryRetiredGoalJournalCurrent(
  candidate: DEntryNativeRunCandidate,
  owner: DEntryNativeRunJournalOwner,
  reader: DEntryRetiredGoalJournalReader,
  signal: AbortSignal,
) {
  return checkRetiredGoalJournal(
    getDatabase(),
    candidate,
    owner,
    reader,
    signal,
  );
}

/** Host-only enumeration for the authenticated owner of the retained disk.
 * Step instance, adapter and native job are the original execution's facts. */
export async function listDEntryNativeRunCandidates(
  owner: DEntryNativeRunJournalOwner,
  after?: ScanCursor,
  limit = 64,
  delivery?: Pick<
    DEntryNativeDeliveryClaim,
    'sessionId' | 'turn' | 'attemptId' | 'cursor'
  >,
  sql = getDatabase(),
) {
  const rows = await sql<
    {
      run_id: string;
      execution_id: string;
      sequence: number;
      organization_id: string;
      workspace_id: string;
      owner_id: string;
      account_attributed: boolean;
      prompt: unknown;
      attempt: unknown;
    }[]
  >`
    select r.id as run_id, r.organization_id, r.workspace_id, r.owner_id,
      b.run_id is not null as account_attributed,
      e.id as execution_id, e.sequence, r.execution_spec as prompt, e.payload as attempt
    from allrice_runs r
    join allrice_run_events e on e.run_id=r.id and e.event_type='step.started'
    left join allrice_d_entry_business_run_origins b on b.run_id=r.id
    join person_virtual_machines v on v.person_id=r.owner_id
      and v.organization_id=r.organization_id
    join allrice_chat_sessions t on t.organization_id=r.organization_id
      and t.workspace_id=r.workspace_id and t.owner_id=r.owner_id
      and t.id::text=r.execution_spec->>'threadId'
    where ${currentJournalScope(sql, owner)}
      and ${journalRootScope(sql, owner)}
      and r.organization_id=${owner.organizationId}
      and r.workspace_id=${owner.workspaceId} and r.owner_id=${owner.personId}
      and r.state='running' and r.visibility='private'
      and r.execution_spec @> ${sql.json({
        generation: '4.0',
        personId: owner.personId,
        vmId: owner.vmId,
        employeeInstanceId: owner.employeeInstanceId,
      })}
      and r.execution_spec->>'source' in ('dsh-native-prompt','dsh-native-delegation','dsh-native-schedule','dsh-native-goal')
      and e.payload->>'source'='dsh-native-attempt'
      ${
        delivery
          ? sql`and (r.execution_spec->>'source' not in ('dsh-native-schedule','dsh-native-goal') or b.run_id is not null)
            and e.payload @> ${sql.json({
              kind: 'assistant',
              sessionId: delivery.sessionId,
              turn: delivery.turn,
              attemptId: delivery.attemptId,
              cursor: delivery.cursor,
              vmInstanceId: owner.vmInstanceId,
              leaseEpoch: owner.leaseEpoch,
            })}`
          : sql``
      }
      ${after ? sql`and (r.id,e.sequence) > (${after.runId}::uuid,${after.sequence}::integer)` : sql``}
    order by r.id, e.sequence
    limit ${limit}
  `;
  const candidates = rows.flatMap((row): DEntryNativeRunCandidate[] => {
    const source = prompt.safeParse(row.prompt);
    const step = attempt.safeParse(row.attempt);
    if (
      !source.success ||
      !step.success ||
      source.data.personId !== row.owner_id ||
      (source.data.source === 'dsh-native-goal' &&
        (source.data.accountGoal.runId !== row.run_id ||
          source.data.accountGoal.scope.host.organizationId !==
            row.organization_id)) ||
      !(delivery
        ? isDeliveryAttempt(source.data, step.data, row.account_attributed)
        : matchesRunScope(source.data, step.data, row.account_attributed)) ||
      !belongsToRetainedDisk(step.data, owner)
    )
      return [];
    return [
      {
        runId: row.run_id,
        executionId: row.execution_id,
        organizationId: row.organization_id,
        workspaceId: row.workspace_id,
        ownerId: row.owner_id,
        accountAttributed: row.account_attributed,
        prompt: source.data,
        attempt: step.data,
      },
    ];
  });
  const last = rows.at(-1);
  const next =
    last && rows.length === limit
      ? { runId: last.run_id, sequence: last.sequence }
      : undefined;
  return { candidates, next };
}

/** A persisted root and the same current local owner fence the read. This
 * ledger work uses the original scope, even after its login has expired. */
async function checkCurrentRunJournal(
  sql: JournalSql,
  candidate: DEntryNativeRunCandidate,
  owner: DEntryNativeRunJournalOwner,
  signal: AbortSignal,
  leaseOwner?: string,
  lock = false,
  terminal = false,
) {
  signal.throwIfAborted();
  const { prompt } = candidate;
  if (
    candidate.organizationId !== owner.organizationId ||
    candidate.workspaceId !== owner.workspaceId ||
    candidate.ownerId !== owner.personId ||
    prompt.personId !== owner.personId ||
    prompt.vmId !== owner.vmId ||
    prompt.employeeInstanceId !== owner.employeeInstanceId ||
    (!candidate.accountAttributed &&
      prompt.employeeRelease !== owner.employeeRelease) ||
    !belongsToRetainedDisk(candidate.attempt, owner)
  )
    return false;
  // A current local owner may settle a previously admitted native wake
  // after membership revocation. Retained disk reads keep their gate.
  const localWakeTerminal =
    terminal &&
    !leaseOwner &&
    (prompt.source === 'dsh-native-schedule' ||
      prompt.source === 'dsh-native-goal' ||
      candidate.attempt.scheduledMessageIds) &&
    candidate.attempt.vmInstanceId === owner.vmInstanceId &&
    candidate.attempt.leaseEpoch === owner.leaseEpoch;
  if ((lock || leaseOwner) && !localWakeTerminal) {
    const [profile] = await sql`
      select i.id from (${retainedJournalProfile(sql, lock)}) i
      where i.id=${owner.employeeInstanceId}
        and i.organization_id=${owner.organizationId} and i.workspace_id=${owner.workspaceId}
        and i.owner_id=${owner.personId} and i.employee_version_id=${owner.employeeRelease}
    `;
    if (!profile) return false;
  }
  const [row] = await sql`
    select 1 from person_virtual_machines v
    join allrice_chat_sessions t on t.id=${prompt.threadId}
      and t.organization_id=v.organization_id and t.owner_id=v.person_id
    where ${currentJournalScope(sql, owner, leaseOwner)}
      and ${journalRootScope(sql, owner, candidate)}
      ${lock ? sql`for share of v,t` : sql``}
  `;
  signal.throwIfAborted();
  return !!row;
}

export function isDEntryNativeRunJournalCurrent(
  candidate: DEntryNativeRunCandidate,
  owner: DEntryNativeRunJournalOwner,
  signal: AbortSignal,
  leaseOwner?: string,
  sql = getDatabase(),
) {
  return checkCurrentRunJournal(sql, candidate, owner, signal, leaseOwner);
}

/** Live present uses the original login or an authorized schedule occurrence.
 * Both require the current roster, release policy and exact running VM. */
export async function assertDEntryNativeDeliveryRun(
  tx: TransactionSql,
  candidate: DEntryNativeRunCandidate,
  owner: DEntryNativeRunJournalOwner,
  signal: AbortSignal,
) {
  const {
    runId,
    executionId,
    organizationId,
    workspaceId,
    ownerId,
    prompt,
    attempt,
  } = candidate;
  if (
    !isDeliveryAttempt(prompt, attempt, candidate.accountAttributed) ||
    attempt.leaseEpoch !== owner.leaseEpoch ||
    attempt.vmInstanceId !== owner.vmInstanceId
  )
    throw new DataAccessError('not_found');

  signal.throwIfAborted();
  const system =
    prompt.source === 'dsh-native-schedule' ||
    attempt.recoveredAccount ||
    attempt.accountDelegated;
  const authorized = system
    ? candidate.accountAttributed &&
      !!(
        await tx`select 1 from allrice_d_entry_business_run_origins b
      where b.run_id=${runId}
        and (${!attempt.accountDelegated} or b.origin#>>'{source,kind}'='child')
        and (${prompt.source !== 'dsh-native-schedule'} or (
          b.origin#>>'{source,kind}'='schedule'
          and b.origin#>>'{source,messageId}'=${prompt.nativeRequestId}
        ))
      for share`
      )[0]
    : !!(
        await readContentPrincipal(
          {
            actor: { type: 'user', id: ownerId },
            organizationId,
            workspaceId,
            sessionId: prompt.loginSessionId,
          },
          tx,
          true,
        )
      )?.writable;
  if (
    !authorized ||
    !(
      await readDEntryOrganizationRelease(
        {
          organizationId,
          personId: ownerId,
        },
        tx,
        true,
      )
    ).released ||
    !(await checkCurrentRunJournal(
      tx,
      candidate,
      owner,
      signal,
      undefined,
      true,
    ))
  )
    throw new DataAccessError('not_found');
  const [row] = await tx`
    select r.id from allrice_runs r
    join allrice_run_events e on e.run_id=r.id and e.id=${executionId}
    where r.id=${runId} and r.organization_id=${organizationId} and r.workspace_id=${workspaceId}
      and r.owner_id=${ownerId} and r.state='running' and r.visibility='private'
      and r.execution_spec=${tx.json(prompt)} and e.event_type='step.started'
      and e.payload=${tx.json(attempt)}
      ${
        prompt.source === 'dsh-native-goal'
          ? tx`and exists (
        select 1 from allrice_d_entry_business_run_origins b
        where b.run_id=r.id and b.origin#>>'{source,kind}'='goal'
          and b.origin#>'{source,round}'=${tx.json(prompt.accountGoal)}
        for share
      )`
          : tx``
      }
    for share of r,e`;
  if (!row) throw new DataAccessError('not_found');
  signal.throwIfAborted();
}

const outcomes = {
  completed: { state: 'succeeded', event: 'run.succeeded' },
  aborted: { state: 'canceled', event: 'run.canceled' },
  interrupted: { state: 'canceled', event: 'run.canceled' },
  blocked: { state: 'failed', event: 'run.failed' },
  error: { state: 'failed', event: 'run.failed' },
  'max-tokens': { state: 'failed', event: 'run.failed' },
} as const;

/** Trusted Worker only, after a read of the physical native journal.
 * Lock the original running row and its exact execution provenance. Concurrent
 * replay and an uncertain COMMIT can only account one terminal transition. */
export async function publishDEntryNativeRunTerminal(
  candidate: DEntryNativeRunCandidate,
  terminal: DEntryNativeTurnEnd,
  signal: AbortSignal,
  authority: {
    owner: DEntryNativeRunJournalOwner;
    leaseOwner?: string;
    retiredGoalReader?: DEntryRetiredGoalJournalReader;
  },
  sql = getDatabase(),
) {
  const end = DEntryNativeTurnEndSchema.parse(terminal);
  const { runId, executionId, organizationId, workspaceId, ownerId } =
    candidate;
  if (
    candidate.prompt.personId !== ownerId ||
    (candidate.prompt.source === 'dsh-native-goal' &&
      candidate.prompt.accountGoal.runId !== runId) ||
    (authority.retiredGoalReader
      ? authority.leaseOwner !== undefined || end.reason === 'interrupted'
      : candidate.prompt.source === 'dsh-native-goal' &&
        (candidate.attempt.vmInstanceId !== authority.owner.vmInstanceId ||
          candidate.attempt.leaseEpoch !== authority.owner.leaseEpoch)) ||
    !matchesRunScope(
      candidate.prompt,
      candidate.attempt,
      candidate.accountAttributed,
    ) ||
    candidate.attempt.sessionId !== end.sessionId ||
    (candidate.attempt.turn !== null && candidate.attempt.turn !== end.turn) ||
    (candidate.attempt.kind !== 'session-title' &&
      (candidate.attempt.turn === null ||
        end.sequence <= candidate.attempt.cursor))
  )
    return false;
  signal.throwIfAborted();
  const { state, event } = outcomes[end.reason];
  return sql.begin(async (tx) => {
    const current = authority.retiredGoalReader
      ? await checkRetiredGoalJournal(
          tx,
          candidate,
          authority.owner,
          authority.retiredGoalReader,
          signal,
          true,
        )
      : await checkCurrentRunJournal(
          tx,
          candidate,
          authority.owner,
          signal,
          authority.leaseOwner,
          true,
          true,
        );
    if (!current) return false;
    // Wait for any operation's admission/read lock first. A subsequent SQL
    // statement must see a newly committed operation before closing the Run.
    const [currentRun] = await tx`
      select r.id from allrice_runs r
      where r.id=${runId} and r.organization_id=${organizationId}
        and r.workspace_id=${workspaceId} and r.owner_id=${ownerId}
        and r.visibility='private' and r.state='running'
        and r.execution_spec=${tx.json(candidate.prompt)}
      for no key update`;
    if (!currentRun) return false;
    const continuing =
      state === 'succeeded' ? await continuingProjectServiceIds(tx, runId) : [];
    const pinnedBrowserIds =
      state === 'succeeded' && !authority.retiredGoalReader
        ? await pinDEntryBrowserSettlement(tx, {
            organizationId,
            workspaceId,
            runId,
          })
        : [];
    const [row] = await tx`
      update allrice_runs r set state=${state},
        completed_at=${end.occurredAt},updated_at=clock_timestamp()
      where r.id=${runId}
        and not ${unsettledDEntryToolOperations(
          tx,
          { organizationId, workspaceId, runId },
          {
            continuingServiceIds: continuing,
            pinnedBrowserIds,
            continuingBrowsers:
              state === 'succeeded' && !authority.retiredGoalReader
                ? 'current-run'
                : undefined,
          },
        )}
        and (not exists (
          select 1 from allrice_d_entry_business_run_origins b where b.run_id=r.id
        ) or not ${unsettledDEntryModelAttempts(tx, {
          organizationId,
          personId: ownerId,
          runId,
          retiredGoal: authority.retiredGoalReader !== undefined,
        })})
        and exists (
          select 1 from allrice_run_events e
          where e.id=${executionId} and e.run_id=r.id and e.event_type='step.started'
            and e.payload=${tx.json(candidate.attempt)}
        )
      returning r.id
    `;
    if (!row) return false;
    await tx`
      insert into allrice_run_events
        (organization_id,workspace_id,run_id,sequence,event_type,occurred_at,payload)
      select ${organizationId},${workspaceId},${runId},coalesce(max(sequence)+1,0),
        ${event},${end.occurredAt},${tx.json({
          source: 'dsh-native-turn-end',
          executionId,
          sessionId: end.sessionId,
          turn: end.turn,
          nativeSequence: end.sequence,
          reason: end.reason,
        })}
      from allrice_run_events where run_id=${runId}
    `;
    signal.throwIfAborted();
    return true;
  });
}
