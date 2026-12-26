import { createLinkedAbortSignal } from '@allrice/person-vm';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Fragment, ISql, TransactionSql } from 'postgres';
import {
  DEntryGoalModelReceiptSchema,
  StorageObjectSchema,
  UuidSchema,
  sameDEntryAccountVm,
  type DEntryAccountHostKey,
  type DEntryEmployeeSessionAddress,
  type DEntryEmployeeSessionBinding,
  type DEntryGoalModelReceipt,
  type DEntryGoalRoundReceipt,
  type DEntryIdentity,
  type DEntryDelegationOrigin,
  type ContentPrincipal,
  type EmployeeFileMentionPin,
  type StorageObject,
  type RequestContext,
} from '@allrice/contracts';
import { McpServiceAppKeySchema } from '@allrice/contracts/mcp-services';
import type { PersonVmBinding } from '@allrice/person-vm';
import { assertWorkbenchSession, readArtifact } from './artifact-review.ts';
import {
  readCurrentPersonVmWakeEmployee,
  readPersonVmWakeRoster,
} from './capabilities/person-vm-scheduled-wake.ts';
import {
  readContentPrincipal,
  type ContentIdentity,
} from './content-maintenance.ts';
import { getDatabase } from './core/client.ts';
import { withRetryableTransaction } from './core/transaction-retries.ts';
import {
  readDEntryEmployeeSessionOrigin,
  readDEntryEmployeeSessionRoot,
} from './d-entry-employee-session.ts';
import { DataAccessError } from './data.ts';
import {
  assertDEntryAccountHostWriter,
  assertDEntryAccountPhysicalWriter,
  DEntryAccountHostFenceError,
  DEntryAccountHostLeaseBusy,
} from './d-entry-account-host.ts';
import { joinCallerSave } from './business-runtime/caller-transaction.ts';
import type { DEntryHistoryRootPin } from './d-entry-native-root.ts';
import { readDEntryReleasePolicy } from './d-entry-release-policy.ts';
import { mcpDispatchCutoff } from './mcp-services/dispatch-cutoff.ts';
import { continuingProjectServiceIds } from './project-services.ts';
import {
  dEntryBrowserContinuations,
  pinDEntryBrowserSettlement,
} from './d-entry-browser-continuation.ts';
import { dEntryGoalRoundFromModelReceipt } from './d-entry-goal-evidence.ts';
import { readLockedDEntryGoalModelAdmission } from './d-entry-task-queue/goal-admission.ts';
import { getEmployeeInstance } from './employees/employee-instances.ts';
import { lockEmployeeMemoryOrder } from './employee-memory-management.ts';
import {
  readReferenceSelection,
  ReferenceRuntimeError,
} from './reference-runtime.ts';
import { readReferenceHistorySources } from './d-entry-material-history.ts';
import type { EmployeeFileMentionTarget } from './employee-file-mention.ts';
import { businessDeliverablePredicate } from './workbench-file-personal.ts';
import {
  readWorkbenchFilePolicies,
  type StorageObjectRow,
} from './workbench-file-access.ts';
import {
  qualifiedResidentRows,
  residentCandidates,
} from './workspace/employee-memory-read.ts';
import { residentNativeSourceQualifier } from './memory-runtime-workflow.ts';
import { runtimePolicyDigest } from './runtime-policy-digest.ts';
import { retryMemorySource } from './memory-pins.ts';

function deny(): never {
  throw new DataAccessError('authorization_denied');
}

/** Phase C can add another issuer. The phase A gate only issues employees. */
export type DEntryExecutionSubject =
  | Readonly<{ kind: 'employee'; employeeInstanceId: string }>
  | Readonly<{ kind: 'builtin-role'; roleId: string }>;

export type DEntryBusinessSource =
  | Readonly<{ kind: 'human'; context: RequestContext }>
  | Readonly<{ kind: 'resume'; runId: string }>
  | Readonly<{
      kind: 'delegation';
      loginSessionId: string;
      executionId: string;
      issuer: DEntryDelegationOrigin;
    }>
  | Readonly<{
      kind: 'child';
      parentSessionId: string;
      parentRunId: string;
      inheritedRequestIds: readonly string[];
    }>
  | Readonly<{ kind: 'schedule'; scheduleId: string; messageId: string }>
  | Readonly<{ kind: 'goal'; receipt: DEntryGoalModelReceipt }>;

export type DEntryBusinessRequest = Readonly<{
  address: DEntryEmployeeSessionAddress;
  host: PersonVmBinding;
  source: DEntryBusinessSource;
}>;

export type DEntryScheduledAdmission = Readonly<{
  kind: 'schedule-admission';
  occurrenceId: string;
}>;

export type DEntryBusinessAccessRequest = Omit<
  DEntryBusinessRequest,
  'source'
> &
  Readonly<{
    source: DEntryBusinessSource | DEntryScheduledAdmission;
    waitForEmployeeLocks?: true;
  }>;

export type DEntryEmployeeBusinessOrigin = Readonly<{
  subject: Extract<DEntryExecutionSubject, { kind: 'employee' }>;
  session: DEntryEmployeeSessionBinding;
  rootNativeSessionId: string;
}>;

export type DEntryBusinessScope = Readonly<{
  origin: DEntryEmployeeBusinessOrigin;
  principal: ContentIdentity;
  memoryPrincipal: ContentPrincipal & { workspaceId: string };
  currentEmployeeRelease: string;
  memoryScope: {
    organizationId: string;
    workspaceId: string;
    ownerId: string;
    instanceId: string;
    employeeId: string;
  };
}>;

function sameOrigin(
  a: DEntryEmployeeBusinessOrigin,
  b: DEntryEmployeeBusinessOrigin,
) {
  return (
    a.subject.kind === b.subject.kind &&
    a.subject.employeeInstanceId === b.subject.employeeInstanceId &&
    a.session.vmId === b.session.vmId &&
    a.session.organizationId === b.session.organizationId &&
    a.session.personId === b.session.personId &&
    a.session.workspaceId === b.session.workspaceId &&
    a.session.threadId === b.session.threadId &&
    a.session.nativeWorkspaceId === b.session.nativeWorkspaceId &&
    a.session.nativeSessionId === b.session.nativeSessionId &&
    a.session.parentNativeSessionId === b.session.parentNativeSessionId &&
    a.session.cwd === b.session.cwd &&
    a.session.preset.agentPreset === b.session.preset.agentPreset &&
    a.session.preset.employeeRevision === b.session.preset.employeeRevision &&
    a.session.preset.employeeVersionId === b.session.preset.employeeVersionId &&
    a.rootNativeSessionId === b.rootNativeSessionId
  );
}

type RunOrigin = {
  employee: DEntryEmployeeBusinessOrigin;
  source:
    | { kind: 'human'; loginSessionId: string }
    | Extract<DEntryBusinessSource, { kind: 'delegation' }>
    | {
        kind: 'child';
        parentRunId: string;
        parentSessionId: string;
        inheritedRequestIds: readonly string[];
      }
    | { kind: 'schedule'; scheduleId: string; messageId: string }
    | { kind: 'goal'; round: DEntryGoalRoundReceipt };
};

async function hasDeliverableSessionTitleAttempt(
  tx: TransactionSql,
  session: DEntryEmployeeSessionBinding,
  runId: string,
  liveAttempt:
    | (DEntryLiveModelAttempt &
        Pick<PersonVmBinding, 'instanceId' | 'leaseEpoch'>)
    | undefined,
) {
  if (!liveAttempt) return false;
  const [latest] = await tx<
    {
      closed_at: Date | null;
      receipt: {
        outcome?: unknown;
        httpStatus?: unknown;
        terminal?: unknown;
        terminalReason?: unknown;
      } | null;
    }[]
  >`
    select a.closed_at, a.receipt
    from allrice_model_gateway_calls c
    join allrice_model_gateway_attempts a on a.call_id=c.id
    where c.organization_id=${session.organizationId}
      and c.person_id=${session.personId}
      and c.binding->'execution'->>'runId'=${runId}
      and c.binding->'execution'->>'executionId'=${liveAttempt.executionId}
      and c.binding->'native'->>'callId'=${liveAttempt.callId}
      and c.binding->'native'->>'instanceId'=${liveAttempt.nativeInstanceId}
      and c.binding->'vm'->>'instanceId'=${liveAttempt.instanceId}
      and c.binding->'vm'->>'leaseEpoch'=${String(liveAttempt.leaseEpoch)}
      and c.binding->'native'->>'attemptKind'='session-title'
      and a.kind='model'
    order by a.intent_at desc, a.id desc
    limit 1`;
  if (!latest) return false;
  // An open attempt is still streaming its upstream response.
  if (latest.closed_at === null) return true;
  // A closed attempt may only finish delivering if it completed with a valid
  // 2xx terminal reply — never after a failed/429/5xx attempt, blocking any
  // subsequent SDK retry at attempt-authorization before tryStartAttempt.
  const receipt = latest.receipt;
  if (
    !receipt ||
    receipt.outcome !== 'closed' ||
    typeof receipt.httpStatus !== 'number' ||
    receipt.httpStatus < 200 ||
    receipt.httpStatus >= 300
  )
    return false;
  return (
    receipt.terminal === 'completed' ||
    (receipt.terminal === 'incomplete' &&
      receipt.terminalReason === 'max_output_tokens')
  );
}

async function readRunOrigin(
  tx: TransactionSql,
  runId: string,
  session: DEntryEmployeeSessionBinding,
  requirement:
    | 'running'
    | 'succeeded-or-running'
    | 'continued-browser'
    | 'recorded'
    | 'parent'
    | 'completed-human',
  liveAttempt?: DEntryLiveModelAttempt &
    Pick<PersonVmBinding, 'instanceId' | 'leaseEpoch'>,
) {
  const [row] = await tx<{ origin: RunOrigin; state: string }[]>`
    select b.origin, r.state from allrice_d_entry_business_run_origins b
    join allrice_runs r on r.id=b.run_id
    where r.id=${UuidSchema.parse(runId)} and r.organization_id=${session.organizationId}
      and r.workspace_id=${session.workspaceId} and r.owner_id=${session.personId}
      and (
        ${requirement === 'recorded' || requirement === 'parent'}
        or (${requirement === 'completed-human'} and r.state in ('succeeded','failed')
          and r.visibility='private' and r.execution_spec->>'generation'='4.0')
        or (${requirement === 'running'} and r.state='running')
        or (${requirement === 'continued-browser'} and r.state='succeeded')
        or (${requirement === 'succeeded-or-running'} and r.state in ('running', 'succeeded'))
      )
      ${
        requirement === 'parent'
          ? tx`for key share of r for share of b`
          : tx`for share of r,b`
      }`;
  if (!row) return deny();
  if (
    requirement === 'succeeded-or-running' &&
    row.state === 'succeeded' &&
    !(await hasDeliverableSessionTitleAttempt(tx, session, runId, liveAttempt))
  )
    return deny();
  return row.origin;
}

export type DEntryBusinessTransaction = <T>(
  use: (tx: TransactionSql) => Promise<T>,
) => Promise<T>;

export function dEntryBusinessRootDigest(root: DEntryEmployeeSessionBinding) {
  return (
    'sha256:' + createHash('sha256').update(JSON.stringify(root)).digest('hex')
  );
}

export function projectDEntryBusinessMemoryRoot(
  identity: DEntryIdentity,
  origin: RunOrigin | null,
  current: DEntryEmployeeSessionBinding | null,
): (DEntryHistoryRootPin & { session: DEntryEmployeeSessionBinding }) | null {
  if (!origin) return null;
  const { session, rootNativeSessionId } = origin.employee;
  if (
    origin.source.kind !== 'human' ||
    session.nativeSessionId !== rootNativeSessionId ||
    session.employeeInstanceId !== identity.employeeInstanceId ||
    session.threadId !== identity.threadId
  )
    return deny();
  if (
    !current ||
    !sameOrigin({ ...origin.employee, session: current }, origin.employee)
  )
    return deny();
  return {
    identity,
    session: current,
    vmId: current.vmId,
    rootNativeSessionId,
    rootOriginDigest: dEntryBusinessRootDigest(current),
    rootBindingRef: current.preset.agentPreset,
  };
}

export type DEntryLiveModelAttempt = Readonly<{
  callId: string;
  executionId: string;
  nativeInstanceId: string;
}>;

/** A ledger row without a definite receipt keeps the original execution
 * pending. The active wire call can exclude only its own open intent. */
export function unsettledDEntryModelAttempts(
  tx: TransactionSql,
  identity: {
    organizationId: string;
    personId: string;
    runId: string;
    retiredGoal?: boolean;
  },
  live?: DEntryLiveModelAttempt &
    Pick<PersonVmBinding, 'instanceId' | 'leaseEpoch'>,
) {
  return tx`exists (
    select 1 from allrice_model_gateway_attempts a
    join allrice_model_gateway_calls c on c.id=a.call_id
    where c.organization_id=${identity.organizationId} and c.person_id=${identity.personId}
      and c.binding->'execution'->>'runId'=${identity.runId}
      and (a.closed_at is null or (
        coalesce(a.receipt->>'outcome','unknown')='unknown' and (
          not ${identity.retiredGoal === true}
          or nullif(btrim(a.recovery_evidence_ref), '') is null
          or exists (select 1 from allrice_model_gateway_slots where attempt_id=a.id)
        )
      ))
      and not coalesce((
        a.closed_at is null
        and c.binding->'execution'->>'executionId'=${live?.executionId ?? null}
        and c.binding->'native'->>'callId'=${live?.callId ?? null}
        and c.binding->'native'->>'instanceId'=${live?.nativeInstanceId ?? null}
        and c.binding->'vm'->>'instanceId'=${live?.instanceId ?? null}
        and c.binding->'vm'->>'leaseEpoch'=${live ? String(live.leaseEpoch) : null}
      ), false)
  )`;
}

/** Native turn end does not prove that a separately leased backend operation
 * has settled. Unknown outcomes remain fenced across Host replacement. */
export function unsettledDEntryToolOperations(
  tx: ISql,
  scope: {
    organizationId: string | Fragment;
    workspaceId: string | Fragment;
    runId: string | Fragment;
  },
  {
    continuingServiceIds = [],
    continuingBrowsers,
    pinnedBrowserIds,
  }: {
    continuingServiceIds?: string[];
    continuingBrowsers?: 'current-run' | 'scoped-runs';
    pinnedBrowserIds?: string[];
  } = {},
) {
  const continuing =
    continuingBrowsers === 'current-run'
      ? tx`with continuing_browser as materialized (${dEntryBrowserContinuations(tx, { ...scope, browserIds: pinnedBrowserIds ?? [] }, 'success')}) select`
      : tx``;
  return tx`(${continuing} exists (
    select 1 from allrice_runtime_operations op
    where op.organization_id=${scope.organizationId} and op.workspace_id=${scope.workspaceId}
      and op.run_id=${scope.runId}
      and not (op.id=any(${continuingServiceIds}::uuid[]))
      and op.snapshot#>>'{binding,policy,source}'='d-entry-a5'
      and ((op.snapshot->>'status' not in ('succeeded','failed','canceled','partial')
        ${
          continuingBrowsers
            ? tx`and not exists (
          select 1 from continuing_browser live where live.operation_id=op.id
        )`
            : tx``
        })
        or exists (select 1 from allrice_cloud_execution_attempts cloud
          where cloud.operation_id=op.id and cloud.cleanup_confirmed_at is null))
  ) or exists (
    select 1 from allrice_run_events claim
    where claim.organization_id=${scope.organizationId} and claim.workspace_id=${scope.workspaceId}
      and claim.run_id=${scope.runId} and claim.event_type='harness.native'
      and claim.payload->>'source'='dsh-native-tool-operation-v1' and claim.payload->>'kind'='claim'
      and (exists (select 1 from allrice_browser_workspaces workspace
        where workspace.a5_call_id=claim.id and workspace.stopped_at is null
        ${
          continuingBrowsers
            ? tx`and not exists (
          select 1 from continuing_browser live where live.id=workspace.id
        )`
            : tx``
        })
      or exists (select 1 from allrice_managed_browser_tasks browser
        where browser.a5_call_id=claim.id and browser.status in ('queued','running')
        ${
          continuingBrowsers
            ? tx`and not exists (
          select 1 from continuing_browser live where live.task_id=browser.id
        )`
            : tx``
        })
      or exists (select 1 from allrice_task_resource_waits resource
        where resource.a5_call_id=claim.id and resource.state in ('waiting','executing','unknown'))
      or exists (select 1 from allrice_static_browser_verifications verifier
        where verifier.a5_call_id=claim.id and verifier.state in ('admitted','running','unknown')))
  ))`;
}

/** A Host generation change does not settle an older physical operation
 * belonging to the same retained VM. */
export function dEntryHostToolOperationOrigins(
  sql: ISql,
  host: {
    organizationId: string | Fragment;
    personId: string | Fragment;
    vmId: string | Fragment;
  },
) {
  return sql`from allrice_d_entry_business_run_origins o
      join allrice_runs r on r.id=o.run_id
      where r.organization_id=${host.organizationId} and r.owner_id=${host.personId}
        and o.origin->'employee'->'session'->>'vmId'=${host.vmId}::text
        and ${unsettledDEntryToolOperations(sql, {
          organizationId: host.organizationId,
          workspaceId: sql`r.workspace_id`,
          runId: sql`r.id`,
        })}`;
}

export async function hasUnfinishedDEntryHostToolOperations(
  host: Pick<DEntryAccountHostKey, 'organizationId' | 'personId' | 'vmId'>,
  sql: ReturnType<typeof getDatabase> | TransactionSql = getDatabase(),
) {
  const [pending] =
    await sql`select 1 ${dEntryHostToolOperationOrigins(sql, host)} limit 1`;
  return Boolean(pending);
}

/** Call under the account writer before advancing an A4 terminal or accepting
 * recovery. A native terminal event cannot settle the business Run or any
 * gateway attempt of the root or its delegated descendants. */
export async function hasUnsettledDEntryRootEffects(
  tx: TransactionSql,
  root: DEntryEmployeeSessionAddress & {
    workspaceId: string;
    threadId: string;
  },
  purpose: 'success' | 'strict' = 'strict',
) {
  const scopedRuns = tx`from allrice_d_entry_business_run_origins o
    join allrice_runs r on r.id=o.run_id
    where r.organization_id=${root.organizationId} and r.owner_id=${root.personId}
      and r.workspace_id=${root.workspaceId}
      and o.origin->'employee'->'session'->>'vmId'=${root.vmId}
      and o.origin->'employee'->'session'->>'threadId'=${root.threadId}
      and o.origin->'employee'->'rootNativeSessionId'=${root.nativeSessionId}`;
  // A successful A4 completion can free its slot while an earlier,
  // still-authorized preview has a separate service lease. VM teardown and
  // unknown execution recovery still require physical cleanup.
  const continuing: string[] = [];
  if (purpose === 'success') {
    const runs = await tx<{ id: string }[]>`select r.id ${scopedRuns}
      and r.state='succeeded' and exists (
        select 1 from allrice_project_services s
        where s.run_id=r.id and not s.stop_requested
          and s.expires_at>clock_timestamp() and s.hard_deadline_at>clock_timestamp()
      )`;
    for (const { id } of runs)
      continuing.push(...(await continuingProjectServiceIds(tx, id)));
  }
  // A4 evaluates the entire root history with one browser eligibility set.
  const browserSettlement = purpose === 'success';
  const pinnedBrowsers = browserSettlement
    ? await pinDEntryBrowserSettlement(tx, {
        ...root,
        runIds: tx`select r.id ${scopedRuns} and r.state='succeeded'`,
      })
    : [];
  const continuingBrowsers = browserSettlement
    ? tx`, scoped_runs as materialized (
        select r.id,r.state,r.organization_id,r.owner_id ${scopedRuns}
      ), continuing_browser as materialized (
        ${dEntryBrowserContinuations(
          tx,
          {
            ...root,
            browserIds: pinnedBrowsers,
            runIds: tx`select id from scoped_runs where state='succeeded'`,
          },
          'success',
        )}
      )`
    : tx``;
  // Bound receipt reads by the application's recent dispatch range before
  // joining the root, so completed tasks do not drive a historical scan.
  const [pending] = await tx`
    with recent_mcp_dispatches as materialized (
      select task_id from allrice_user_mcp_operation_receipts
      where organization_id=${root.organizationId} and workspace_id=${root.workspaceId}
        and person_id=${root.personId} and app_key=any(${McpServiceAppKeySchema.options}::text[])
        and outcome='dispatching' and created_at > ${mcpDispatchCutoff(tx)}
    ) ${continuingBrowsers}
    select r.id ${browserSettlement ? tx`from scoped_runs r where true` : scopedRuns}
      and (r.state in ('queued','running','waiting_approval','needs_attention')
        or ${unsettledDEntryToolOperations(
          tx,
          { ...root, runId: tx`r.id` },
          {
            continuingServiceIds: continuing,
            continuingBrowsers: browserSettlement ? 'scoped-runs' : undefined,
          },
        )}
        or exists (
        select 1 from allrice_model_gateway_attempts a
        join allrice_model_gateway_calls c on c.id=a.call_id
        where c.organization_id=r.organization_id and c.person_id=r.owner_id
          and c.binding->'execution'->>'runId'=r.id::text
          and (a.closed_at is null or exists (
            select 1 from allrice_model_gateway_slots slot where slot.attempt_id=a.id
          ) or (coalesce(a.receipt->>'outcome','unknown')='unknown'
            and a.recovery_evidence_ref is null))))
    union all
    select q.id from recent_mcp_dispatches receipt
    join allrice_d_entry_task_queue q on q.id=receipt.task_id
    where q.organization_id=${root.organizationId} and q.workspace_id=${root.workspaceId}
      and q.person_id=${root.personId} and q.vm_id=${root.vmId}
      and q.thread_id=${root.threadId} and q.native_session_id=${root.nativeSessionId}
    limit 1`;
  return Boolean(pending);
}

/** Caller is the authenticated account Host. The bounded SQL callback must
 * use this transaction for its PG reads/writes. Native observation happens
 * before the lock, then the caller's live Host/lifetime fences dispatch. */
export async function withDEntryBusinessAuthority<T>(
  request: DEntryBusinessAccessRequest,
  signal: AbortSignal,
  use: (
    scope: DEntryBusinessScope,
    tx: TransactionSql,
    signal: AbortSignal,
  ) => Promise<T>,
  withTransaction?: DEntryBusinessTransaction,
  liveAttempt?: DEntryLiveModelAttempt,
  allowSucceededResume = false,
): Promise<T> {
  const { address, host, source } = request;
  if (
    address.organizationId !== host.organizationId ||
    address.personId !== host.personId ||
    address.vmId !== host.vmId
  )
    return deny();
  signal.throwIfAborted();
  const transaction: DEntryBusinessTransaction =
    withTransaction ??
    (async (run) => {
      const receipt = await getDatabase().begin(async (tx) => ({
        value: await run(tx),
      }));
      return receipt.value;
    });
  const disconnected = new AbortController();
  async function authorize(tx: TransactionSql) {
    using activeLink = createLinkedAbortSignal([signal, disconnected.signal], {
      timeoutMs: 3_000,
    });
    const active = activeLink.signal;
    await tx`set local lock_timeout = '500ms'`;
    await tx`set local statement_timeout = '1500ms'`;
    const selected = await readDEntryEmployeeSessionOrigin(address, tx);
    if (!selected) return deny();
    const { binding: session } = selected;
    const root = await readDEntryEmployeeSessionRoot(tx, session);
    if (
      !root ||
      root.binding.employeeInstanceId !== session.employeeInstanceId ||
      root.binding.workspaceId !== session.workspaceId ||
      root.binding.nativeWorkspaceId !== session.nativeWorkspaceId ||
      root.binding.preset.agentPreset !== session.preset.agentPreset
    )
      return deny();

    if (source.kind === 'human') {
      const { context } = source;
      if (
        !context.sessionId ||
        context.actor.type !== 'user' ||
        context.actor.id !== session.personId ||
        context.organizationId !== session.organizationId ||
        (context.workspaceId !== null &&
          context.workspaceId !== session.workspaceId) ||
        session.parentNativeSessionId !== null
      )
        return deny();
    } else if (
      source.kind === 'schedule' ||
      source.kind === 'schedule-admission'
    ) {
      if (session.parentNativeSessionId !== null) return deny();
      if (
        source.kind === 'schedule' &&
        (!source.scheduleId || !source.messageId)
      )
        return deny();
      if (source.kind === 'schedule-admission' && !source.occurrenceId)
        return deny();
    } else if (source.kind === 'goal') {
      const receipt = DEntryGoalModelReceiptSchema.parse(source.receipt);
      if (!sameDEntryAccountVm(receipt.scope.host, host)) return deny();
      if (
        !(await readLockedDEntryGoalModelAdmission(
          tx,
          receipt.scope.host,
          session,
          receipt,
          true,
        ))
      )
        return deny();
    }
    const loginSessionId =
      source.kind === 'human'
        ? source.context.sessionId
        : source.kind === 'delegation'
          ? source.loginSessionId
          : undefined;
    if (source.kind === 'delegation') {
      if (session.parentNativeSessionId !== null) return deny();
      const [delivery] = await tx`
        select id from allrice_d_entry_task_queue
        where id=${source.executionId} and source='delegation'
          and person_id=${session.personId} and organization_id=${session.organizationId}
          and workspace_id=${session.workspaceId} and employee_instance_id=${session.employeeInstanceId}
          and vm_id=${session.vmId} and thread_id=${session.threadId}
          and native_session_id=${session.nativeSessionId}
          and login_session_id=${source.loginSessionId}
          and input->'delegation'=${tx.json(source.issuer)}`;
      if (!delivery) return deny();
    }
    const principal: ContentIdentity = {
      actor: { type: 'user', id: session.personId },
      organizationId: session.organizationId,
      workspaceId: session.workspaceId,
      ...(loginSessionId && { sessionId: loginSessionId }),
      ...(source.kind === 'goal' && {
        sessionId: source.receipt.scope.loginSessionId,
      }),
    };
    const authorized = await readContentPrincipal(principal, tx, true);
    if (!authorized?.writable) return deny();
    // Pin the roster before reading the profile for live browser leases so
    // a concurrent rename cannot split the two reads.
    const pinnedRoster = request.waitForEmployeeLocks
      ? await readCurrentPersonVmWakeEmployee(
          tx,
          host,
          session.employeeInstanceId,
          'publication',
          active,
        )
      : undefined;
    // Preserve the employee lookup's domain error for an archived instance.
    const employee = await getEmployeeInstance(
      principal,
      session.employeeInstanceId,
      tx,
    );
    const expected = {
      workspaceId: session.workspaceId,
      employeeInstanceId: session.employeeInstanceId,
      employeeRevision: employee.revision,
      employeeVersionId: employee.source.employeeVersionId,
    };
    const rosterCurrent =
      pinnedRoster === undefined
        ? await readPersonVmWakeRoster(tx, host, [expected], 'dispatch')
        : pinnedRoster &&
          pinnedRoster.employeeInstanceId === expected.employeeInstanceId &&
          pinnedRoster.workspaceId === expected.workspaceId &&
          pinnedRoster.employeeRevision === expected.employeeRevision &&
          pinnedRoster.employeeVersionId === expected.employeeVersionId;
    if (!rosterCurrent) return deny();
    const [assignment] = await tx<{ employee_id: string }[]>`
        select employee_id from allrice_employee_assignments
        where id=${employee.assignmentId} and organization_id=${session.organizationId}
          and workspace_id=${session.workspaceId} and user_id=${session.personId} and active`;
    if (!assignment) return deny();
    try {
      await assertDEntryAccountPhysicalWriter(tx, host);
    } catch (error) {
      if (error instanceof DEntryAccountHostLeaseBusy) throw error;
      if (error instanceof DEntryAccountHostFenceError) return deny();
      throw error;
    }
    const [thread] = await tx`select id from allrice_chat_sessions
      where id=${session.threadId} and organization_id=${session.organizationId}
      and workspace_id=${session.workspaceId} and owner_id=${session.personId}
      and employee_instance_id=${session.employeeInstanceId} and archived_at is null
      and visibility='private' and execution_generation='4.0' for share`;
    if (!thread) return deny();
    const origin: DEntryEmployeeBusinessOrigin = {
      subject: {
        kind: 'employee',
        employeeInstanceId: session.employeeInstanceId,
      },
      session,
      rootNativeSessionId: root.binding.nativeSessionId,
    };
    async function assertDelegatedLogin(old: RunOrigin) {
      if (
        old.source.kind === 'delegation' &&
        !(
          await readContentPrincipal(
            {
              ...principal,
              sessionId: old.source.loginSessionId,
            },
            tx,
            true,
          )
        )?.writable
      )
        return deny();
    }
    if (source.kind === 'resume') {
      const boundAttempt = liveAttempt && {
        ...liveAttempt,
        instanceId: host.instanceId,
        leaseEpoch: host.leaseEpoch,
      };
      const old = await readRunOrigin(
        tx,
        source.runId,
        session,
        allowSucceededResume ? 'succeeded-or-running' : 'running',
        boundAttempt,
      );
      if (old.source.kind === 'goal' || !sameOrigin(origin, old.employee))
        return deny();
      await assertDelegatedLogin(old);
      const [ledger] = await tx<{ unsettled: boolean }[]>`
        select ${unsettledDEntryModelAttempts(
          tx,
          { ...host, runId: source.runId },
          boundAttempt,
        )} as unsettled`;
      if (ledger?.unsettled !== false) return deny();
    } else if (source.kind === 'child') {
      if (session.parentNativeSessionId !== source.parentSessionId)
        return deny();
      const parent = await readDEntryEmployeeSessionOrigin(
        { ...address, nativeSessionId: source.parentSessionId },
        tx,
      );
      if (!parent) return deny();
      // The immutable parent origin and accepted attempt prove child
      // lineage. Its Run can append other steps while that proof stays locked.
      const old = await readRunOrigin(
        tx,
        source.parentRunId,
        session,
        'parent',
      );
      if (
        old.source.kind === 'goal' ||
        !sameOrigin({ ...origin, session: parent.binding }, old.employee)
      )
        return deny();
      await assertDelegatedLogin(old);
      if (!source.inheritedRequestIds.length) return deny();
      const [accepted] = await tx`
        select id from allrice_run_events
        where run_id=${source.parentRunId} and event_type='step.started'
          and organization_id=${session.organizationId} and workspace_id=${session.workspaceId}
          and payload->>'source'='dsh-native-attempt' and payload->>'sessionId'=${source.parentSessionId}
          and payload->>'kind'='assistant'
          and payload->'contributingRequestIds' ?& ${[...source.inheritedRequestIds]}::text[]
        limit 1`;
      if (!accepted) return deny();
    }
    active.throwIfAborted();
    const value = await use(
      {
        origin,
        principal,
        memoryPrincipal: { ...authorized, workspaceId: session.workspaceId },
        currentEmployeeRelease: employee.source.employeeVersionId,
        memoryScope: {
          organizationId: session.organizationId,
          workspaceId: session.workspaceId,
          ownerId: session.personId,
          instanceId: session.employeeInstanceId,
          employeeId: assignment.employee_id,
        },
      },
      tx,
      active,
    );
    active.throwIfAborted();
    return value;
  }
  // A disconnected transaction releases its authority locks even while its
  // callback is still joining a native control request.
  let joined: ReturnType<typeof authorize> | undefined;
  const pending = transaction((tx) => (joined = authorize(tx))).catch(
    (error: unknown) => {
      disconnected.abort(error);
      throw error;
    },
  );
  return joinCallerSave(pending, () => joined);
}

/** Attach provenance only to the billing Run that already exists. An existing
 * attribution is an immutable compare-and-set, including native delivery ID. */
export async function recordDEntryBusinessRunOrigin(
  tx: TransactionSql,
  scope: DEntryBusinessScope,
  runId: string,
  source: DEntryBusinessSource,
) {
  const { session } = scope.origin;
  if (source.kind === 'resume') {
    if (source.runId !== runId) return deny();
    return;
  }
  const recorded = {
    employee: scope.origin,
    source:
      source.kind === 'human'
        ? {
            kind: 'human',
            loginSessionId: UuidSchema.parse(source.context.sessionId),
          }
        : source.kind === 'goal'
          ? {
              kind: 'goal',
              round: dEntryGoalRoundFromModelReceipt(source.receipt),
            }
          : source,
  } satisfies RunOrigin;
  const round =
    recorded.source.kind === 'goal' ? recorded.source.round : undefined;
  if (round && round.runId !== runId) return deny();
  const [run] =
    await tx`select id from allrice_runs where id=${UuidSchema.parse(runId)}
    and organization_id=${session.organizationId} and workspace_id=${session.workspaceId}
    and owner_id=${session.personId} and state='running'
    and execution_spec->>'generation'='4.0' and execution_spec->>'threadId'=${session.threadId}
    and execution_spec->>'employeeInstanceId'=${session.employeeInstanceId}
    and execution_spec->>'vmId'=${session.vmId}
    and execution_spec->>'rootSessionId'=${scope.origin.rootNativeSessionId}
    ${
      round
        ? tx`and execution_spec->>'source'='dsh-native-goal'
      and execution_spec->'accountGoal'=${tx.json(round)}`
        : tx``
    }
    for share`;
  if (!run) return deny();
  await tx`insert into allrice_d_entry_business_run_origins(run_id,origin)
    values (${runId},${tx.json(recorded)}) on conflict (run_id) do nothing`;
  const [matched] =
    await tx`select run_id from allrice_d_entry_business_run_origins
    where run_id=${runId} and origin=${tx.json(recorded)} for share`;
  if (!matched) return deny();
}

export async function readDEntryBusinessMemory(
  tx: TransactionSql,
  scope: DEntryBusinessScope,
  memoryId?: string,
  includeDetails?: true,
) {
  const s = scope.memoryScope;
  const candidates = await residentCandidates(tx, s, memoryId);
  const selected = await qualifiedResidentRows(tx, s, candidates, {
    lock: true,
    qualify: residentNativeSourceQualifier(tx, s, true),
    lockedPrincipal: scope.memoryPrincipal,
  });
  await lockEmployeeMemoryOrder(tx, s);
  if (!isDeepStrictEqual(candidates, await residentCandidates(tx, s, memoryId)))
    return retryMemorySource();
  return {
    proof: runtimePolicyDigest(
      selected.map(({ id, revision, sourceArchive, metadata }) => [
        id,
        revision,
        sourceArchive ?? null,
        metadata,
      ]),
    ),
    rows: selected.map(({ id, summary, details, revision }) => ({
      id,
      summary,
      details: memoryId || includeDetails ? details : null,
      revision,
    })),
  };
}

export async function readDEntryBusinessReference(
  tx: TransactionSql,
  scope: DEntryBusinessScope,
  revisionId: string,
) {
  return readReferenceSelection(
    scope.principal,
    revisionId,
    tx,
    true,
    undefined,
    'quote-original',
  );
}

export async function readDEntryBusinessDelivery(
  tx: TransactionSql,
  scope: DEntryBusinessScope,
  versionId: string,
) {
  const {
    principal,
    origin: { session },
  } = scope;
  const [original] = await tx<{ session_id: string }[]>`
    select session_id from allrice_deliverable_versions
    where id=${UuidSchema.parse(versionId)} and platform_test_run_id is null
      and organization_id=${session.organizationId} and workspace_id=${session.workspaceId}
      and owner_id=${session.personId}`;
  if (!original) return deny();
  // The receiver owns its trusted execution identity. An explicit reference
  // can name an older or sibling thread under the same account content ACL.
  await assertWorkbenchSession(
    tx,
    principal,
    original.session_id,
    false,
    'share',
  );
  const [eligible] = await tx`select dv.id
    from allrice_deliverable_versions dv
    join allrice_storage_objects o on o.id=dv.object_id and o.immutable
      and o.organization_id=dv.organization_id and o.workspace_id=dv.workspace_id and o.owner_id=dv.owner_id
    left join allrice_workbench_artifacts a on a.version_id=dv.id
      and a.organization_id=dv.organization_id and a.workspace_id=dv.workspace_id and a.owner_id=dv.owner_id
    where dv.id=${versionId} and dv.session_id=${original.session_id}
      and dv.organization_id=${session.organizationId} and dv.workspace_id=${session.workspaceId}
      and dv.owner_id=${session.personId} and dv.platform_test_run_id is null
      and ${businessDeliverablePredicate(tx)} for share of dv,o`;
  if (!eligible) return deny();
  return readArtifact(tx, principal, original.session_id, versionId, true);
}

export type DEntryBusinessReference = {
  pin: EmployeeFileMentionPin;
  object: StorageObject;
  fileName: string;
  archive: boolean;
  image: boolean;
  derivedDeadline?: number;
};

/** The business dispatch already pinned the account, workspace and principal.
 * Pin exact Workbench files in one ordered query, then check their policies
 * and shared delegated sources on the same connection. */
async function readDEntryBusinessDeliveryFiles(
  tx: TransactionSql,
  scope: DEntryBusinessScope,
  ids: readonly string[],
) {
  const sources = new Map<
    string,
    { object: StorageObject; fileName: string; derivedDeadline?: number }
  >();
  if (!ids.length) return sources;
  const { session } = scope.origin;
  const deadlines = new Map<string, number>();
  const policies = await readWorkbenchFilePolicies(
    tx,
    scope.memoryPrincipal,
    ids,
    true,
    { deadlines, lock: true, workspaceId: session.workspaceId },
  );
  const rows = await tx<(StorageObjectRow & { file_name: string })[]>`
    with selected as materialized (
      select distinct on (v.object_id) v.id from allrice_deliverable_versions v
      where v.object_id=any(${[...ids]}::uuid[]) and v.organization_id=${session.organizationId}
        and v.workspace_id=${session.workspaceId} and v.owner_id=${session.personId} and v.platform_test_run_id is null
      order by v.object_id,v.version desc,v.id
    )
    select o.*,dv.file_name from selected join allrice_deliverable_versions dv on dv.id=selected.id
    join allrice_chat_sessions s on s.id=dv.session_id and s.organization_id=dv.organization_id
      and s.workspace_id=dv.workspace_id and s.owner_id=dv.owner_id
    join allrice_storage_objects o on o.id=dv.object_id and o.organization_id=dv.organization_id
      and o.workspace_id=dv.workspace_id and o.owner_id=dv.owner_id and o.immutable
      and o.state='ready' and o.deleted_at is null and (o.retention_until is null or o.retention_until>clock_timestamp())
    left join allrice_workbench_artifacts a on a.version_id=dv.id and a.organization_id=dv.organization_id
      and a.workspace_id=dv.workspace_id and a.owner_id=dv.owner_id
    where ${businessDeliverablePredicate(tx)}
    order by o.id,dv.id for share of s,dv,o nowait`;
  for (const row of rows) {
    const policy = policies.get(row.id);
    if (policy && !policy.canRead) continue;
    const derivedDeadline = deadlines.get(row.id);
    sources.set(row.id, {
      fileName: row.file_name,
      object: StorageObjectSchema.parse({
        id: row.id,
        organizationId: row.organization_id,
        workspaceId: row.workspace_id,
        ownerId: row.owner_id,
        key: row.object_key,
        mediaType: row.media_type,
        sizeBytes: Number(row.size_bytes),
        checksum: row.checksum,
        retentionUntil: row.retention_until?.toISOString() ?? null,
        immutable: row.immutable,
        deletedAt: null,
      }),
      ...(derivedDeadline !== undefined && { derivedDeadline }),
    });
  }
  return sources;
}

export async function readDEntryBusinessFileMentions(
  tx: TransactionSql,
  scope: DEntryBusinessScope,
  targets: readonly EmployeeFileMentionTarget[],
  signal: AbortSignal,
) {
  const ids = [
    ...new Set(
      targets.flatMap((target) =>
        target.kind === 'deliverable' ? [target.objectId] : [],
      ),
    ),
  ];
  const deliveries = await readDEntryBusinessDeliveryFiles(tx, scope, ids);
  const { organizationId, workspaceId, personId } = scope.origin.session;
  const locations = targets.map((target) => {
    if (target.kind === 'deliverable') return;
    const location = target.kind === 'material-link' ? target.location : target;
    if (
      'organizationId' in location &&
      location.organizationId &&
      location.organizationId !== organizationId
    )
      return;
    return location;
  });
  const revisions = [
    ...new Set(
      locations.flatMap((location) =>
        location ? [location.revisionId.toLowerCase()] : [],
      ),
    ),
  ];
  const materials = revisions.length
    ? await readReferenceHistorySources(
        tx,
        scope.principal,
        scope.memoryPrincipal,
        { organizationId, workspaceId, ownerId: personId },
        revisions,
        [],
        true,
        'quote-original',
      )
    : undefined;
  const files: (DEntryBusinessReference | null)[] = [];
  for (const [index, target] of targets.entries()) {
    signal.throwIfAborted();
    if (target.kind !== 'deliverable') {
      const location = locations[index];
      const row = location && materials?.material(location);
      if (!row) {
        if (!location || target.kind === 'material-link') {
          files.push(null);
          continue;
        }
        throw new ReferenceRuntimeError();
      }
      files.push({
        pin:
          target.kind === 'material'
            ? target
            : {
                kind: 'material',
                sourceId: row.source_id,
                revisionId: row.id,
                revision: row.revision,
                checksum: row.checksum,
                digest: row.digest,
              },
        fileName: row.file_name,
        object: StorageObjectSchema.parse({
          id: row.object_id,
          organizationId: row.object_organization_id,
          workspaceId: row.object_workspace_id,
          ownerId: row.object_owner_id,
          key: row.object_key,
          mediaType: row.media_type,
          sizeBytes: Number(row.size_bytes),
          checksum: row.checksum,
          retentionUntil: row.retention_until?.toISOString() ?? null,
          immutable: true,
          deletedAt: null,
        }),
        archive: row.readCapabilities.archive,
        image: row.readCapabilities.image,
      });
      continue;
    }
    const file = deliveries.get(target.objectId);
    if (
      !file ||
      file.object.checksum !== target.checksum ||
      Date.now() >= (file.derivedDeadline ?? Infinity)
    )
      return deny();
    files.push({
      ...file,
      pin: target,
      archive: file.object.mediaType === 'application/zip',
      image: false,
    });
  }
  return files;
}

type RetainedSchedule = 'current' | 'unknown' | 'paused';
class ScheduleRetirementSuperseded extends Error {
  constructor(readonly kind: RetainedSchedule) {
    super('D_ENTRY_SCHEDULE_RETIREMENT_SUPERSEDED');
  }
}

/** A missing address is not a retirement grant. Tombstones only come from a
 * cascaded, previously bound A1 Session. Lookup remains scoped to this Host.
 * All PostgreSQL authority locks are released before calling Guest RPCs. */
export async function withDEntryScheduleRetirement<T>(
  address: DEntryEmployeeSessionAddress,
  host: PersonVmBinding | DEntryAccountHostKey,
  signal: AbortSignal,
  retire: (
    signal: AbortSignal,
    beforeDelete: () => Promise<void>,
  ) => Promise<T>,
  sql = getDatabase(),
): Promise<{ kind: 'retired'; value: T } | { kind: RetainedSchedule }> {
  if (
    address.organizationId !== host.organizationId ||
    address.personId !== host.personId ||
    address.vmId !== host.vmId
  )
    return deny();
  signal.throwIfAborted();
  using activeLink = createLinkedAbortSignal([signal], {
    timeoutMs: 5_000,
  });
  const active = activeLink.signal;

  async function ownerFrozen(tx: TransactionSql) {
    const [owner] = await tx<{ status: string }[]>`
      select status from allrice_users where id=${host.personId} for share nowait`;
    return owner?.status === 'disabled';
  }

  async function evaluateRetirement(tx: TransactionSql) {
    active.throwIfAborted();
    await tx`set local lock_timeout = '500ms'`;
    await tx`set local statement_timeout = '1500ms'`;
    if ('generation' in host)
      await assertDEntryAccountHostWriter(tx, host, true);
    const stored = await readDEntryEmployeeSessionOrigin(address, tx);
    const [tombstone] = stored
      ? []
      : await tx`
      select employee_instance_id,workspace_id
      from allrice_d_entry_retired_session_addresses
      where organization_id=${host.organizationId} and person_id=${host.personId}
        and vm_id=${host.vmId} and native_session_id=${address.nativeSessionId} for share`;
    if (!stored && !tombstone) return { kind: 'unknown' } as const;
    const workspaceId =
      stored?.binding.workspaceId ?? (tombstone!.workspace_id as string);
    const employeeInstanceId =
      stored?.binding.employeeInstanceId ??
      (tombstone!.employee_instance_id as string);
    const principal: ContentIdentity = {
      actor: { type: 'user', id: host.personId },
      organizationId: host.organizationId,
      workspaceId,
    };
    const account = await readContentPrincipal(principal, tx, true);
    if (!account && (await ownerFrozen(tx))) return { kind: 'paused' } as const;
    const [employee] = await tx<
      {
        revision: number;
        release: string;
        archived_at: Date | null;
        employee_id: string;
      }[]
    >`select i.revision,a.employee_version_id release,i.archived_at,a.employee_id
      from allrice_employee_instances i
      join allrice_employee_assignments a on a.id=i.assignment_id
      join allrice_employees e on e.id=a.employee_id
      where i.id=${employeeInstanceId} and i.organization_id=${host.organizationId}
        and i.workspace_id=${workspaceId} and i.owner_id=${host.personId}
      for share of i,a,e nowait`;
    if (employee)
      await tx`select id from allrice_platform_employee_tenant_assignments
        where organization_id=${host.organizationId} and workspace_id=${workspaceId}
          and tenant_employee_id=${employee.employee_id} order by id for share nowait`;
    const roster =
      stored &&
      account?.writable &&
      employee &&
      !employee.archived_at &&
      (await readPersonVmWakeRoster(
        tx,
        host,
        [
          {
            workspaceId,
            employeeInstanceId,
            employeeRevision: employee.revision,
            employeeVersionId: employee.release,
          },
        ],
        'dispatch',
      ));
    // Even the negative decision must serialize with a rollout change.
    await readDEntryReleasePolicy(tx, true);
    const [vm] = await tx`select vm_id from person_virtual_machines
      where vm_id=${host.vmId} and organization_id=${host.organizationId}
        and person_id=${host.personId} and instance_id=${host.instanceId}
        and lease_epoch=${host.leaseEpoch} and phase='running' and disk_retained
        and lease_owner is null for share`;
    if (!vm) return deny();
    if (stored) {
      const [thread] = await tx<
        {
          archived_at: Date | null;
          visibility: string;
          execution_generation: string;
        }[]
      >`
        select archived_at,visibility,execution_generation from allrice_chat_sessions
        where id=${stored.binding.threadId} and organization_id=${host.organizationId}
          and workspace_id=${workspaceId} and owner_id=${host.personId}
          and employee_instance_id=${employeeInstanceId} for share`;
      if (
        roster &&
        thread &&
        !thread.archived_at &&
        thread.visibility === 'private' &&
        thread.execution_generation === '4.0'
      )
        return { kind: 'current' } as const;
    }
    active.throwIfAborted();
    return { kind: 'retire', irreversible: !stored } as const;
  }

  async function assertHostAndVmCurrent(tx: TransactionSql) {
    active.throwIfAborted();
    await tx`set local lock_timeout = '500ms'`;
    await tx`set local statement_timeout = '1500ms'`;
    if ('generation' in host)
      await assertDEntryAccountHostWriter(tx, host, true);
    if (await ownerFrozen(tx)) throw new ScheduleRetirementSuperseded('paused');
    const [vm] = await tx`select vm_id from person_virtual_machines
      where vm_id=${host.vmId} and organization_id=${host.organizationId}
        and person_id=${host.personId} and instance_id=${host.instanceId}
        and lease_epoch=${host.leaseEpoch} and phase='running' and disk_retained
        and lease_owner is null for share`;
    if (!vm) return deny();
    active.throwIfAborted();
  }

  const initial = await withRetryableTransaction(sql, evaluateRetirement, {
    site: 'd-entry-schedule-retirement.evaluate',
    signal: active,
  });
  if (initial.kind !== 'retire') return initial;

  let irreversible = initial.irreversible;
  try {
    const result = await retire(active, async () => {
      active.throwIfAborted();
      if (irreversible) {
        await withRetryableTransaction(sql, assertHostAndVmCurrent, {
          site: 'd-entry-schedule-retirement.host-check',
          signal: active,
        });
      } else {
        const rechecked = await withRetryableTransaction(
          sql,
          evaluateRetirement,
          {
            site: 'd-entry-schedule-retirement.recheck',
            signal: active,
          },
        );
        if (rechecked.kind !== 'retire')
          throw new ScheduleRetirementSuperseded(rechecked.kind);
        irreversible = rechecked.irreversible;
      }
      active.throwIfAborted();
    });
    active.throwIfAborted();
    return { kind: 'retired', value: result } as const;
  } catch (error) {
    if (error instanceof ScheduleRetirementSuperseded)
      return { kind: error.kind } as const;
    throw error;
  }
}

/** A return inherits the origin of the completed human task, never
 * the original task's execution claim. That task must be terminal. */
export async function assertDEntryTeamReturnHumanOrigin(
  tx: TransactionSql,
  scope: DEntryBusinessScope,
  context: RequestContext,
  leadRunId: string,
) {
  const stored = await readRunOrigin(
    tx,
    leadRunId,
    scope.origin.session,
    'completed-human',
  );
  if (
    stored.source.kind !== 'human' ||
    stored.source.loginSessionId !== context.sessionId ||
    !sameOrigin(scope.origin, stored.employee)
  )
    return deny();
}

export async function assertDEntryBusinessRunOrigin(
  tx: TransactionSql,
  scope: DEntryBusinessScope,
  runId: string,
  source: DEntryBusinessSource,
  completedAuthority: boolean | 'succeeded' | 'continued-browser' = false,
  liveAttempt?: DEntryLiveModelAttempt &
    Pick<PersonVmBinding, 'instanceId' | 'leaseEpoch'>,
) {
  const stored = await readRunOrigin(
    tx,
    runId,
    scope.origin.session,
    completedAuthority === true
      ? 'recorded'
      : completedAuthority === 'succeeded'
        ? 'succeeded-or-running'
        : completedAuthority === 'continued-browser'
          ? 'continued-browser'
          : 'running',
    liveAttempt,
  );
  if (
    !sameOrigin(scope.origin, stored.employee) ||
    (source.kind === 'resume'
      ? source.runId !== runId || stored.source.kind === 'goal'
      : source.kind !== stored.source.kind) ||
    (source.kind === 'human' &&
      (stored.source.kind !== 'human' ||
        source.context.sessionId !== stored.source.loginSessionId)) ||
    (source.kind === 'delegation' &&
      (stored.source.kind !== 'delegation' ||
        source.executionId !== runId ||
        source.executionId !== stored.source.executionId ||
        source.loginSessionId !== stored.source.loginSessionId ||
        source.issuer.runId !== stored.source.issuer.runId ||
        source.issuer.nativeSessionId !==
          stored.source.issuer.nativeSessionId ||
        source.issuer.callId !== stored.source.issuer.callId)) ||
    (source.kind === 'child' &&
      (stored.source.kind !== 'child' ||
        source.parentRunId !== stored.source.parentRunId ||
        source.parentSessionId !== stored.source.parentSessionId ||
        JSON.stringify(source.inheritedRequestIds) !==
          JSON.stringify(stored.source.inheritedRequestIds))) ||
    (source.kind === 'schedule' &&
      (stored.source.kind !== 'schedule' ||
        source.scheduleId !== stored.source.scheduleId ||
        source.messageId !== stored.source.messageId)) ||
    (source.kind === 'goal' &&
      (stored.source.kind !== 'goal' ||
        source.receipt.runId !== runId ||
        !isDeepStrictEqual(
          dEntryGoalRoundFromModelReceipt(source.receipt),
          stored.source.round,
        )))
  )
    return deny();
}
