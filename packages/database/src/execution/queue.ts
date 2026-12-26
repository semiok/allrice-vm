import { employeePersonaAdmission } from '../employees/employee-instances.ts';
import {
  assertChatExecutionGeneration,
  assertLegacyJobExecutionGeneration,
} from '../conversation/execution-generation.ts';
import {
  isModelFailureCode,
  modelFailure,
  modelFailureText,
  RunMemoryContextV2StateSchema,
  ReferenceSelectionsSchema,
  personalWorkflowHistoryFailureText,
  type ModelFailure,
  type EmployeePersonaTask,
  type RunMemoryContextV2State,
} from '@allrice/contracts';
import {
  readTerminalModelFailure,
  rootModelFailure,
} from './model-failures.ts';
import {
  recordNativeQuestions,
  closeNativeRunQuestions,
  isNativeQuestionProjection,
  lockNativeQuestionMode,
} from '../native-questions.ts';
import {
  NativeModelFactSchema,
  NativeModelReceiptSchema,
  isNativeModelReceipt,
  nativeModelReceiptSource,
  type NativeModelFact,
} from './native-model-receipts.ts';
import { nativeRootDigest } from '../conversation/native-identity-digest.ts';
import {
  employeeAccessTransaction,
  employeeAccessTransactionMaxAttempts,
} from '../employees/employee-access-cancellation.ts';
import {
  lockNativeOnceJobAdmission,
  type NativeOnceJobAdmission,
} from '../native-schedule-once-authority.ts';
import {
  assertJobCompletionGuard,
  type JobCompletionGuard,
} from '../final-delivery-commit.ts';
import type { ResourcePrincipal } from '../resource-principal.ts';
import { freezeDeliveryPolicy } from '../final-delivery-rollout.ts';
import {
  bindLeasedNativeSession,
  freezeChatRunExecutionBinding,
  prepareLeasedNativeSession,
  NativeSessionLeaseInputSchema,
  NativeSessionPreparationInputSchema,
  NativeSessionBindingError,
  type NativeSessionLeaseInput,
  type NativeSessionPreparationInput,
} from '../conversation/native-session-binding.ts';
export { NativeSessionBindingError } from '../conversation/native-session-binding.ts';
export type {
  NativeSessionDescriptor,
  NativeSessionPin,
} from '../conversation/native-session-binding.ts';
import { markMemorySourcePending } from '../memory-source-capture.ts';
import { MaintenanceRepositoryBindingSchema } from '../platform-maintenance-publication-contracts.ts';
import { assertMaintenanceReconciliation } from '../platform-maintenance-authority.ts';
import { assertMaintenanceGrant } from '../platform-maintenance-authority.ts';
import { resolvePlatformPreviewContext } from '../platform-employees/preview-context.ts';
import { acquireDevAdmission, devAdmissionOpen } from '../dev-maintenance.ts';
import {
  RepositoryMergeBindingSchema,
  repositoryMergeJobType,
  type RepositoryMergeBinding,
} from '../platform-repository-merge-contracts.ts';
import {
  bindRepositoryMerge,
  assertExistingRepositoryMerge,
  isRepositoryMergeJobAuthorized,
  repositoryMergeCompletionAllowed,
} from '../platform-repository-merge-authority.ts';
import { randomUUID } from 'node:crypto';
import {
  leaseLockWaitMs,
  retryLeaseLockTimeout,
} from '../queue/lease-lock-retry.ts';
import { isDevReleaseControlType } from '../dev-release-control.ts';
import {
  RepositoryActionBindingSchema,
  bindRepositoryAction,
  assertExistingRepositoryAction,
  isRepositoryActionAuthorized,
  repositoryActionCompletionAllowed,
  type RepositoryActionBinding,
} from '../platform-repository-publication-authority.ts';
import { repositoryPublicationJobType } from '../platform-repository-publication-contracts.ts';
import {
  RepositoryReviewBindingSchema,
  type RepositoryReviewBinding,
} from '../platform-repository-review-contracts.ts';
import {
  bindRepositoryReview,
  assertExistingRepositoryReviewBinding,
  hasRepositoryReviewMarker,
  isRepositoryReviewJobAuthorized,
  repositoryReviewCompletionAllowed,
} from '../platform-repository-review-authority.ts';
import {
  TechnicalTaskReceiptSchema,
  type TechnicalDiagnostics,
  type TechnicalIssueDetailSchema,
} from '../platform-technical-contracts.ts';
import type { z } from 'zod';
import {
  bindPlatformTechnicalTask,
  bindPlatformTechnicalAttempt,
  isPlatformTechnicalJobAuthorized,
  platformTechnicalJobType,
  technicalDigest,
  type TechnicalTaskBinding,
} from '../platform-technical-tasks.ts';

import {
  CancelRunInputSchema,
  ChatCitationSchema,
  ChatMessageContentSchema,
  CreateRunInputSchema,
  EmployeeExecutionSnapshotSchema,
  runtimeFeatureEnabled,
  ExecutionContextSchema,
  JobPayloadSchema,
  PolicySnapshotSchema,
  RunEventTypeSchema,
  UuidSchema,
  authorize,
  authorizeExecution,
  modelGovernanceFailureText,
  type ExecutionContext,
  type EmployeeExecutionSnapshot,
  type Job,
  type JobStatus,
  type RequestContext,
  type RunEventType,
  type ReviewContinuationInput,
  type ChangesetActionInput,
} from '@allrice/contracts';
import type postgres from 'postgres';

import { DataAccessError } from '../data.ts';
import {
  getDatabase,
  withDatabaseShortReadProjection,
} from '../core/client.ts';
import {
  mapDEntryNativeRunEvent,
  readDEntryNativeRunSnapshot,
  type NativeRunPublicationSource,
} from '../d-entry-native-execution.ts';
import { wakeNativeQuestionWaits } from '../task-native-wait.ts';
import { notifyJobReady } from './queue-ready.ts';
import { resumeManagedMcpConnections } from '../mcp-managed-connections.ts';
import {
  isTerminalJobStatus,
  isTerminalRunEventType,
  leaseDeadline,
  queueMaintenanceAction,
  queueStopCause,
  retryAvailableAt,
  type MaintenanceAction,
} from '../queue/policy.ts';
import {
  mapEvent,
  mapJob,
  mapRunSnapshot,
  type EventRow,
  type JobRow,
  type RunJobRow,
  type RunRow,
} from '../queue/row-mappers.ts';
import { resolveWorkspaceId } from '../workspace/service.ts';
import { freezeJobReceiptDrain } from '../queue/receipt-drain.ts';
import { ArtifactReviewError } from '../artifact-review.ts';
import { prepareReviewContinuation } from '../conversation/review-continuation.ts';
import { releaseConversationRuntimeTransaction } from '../conversation/conversation-runtime.ts';
import {
  admitQualityEnqueue,
  bindPlatformQualityCheck,
  assertExistingPlatformQualityBinding,
  isPlatformQualityJobAuthorized,
  platformQualityCompletionAllowed,
  type QualityBinding,
} from '../platform-quality.ts';
import { prepareChangesetAction } from '../changeset-service.ts';
import {
  RepairBindingSchema,
  admitPlatformRepairBinding,
  bindPlatformRepairTask,
  assertExistingRepairBinding,
  type RepairBinding,
} from '../platform-repair-authority.ts';
import { cancelRuntimeRootTransaction } from '../runtime-ledger/ledger.ts';
import { unboundedTaskDeadline } from '../task-runtime-policy.ts';
import {
  refreshTaskClock,
  refreshTaskClockForJob,
  recordTaskQuestion,
} from '../task-clock.ts';

export { queueMaintenanceAction } from '../queue/policy.ts';
export type { MaintenanceAction } from '../queue/policy.ts';

type TransactionSql = postgres.TransactionSql;
type JsonValue = Parameters<TransactionSql['json']>[0];

function toJsonValue(value: unknown): JsonValue {
  const serialized = JSON.stringify(value);
  return serialized === undefined
    ? null
    : (JSON.parse(serialized) as JsonValue);
}

interface PolicyRow {
  id: string;
  organization_id: string;
  subject_id: string;
  version: number;
  payload: {
    memberships?: unknown;
    grants?: unknown;
  };
  issued_at: Date;
  expires_at: Date;
}

export class QueueError extends Error {
  constructor(
    public readonly code:
      | 'not_found'
      | 'conflict'
      | 'lease_lost'
      | 'policy_denied'
      | 'cursor_invalid',
  ) {
    super(code);
  }
}

function requireUser(context: ResourcePrincipal) {
  if (context.actor.type !== 'user') {
    throw new DataAccessError('authentication_required');
  }
  return context.actor.id;
}

async function requireExecutionMembership(
  context: ResourcePrincipal,
  workspaceId: string,
  transaction?: TransactionSql,
) {
  const userId = requireUser(context);
  const permitted = context.memberships.some(
    (membership) =>
      membership.active &&
      membership.userId === userId &&
      membership.organizationId === context.organizationId &&
      (membership.workspaceId === null ||
        membership.workspaceId === workspaceId) &&
      (membership.role === 'admin' || membership.role === 'member'),
  );
  if (!permitted) {
    const sql = transaction ?? getDatabase();
    await sql`
      insert into allrice_audit_events (
        organization_id, workspace_id, actor_id, action, resource_type,
        resource_id, decision, reason, request_id
      ) values (
        ${context.organizationId}, ${workspaceId}, ${userId},
        'run.enqueue', 'run', null, 'denied',
        'member_or_admin_required', ${context.requestId}
      )
    `;
    throw new DataAccessError('authorization_denied');
  }
}

async function appendEvent(
  transaction: TransactionSql,
  input: {
    organizationId: string;
    workspaceId: string;
    runId: string;
    type: RunEventType;
    payload: unknown;
    internalReceipt?: true;
  },
) {
  RunEventTypeSchema.parse(input.type);
  if (isNativeModelReceipt(input.payload) && !input.internalReceipt)
    throw new QueueError('policy_denied');
  await transaction`
    select id from allrice_runs where id = ${input.runId} for update
  `;
  const terminal = await transaction<{ terminal: boolean }[]>`
    select exists (
      select 1 from allrice_run_events
      where run_id = ${input.runId}
        and event_type in ('run.succeeded', 'run.failed', 'run.canceled')
    ) as terminal
  `;
  if (terminal[0]?.terminal) {
    throw new QueueError('conflict');
  }
  const sequences = await transaction<{ sequence: number }[]>`
    select coalesce(max(sequence), -1)::integer + 1 as sequence
    from allrice_run_events where run_id = ${input.runId}
  `;
  const sequence = sequences[0]?.sequence ?? 0;
  const rows = await transaction<EventRow[]>`
    insert into allrice_run_events (
      organization_id, workspace_id, run_id, sequence, event_type, payload
    ) values (
      ${input.organizationId}, ${input.workspaceId}, ${input.runId},
      ${sequence}, ${input.type}, ${transaction.json(toJsonValue(input.payload))}
    )
    returning *
  `;
  const event = rows[0];
  if (!event) throw new Error('run event creation failed');
  if (!input.internalReceipt)
    await transaction`
    insert into allrice_employee_run_steps (
      organization_id, workspace_id, run_id, sequence, event_type, payload,
      occurred_at
    )
    select ${input.organizationId}, ${input.workspaceId}, ${input.runId},
      ${sequence}, ${input.type},
      ${transaction.json(toJsonValue(input.payload))}, ${event.occurred_at}
    where exists (
      select 1 from allrice_employee_runs where run_id = ${input.runId}
    )
    on conflict (run_id, sequence) do nothing
  `;
  return mapEvent(event);
}

async function audit(
  transaction: TransactionSql,
  input: {
    organizationId: string;
    workspaceId: string;
    actorId: string | null;
    action: string;
    resourceType: string;
    resourceId: string;
    decision: 'allowed' | 'denied' | 'recorded';
    reason: string;
    requestId: string | null;
    metadata?: Record<string, unknown>;
  },
) {
  await transaction`
    insert into allrice_audit_events (
      organization_id, workspace_id, actor_id, action, resource_type,
      resource_id, decision, reason, request_id, metadata
    ) values (
      ${input.organizationId}, ${input.workspaceId}, ${input.actorId},
      ${input.action}, ${input.resourceType}, ${input.resourceId},
      ${input.decision}, ${input.reason}, ${input.requestId},
      ${transaction.json(toJsonValue(input.metadata ?? {}))}
    )
  `;
}

function selectRunJobs(
  sql: ReturnType<typeof getDatabase> | TransactionSql,
  organizationId: string,
  workspaceId: string,
  runIds: readonly string[],
) {
  return sql<RunJobRow[]>`
    select
      r.*,
      j.id as job_id, j.status as job_status, j.idempotency_key,
      j.priority, j.attempt, j.max_attempts, j.available_at, j.timeout_at,
      j.payload, j.worker_id, j.lease_token, j.claimed_at, j.heartbeat_at,
      j.lease_expires_at, j.cancel_requested_at, j.cancel_reason,
      j.last_error_code, j.last_error_message,
      j.created_at as job_created_at, j.updated_at as job_updated_at,
      j.completed_at as job_completed_at
    from allrice_runs r
    join allrice_jobs j on j.run_id = r.id
    where r.id = any(${runIds.map((id) => UuidSchema.parse(id))}::uuid[])
      and r.organization_id = ${organizationId}
      and r.workspace_id = ${workspaceId}
  `;
}

async function selectRunJob(
  organizationId: string,
  workspaceId: string,
  runId: string,
) {
  const [row] = await selectRunJobs(
    getDatabase(),
    organizationId,
    workspaceId,
    [runId],
  );
  return row;
}

function authorizeRun(context: RequestContext, row: RunRow) {
  const decision = authorize(
    {
      type: 'run',
      id: row.id,
      organizationId: row.organization_id,
      workspaceId: row.workspace_id,
      ownerId: row.owner_id,
      visibility: row.visibility,
      archivedAt: null,
    },
    'resource:read',
    context,
  );
  if (!decision.allowed) throw new QueueError('not_found');
}

type EnqueueOptions = {
  repositoryMergeBinding?: RepositoryMergeBinding;
  repositoryBinding?: RepositoryActionBinding;
  repositoryReviewBinding?: RepositoryReviewBinding;
  technicalBinding?: TechnicalTaskBinding;
  qualityBinding?: QualityBinding;
  repairBinding?: RepairBinding;
  folderEventId?: string;
  skillBinding?: {
    installationId: string;
    skillVersionId: string;
    providerSnapshot: Record<string, unknown>;
  };
  employeeBinding?: {
    memoryContextStateV2?: RunMemoryContextV2State;
    employeeAssignmentId: string;
    employeeVersionId: string;
    sessionId: string;
    userMessageId: string;
    assistantMessageId: string;
    providerSnapshot: Record<string, unknown>;
    skillVersionIds: string[];
    skillBindings: unknown[];
    nativeSkills: unknown[];
    promptSnapshot: Record<string, unknown>;
    executionSnapshot: Omit<
      Extract<EmployeeExecutionSnapshot, { schemaVersion: 2 }>,
      'tenantContext' | 'createdAt'
    >;
  };
  conversationDelivery?: {
    sessionId: string;
    userMessageId: string;
    assistantMessageId: string;
    clientUserMessageId: string;
    message: string;
    requestedMode: 'auto' | 'steer' | 'follow_up';
    expectedTurnId?: string;
    expectedGeneration?: number;
    hasAttachments: boolean;
  };
  reviewContinuation?: ReviewContinuationInput;
  changesetAction?: ChangesetActionInput;
};
type RunAdmission =
  | { kind: 'browser'; context: RequestContext; manualRunId?: string }
  | {
      kind: 'native_once' | 'native_recurring';
      context: ResourcePrincipal;
      occurrenceId: string;
    }
  | { kind: 'maintenance_repair'; context: ResourcePrincipal }
  | { kind: 'maintenance_repository'; context: ResourcePrincipal };

/** Parsed and policy-checked by enqueueRunCore before its transaction starts. */
type ParsedEnqueueRun = {
  submission: z.infer<typeof CreateRunInputSchema>;
  options: EnqueueOptions;
  ownerId: string;
  workspaceId: string;
  taskPolicy: NonNullable<
    EnqueueOptions['employeeBinding']
  >['executionSnapshot']['taskRuntimePolicy'];
  instanceIdentity: {
    actor: ResourcePrincipal['actor'];
    organizationId: string;
    workspaceId: string;
  };
  availableAt: Date;
  timeoutAt: Date;
};

type RawEnqueueRunResult = {
  runId: string;
  jobId: string;
  created: boolean;
  delivery: 'immediate' | 'follow_up' | 'steer_pending';
  activeRunId: string | null;
};

export { freezeOfficeFirstDeliverySnapshot } from '../final-delivery-rollout.ts';
export async function enqueueRun(
  context: RequestContext,
  input: unknown,
  options: EnqueueOptions = {},
) {
  if (
    options.repairBinding?.frozen.version === 2 ||
    (options.repositoryBinding && 'version' in options.repositoryBinding)
  )
    throw new QueueError('policy_denied');
  return enqueueRunCore({ kind: 'browser', context }, input, options);
}
/** Server-only lane. Scope is reconstructed from the persisted grant, never
 * from a browser/model principal, and revalidated inside the enqueue Tx. */
export async function enqueueMaintenanceRepairRun(
  grantId: string,
  input: unknown,
  options: Required<
    Pick<
      EnqueueOptions,
      'employeeBinding' | 'repairBinding' | 'conversationDelivery'
    >
  >,
) {
  const b = RepairBindingSchema.parse(options.repairBinding);
  if (
    b.frozen.version !== 2 ||
    b.frozen.maintenance.grantId !== grantId ||
    Object.keys(options).some(
      (k) =>
        !['employeeBinding', 'repairBinding', 'conversationDelivery'].includes(
          k,
        ),
    )
  )
    throw new QueueError('policy_denied');
  const principal = await getDatabase().begin(async (tx) => {
    const [g] =
      await tx`select issuer_id from allrice_platform_maintenance_grants where id=${UuidSchema.parse(grantId)}`;
    if (!g) throw new DataAccessError('not_found');
    await assertMaintenanceGrant(tx, grantId, g.issuer_id);
    const { context: c } = await resolvePlatformPreviewContext(
      tx,
      { environment: 'platform', workspaceId: null, ownerId: g.issuer_id },
      g.issuer_id,
    );
    return {
      requestId: b.frozen.requestId,
      actor: { type: 'user' as const, id: g.issuer_id as string },
      organizationId: c.organization_id,
      workspaceId: c.workspace_id,
      memberships: [
        {
          id: c.membership_id,
          organizationId: c.organization_id,
          workspaceId: c.workspace_id,
          userId: g.issuer_id as string,
          role: c.role,
          active: true,
        },
      ],
    };
  });
  return enqueueRunCore(
    { kind: 'maintenance_repair', context: principal },
    input,
    options,
  );
}
/** Server-only existing queue lane for grant-authorized PR writes and GET-only reconciliation. */
export async function enqueueMaintenanceRepositoryRun(
  input: unknown,
  raw: unknown,
) {
  const b = MaintenanceRepositoryBindingSchema.parse(raw);
  const principal = await getDatabase().begin(async (tx) => {
    const [g] =
      await tx`select issuer_id from allrice_platform_maintenance_grants where id=${b.grantId}`;
    if (!g) throw new DataAccessError('not_found');
    if (b.request.action === 'publish')
      await assertMaintenanceGrant(tx, b.grantId, g.issuer_id);
    else await assertMaintenanceReconciliation(tx, b.grantId, g.issuer_id);
    const { context: c } = await resolvePlatformPreviewContext(
      tx,
      { environment: 'platform', workspaceId: null, ownerId: g.issuer_id },
      g.issuer_id,
    );
    return {
      requestId: b.request.requestId,
      actor: { type: 'user' as const, id: g.issuer_id as string },
      organizationId: c.organization_id,
      workspaceId: c.workspace_id,
      memberships: [
        {
          id: c.membership_id,
          organizationId: c.organization_id,
          workspaceId: c.workspace_id,
          userId: g.issuer_id as string,
          role: c.role,
          active: true,
        },
      ],
    };
  });
  return enqueueRunCore(
    { kind: 'maintenance_repository', context: principal },
    input,
    { repositoryBinding: b },
  );
}
async function prepareEnqueueRun(
  admission: RunAdmission,
  input: unknown,
  options: EnqueueOptions,
  transaction?: TransactionSql,
) {
  const context = admission.context;
  const submission = CreateRunInputSchema.parse(input);
  // Retired types must not create a queued job or fall back to an employee turn.
  if (
    submission.type === 'allrice.workflow.run' ||
    submission.type === 'allrice.experience.consolidate' ||
    'workflowBinding' in options ||
    options.employeeBinding?.executionSnapshot.workflowInvocation
  ) {
    throw new QueueError('policy_denied');
  }
  // A browser, model or ordinary privileged caller cannot turn a generic Run
  // into host authority. The future supervisor uses a separately bound lane.
  if (isDevReleaseControlType(submission.type))
    throw new QueueError('policy_denied');
  if (options.repositoryReviewBinding) {
    const b = RepositoryReviewBindingSchema.parse(
      options.repositoryReviewBinding,
    );
    const i = submission.input as Record<string, unknown>;
    if (
      Object.keys(options).some(
        (k) =>
          ![
            'repositoryReviewBinding',
            'employeeBinding',
            'conversationDelivery',
          ].includes(k),
      ) ||
      submission.type !== 'allrice.employee.run' ||
      !options.employeeBinding ||
      !options.conversationDelivery ||
      submission.maxAttempts !== 1 ||
      submission.availableAt ||
      submission.timeoutMs !== b.frozen.timeoutMs ||
      submission.idempotencyKey !==
        `platform-repository-review:${context.actor.id}:${b.frozen.requestId}` ||
      i.repositoryReviewRequestId !== b.frozen.requestId ||
      i.repositoryReviewInputDigest !== b.inputDigest ||
      Object.hasOwn(i, 'assistantConfiguration')
    )
      throw new QueueError('policy_denied');
  } else if (
    hasRepositoryReviewMarker({
      payload: { input: submission.input } as JobRow['payload'],
    })
  )
    throw new QueueError('policy_denied');
  if (submission.type === repositoryMergeJobType) {
    const b = RepositoryMergeBindingSchema.safeParse(
      options.repositoryMergeBinding,
    );
    if (
      !b.success ||
      submission.maxAttempts !== 1 ||
      submission.availableAt ||
      submission.timeoutMs !== b.data.timeoutMs ||
      submission.idempotencyKey !==
        `platform-repository-merge:${context.actor.id}:${b.data.request.requestId}` ||
      technicalDigest(submission.input) !==
        technicalDigest({
          requestId: b.data.request.requestId,
          inputDigest: b.data.inputDigest,
        }) ||
      Object.keys(options).some((k) => k !== 'repositoryMergeBinding')
    )
      throw new QueueError('policy_denied');
  } else if (options.repositoryMergeBinding)
    throw new QueueError('policy_denied');
  if (submission.type === repositoryPublicationJobType) {
    const b = RepositoryActionBindingSchema.safeParse(
      options.repositoryBinding,
    );
    if (
      !b.success ||
      submission.maxAttempts !== 1 ||
      submission.availableAt ||
      submission.timeoutMs !== b.data.timeoutMs ||
      submission.idempotencyKey !==
        `platform-repository:${context.actor.id}:${b.data.request.requestId}` ||
      technicalDigest(submission.input) !==
        technicalDigest({
          requestId: b.data.request.requestId,
          inputDigest: b.data.inputDigest,
        }) ||
      Object.keys(options).some((key) => key !== 'repositoryBinding')
    )
      throw new QueueError('policy_denied');
  } else if (options.repositoryBinding) throw new QueueError('policy_denied');
  if (options.repairBinding) {
    const b = RepairBindingSchema.parse(options.repairBinding);
    const i = submission.input as Record<string, unknown>;
    if (
      options.qualityBinding ||
      options.technicalBinding ||
      options.skillBinding ||
      options.reviewContinuation ||
      options.changesetAction ||
      options.folderEventId ||
      submission.type !== 'allrice.employee.run' ||
      !options.employeeBinding ||
      !options.conversationDelivery ||
      submission.maxAttempts !== 1 ||
      submission.availableAt ||
      submission.timeoutMs !== b.frozen.timeoutMs ||
      submission.idempotencyKey !==
        `platform-repair:${context.actor.id}:${b.frozen.requestId}` ||
      i.repairRequestId !== b.frozen.requestId ||
      i.repairInputDigest !== b.inputDigest ||
      Object.hasOwn(i, 'qualityRequestId') ||
      Object.hasOwn(i, 'qualityInputDigest')
    )
      throw new QueueError('policy_denied');
  }
  if (submission.type === platformTechnicalJobType) {
    const b = options.technicalBinding;
    if (
      !b ||
      submission.maxAttempts !== 1 ||
      submission.timeoutMs !== b.frozen.timeoutMs ||
      submission.availableAt ||
      submission.idempotencyKey !==
        `platform-technical:${context.actor.id}:${b.request.requestId}` ||
      technicalDigest(submission.input) !==
        technicalDigest({
          requestId: b.request.requestId,
          inputDigest: b.inputDigest,
        }) ||
      options.employeeBinding ||
      options.skillBinding ||
      options.conversationDelivery
    )
      throw new QueueError('policy_denied');
  } else if (options.technicalBinding) throw new QueueError('policy_denied');
  if (
    options.qualityBinding &&
    (submission.type !== 'allrice.employee.run' ||
      !options.employeeBinding ||
      !options.conversationDelivery ||
      submission.maxAttempts !== 1 ||
      submission.timeoutMs !== options.qualityBinding.frozen.timeoutMs ||
      submission.availableAt ||
      submission.idempotencyKey !==
        `platform-quality:${context.actor.id}:${options.qualityBinding.frozen.requestId}` ||
      (submission.input as { qualityRequestId?: unknown }).qualityRequestId !==
        options.qualityBinding.frozen.requestId ||
      (submission.input as { qualityInputDigest?: unknown })
        .qualityInputDigest !== options.qualityBinding.inputDigest)
  )
    throw new QueueError('policy_denied');
  const taskPolicy =
    options.employeeBinding?.executionSnapshot.schemaVersion === 2
      ? options.employeeBinding.executionSnapshot.taskRuntimePolicy
      : undefined;
  if (submission.timeoutMs === 0 && taskPolicy?.timeoutMs !== 0)
    throw new QueueError('policy_denied');
  const ownerId = requireUser(context);
  const workspaceId = await resolveWorkspaceId(
    context,
    submission.workspaceId,
    transaction,
  );
  await requireExecutionMembership(context, workspaceId, transaction);
  // Resource authority is shared with scheduled/folder work, whose context
  // uses correlation IDs rather than a browser login. Re-read its current
  // owner/membership/assignment; browser authentication stays at its entry.
  const instanceIdentity = {
    actor: context.actor,
    organizationId: context.organizationId,
    workspaceId,
  };
  const availableAt = submission.availableAt
    ? new Date(submission.availableAt)
    : new Date();
  const timeoutAt =
    submission.timeoutMs === 0
      ? unboundedTaskDeadline
      : new Date(
          Math.max(Date.now(), availableAt.getTime()) + submission.timeoutMs,
        );
  return {
    submission,
    options,
    ownerId,
    workspaceId,
    taskPolicy,
    instanceIdentity,
    availableAt,
    timeoutAt,
  };
}

async function enqueueRunCore(
  admission: RunAdmission,
  input: unknown,
  options: EnqueueOptions,
) {
  const context = admission.context;
  const browserContext = () => {
    if (admission.kind !== 'browser') throw new QueueError('policy_denied');
    return admission.context;
  };
  const parsed = await prepareEnqueueRun(admission, input, options);
  const {
    submission,
    ownerId,
    workspaceId,
    taskPolicy,
    instanceIdentity,
    availableAt,
    timeoutAt,
  } = parsed;
  const sql = getDatabase();
  const frozen = options.employeeBinding?.executionSnapshot;
  const personaTarget =
    frozen && options.employeeBinding
      ? {
          organizationId: context.organizationId,
          workspaceId,
          employeeId: frozen.employee.id,
          versionIds: [
            options.employeeBinding.employeeVersionId,
            ...(frozen.schemaVersion === 2 && frozen.persona
              ? [
                  frozen.persona.source.basis.employeeVersionId,
                  frozen.persona.source.engine.employeeVersionId,
                ]
              : []),
          ],
        }
      : undefined;
  const result = await employeePersonaAdmission(
    sql,
    personaTarget,
    (transaction) =>
      enqueueRunInTransaction(
        admission,
        {
          submission,
          options,
          ownerId,
          workspaceId,
          taskPolicy,
          instanceIdentity,
          availableAt,
          timeoutAt,
        },
        transaction,
      ),
  );
  const row =
    admission.kind !== 'browser'
      ? await selectRunJob(context.organizationId, workspaceId, result.runId)
      : null;
  if (admission.kind !== 'browser' && (!row || row.owner_id !== ownerId))
    throw new QueueError('not_found');
  return {
    run: row
      ? await mapPublicRunSnapshot(row)
      : await getRun(browserContext(), workspaceId, result.runId),
    created: result.created,
    delivery: result.delivery,
    activeRunId: result.activeRunId,
  };
}

/** Explicit human manual request. This retains the original browser policy
 * lane and requires its own transaction-local manual reservation, never a
 * native receipt or an ambient caller-selected employee binding. */
export async function enqueueManualAutomationRunInTransaction(
  transaction: TransactionSql,
  context: RequestContext,
  manualRunId: string,
  input: unknown,
  options: EnqueueOptions,
) {
  if (
    Object.keys(options).some(
      (k) => !['employeeBinding', 'conversationDelivery'].includes(k),
    ) ||
    !options.employeeBinding ||
    !options.conversationDelivery ||
    options.conversationDelivery.requestedMode !== 'follow_up'
  )
    throw new QueueError('policy_denied');
  const { assertManualAutomationQueueBinding } =
    await import('../automation-manual.ts');
  await assertManualAutomationQueueBinding(
    transaction,
    context,
    manualRunId,
    options.employeeBinding,
    options.conversationDelivery.clientUserMessageId,
  );
  const admission: RunAdmission = { kind: 'browser', context, manualRunId };
  const parsed = await prepareEnqueueRun(
    admission,
    input,
    options,
    transaction,
  );
  if (
    parsed.submission.type !== 'allrice.employee.run' ||
    parsed.workspaceId !== context.workspaceId ||
    parsed.submission.idempotencyKey !==
      `employee-message:${options.conversationDelivery.clientUserMessageId}`
  )
    throw new QueueError('policy_denied');
  return enqueueRunInTransaction(admission, parsed, transaction);
}

/** Internal ordinary-employee path; product dispatcher already owns the
 * occurrence and content lock order, and this same TX verifies it again. */
export async function enqueueNativeOnceRunInTransaction(
  transaction: TransactionSql,
  context: ResourcePrincipal,
  occurrenceId: string,
  input: unknown,
  options: EnqueueOptions,
) {
  return enqueueNativeScheduledRunInTransaction(
    transaction,
    context,
    occurrenceId,
    input,
    options,
    'native_once',
  );
}
export async function enqueueNativeRecurringRunInTransaction(
  transaction: TransactionSql,
  context: ResourcePrincipal,
  occurrenceId: string,
  input: unknown,
  options: EnqueueOptions,
) {
  return enqueueNativeScheduledRunInTransaction(
    transaction,
    context,
    occurrenceId,
    input,
    options,
    'native_recurring',
  );
}
async function enqueueNativeScheduledRunInTransaction(
  transaction: TransactionSql,
  context: ResourcePrincipal,
  occurrenceId: string,
  input: unknown,
  options: EnqueueOptions,
  kind: 'native_once' | 'native_recurring',
) {
  if (
    Object.keys(options).some(
      (k) => !['employeeBinding', 'conversationDelivery'].includes(k),
    ) ||
    !options.employeeBinding ||
    !options.conversationDelivery ||
    options.conversationDelivery.requestedMode !== 'follow_up'
  )
    throw new QueueError('policy_denied');
  const assertBinding =
    kind === 'native_once'
      ? (await import('../native-schedule-once-product.ts'))
          .assertNativeOnceQueueBinding
      : (await import('../native-schedule-recurring-product.ts'))
          .assertNativeRecurringQueueBinding;
  await assertBinding(
    transaction,
    context,
    occurrenceId,
    options.employeeBinding,
    options.conversationDelivery.clientUserMessageId,
  );
  const admission: RunAdmission = {
    kind,
    context,
    occurrenceId,
  };
  const parsed = await prepareEnqueueRun(
    admission,
    input,
    options,
    transaction,
  );
  if (
    parsed.submission.type !== 'allrice.employee.run' ||
    parsed.workspaceId !== context.workspaceId ||
    parsed.submission.idempotencyKey !==
      `employee-message:${options.conversationDelivery.clientUserMessageId}`
  )
    throw new QueueError('policy_denied');
  return enqueueRunInTransaction(admission, parsed, transaction);
}

/** Existing queue writes in the caller's transaction. This private core neither
 * opens a connection nor maps a Run through an uncommitted pool read. Admission
 * parsing and policy checks remain the responsibility of enqueueRunCore. */
async function enqueueRunInTransaction(
  admission: RunAdmission,
  parsed: ParsedEnqueueRun,
  transaction: TransactionSql,
): Promise<RawEnqueueRunResult> {
  const context = admission.context;
  const browserContext = () => {
    if (admission.kind !== 'browser') throw new QueueError('policy_denied');
    return admission.context;
  };
  const {
    submission,
    options,
    ownerId,
    workspaceId,
    taskPolicy,
    instanceIdentity,
  } = parsed;
  let { availableAt, timeoutAt } = parsed;
  // This is the 3.x enqueue lane, including internal automation producers and
  // idempotent retries. A 4.0 thread never falls back into this queue.
  const chatSessionId =
    options.employeeBinding?.sessionId ??
    options.conversationDelivery?.sessionId;
  if (chatSessionId)
    await assertChatExecutionGeneration(
      transaction,
      {
        organizationId: context.organizationId,
        workspaceId,
        ownerId,
        sessionId: chatSessionId,
      },
      '3.x',
    );
  if (
    admission.kind === 'maintenance_repair' ||
    admission.kind === 'maintenance_repository'
  ) {
    // Serialize before taking issuer/grant/attempt locks. In particular a
    // second start must never hold issuer SHARE while awaiting this mutex.
    await transaction`select pg_advisory_xact_lock(hashtext('allrice-central-maintenance-repair'))`;
    if (options.employeeBinding?.executionSnapshot.instance) {
      const { lockEmployeeInstanceAdmissionIdentity } =
        await import('../employees/employee-instances.ts');
      await lockEmployeeInstanceAdmissionIdentity(
        transaction,
        instanceIdentity,
      );
    }
    await transaction`select id from allrice_users where id=${ownerId} for no key update`;
  }
  await acquireDevAdmission(transaction);
  if (admission.kind === 'maintenance_repository') {
    const b = MaintenanceRepositoryBindingSchema.parse(
      options.repositoryBinding,
    );
    if (b.request.action === 'publish') {
      const g = await assertMaintenanceGrant(transaction, b.grantId, ownerId);
      timeoutAt = new Date(
        Math.min(timeoutAt.getTime(), Date.parse(g.frozen.expiresAt)),
      );
    } else
      await assertMaintenanceReconciliation(transaction, b.grantId, ownerId);
  }

  await transaction`
    select pg_advisory_xact_lock(
      hashtextextended(${`${context.organizationId}:${submission.idempotencyKey}`}, 0)
    )
  `;
  const execution = options.employeeBinding?.executionSnapshot;
  const legacyBrowserModule =
    admission.kind === 'browser' &&
    execution?.schemaVersion === 2 &&
    !!execution.moduleInvocation;
  if (legacyBrowserModule) {
    const { lockEmployeeInstanceAdmissionIdentity } =
      await import('../employees/employee-instances.ts');
    const { assertLegacyBrandMediaWriter } =
      await import('../d-entry-release-policy.ts');
    const browser = browserContext();
    // Bind the login before looking up an existing job or creating a Run.
    // Order the user lock before the rollout lock, as in release publication.
    await lockEmployeeInstanceAdmissionIdentity(transaction, {
      ...instanceIdentity,
      sessionId: browser.sessionId,
    });
    await assertLegacyBrandMediaWriter(browser, transaction);
  }
  const existing = await transaction<
    {
      id: string;
      run_id: string;
      workspace_id: string;
      owner_id: string;
      payload: { type?: unknown; input?: unknown };
    }[]
  >`
    select id, run_id, workspace_id, owner_id, payload from allrice_jobs
    where organization_id = ${context.organizationId}
      and idempotency_key = ${submission.idempotencyKey}
  `;
  if (existing[0]) {
    if (
      existing[0].workspace_id !== workspaceId ||
      existing[0].owner_id !== ownerId ||
      existing[0].payload.type !== submission.type ||
      (submission.type === platformTechnicalJobType ||
      submission.type === repositoryPublicationJobType ||
      submission.type === repositoryMergeJobType ||
      options.qualityBinding ||
      options.repairBinding ||
      options.repositoryReviewBinding
        ? technicalDigest(existing[0].payload.input) !==
          technicalDigest(submission.input)
        : JSON.stringify(existing[0].payload.input) !==
          JSON.stringify(submission.input))
    ) {
      throw new QueueError('conflict');
    }
    if (options.qualityBinding)
      await assertExistingPlatformQualityBinding(
        transaction,
        { ...browserContext(), workspaceId },
        existing[0].run_id,
        options.qualityBinding,
      );
    if (options.repairBinding)
      await assertExistingRepairBinding(
        transaction,
        { ...context, workspaceId },
        existing[0].run_id,
        options.repairBinding,
      );
    if (options.repositoryMergeBinding)
      await assertExistingRepositoryMerge(
        transaction,
        { ...browserContext(), workspaceId },
        existing[0].run_id,
        options.repositoryMergeBinding,
      );
    if (options.repositoryBinding)
      await assertExistingRepositoryAction(
        transaction,
        { ...context, workspaceId },
        existing[0].run_id,
        options.repositoryBinding,
      );
    if (options.repositoryReviewBinding)
      await assertExistingRepositoryReviewBinding(
        transaction,
        { ...browserContext(), workspaceId },
        existing[0].run_id,
        options.repositoryReviewBinding,
      );
    return {
      runId: existing[0].run_id,
      jobId: existing[0].id,
      created: false,
      delivery: 'immediate' as const,
      activeRunId: null as string | null,
    };
  }

  // Folder event authority takes user SHARE. Acquire the final user lock
  // before that branch so concurrent events cannot both upgrade SHARE.
  if (options.employeeBinding?.executionSnapshot.instance) {
    const { lockEmployeeInstanceAdmissionIdentity } =
      await import('../employees/employee-instances.ts');
    if (!legacyBrowserModule)
      await lockEmployeeInstanceAdmissionIdentity(
        transaction,
        instanceIdentity,
      );
    if (options.employeeBinding.executionSnapshot.content) {
      const { assertEmployeeContentAdmission } =
        await import('../employees/employee-runtime-content.ts');
      await assertEmployeeContentAdmission(
        transaction,
        instanceIdentity,
        options.employeeBinding.executionSnapshot.content,
      );
    }
  }
  if (options.employeeBinding?.promptSnapshot.referenceSelections) {
    // Final admission rechecks authority after the message transaction. Pins
    // cannot sneak through a department move or a source withdrawal.
    const {
      assertReferenceSelections,
      ReferenceRuntimeError,
      ReferenceSelectionUnavailableError,
    } = await import('../reference-runtime.ts');
    const rejected: string[] = [];
    for (const selection of ReferenceSelectionsSchema.parse(
      options.employeeBinding.promptSnapshot.referenceSelections,
    ).sort((a, b) => a.revisionId.localeCompare(b.revisionId))) {
      try {
        await assertReferenceSelections(
          instanceIdentity,
          [selection],
          transaction,
          true,
        );
      } catch (error) {
        if (!(error instanceof ReferenceRuntimeError)) throw error;
        rejected.push(selection.revisionId);
      }
    }
    if (rejected.length) throw new ReferenceSelectionUnavailableError(rejected);
    if (!options.employeeBinding.executionSnapshot.content)
      throw new QueueError('policy_denied');
  }
  // These locators come only from the existing, already-verified producer
  // admission. A copied persona marker in a browser binding is not proof.
  const employeeBinding = options.employeeBinding;
  let taskProducer: EmployeePersonaTask | undefined =
    employeeBinding &&
    (admission.kind === 'native_once' || admission.kind === 'native_recurring')
      ? {
          kind: admission.kind,
          id: admission.occurrenceId,
          sessionId: employeeBinding.sessionId,
          userMessageId: employeeBinding.userMessageId,
        }
      : employeeBinding && admission.kind === 'browser' && admission.manualRunId
        ? {
            kind: 'automation_manual',
            id: admission.manualRunId,
            sessionId: employeeBinding.sessionId,
            userMessageId: employeeBinding.userMessageId,
          }
        : undefined;
  if (options.folderEventId) {
    const { assertFolderTriggerMessage } =
      await import('../folder-triggers.ts');
    const binding = options.employeeBinding;
    if (!binding || !options.conversationDelivery)
      throw new QueueError('policy_denied');
    const attachments = await transaction<
      { object_id: string }[]
    >`select object_id from allrice_message_attachments where message_id=${binding.userMessageId} and organization_id=${context.organizationId} and workspace_id=${workspaceId}`;
    await assertFolderTriggerMessage(
      transaction,
      options.folderEventId,
      { ...browserContext(), workspaceId },
      binding.sessionId,
      options.conversationDelivery.clientUserMessageId,
      attachments.map((a) => a.object_id),
    );
    taskProducer = {
      kind: 'folder_event',
      id: options.folderEventId,
      sessionId: binding.sessionId,
      userMessageId: binding.userMessageId,
    };
  }
  if (options.employeeBinding) {
    if (options.employeeBinding.executionSnapshot.instance) {
      const { assertEmployeeInstanceAdmission } =
        await import('../employees/employee-instances.ts');
      const snapshot = options.employeeBinding.executionSnapshot.instance;
      if (
        snapshot.assignmentId !==
          options.employeeBinding.employeeAssignmentId ||
        snapshot.source.employeeVersionId !==
          options.employeeBinding.employeeVersionId
      )
        throw new QueueError('policy_denied');
      await assertEmployeeInstanceAdmission(
        transaction,
        instanceIdentity,
        options.employeeBinding.sessionId,
        snapshot,
        options.employeeBinding.executionSnapshot.persona,
        taskProducer,
      );
    }
    if (admission.kind === 'maintenance_repair') {
      if (!options.repairBinding || options.repairBinding.frozen.version !== 2)
        throw new QueueError('policy_denied');
      await admitPlatformRepairBinding(
        transaction,
        { ...context, workspaceId },
        options.employeeBinding.employeeAssignmentId,
        options.repairBinding,
      );
      const grant = await assertMaintenanceGrant(
        transaction,
        options.repairBinding.frozen.maintenance.grantId,
        ownerId,
      );
      if (taskPolicy?.authorizationExpiresAt !== grant.frozen.expiresAt)
        throw new QueueError('policy_denied');
      timeoutAt = new Date(
        Math.min(timeoutAt.getTime(), Date.parse(grant.frozen.expiresAt)),
      );
    } else
      await admitQualityEnqueue(
        transaction,
        { ...context, workspaceId },
        options.employeeBinding.employeeAssignmentId,
        options.qualityBinding,
        options.repairBinding,
        options.repositoryReviewBinding,
      );
    const { assertWorkbenchSession } = await import('../artifact-review.ts');
    await assertWorkbenchSession(
      transaction,
      { ...context, workspaceId },
      options.employeeBinding.sessionId,
      true,
    );
  }

  let delivery: 'immediate' | 'follow_up' | 'steer_pending' = 'immediate';
  let activeRunId: string | null = null;
  let expectedTurnId: string | null = null;
  let expectedGeneration: number | null = null;
  if (options.changesetAction && options.conversationDelivery) {
    const action = options.changesetAction;
    await prepareChangesetAction(
      transaction,
      { ...browserContext(), workspaceId },
      options.conversationDelivery.sessionId,
      action,
    );
    const duplicate =
      await transaction`select run_id from allrice_changeset_runs where organization_id=${context.organizationId} and workspace_id=${workspaceId} and actor_id=${ownerId} and artifact_id=${action.artifactId} and restore_of is not distinct from ${action.restoreOf}::uuid`;
    if (duplicate.length)
      throw new ArtifactReviewError('changeset_already_requested');
  }
  if (options.reviewContinuation && options.conversationDelivery) {
    await prepareReviewContinuation(
      transaction,
      { ...browserContext(), workspaceId },
      options.conversationDelivery.sessionId,
      options.reviewContinuation,
    );
    const feedbackId =
      options.reviewContinuation.kind === 'version_feedback'
        ? options.reviewContinuation.feedbackId
        : null;
    const prior =
      await transaction`select response_id from allrice_review_continuations
      where organization_id=${context.organizationId} and workspace_id=${workspaceId} and actor_id=${ownerId}
      and artifact_id=${options.reviewContinuation.artifactId} and kind=${options.reviewContinuation.kind}
      and feedback_id is not distinct from ${feedbackId}::uuid`;
    if (prior.length) throw new ArtifactReviewError('review_already_sent');
  }
  if (options.conversationDelivery) {
    const runtimeRows = await transaction<
      {
        state: string;
        active_run_id: string | null;
        active_turn_id: string | null;
        thread_generation: number;
      }[]
    >`
      select state, active_run_id, active_turn_id, thread_generation
      from allrice_conversation_runtimes
      where organization_id = ${context.organizationId}
        and workspace_id = ${workspaceId}
        and session_id = ${options.conversationDelivery.sessionId}
        and owner_id = ${ownerId}
      for update
    `;
    const runtime = runtimeRows[0];
    if (
      options.conversationDelivery.requestedMode === 'steer' &&
      (runtime?.state !== 'running' ||
        !runtime.active_run_id ||
        !runtime.active_turn_id ||
        runtime.active_turn_id !==
          options.conversationDelivery.expectedTurnId ||
        runtime.thread_generation !==
          options.conversationDelivery.expectedGeneration)
    )
      throw new ArtifactReviewError('input_turn_changed');
    // Admission is already serialized by the Session lock. A committed Run
    // owns this conversation even before the Worker creates/acquires its
    // native runtime. Include that startup window and released queue heads.
    const [pending] =
      runtime?.state === 'running' && runtime.active_run_id
        ? []
        : await transaction<{ run_id: string }[]>`
            select e.run_id from allrice_employee_runs e
            join allrice_runs r on r.id=e.run_id
            where e.organization_id=${context.organizationId}
              and e.workspace_id=${workspaceId}
              and e.session_id=${options.conversationDelivery.sessionId}
              and r.owner_id=${ownerId}
              and r.state in ('queued','running','waiting_approval')
            order by e.created_at,e.run_id limit 1`;
    activeRunId =
      runtime?.state === 'running'
        ? runtime.active_run_id
        : (pending?.run_id ?? null);
    if (activeRunId) {
      const exactTurn =
        runtime?.state === 'running' &&
        !options.conversationDelivery.hasAttachments &&
        options.conversationDelivery.requestedMode !== 'follow_up' &&
        runtime.active_turn_id !== null &&
        options.conversationDelivery.expectedTurnId ===
          runtime.active_turn_id &&
        options.conversationDelivery.expectedGeneration ===
          runtime.thread_generation;
      delivery = exactTurn ? 'steer_pending' : 'follow_up';
      expectedTurnId = exactTurn ? runtime!.active_turn_id : null;
      expectedGeneration = exactTurn ? runtime!.thread_generation : null;
      availableAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
      timeoutAt =
        submission.timeoutMs === 0
          ? unboundedTaskDeadline
          : new Date(availableAt.getTime() + submission.timeoutMs);
    }
  }
  // Authorization expiry is independent of an unlimited execution budget.
  const policyExpiresAt = new Date(
    availableAt.getTime() +
      Math.max(submission.timeoutMs, 3_600_000) +
      24 * 60 * 60 * 1000,
  );

  await transaction`select id from allrice_users where id = ${ownerId} for no key update`;
  const versions = await transaction<{ version: number }[]>`
    select coalesce(max(version), 0)::integer + 1 as version
    from allrice_policy_snapshots
    where organization_id = ${context.organizationId}
      and subject_id = ${ownerId}
  `;
  const policyVersion = versions[0]?.version ?? 1;
  const policies = await transaction<{ id: string }[]>`
    insert into allrice_policy_snapshots (
      organization_id, subject_id, version, payload, expires_at
    ) values (
      ${context.organizationId}, ${ownerId}, ${policyVersion},
      ${transaction.json(
        toJsonValue({
          memberships: context.memberships.filter(
            (membership) =>
              membership.organizationId === context.organizationId &&
              (membership.workspaceId === null ||
                membership.workspaceId === workspaceId),
          ),
          grants: [
            {
              resourceType: 'job',
              action: 'job:execute',
              workspaceId,
            },
            ...(options.employeeBinding
              ? ['storage_object', 'memory', 'chat_session'].map(
                  (resourceType) => ({
                    resourceType,
                    action: 'resource:read' as const,
                    workspaceId,
                  }),
                )
              : []),
            ...(options.employeeBinding
              ? [
                  {
                    resourceType: 'automation',
                    action: 'resource:write' as const,
                    workspaceId,
                  },
                ]
              : []),
          ],
        }),
      )},
      ${policyExpiresAt}
    )
    returning id
  `;
  const policy = policies[0];
  if (!policy) throw new Error('policy snapshot creation failed');
  const payload = JobPayloadSchema.parse({
    schemaVersion: 1,
    type: submission.type,
    input: submission.input,
  });
  const runs = await transaction<{ id: string }[]>`
    insert into allrice_runs (
      organization_id, workspace_id, owner_id, state, visibility,
      policy_snapshot_id, execution_spec, input, request_id
    ) values (
      ${context.organizationId}, ${workspaceId}, ${ownerId}, 'queued', 'private',
      ${policy.id},
      ${transaction.json(
        toJsonValue({
          schemaVersion: 1,
          handler: submission.type,
          employeeVersionId: options.employeeBinding?.employeeVersionId ?? null,
          skillVersionId: options.skillBinding?.skillVersionId ?? null,
          provider:
            options.skillBinding || options.employeeBinding ? 'codex' : null,
          skillVersionIds:
            options.employeeBinding?.skillVersionIds ?? undefined,
        }),
      )},
      ${transaction.json(toJsonValue(submission.input))}, ${context.requestId}
    )
    returning id
  `;
  const run = runs[0];
  if (!run) throw new Error('run creation failed');
  const jobs = await transaction<{ id: string }[]>`
    insert into allrice_jobs (
      organization_id, workspace_id, owner_id, run_id, status,
      idempotency_key, priority, max_attempts, available_at, timeout_at, payload
    ) values (
      ${context.organizationId}, ${workspaceId}, ${ownerId}, ${run.id}, 'queued',
      ${submission.idempotencyKey}, ${submission.priority},
      ${submission.maxAttempts}, ${availableAt}, ${taskPolicy && admission.kind !== 'maintenance_repair' ? unboundedTaskDeadline : timeoutAt},
      ${transaction.json(toJsonValue(payload))}
    )
    returning id
  `;
  const job = jobs[0];
  if (!job) throw new Error('job creation failed');
  await notifyJobReady(transaction, availableAt);
  if (options.repositoryMergeBinding) {
    await bindRepositoryMerge(
      transaction,
      { ...browserContext(), workspaceId },
      run.id,
      job.id,
      options.repositoryMergeBinding,
    );
    const [bound] = await transaction<
      JobRow[]
    >`select * from allrice_jobs where id=${job.id}`;
    if (!bound || !(await isRepositoryMergeJobAuthorized(transaction, bound)))
      throw new QueueError('policy_denied');
  }
  if (options.repositoryBinding) {
    await bindRepositoryAction(
      transaction,
      { ...context, workspaceId },
      run.id,
      job.id,
      options.repositoryBinding,
    );
    const [bound] = await transaction<
      JobRow[]
    >`select * from allrice_jobs where id=${job.id}`;
    if (!bound || !(await isRepositoryActionAuthorized(transaction, bound)))
      throw new QueueError('policy_denied');
  }
  if (options.technicalBinding) {
    await bindPlatformTechnicalTask(
      transaction,
      { ...browserContext(), workspaceId },
      run.id,
      job.id,
      options.technicalBinding,
    );
    const [boundJob] = await transaction<
      JobRow[]
    >`select * from allrice_jobs where id=${job.id}`;
    if (
      !boundJob ||
      !(await isPlatformTechnicalJobAuthorized(transaction, boundJob))
    )
      throw new QueueError('policy_denied');
  }
  if (taskPolicy) {
    if (taskPolicy.timeoutMs !== submission.timeoutMs)
      throw new QueueError('conflict');
    await transaction`insert into allrice_task_clocks(run_id,organization_id,workspace_id,policy)
      values(${run.id},${context.organizationId},${workspaceId},${transaction.json(toJsonValue(taskPolicy))})`;
  }
  if (options.changesetAction && options.conversationDelivery) {
    const action = options.changesetAction;
    await transaction`insert into allrice_changeset_runs(run_id,organization_id,workspace_id,session_id,actor_id,artifact_id,checksum,restore_of)
      values(${run.id},${context.organizationId},${workspaceId},${options.conversationDelivery.sessionId},${ownerId},${action.artifactId},${action.checksum},${action.restoreOf})`;
  }
  if (options.reviewContinuation && options.conversationDelivery) {
    const review = options.reviewContinuation;
    await transaction`insert into allrice_review_continuations
      (response_id,organization_id,workspace_id,session_id,actor_id,artifact_id,checksum,kind,feedback_id,run_id)
      values (${options.conversationDelivery.clientUserMessageId},${context.organizationId},${workspaceId},
        ${options.conversationDelivery.sessionId},${ownerId},${review.artifactId},${review.checksum},${review.kind},
        ${review.kind === 'version_feedback' ? review.feedbackId : null},${run.id})`;
  }
  if (options.conversationDelivery && delivery !== 'immediate') {
    await transaction`
      insert into allrice_conversation_followups (
        run_id, organization_id, workspace_id, session_id, owner_id,
        user_message_id, assistant_message_id, client_user_message_id,
        mode, state
      ) values (
        ${run.id}, ${context.organizationId}, ${workspaceId},
        ${options.conversationDelivery.sessionId}, ${ownerId},
        ${options.conversationDelivery.userMessageId},
        ${options.conversationDelivery.assistantMessageId},
        ${options.conversationDelivery.clientUserMessageId},
        ${delivery === 'steer_pending' ? 'steer_only' : 'follow_up'},
        'queued'
      )
    `;
    if (
      delivery === 'steer_pending' &&
      expectedTurnId !== null &&
      expectedGeneration !== null
    ) {
      const answersQuestion = options.conversationDelivery.message.startsWith(
        'allrice:user-question:v1:',
      );
      await transaction`
        insert into allrice_conversation_commands (
          organization_id, workspace_id, session_id, owner_id,
          followup_run_id, command_type, client_user_message_id,
          expected_generation, expected_turn_id, message, input_kind
        ) values (
          ${context.organizationId}, ${workspaceId},
          ${options.conversationDelivery.sessionId}, ${ownerId}, ${run.id},
          'steer', ${options.conversationDelivery.clientUserMessageId},
          ${expectedGeneration}, ${expectedTurnId},
          ${options.conversationDelivery.message},
          ${answersQuestion ? 'ask_user' : 'steer_current'}
        )
      `;
      // A parked question resumes from maintainQueue, so tick now.
      if (answersQuestion) await notifyJobReady(transaction);
    }
  }
  if (options.skillBinding) {
    await transaction`
      insert into allrice_skill_runs (
        run_id, organization_id, workspace_id, installation_id,
        skill_version_id, provider, provider_snapshot
      ) values (
        ${run.id}, ${context.organizationId}, ${workspaceId},
        ${options.skillBinding.installationId},
        ${options.skillBinding.skillVersionId}, 'codex',
        ${transaction.json(toJsonValue(options.skillBinding.providerSnapshot))}
      )
    `;
  }
  if (options.employeeBinding) {
    const officePolicyEligible =
      (admission.kind === 'browser' ||
        admission.kind === 'native_once' ||
        admission.kind === 'native_recurring') &&
      submission.type === 'allrice.employee.run' &&
      !!options.conversationDelivery &&
      !options.qualityBinding &&
      !options.repairBinding &&
      !options.repositoryReviewBinding &&
      !options.repositoryBinding &&
      !options.repositoryMergeBinding &&
      !options.technicalBinding &&
      !options.skillBinding &&
      runtimeFeatureEnabled('ALLRICE_WORKBENCH_ENABLED') &&
      options.employeeBinding.providerSnapshot.provider === 'dsh' &&
      options.employeeBinding.executionSnapshot.capabilitySnapshot.bindings.toolNames.includes(
        'workspace.export.create',
      );
    const executionSnapshot = EmployeeExecutionSnapshotSchema.parse({
      ...(await freezeDeliveryPolicy(transaction, {
        snapshot: options.employeeBinding.executionSnapshot,
        eligible: officePolicyEligible,
        scope: {
          organizationId: context.organizationId,
          workspaceId,
          ownerId,
          sessionId: options.employeeBinding.sessionId,
        },
      })),
      tenantContext: {
        organizationId: context.organizationId,
        workspaceId,
        actorId: ownerId,
        policySnapshotId: policy.id,
      },
      createdAt: new Date().toISOString(),
    });
    if (executionSnapshot.schemaVersion === 2 && executionSnapshot.modules) {
      const { assertFrozenBrandMediaModule } =
        await import('../brand-media/server-wiring.ts');
      await assertFrozenBrandMediaModule(transaction, executionSnapshot, {
        organizationId: context.organizationId,
        workspaceId,
        ownerId,
      });
    }
    const rawDocuments =
      options.employeeBinding.promptSnapshot.employeeDocuments;
    const hasPersonaDocument =
      rawDocuments &&
      typeof rawDocuments === 'object' &&
      'persona' in rawDocuments &&
      rawDocuments.persona !== undefined &&
      rawDocuments.persona !== '';
    if (
      hasPersonaDocument ||
      (executionSnapshot.schemaVersion === 2 && executionSnapshot.persona)
    ) {
      if (executionSnapshot.schemaVersion !== 2 || !executionSnapshot.persona)
        throw Error('employee_persona_snapshot_invalid');
      const { assertFrozenEmployeePersona } =
        await import('../employees/employee-documents.ts');
      const { EmployeePromptSnapshotSchema } =
        await import('@allrice/contracts');
      await assertFrozenEmployeePersona(
        transaction,
        executionSnapshot,
        EmployeePromptSnapshotSchema.parse(
          options.employeeBinding.promptSnapshot,
        ),
        {
          organizationId: context.organizationId,
          workspaceId,
          ownerId,
          assignmentId: options.employeeBinding.employeeAssignmentId,
          employeeVersionId: options.employeeBinding.employeeVersionId,
          sessionId: options.employeeBinding.sessionId,
          userMessageId: options.employeeBinding.userMessageId,
        },
        { phase: 'enqueue', task: taskProducer },
      );
    }
    const nativeExecutionBinding = await freezeChatRunExecutionBinding(
      transaction,
      {
        organizationId: context.organizationId,
        workspaceId,
        ownerId,
        sessionId: options.employeeBinding.sessionId,
        runId: run.id,
        employeeVersionId: options.employeeBinding.employeeVersionId,
        executionSnapshot,
      },
    );
    await transaction`
      insert into allrice_employee_runs (
        run_id, organization_id, workspace_id, owner_id,
        employee_assignment_id, employee_version_id, session_id,
        user_message_id, assistant_message_id, status, provider_snapshot,
        skill_bindings, native_skills, prompt_snapshot, execution_snapshot, native_execution_binding,
        created_at, memory_context_state
      ) values (
        ${run.id}, ${context.organizationId}, ${workspaceId}, ${ownerId},
        ${options.employeeBinding.employeeAssignmentId},
        ${options.employeeBinding.employeeVersionId},
        ${options.employeeBinding.sessionId},
        ${options.employeeBinding.userMessageId},
        ${options.employeeBinding.assistantMessageId}, 'queued',
        ${transaction.json(
          toJsonValue(options.employeeBinding.providerSnapshot),
        )},
        ${transaction.json(toJsonValue(options.employeeBinding.skillBindings))},
        ${transaction.json(toJsonValue(options.employeeBinding.nativeSkills))},
        ${transaction.json(toJsonValue(options.employeeBinding.promptSnapshot))},
        ${transaction.json(toJsonValue(executionSnapshot))},
        ${nativeExecutionBinding ? transaction.json(toJsonValue(nativeExecutionBinding)) : null},
        ${executionSnapshot.createdAt},
        ${
          executionSnapshot.schemaVersion === 2 &&
          executionSnapshot.persona?.source.task
            ? null
            : transaction.json(
                options.employeeBinding.memoryContextStateV2
                  ? RunMemoryContextV2StateSchema.parse(
                      options.employeeBinding.memoryContextStateV2,
                    )
                  : { schemaVersion: 1, pending: true },
              )
        }
      )
    `;
  }
  if (options.qualityBinding && options.employeeBinding) {
    await bindPlatformQualityCheck(
      transaction,
      { ...browserContext(), workspaceId },
      run.id,
      job.id,
      options.employeeBinding.sessionId,
      options.qualityBinding,
    );
  }
  if (options.repairBinding && options.employeeBinding)
    await bindPlatformRepairTask(
      transaction,
      { ...context, workspaceId },
      run.id,
      job.id,
      options.employeeBinding.sessionId,
      options.repairBinding,
    );
  if (options.repositoryReviewBinding && options.employeeBinding)
    await bindRepositoryReview(
      transaction,
      { ...browserContext(), workspaceId },
      run.id,
      job.id,
      options.employeeBinding.sessionId,
      options.repositoryReviewBinding,
    );
  if (options.employeeBinding?.promptSnapshot.companyAssets) {
    const { recordCompanyRunSelections } =
      await import('../company-run-assets.ts');
    await recordCompanyRunSelections(transaction, {
      organizationId: context.organizationId,
      workspaceId,
      ownerId,
      runId: run.id,
    });
  }
  await appendEvent(transaction, {
    organizationId: context.organizationId,
    workspaceId,
    runId: run.id,
    type: 'run.created',
    payload: {
      jobId: job.id,
      status: 'queued',
      availableAt: availableAt.toISOString(),
    },
  });
  await audit(transaction, {
    organizationId: context.organizationId,
    workspaceId,
    actorId: ownerId,
    action: 'run.enqueue',
    resourceType: 'run',
    resourceId: run.id,
    decision: 'allowed',
    reason: 'frozen_policy_snapshot',
    requestId: context.requestId,
    metadata: { jobId: job.id, policySnapshotId: policy.id },
  });
  return {
    runId: run.id,
    jobId: job.id,
    created: true,
    delivery,
    activeRunId,
  };
}

export async function getRun(
  context: RequestContext,
  workspaceIdInput: string,
  runId: string,
) {
  const workspaceId = await resolveWorkspaceId(context, workspaceIdInput);
  const row = await selectRunJob(context.organizationId, workspaceId, runId);
  if (!row) throw new QueueError('not_found');
  authorizeRun(context, row);
  return mapPublicRunSnapshot(row);
}

/** Project the same public Run/Job snapshots on the caller's read snapshot. */
export async function readWorkspaceRunSnapshots(
  tx: TransactionSql,
  context: RequestContext,
  requestedWorkspaceId: string,
  runIds: readonly string[],
) {
  if (!runIds.length)
    return new Map<string, ReturnType<typeof mapRunSnapshot>>();
  const workspaceId = await resolveWorkspaceId(
    context,
    requestedWorkspaceId,
    tx,
  );
  const rows = await selectRunJobs(
    tx,
    context.organizationId,
    workspaceId,
    runIds,
  );
  for (const row of rows) authorizeRun(context, row);
  const known = new Set(rows.map(({ id }) => id));
  if (runIds.some((id) => !known.has(id))) throw new QueueError('not_found');

  // Match readTerminalModelFailure on a set of native employee runs. Lateral
  // lookups use the per-Run event index and keep the wire error projection.
  const failed = rows
    .filter(({ error_code }) => error_code?.startsWith('DSH_'))
    .map(({ id }) => id);
  const evidence = failed.length
    ? await tx<{ run_id: string; payload: unknown }[]>`
      select er.run_id, terminal.payload from allrice_employee_runs er
      join allrice_jobs j on j.run_id=er.run_id
      left join lateral (
        select jsonb_build_object('source',e.payload->'source',
          'sourceEventType',e.payload->'sourceEventType','sourceEventId',e.payload->'sourceEventId',
          'conversationId',e.payload->'conversationId','messageId',e.payload->'messageId',
          'internalTask',e.payload->'internalTask',
          'nativePayload',jsonb_build_object('modelFailure',e.payload#>'{nativePayload,modelFailure}')) payload
        from allrice_run_events e
        where e.run_id=er.run_id and e.organization_id=er.organization_id
          and e.workspace_id=er.workspace_id and e.payload->>'source'='dsh'
          and coalesce(e.payload->'internalTask','null'::jsonb)='null'::jsonb
          and e.payload->>'conversationId'=er.session_id::text
          and e.payload->>'messageId'=er.assistant_message_id::text
          and e.payload->>'attempt'=j.attempt::text
          and e.payload->>'sourceEventType' in ('assistant/attempt','assistant/message','llm/retry','llm/retry-started')
        order by e.sequence desc limit 1
      ) terminal on true
      where er.run_id=any(${failed}::uuid[]) and er.organization_id=${context.organizationId}
        and er.workspace_id=${workspaceId} and er.session_id is not null
        and er.assistant_message_id is not null`
    : [];
  const byRun = new Map(
    evidence.map(({ run_id, payload }) => [run_id, payload]),
  );
  return new Map(
    rows.map((row) => {
      let failure: ModelFailure | null = null;
      if (byRun.has(row.id)) {
        const receipt = rootModelFailure(byRun.get(row.id));
        if (receipt && `DSH_${receipt.code}` === row.error_code)
          failure = receipt;
        else if (isModelFailureCode(row.error_code))
          failure = modelFailure(
            row.error_message,
            undefined,
            row.error_code!.slice(4),
          );
      }
      return [row.id, mapRunSnapshot(row, failure)];
    }),
  );
}

/** Shared detail and event reader. Operations requiring a Job use getRun. */
export async function getRunForRead(
  context: RequestContext,
  workspaceIdInput: string,
  runId: string,
  publicationSource?: (source: NativeRunPublicationSource) => void,
) {
  const workspaceId = await resolveWorkspaceId(context, workspaceIdInput);
  const row = await selectRunJob(context.organizationId, workspaceId, runId);
  if (row) {
    authorizeRun(context, row);
    return mapPublicRunSnapshot(row);
  }
  const native = await readDEntryNativeRunSnapshot(
    context,
    workspaceId,
    runId,
    publicationSource,
  );
  if (!native) throw new QueueError('not_found');
  return native;
}

async function mapPublicRunSnapshot(row: RunJobRow) {
  const failure = await readTerminalModelFailure(
    getDatabase(),
    {
      organizationId: row.organization_id,
      workspaceId: row.workspace_id,
      runId: row.id,
      attempt: row.attempt,
    },
    row.error_code,
    row.error_message,
  );
  return mapRunSnapshot(row, failure);
}

export async function listRunEvents(
  context: RequestContext,
  workspaceIdInput: string,
  runId: string,
  afterSequence = -1,
) {
  const run = await getRunForRead(context, workspaceIdInput, runId);
  if (!Number.isInteger(afterSequence) || afterSequence < -1) {
    throw new QueueError('cursor_invalid');
  }
  const sql = getDatabase();
  const rows = await sql<EventRow[]>`
    select * from allrice_run_events
    where organization_id = ${context.organizationId}
      and workspace_id = ${run.workspaceId}
      and run_id = ${run.id}
      and sequence > ${afterSequence}
      ${
        'generation' in run
          ? sql`and coalesce(payload->>'source', '') not in
          ('dsh-native-execution-evidence-v1','dsh-native-tool-operation-v1')`
          : sql``
      }
    order by sequence
  `;
  return 'generation' in run
    ? rows.map((row) => mapDEntryNativeRunEvent(row, run.threadId))
    : rows.map(mapEvent);
}

export async function cancelRun(
  context: RequestContext,
  workspaceIdInput: string,
  runId: string,
  input: unknown,
) {
  const cancellation = CancelRunInputSchema.parse(input);
  const workspaceId = await resolveWorkspaceId(context, workspaceIdInput);
  const snapshot = await getRun(context, workspaceId, runId);
  if (snapshot.ownerId !== requireUser(context)) {
    throw new QueueError('not_found');
  }
  const sql = getDatabase();
  await sql.begin(async (transaction) => {
    await requestRunCancellationTransaction(
      transaction,
      context,
      snapshot.id,
      cancellation.reason,
    );
  });
  return getRun(context, workspaceId, runId);
}

/** Shared durable cancellation; callers must authorize the run owner. */
export async function requestRunCancellationTransaction(
  transaction: TransactionSql,
  context: RequestContext,
  runId: string,
  reason: string,
  ignoreTerminal = false,
) {
  return requestCancellationTransaction(
    transaction,
    runId,
    reason,
    {
      actorId: requireUser(context),
      requestId: context.requestId,
    },
    ignoreTerminal,
  );
}

/** Internal platform operation, after its caller has authorized the affected
 * employee/deployment. Never impersonate a tenant user in the cancellation audit. */
export async function requestEmployeeAccessCancellationTransaction(
  transaction: TransactionSql,
  runId: string,
  reason: string,
  actor: {
    actorId: string | null;
    requestId: string | null;
    actorLabel?: string;
  },
) {
  return requestCancellationTransaction(
    transaction,
    runId,
    reason,
    actor,
    true,
    true,
    true,
  );
}

async function requestCancellationTransaction(
  transaction: TransactionSql,
  runId: string,
  reason: string,
  actor: {
    actorId: string | null;
    requestId: string | null;
    actorLabel?: string;
  },
  ignoreTerminal: boolean,
  nonBlocking = false,
  revokeCompletedReview = false,
) {
  await lockRootCreation(transaction, runId, nonBlocking);
  // The persistent root cutoff precedes Job cancellation and native drain.
  await cancelRuntimeRootTransaction(
    transaction,
    runId,
    randomUUID(),
    'user_request',
    nonBlocking,
  );
  const rows = await transaction<JobRow[]>`
      select * from allrice_jobs where run_id = ${runId} for update ${nonBlocking ? transaction`nowait` : transaction``}
    `;
  const job = rows[0];
  if (!job) throw new QueueError('not_found');
  if (job.status === 'canceled') return;
  // Explicit employee revocation also invalidates completed review authority.
  // Preserve the succeeded history; later reassignment cannot clear this mark.
  const revokeResult =
    revokeCompletedReview &&
    job.status === 'succeeded' &&
    hasRepositoryReviewMarker(job);
  if (isTerminalJobStatus(job.status) && !revokeResult) {
    if (ignoreTerminal) return;
    throw new QueueError('conflict');
  }
  await transaction`
      update allrice_jobs
      set cancel_requested_at = coalesce(cancel_requested_at, now()),
          cancel_reason = coalesce(cancel_reason, ${reason}), updated_at = now()
      where id = ${job.id}
    `;
  // Freeze the first stop before a later clock refresh or second request. A
  // queued/claimed Job has no executing handler and needs no receipt lease.
  if (!revokeResult)
    await retainStopReceiptLease(
      transaction,
      {
        ...job,
        cancel_requested_at: job.cancel_requested_at ?? new Date(),
      },
      queueStopCause(job, new Date()) ?? 'cancel',
    );
  await audit(transaction, {
    organizationId: job.organization_id,
    workspaceId: job.workspace_id,
    actorId: actor.actorId,
    action: 'run.cancel.request',
    resourceType: 'run',
    resourceId: runId,
    decision: 'allowed',
    reason: reason,
    requestId: actor.requestId,
    metadata: {
      jobId: job.id,
      status: job.status,
      ...(revokeResult ? { resultAuthorityRevoked: true } : {}),
      ...(actor.actorLabel ? { actorLabel: actor.actorLabel } : {}),
    },
  });
}

export async function claimNextJob(workerIdInput: string, leaseMs: number) {
  const workerId = UuidSchema.parse(workerIdInput);
  const leaseToken = randomUUID();
  const sql = getDatabase();
  const row = await sql.begin(async (transaction) => {
    if (!(await devAdmissionOpen(transaction))) return null;
    // Preserve one PostgreSQL scan instant at microsecond precision. Both the
    // result and bound parameters must use text: the driver's timestamptz
    // parser/serializer otherwise round-trips through millisecond JS Dates.
    const [scanClock] = await transaction<
      { now: string }[]
    >`select clock_timestamp()::text as now`;
    const scanNow = scanClock!.now;
    const rows = await transaction<JobRow[]>`
      select candidate.* from allrice_jobs candidate
      where candidate.status = 'queued'
        and exists(select 1 from allrice_users u where u.id=candidate.owner_id and u.status='active')
        and not exists (
          select 1 from allrice_employee_runs e
          join allrice_chat_sessions s on s.id=e.session_id
            and s.organization_id=e.organization_id and s.workspace_id=e.workspace_id
            and s.owner_id=e.owner_id
          where e.run_id=candidate.run_id and s.execution_generation<>'3.x'
        )
        and coalesce(candidate.payload->>'type','') not like 'allrice.platform.dev.%'
        and (candidate.available_at <= ${scanNow}::text::timestamptz or exists (
          -- A terminal Run may never have acquired its runtime, or an older
          -- parked handler may have retained its projection after stopping.
          -- A receipt alone is insufficient: an owned Job must still await
          -- native release, even if its lease has already expired.
          select 1 from allrice_conversation_followups f
          where f.run_id=candidate.run_id and f.mode='follow_up' and f.state='queued'
            and not exists (select 1 from allrice_conversation_runtimes runtime
              where runtime.session_id=f.session_id and runtime.state='running'
                and not exists (select 1 from allrice_runs terminal
                  join allrice_jobs finished on finished.run_id=terminal.id
                    and finished.organization_id=terminal.organization_id
                    and finished.workspace_id=terminal.workspace_id and finished.owner_id=terminal.owner_id
                  where terminal.id=runtime.active_run_id
                    and terminal.organization_id=runtime.organization_id
                    and terminal.workspace_id=runtime.workspace_id and terminal.owner_id=runtime.owner_id
                    and terminal.state in ('succeeded','failed','canceled')
                    and finished.status in ('succeeded','failed','dead_letter','canceled')
                    and finished.completed_at is not null
                    and finished.worker_id is null and finished.lease_token is null
                    and finished.claimed_at is null and finished.heartbeat_at is null
                    and finished.lease_expires_at is null))
            and not exists (
              select 1 from allrice_employee_runs e
              join allrice_runs r on r.id=e.run_id
              left join allrice_conversation_followups earlier on earlier.run_id=e.run_id
              where e.session_id=f.session_id and e.run_id<>f.run_id
                and r.state not in ('succeeded','failed','canceled')
                and (earlier.run_id is null or earlier.state in ('released','running')
                  or (earlier.mode='follow_up' and earlier.state='queued'
                    and (earlier.created_at,earlier.run_id)<(f.created_at,f.run_id)))
            )
        ))
        and candidate.timeout_at > ${scanNow}::text::timestamptz
        and candidate.cancel_requested_at is null
        and not exists (select 1 from allrice_conversation_followups f where f.run_id=candidate.run_id and f.mode='steer_only')
      order by (
        select count(*) from allrice_jobs active
        where active.organization_id = candidate.organization_id
          and active.status in ('claimed', 'running', 'waiting_approval')
      ) asc,
      candidate.priority desc, candidate.available_at,
      candidate.created_at, candidate.id
      for update skip locked
      limit 1
    `;
    const job = rows[0];
    if (!job) return null;
    await transaction`update allrice_conversation_followups
      set state='released',released_at=now() where run_id=${job.run_id} and mode='follow_up' and state='queued'`;
    const [claimClock] = await transaction<
      { now: Date }[]
    >`select clock_timestamp() as now`;
    const now = claimClock!.now;
    if (job.timeout_at <= now) throw new QueueError('lease_lost');
    const expiresAt = leaseDeadline(leaseMs, now);
    const claimed = await transaction<JobRow[]>`
      update allrice_jobs
      set status = 'claimed', attempt = attempt + 1,
          worker_id = ${workerId}, lease_token = ${leaseToken},
          claimed_at = ${now}, heartbeat_at = ${now},
          lease_expires_at = ${expiresAt}, updated_at = ${now}
      where id = ${job.id}
      returning *
    `;
    return claimed[0] ?? null;
  });
  return row ? mapJob(row) : null;
}

/** Only this Run/attempt/message's already committed complete public body can
 * survive an authorization loss. A delta, old attempt or arbitrary completed
 * marker is never proof that a different terminal answer/citation was public. */
async function committedEmployeeReply(
  transaction: TransactionSql,
  job: JobRow,
  messageId: string,
) {
  const [reply] = await transaction<{ payload: Record<string, unknown> }[]>`
    select payload from allrice_run_events
    where run_id=${job.run_id} and organization_id=${job.organization_id}
      and workspace_id=${job.workspace_id}
      and event_type in ('assistant.text.delta','assistant.text.completed')
      and payload->>'messageId'=${messageId}
      and payload->>'attempt'=${String(job.attempt)}
      and (event_type='assistant.text.completed' or
        (payload->>'sourceEventType'='assistant/message' and payload->>'textMode'='replace'))
    order by sequence desc limit 1`;
  const native = reply?.payload.nativePayload as
    { contentTypes?: unknown; interrupted?: unknown } | undefined;
  if (
    typeof reply?.payload.text !== 'string' ||
    !reply.payload.text.trim() ||
    native?.interrupted === true ||
    (Array.isArray(native?.contentTypes) &&
      native.contentTypes.includes('tool-call'))
  )
    return null;
  return {
    text: reply.payload.text,
    citations: Array.isArray(reply.payload.citations)
      ? reply.payload.citations.flatMap((citation) => {
          const parsed = ChatCitationSchema.safeParse(citation);
          return parsed.success ? [parsed.data] : [];
        })
      : [],
  };
}

async function transitionTerminal(
  transaction: TransactionSql,
  job: JobRow,
  input: {
    jobStatus: 'failed' | 'dead_letter' | 'canceled' | 'succeeded';
    runStatus: 'failed' | 'canceled' | 'succeeded';
    eventType: 'run.failed' | 'run.canceled' | 'run.succeeded';
    code?: string;
    message?: string;
    modelFailure?: ModelFailure | null;
    result?: unknown;
    skipMemorySourceCapture?: boolean;
    payload: Record<string, unknown>;
  },
) {
  await settleManagedBrowserTasksForJobAttempt(transaction, job, {
    status: input.jobStatus === 'canceled' ? 'canceled' : 'failed',
    errorCode:
      input.jobStatus === 'canceled'
        ? 'BROWSER_PARENT_RUN_CANCELED'
        : input.jobStatus === 'succeeded'
          ? 'BROWSER_PARENT_JOB_COMPLETED_WITH_ACTIVE_TASK'
          : input.code === 'JOB_TIMEOUT'
            ? 'BROWSER_PARENT_JOB_TIMEOUT'
            : 'BROWSER_PARENT_JOB_FAILED',
  });
  await transaction`
    update allrice_jobs
    set status = ${input.jobStatus}, worker_id = null, lease_token = null,
        claimed_at = null, heartbeat_at = null, lease_expires_at = null,
        last_error_code = ${input.code ?? null},
        last_error_message = ${input.message ?? null},
        updated_at = now(), completed_at = now()
    where id = ${job.id}
  `;
  await transaction`
    update allrice_runs
    set state = ${input.runStatus}, result = ${
      input.result === undefined
        ? null
        : transaction.json(toJsonValue(input.result))
    }, error_code = ${input.code ?? null}, error_message = ${
      input.message ?? null
    }, updated_at = now(), completed_at = now()
    where id = ${job.run_id}
  `;
  // A finished Run, stopped ones included, can no longer take an answer.
  await transaction`update allrice_task_questions set pending=false where run_id=${job.run_id} and pending`;
  if (input.runStatus === 'canceled')
    await closeNativeRunQuestions(transaction, job.run_id);
  await refreshTaskClock(transaction, job.run_id);
  await transaction`
    update allrice_conversation_followups
    set state = ${input.runStatus === 'succeeded' ? 'consumed' : 'canceled'},
        consumed_at = ${input.runStatus === 'succeeded' ? new Date() : null}
    where run_id = ${job.run_id} and state in ('released', 'running')
  `;
  const employeeRuns = await transaction<
    { assistant_message_id: string; prompt_snapshot: unknown }[]
  >`
    update allrice_employee_runs
    set status = ${input.runStatus}, error_code = ${input.code ?? null},
        error_message = ${input.message ?? null}, completed_at = now()
    where run_id = ${job.run_id}
    returning assistant_message_id, prompt_snapshot
  `;
  if (!input.skipMemorySourceCapture)
    await markMemorySourcePending(transaction, job.run_id);
  const employeeRun = employeeRuns[0];
  if (employeeRun) {
    const result =
      input.result && typeof input.result === 'object'
        ? (input.result as Record<string, unknown>)
        : {};
    const prompt =
      employeeRun.prompt_snapshot &&
      typeof employeeRun.prompt_snapshot === 'object'
        ? (employeeRun.prompt_snapshot as Record<string, unknown>)
        : {};
    const memories = Array.isArray(prompt.memories) ? prompt.memories : [];
    const memoryCitations = memories.flatMap((memory) => {
      if (!memory || typeof memory !== 'object') return [];
      const item = memory as Record<string, unknown>;
      return typeof item.id === 'string' && typeof item.content === 'string'
        ? [
            {
              type: 'memory',
              id: item.id,
              label: item.content.slice(0, 120),
            },
          ]
        : [];
    });
    const executionCitations = Array.isArray(result.citations)
      ? result.citations.flatMap((citation) => {
          const parsed = ChatCitationSchema.safeParse(citation);
          return parsed.success ? [parsed.data] : [];
        })
      : [];
    const citations = [...executionCitations, ...memoryCitations].filter(
      (citation, index, values) =>
        values.findIndex(
          (candidate) =>
            candidate.type === citation.type && candidate.id === citation.id,
        ) === index,
    );
    const failureText =
      (input.modelFailure
        ? modelFailureText(input.modelFailure.category, job.run_id)
        : null) ??
      modelGovernanceFailureText(input.code) ??
      personalWorkflowHistoryFailureText(input.code, input.message) ??
      (input.code === 'SKILL_ARTIFACT_MISSING'
        ? 'Rice 暂时无法使用已引用的 Skill：Skill 文件在本地存储中缺失。请重新安装或刷新该 Skill 后重试。'
        : input.code === 'SKILL_ARTIFACT_MISMATCH' ||
            input.code === 'SKILL_ARTIFACT_INVALID'
          ? 'Rice 暂时无法使用已引用的 Skill：Skill 文件校验失败。请重新安装或刷新该 Skill 后重试。'
          : 'Rice 暂时无法完成这次请求，请稍后重试。');
    // Native DSH may already have delivered a complete message before the
    // final operation/accounting check fails. Keep that reply without changing
    // the failed Run status. Never recover a delta fragment or an older attempt.
    const retainedReply =
      input.runStatus === 'failed'
        ? ((
            await committedEmployeeReply(
              transaction,
              job,
              employeeRun.assistant_message_id,
            )
          )?.text ?? null)
        : null;
    const text =
      input.runStatus === 'succeeded' && typeof result.answer === 'string'
        ? result.answer
        : input.runStatus === 'canceled'
          ? 'Rice 的这次执行已取消。'
          : (retainedReply ?? failureText);
    const warning = ChatMessageContentSchema.shape.budgetWarning.safeParse(
      input.runStatus === 'succeeded' &&
        result.budgetWarning &&
        typeof result.budgetWarning === 'object'
        ? (result.budgetWarning as Record<string, unknown>).code
        : undefined,
    );
    await transaction`
      update allrice_messages
      set content = ${transaction.json(
        toJsonValue({
          text,
          citations,
          ...(input.modelFailure
            ? { modelFailureCategory: input.modelFailure.category }
            : {}),
          ...(warning.success && warning.data
            ? { budgetWarning: warning.data }
            : {}),
        }),
      )},
          status = ${input.runStatus === 'succeeded' ? 'completed' : 'failed'},
          error_code = ${input.code ?? null}, completed_at = now()
      where id = ${employeeRun.assistant_message_id}
    `;
  }
  await appendEvent(transaction, {
    organizationId: job.organization_id,
    workspaceId: job.workspace_id,
    runId: job.run_id,
    type: input.eventType,
    payload: input.payload,
  });
  // The locked Job/Run is now terminal. A parked segment cleared its Job lease
  // while retaining its runtime owner; a resumed claim may also have changed
  // workers before acquiring that runtime. Release the same Run's projection
  // using its locked owner, never an owner already acquired by a newer Run.
  const [conversation] = await transaction<
    { session_id: string; worker_id: string }[]
  >`
      select c.session_id,c.worker_id from allrice_conversation_runtimes c
      join allrice_employee_runs e on e.session_id=c.session_id
        and e.organization_id=c.organization_id and e.workspace_id=c.workspace_id and e.owner_id=c.owner_id
      where e.run_id=${job.run_id} and c.organization_id=${job.organization_id} and c.workspace_id=${job.workspace_id}
        and c.state='running' and c.active_run_id=${job.run_id}
      for update of c`;
  if (conversation)
    await releaseConversationRuntimeTransaction(transaction, {
      organizationId: job.organization_id,
      workspaceId: job.workspace_id,
      sessionId: conversation.session_id,
      runId: job.run_id,
      workerId: conversation.worker_id,
      outcome:
        input.runStatus === 'succeeded'
          ? 'idle'
          : input.runStatus === 'canceled'
            ? 'interrupted'
            : 'error',
      ...(input.code ? { errorCode: input.code } : {}),
    });
}

/** Queue and authority polling share the same durable cutoff. */
async function retainStopReceiptLease(
  transaction: TransactionSql,
  job: JobRow,
  cause: 'cancel' | 'timeout',
  leaseMs?: number,
) {
  const deadline = await freezeJobReceiptDrain(
    transaction,
    job,
    cause,
    leaseMs,
  );
  await cancelRuntimeRootTransaction(
    transaction,
    job.run_id,
    randomUUID(),
    (job.drain_reason ?? cause) === 'timeout'
      ? 'budget_exhausted'
      : 'user_request',
  );
  return deadline;
}

const technicalRevocationReason = 'platform_technical_auth_revoked';

function isTechnicalRevocationStop(job: JobRow) {
  // A public cancellation can supply arbitrary reason text. Only heartbeat
  // writes the paired failure code while freezing this internal stop.
  return (
    job.cancel_reason === technicalRevocationReason &&
    job.last_error_code === 'PLATFORM_TECHNICAL_AUTH_REVOKED'
  );
}

function transitionUnauthorizedTechnicalJob(
  transaction: TransactionSql,
  job: JobRow,
  drainDisposition?: 'worker_returned' | 'receipt_window_closed',
) {
  return transitionTerminal(transaction, job, {
    jobStatus: 'failed',
    runStatus: 'failed',
    eventType: 'run.failed',
    code: 'PLATFORM_TECHNICAL_AUTH_REVOKED',
    message: 'Platform technical execution is no longer authorized',
    payload: {
      code: 'PLATFORM_TECHNICAL_AUTH_REVOKED',
      ...(drainDisposition ? { drainDisposition } : {}),
    },
  });
}

async function transitionStoppedJob(
  transaction: TransactionSql,
  job: JobRow,
  cause: 'cancel' | 'timeout',
  disposition: 'worker_returned' | 'receipt_window_closed',
) {
  if (cause === 'cancel' && isTechnicalRevocationStop(job)) {
    await transitionUnauthorizedTechnicalJob(transaction, job, disposition);
  } else if (cause === 'cancel') {
    await transitionTerminal(transaction, job, {
      jobStatus: 'canceled',
      runStatus: 'canceled',
      eventType: 'run.canceled',
      payload: {
        reason: job.cancel_reason ?? 'user_requested',
        drainDisposition: disposition,
      },
    });
  } else {
    await transitionTerminal(transaction, job, {
      jobStatus: 'failed',
      runStatus: 'failed',
      eventType: 'run.failed',
      code: 'JOB_TIMEOUT',
      message: 'Job execution timed out',
      payload: { code: 'JOB_TIMEOUT', drainDisposition: disposition },
    });
  }
}

/** No terminal/usage/physical-stop proof is implied by asking the handler to
 * abort. The still-live original lease accepts only existing-call receipts. */
async function stopJobOrDrain(
  transaction: TransactionSql,
  job: JobRow,
  cause: 'cancel' | 'timeout',
  leaseMs?: number,
) {
  const deadline = await retainStopReceiptLease(
    transaction,
    job,
    cause,
    leaseMs,
  );
  if (!deadline)
    await transitionStoppedJob(
      transaction,
      job,
      cause,
      'receipt_window_closed',
    );
  return {
    active: false as const,
    canceled: cause === 'cancel' && !isTechnicalRevocationStop(job),
    draining: !!deadline,
    drainDeadlineAt: deadline?.toISOString(),
  };
}

/** Called only after the owning handler and its event flush returned. Native
 * stopped/usage receipts remain independent durable facts, never fabricated. */
export async function finishJobDrain(input: {
  workerId: string;
  jobId: string;
  leaseToken: string;
}) {
  const workerId = UuidSchema.parse(input.workerId),
    jobId = UuidSchema.parse(input.jobId),
    leaseToken = UuidSchema.parse(input.leaseToken);
  return getDatabase().begin(async (transaction) => {
    const job = await lockedLeasedJob(transaction, workerId, jobId, leaseToken);
    const cause = queueStopCause(job, new Date());
    if (!cause) return { finalized: false };
    await transitionStoppedJob(transaction, job, cause, 'worker_returned');
    await assertLockedLeaseCurrent(transaction, job);
    return { finalized: true };
  });
}

async function settleManagedBrowserTasksForJobAttempt(
  transaction: TransactionSql,
  job: Pick<JobRow, 'id' | 'organization_id' | 'workspace_id' | 'attempt'>,
  input: {
    status: 'failed' | 'canceled';
    errorCode: string;
  },
) {
  await transaction`
    update allrice_managed_browser_tasks
    set status = ${input.status},
        started_at = case
          when ${input.status} = 'failed' then coalesce(started_at, created_at)
          else started_at
        end,
        error_code = ${input.errorCode},
        completed_at = coalesce(completed_at, now())
    where organization_id = ${job.organization_id}
      and workspace_id = ${job.workspace_id}
      and job_id = ${job.id}
      and job_attempt = ${job.attempt}
      and status in ('queued', 'running')
  `;
}

export interface ClaimedExecution {
  context: ExecutionContext;
  job: Job;
  payload: ReturnType<typeof JobPayloadSchema.parse>;
}

async function lockActiveLegacyJobOwner(tx: TransactionSql, jobId: string) {
  const [owner] = await tx<{ status: string }[]>`
    select u.status from allrice_jobs j join allrice_users u on u.id=j.owner_id
    where j.id=${jobId} for share of u nowait`;
  return owner?.status === 'active';
}

export async function startClaimedJob(
  workerIdInput: string,
  jobIdInput: string,
  leaseTokenInput: string,
): Promise<ClaimedExecution | null> {
  const workerId = UuidSchema.parse(workerIdInput);
  const jobId = UuidSchema.parse(jobIdInput);
  const leaseToken = UuidSchema.parse(leaseTokenInput);
  const sql = getDatabase();
  let retryOnceLock = false;
  const result = await employeeAccessTransaction(
    sql,
    async (transaction) => {
      if (!(await devAdmissionOpen(transaction))) return null;
      const once = await lockNativeOnceJobAdmission(transaction, jobId);
      const activeOwner =
        once.scheduled || (await lockActiveLegacyJobOwner(transaction, jobId));
      retryOnceLock = once.scheduled;
      if (once.scheduled) await lockRootCreation(transaction, once.runId, true);
      await refreshTaskClockForJob(transaction, jobId);
      const jobs = await transaction<JobRow[]>`
      select * from allrice_jobs where id = ${jobId} for update ${once.scheduled ? transaction`nowait` : transaction``}
    `;
      const [startClock] = await transaction<
        { now: Date }[]
      >`select clock_timestamp() as now`;
      const now = startClock!.now;
      const job = jobs[0];
      if (
        job &&
        isDevReleaseControlType((job.payload as { type?: unknown })?.type)
      )
        throw new QueueError('policy_denied');
      if (
        !job ||
        job.status !== 'claimed' ||
        job.worker_id !== workerId ||
        job.lease_token !== leaseToken ||
        !job.lease_expires_at ||
        job.lease_expires_at <= now
      ) {
        throw new QueueError('lease_lost');
      }
      if (job.cancel_requested_at || !activeOwner) {
        await transitionTerminal(transaction, job, {
          jobStatus: 'canceled',
          runStatus: 'canceled',
          eventType: 'run.canceled',
          payload: {
            reason:
              job.cancel_reason ??
              (activeOwner ? 'user_requested' : 'account_disabled'),
          },
        });
        return { execution: null, denied: false };
      }
      if (job.timeout_at <= now) {
        await transitionTerminal(transaction, job, {
          jobStatus: 'failed',
          runStatus: 'failed',
          eventType: 'run.failed',
          code: 'JOB_TIMEOUT',
          message: 'Job timed out before execution started',
          payload: { code: 'JOB_TIMEOUT' },
        });
        return { execution: null, denied: false };
      }
      if (!once.allowed) {
        await transitionTerminal(transaction, job, {
          jobStatus: 'failed',
          runStatus: 'failed',
          eventType: 'run.failed',
          code: 'NATIVE_SCHEDULE_AUTH_REVOKED',
          message:
            'The scheduled task no longer has current execution permission',
          payload: { code: 'NATIVE_SCHEDULE_AUTH_REVOKED' },
        });
        return { execution: null, denied: true };
      }
      if (await stopUnauthorizedTechnicalJob(transaction, job))
        return { execution: null, denied: true };
      await assertLegacyJobExecutionGeneration(transaction, job);
      const policies = await transaction<PolicyRow[]>`
      select p.*
      from allrice_policy_snapshots p
      join allrice_runs r on r.policy_snapshot_id = p.id
      where r.id = ${job.run_id}
    `;
      const policy = policies[0];
      if (!policy) throw new Error('run policy snapshot missing');
      const policySnapshot = PolicySnapshotSchema.parse({
        id: policy.id,
        organizationId: policy.organization_id,
        subjectId: policy.subject_id,
        version: policy.version,
        issuedAt: policy.issued_at.toISOString(),
        expiresAt: policy.expires_at.toISOString(),
        memberships: policy.payload.memberships ?? [],
        grants: policy.payload.grants ?? [],
      });
      const context = ExecutionContextSchema.parse({
        executionId: randomUUID(),
        runId: job.run_id,
        jobId: job.id,
        worker: { type: 'worker', id: workerId },
        delegatedBy: { type: 'user', id: job.owner_id },
        organizationId: job.organization_id,
        workspaceId: job.workspace_id,
        policySnapshot,
        startedAt: now.toISOString(),
      });
      const decision = authorizeExecution(
        {
          type: 'job',
          id: job.id,
          organizationId: job.organization_id,
          workspaceId: job.workspace_id,
          ownerId: job.owner_id,
          visibility: 'private',
          archivedAt: null,
        },
        'job:execute',
        context,
        now,
      );
      if (!decision.allowed) {
        await transitionTerminal(transaction, job, {
          jobStatus: 'dead_letter',
          runStatus: 'failed',
          eventType: 'run.failed',
          code: 'POLICY_DENIED',
          message: 'Frozen policy denied Worker execution',
          payload: { code: 'POLICY_DENIED', reason: decision.reason },
        });
        await audit(transaction, {
          organizationId: job.organization_id,
          workspaceId: job.workspace_id,
          actorId: null,
          action: 'job.execute',
          resourceType: 'job',
          resourceId: job.id,
          decision: 'denied',
          reason: decision.reason,
          requestId: null,
          metadata: { workerId },
        });
        return { execution: null, denied: true };
      }
      await bindPlatformTechnicalAttempt(transaction, job);
      const updated = await transaction<JobRow[]>`
      update allrice_jobs set status = 'running', updated_at = now()
      where id = ${job.id}
      returning *
    `;
      await transaction`
      update allrice_runs
      set state = 'running', started_at = coalesce(started_at, now()),
          updated_at = now()
      where id = ${job.run_id}
    `;
      await transaction`
      update allrice_employee_runs
      set status = 'running', started_at = coalesce(started_at, now())
      where run_id = ${job.run_id}
    `;
      await appendEvent(transaction, {
        organizationId: job.organization_id,
        workspaceId: job.workspace_id,
        runId: job.run_id,
        type: 'run.started',
        payload: { jobId: job.id, workerId, attempt: job.attempt },
      });
      await audit(transaction, {
        organizationId: job.organization_id,
        workspaceId: job.workspace_id,
        actorId: null,
        action: 'job.execute',
        resourceType: 'job',
        resourceId: job.id,
        decision: 'allowed',
        reason: decision.reason,
        requestId: null,
        metadata: { runId: job.run_id, attempt: job.attempt, workerId },
      });
      const running = updated[0];
      if (!running) throw new Error('job start failed');
      // Only a persisted quiescent checkpoint can keep its original question
      // across owners. Transient native callbacks are still not recoverable.
      if (await refreshTaskClock(transaction, job.run_id)) {
        const [waits] =
          await transaction`select to_regclass(format('%I.allrice_native_question_waits',current_schema())) is not null as available`;
        if (waits?.available)
          await transaction`update allrice_task_questions q set pending=false where q.run_id=${job.run_id} and q.pending
        and not exists(select 1 from allrice_native_question_waits w where w.run_id=q.run_id and w.question_id=q.question_id and w.state='ready')`;
        else
          await transaction`update allrice_task_questions set pending=false where run_id=${job.run_id} and pending`;
      }
      const clock = await refreshTaskClock(transaction, job.run_id);
      if (clock) running.timeout_at = clock.deadlineAt;
      await assertLockedLeaseCurrent(transaction, job);
      return {
        execution: {
          context,
          job: mapJob(running),
          payload: JobPayloadSchema.parse(running.payload),
        },
        denied: false,
      };
    },
    // Retrying starts from a fresh transaction and rechecks current authority
    // and the exact claim. No handler/model/tool has been started at this point.
    {
      retryLockBusy: () => retryOnceLock,
      retryDeadlock: true,
      retrySite: 'job_start',
    },
  );
  if (!result) return null;
  if (result.denied) throw new QueueError('policy_denied');
  return result.execution;
}

/** Heartbeat stops admission but retains the original running receipt lease.
 * Before start/after handler return there is no in-flight work to drain. */
async function stopUnauthorizedTechnicalJob(
  transaction: TransactionSql,
  job: JobRow,
  drainLeaseMs?: number,
) {
  if (
    (await isPlatformTechnicalJobAuthorized(transaction, job)) &&
    (await isPlatformQualityJobAuthorized(transaction, job)) &&
    (await isRepositoryActionAuthorized(transaction, job)) &&
    (await isRepositoryMergeJobAuthorized(transaction, job)) &&
    (await isRepositoryReviewJobAuthorized(transaction, job))
  )
    return false;
  if (drainLeaseMs !== undefined && job.status === 'running') {
    // heartbeat checked the first stop under this same Job lock. Reuse the
    // cancellation drain without turning technical revocation into canceled.
    const [stopped] = await transaction<JobRow[]>`update allrice_jobs
      set cancel_requested_at=coalesce(cancel_requested_at,clock_timestamp()),
        cancel_reason=coalesce(cancel_reason,${technicalRevocationReason}),
        last_error_code='PLATFORM_TECHNICAL_AUTH_REVOKED',
        last_error_message='Platform technical execution is no longer authorized'
      where id=${job.id} returning *`;
    await stopJobOrDrain(transaction, stopped!, 'cancel', drainLeaseMs);
  } else {
    await transitionUnauthorizedTechnicalJob(transaction, job);
  }
  return true;
}

async function lockedLeasedJob(
  transaction: TransactionSql,
  workerId: string,
  jobId: string,
  leaseToken: string,
  once?: NativeOnceJobAdmission,
  expectedStatus: 'running' | 'claimed' = 'running',
  lockWaitMs = leaseLockWaitMs,
) {
  // These transactions contain only queue control/receipt SQL, never model,
  // tool or human waits. A blocked heartbeat/event write must roll back rather
  // than hold root locks forever after its handler/host has stopped. A retry
  // passes a shorter wait; its commit fence keeps it inside the original lease.
  await transaction`select set_config('lock_timeout',${`${lockWaitMs}ms`},true)`;
  await transaction`set local statement_timeout='10s'`;
  const [scope] = await transaction<
    { run_id: string }[]
  >`select run_id from allrice_jobs where id=${jobId}`;
  if (scope)
    await lockRootCreation(transaction, scope.run_id, once?.scheduled === true);
  await refreshTaskClockForJob(transaction, jobId);
  const rows = await transaction<JobRow[]>`
    select * from allrice_jobs where id = ${jobId} for update ${once?.scheduled ? transaction`nowait` : transaction``}
  `;
  const job = rows[0];
  if (job && isDevReleaseControlType((job.payload as { type?: unknown })?.type))
    throw new QueueError('policy_denied');
  if (
    !job ||
    job.status !== expectedStatus ||
    job.worker_id !== workerId ||
    job.lease_token !== leaseToken ||
    !job.lease_expires_at ||
    job.lease_expires_at <= new Date() ||
    (job.drain_deadline_at && job.drain_deadline_at <= new Date())
  ) {
    throw new QueueError('lease_lost');
  }
  return job;
}

/** Database clock against the lease (and receipt drain window) as locked, i.e.
 * before any renewal: a lock wait or slow statement past it must roll the whole
 * transaction back. */
/** Settles a leased Job and commits only inside the lease it locked: after the
 * body's last statement (which may itself have waited on a lock), the original
 * lease is re-checked on the database clock. */
function leasedTransaction<T>(
  sql: ReturnType<typeof getDatabase>,
  mode: string,
  lease: { workerId: string; jobId: string; leaseToken: string },
  body: (transaction: TransactionSql, job: JobRow) => Promise<T>,
) {
  return sql.begin(mode, async (transaction) => {
    const job = await lockedLeasedJob(
      transaction,
      lease.workerId,
      lease.jobId,
      lease.leaseToken,
    );
    const result = await body(transaction, job);
    await assertLockedLeaseCurrent(transaction, job);
    return result;
  });
}

async function assertLockedLeaseCurrent(
  transaction: TransactionSql,
  job: JobRow,
) {
  const [clock] = await transaction<
    { now: Date }[]
  >`select clock_timestamp() as now`;
  if (
    !job.lease_expires_at ||
    job.lease_expires_at <= clock!.now ||
    (job.drain_deadline_at && job.drain_deadline_at <= clock!.now)
  )
    throw new QueueError('lease_lost');
}

/** A known rolled-back start failure has not entered the handler. Settle only
 * this still-claimed incarnation; never fail a running/reclaimed Job after an
 * uncertain COMMIT, or re-enter admission while cleaning up a revoked claim. */
export async function failClaimedJobStart(input: {
  workerId: string;
  jobId: string;
  leaseToken: string;
}) {
  const workerId = UuidSchema.parse(input.workerId);
  const jobId = UuidSchema.parse(input.jobId);
  const leaseToken = UuidSchema.parse(input.leaseToken);
  return employeeAccessTransaction(
    getDatabase(),
    async (transaction) => {
      const job = await lockedLeasedJob(
        transaction,
        workerId,
        jobId,
        leaseToken,
        undefined,
        'claimed',
      );
      const [clock] = await transaction<
        { now: Date }[]
      >`select clock_timestamp() as now`;
      await assertLockedLeaseCurrent(transaction, job);
      const stopped = queueStopCause(job, clock!.now);
      if (stopped) {
        await transitionStoppedJob(
          transaction,
          job,
          stopped,
          'worker_returned',
        );
      } else {
        await transitionTerminal(transaction, job, {
          jobStatus: 'failed',
          runStatus: 'failed',
          eventType: 'run.failed',
          code: 'JOB_START_DEADLOCK',
          message:
            'Job admission transaction repeatedly deadlocked before execution',
          payload: {
            code: 'JOB_START_DEADLOCK',
            phase: 'admission',
            sqlState: '40P01',
            attempt: job.attempt,
            transactionAttempts: employeeAccessTransactionMaxAttempts,
          },
        });
      }
      // Terminal transition clears the lease. Check the original locked claim
      // after all writes so a lock wait past its deadline rolls everything back.
      await assertLockedLeaseCurrent(transaction, job);
    },
    {
      retryLockBusy: () => false,
      retryDeadlock: true,
      retrySite: 'job_start_settlement',
    },
  );
}

/** Same pre-root mutex as runtimeLedger.createRoot, including when no root row
 * exists yet. Never acquire it after an owned job/root lock. */
async function lockRootCreation(
  transaction: TransactionSql,
  runId: string,
  nonBlocking = false,
) {
  if (nonBlocking) {
    const [lock] = await transaction<
      { locked: boolean }[]
    >`select pg_try_advisory_xact_lock(hashtextextended(${runId},703)) locked`;
    if (!lock?.locked)
      throw Object.assign(new Error('Runtime root creation is busy'), {
        code: '55P03',
      });
  } else
    await transaction`select pg_advisory_xact_lock(hashtextextended(${runId},703))`;
}

/** Worker-only admission. Receipt-drain leases remain valid for finish, but
 * bindLeasedNativeSession explicitly denies them for new native dispatch. */
export async function bindJobNativeSession(input: NativeSessionLeaseInput) {
  const value = NativeSessionLeaseInputSchema.parse(input);
  let retryOnceLock = false;
  const result = await employeeAccessTransaction(
    getDatabase(),
    async (tx) => {
      const once = await lockNativeOnceJobAdmission(tx, value.jobId);
      retryOnceLock = once.scheduled;
      const job = await lockedLeasedJob(
        tx,
        value.workerId,
        value.jobId,
        value.leaseToken,
        once,
      );
      if (!once.allowed) {
        await requestEmployeeAccessCancellationTransaction(
          tx,
          job.run_id,
          'native_schedule_authority_revoked',
          {
            actorId: null,
            requestId: null,
            actorLabel: 'native_schedule_current_authority',
          },
        );
        return null;
      }
      return bindLeasedNativeSession(tx, job, value);
    },
    { retryLockBusy: () => retryOnceLock },
  );
  if (!result)
    throw new NativeSessionBindingError('NATIVE_SESSION_ADMISSION_DENIED');
  return result;
}

/** Provisional routing lookup only. A returned pin has passed the complete
 * existing admission transaction; absence never authorizes a default reader. */
export async function prepareJobNativeSession(
  input: NativeSessionPreparationInput,
) {
  const value = NativeSessionPreparationInputSchema.parse(input);
  let retryOnceLock = false;
  const result = await employeeAccessTransaction(
    getDatabase(),
    async (tx) => {
      const once = await lockNativeOnceJobAdmission(tx, value.jobId);
      retryOnceLock = once.scheduled;
      const job = await lockedLeasedJob(
        tx,
        value.workerId,
        value.jobId,
        value.leaseToken,
        once,
      );
      if (!once.allowed) {
        await requestEmployeeAccessCancellationTransaction(
          tx,
          job.run_id,
          'native_schedule_authority_revoked',
          {
            actorId: null,
            requestId: null,
            actorLabel: 'native_schedule_current_authority',
          },
        );
        return null;
      }
      const [at] = await tx<{ now: Date }[]>`select clock_timestamp() now`;
      if (
        job.attempt !== value.attempt ||
        job.cancel_requested_at ||
        job.drain_reason ||
        job.drain_deadline_at ||
        !job.lease_expires_at ||
        job.lease_expires_at <= at!.now ||
        job.timeout_at <= at!.now
      )
        throw new NativeSessionBindingError('NATIVE_SESSION_ADMISSION_DENIED');
      return prepareLeasedNativeSession(tx, job, value);
    },
    { retryLockBusy: () => retryOnceLock },
  );
  if (!result)
    throw new NativeSessionBindingError('NATIVE_SESSION_ADMISSION_DENIED');
  return result;
}

export async function heartbeatJob(
  workerIdInput: string,
  jobIdInput: string,
  leaseTokenInput: string,
  leaseMs: number,
  /** Aborting stops further lock-timeout retries (the runner has returned). */
  options: { signal?: AbortSignal } = {},
) {
  const workerId = UuidSchema.parse(workerIdInput);
  const jobId = UuidSchema.parse(jobIdInput);
  const leaseToken = UuidSchema.parse(leaseTokenInput);
  const sql = getDatabase();
  return retryLeaseLockTimeout({
    sql,
    site: 'job_heartbeat',
    lease: { workerId, jobId, leaseToken },
    mode: 'stop',
    signal: options.signal,
    leaseLost: () => new QueueError('lease_lost'),
    // A once/recurring Job's NOWAIT busy (55P03) is retried by this same
    // lease-bounded loop, never by an inner retry that hides its SQLSTATE.
    run: (trace, lockWaitMs) =>
      employeeAccessTransaction(
        sql,
        async (transaction) => {
          await trace.begin(transaction);
          const once = await lockNativeOnceJobAdmission(
            transaction,
            jobId,
            lockWaitMs,
          );
          const activeOwner =
            once.scheduled ||
            (await lockActiveLegacyJobOwner(transaction, jobId));
          const locked = await lockedLeasedJob(
            transaction,
            workerId,
            jobId,
            leaseToken,
            once,
            'running',
            lockWaitMs,
          );
          let job = locked;
          await assertLockedLeaseCurrent(transaction, locked);
          if ((!once.allowed || !activeOwner) && !job.cancel_requested_at) {
            await requestEmployeeAccessCancellationTransaction(
              transaction,
              job.run_id,
              activeOwner
                ? 'native_schedule_authority_revoked'
                : 'account_disabled',
              {
                actorId: null,
                requestId: null,
                actorLabel: 'native_schedule_current_authority',
              },
            );
            const [canceled] = await transaction<
              JobRow[]
            >`select * from allrice_jobs where id=${jobId}`;
            job = canceled!;
          }
          // Every branch, stops and drains included, commits only inside the
          // lease as locked: a later lock wait must not leave a newer lease.
          const cause = queueStopCause(job, new Date());
          if (cause) {
            const stopped = await stopJobOrDrain(
              transaction,
              job,
              cause,
              leaseMs,
            );
            await assertLockedLeaseCurrent(transaction, locked);
            return stopped;
          }
          if (await stopUnauthorizedTechnicalJob(transaction, job, leaseMs)) {
            await assertLockedLeaseCurrent(transaction, locked);
            return { active: false, canceled: false };
          }
          const now = new Date();
          const expiresAt = leaseDeadline(leaseMs, now);
          await transaction`
          update allrice_jobs
          set heartbeat_at = ${now}, lease_expires_at = ${expiresAt},
              updated_at = ${now}
          where id = ${job.id}
        `;
          // Renew only steps owned by this same live job incarnation. The job/root
          // locks above serialize takeover, cancellation and an absolute deadline.
          await transaction`update allrice_workflow_step_runs s
          set lease_expires_at=least(${expiresAt}::timestamptz,${job.timeout_at}::timestamptz),updated_at=${now}
          from allrice_workflow_runs w
          where w.id=s.workflow_run_id and w.run_id=${job.run_id}
            and w.organization_id=${job.organization_id} and w.workspace_id=${job.workspace_id}
            and w.owner_id=${job.owner_id} and s.status='running' and s.lease_token=${leaseToken}`;
          // Renewal commits only inside the lease it found, never revives it.
          await assertLockedLeaseCurrent(transaction, locked);
          return { active: true, canceled: false };
        },
        { retryLockBusy: () => false },
      ),
  });
}

export async function appendJobEvent(input: {
  workerId: string;
  jobId: string;
  leaseToken: string;
  type: RunEventType;
  payload: unknown;
}) {
  if (isTerminalRunEventType(input.type)) throw new QueueError('conflict');
  const workerId = UuidSchema.parse(input.workerId);
  const jobId = UuidSchema.parse(input.jobId);
  const leaseToken = UuidSchema.parse(input.leaseToken);
  const sql = getDatabase();
  // A confirmed rollback committed nothing, so the same event is written once.
  return retryLeaseLockTimeout({
    sql,
    site: 'job_event',
    lease: { workerId, jobId, leaseToken },
    mode: 'receipt',
    leaseLost: () => new QueueError('lease_lost'),
    run: (trace, lockWaitMs) =>
      sql.begin(async (transaction) => {
        await trace.begin(transaction);
        if (
          input.type === 'harness.native' &&
          isNativeQuestionProjection(input.payload)
        ) {
          // Rollback refreshes clocks while holding the exclusive mode fence.
          // Take its shared side before 703/root/clock/Job, within lease limits.
          await transaction`select set_config('lock_timeout',${`${lockWaitMs}ms`},true)`;
          await transaction`set local statement_timeout='10s'`;
          await lockNativeQuestionMode(transaction);
        }
        const job = await lockedLeasedJob(
          transaction,
          workerId,
          jobId,
          leaseToken,
          undefined,
          'running',
          lockWaitMs,
        );
        const payload = input.payload;
        if (input.type === 'harness.native') {
          await recordTaskQuestion(transaction, job.run_id, payload);
          await recordNativeQuestions(transaction, job.run_id, payload);
          await refreshTaskClock(transaction, job.run_id);
        }
        const event = await appendEvent(transaction, {
          organizationId: job.organization_id,
          workspaceId: job.workspace_id,
          runId: job.run_id,
          type: input.type,
          payload,
        });
        // A lock wait past the lease or drain window must not still commit.
        await assertLockedLeaseCurrent(transaction, job);
        return event;
      }),
  });
}

/** Only the admitted Worker's captured root scope calls this port. Native/model
 * payloads cannot self-authorize through appendJobEvent. No task clock required. */
export async function appendNativeModelReceipt(input: {
  workerId: string;
  jobId: string;
  leaseToken: string;
  rootSessionId: string;
  routeDecisionId: string;
  fact: NativeModelFact;
}) {
  const fact = NativeModelFactSchema.parse(input.fact);
  const lease = {
    workerId: UuidSchema.parse(input.workerId),
    jobId: UuidSchema.parse(input.jobId),
    leaseToken: UuidSchema.parse(input.leaseToken),
  };
  return leasedTransaction(getDatabase(), '', lease, async (tx, job) => {
    const [pin] =
      await tx`select p.storage_namespace from allrice_native_session_bindings p
      where p.native_session_id=${input.rootSessionId}
        and p.organization_id=${job.organization_id} and p.workspace_id=${job.workspace_id}
        and p.owner_id=${job.owner_id} and (p.first_run_id=${job.run_id} or exists (
          select 1 from allrice_employee_runs e where e.run_id=${job.run_id}
            and p.context_kind='chat' and e.session_id=p.context_id))`;
    // Keep the existing root -> clock -> Job prefix. The route row serializes
    // closure through INSERT; this fact writer never enters tenant admission.
    const [route] =
      await tx`select id,attempt,completed_at,clock_timestamp() now
      from allrice_route_decisions where id=${UuidSchema.parse(input.routeDecisionId)}
        and run_id=${job.run_id} and organization_id=${job.organization_id}
        and workspace_id=${job.workspace_id} for update`;
    if (!pin || !route) throw new QueueError('policy_denied');
    const sourceKey = nativeRootDigest([
      job.organization_id,
      job.workspace_id,
      pin.storage_namespace,
      input.rootSessionId,
      fact.nativeSessionId,
      fact.callId,
      'model',
    ]);
    const receipt = NativeModelReceiptSchema.parse({
      source: nativeModelReceiptSource,
      sourceKey,
      rootSessionId: input.rootSessionId,
      runId: job.run_id,
      jobId: job.id,
      jobAttempt: job.attempt,
      routeDecisionId: route.id,
      routeAttempt: route.attempt,
      fact,
    });
    const prior = await tx`select payload from allrice_run_events
      where organization_id=${job.organization_id} and workspace_id=${job.workspace_id}
        and event_type='harness.native' and payload->>'source'=${nativeModelReceiptSource}
        and payload->>'sourceKey'=${sourceKey}`;
    const existing = prior.find((row) => row.payload.fact.phase === fact.phase);
    if (existing) {
      if (nativeRootDigest(existing.payload) !== nativeRootDigest(receipt))
        throw new QueueError('conflict');
      return NativeModelReceiptSchema.parse(existing.payload);
    }
    if (route.completed_at) throw new QueueError('conflict');
    if (fact.phase === 'start') {
      if (
        job.cancel_requested_at ||
        job.drain_deadline_at ||
        job.timeout_at <= route.now
      )
        throw new QueueError('policy_denied');
    } else {
      const start = {
        ...receipt,
        fact: {
          phase: 'start',
          callId: fact.callId,
          nativeSessionId: fact.nativeSessionId,
          provider: fact.provider,
          model: fact.model,
          purpose: fact.purpose,
        },
      };
      if (
        !prior.some(
          (row) => nativeRootDigest(row.payload) === nativeRootDigest(start),
        )
      )
        throw new QueueError('conflict');
    }
    await appendEvent(tx, {
      organizationId: job.organization_id,
      workspaceId: job.workspace_id,
      runId: job.run_id,
      type: 'harness.native',
      payload: receipt,
      internalReceipt: true,
    });
    if (fact.phase === 'start') {
      const [clock] = await tx`select clock_timestamp() now`;
      if (job.timeout_at <= clock!.now) throw new QueueError('policy_denied');
    }
    return receipt;
  });
}

/** Native private diagnostic calls return their first durable receipt, including concurrent replays. */
export async function appendPlatformTechnicalReceipt(input: {
  workerId: string;
  jobId: string;
  leaseToken: string;
  attempt: number;
  taskId: string;
  callId: string;
  arguments: unknown;
  diagnostics: TechnicalDiagnostics;
  issue: z.infer<typeof TechnicalIssueDetailSchema> | null;
}) {
  const { TechnicalDiagnosticInputSchema } =
    await import('../platform-technical-contracts.ts');
  const args = TechnicalDiagnosticInputSchema.parse(input.arguments);
  const inputDigest = technicalDigest(args);
  return getDatabase().begin(async (tx) => {
    const job = await lockedLeasedJob(
      tx,
      input.workerId,
      input.jobId,
      input.leaseToken,
    );
    if (
      job.attempt !== input.attempt ||
      job.cancel_requested_at ||
      job.timeout_at <= new Date() ||
      (job.payload as { type?: unknown })?.type !== platformTechnicalJobType ||
      !(await isPlatformTechnicalJobAuthorized(tx, job))
    )
      throw new QueueError('policy_denied');
    const [task] =
      await tx`select id,issue_id from allrice_platform_technical_tasks where job_id=${job.id}`;
    if (
      !task ||
      task.id !== input.taskId ||
      (input.issue?.issue.id ?? null) !== task.issue_id
    )
      throw new QueueError('policy_denied');
    const [existing] =
      await tx`select payload from allrice_run_events where run_id=${job.run_id}
      and event_type='tool.completed' and payload->>'source'='platform_technical_receipt'
      and payload->>'jobAttempt'=${String(job.attempt)} and payload->>'callId'=${input.callId}`;
    if (existing) {
      const receipt = TechnicalTaskReceiptSchema.parse(
        existing.payload.receipt,
      );
      if (receipt.inputDigest !== inputDigest) throw new QueueError('conflict');
      return receipt;
    }
    const [count] =
      await tx`select count(*)::int n from allrice_run_events where run_id=${job.run_id}
      and event_type='tool.completed' and payload->>'source'='platform_technical_receipt'`;
    if (!count || count.n >= 4) throw new QueueError('conflict');
    const receipt = TechnicalTaskReceiptSchema.parse({
      receiptId: randomUUID(),
      taskId: task.id,
      runId: job.run_id,
      jobAttempt: job.attempt,
      callId: input.callId,
      inputDigest,
      outputDigest: technicalDigest({
        diagnostics: input.diagnostics,
        issue: input.issue,
      }),
      observedAt: new Date().toISOString(),
      diagnostics: input.diagnostics,
      issue: input.issue,
    });
    await appendEvent(tx, {
      organizationId: job.organization_id,
      workspaceId: job.workspace_id,
      runId: job.run_id,
      type: 'tool.completed',
      payload: {
        source: 'platform_technical_receipt',
        jobAttempt: job.attempt,
        callId: input.callId,
        receipt,
      },
    });
    return receipt;
  });
}

export async function completeJob(input: {
  workerId: string;
  jobId: string;
  leaseToken: string;
  result: unknown;
  /** Worker-only independent capability; never serialized in result/events. */
  checkedDelivery?: JobCompletionGuard;
}) {
  const checked = Object.hasOwn(input, 'checkedDelivery');
  if (checked) assertJobCompletionGuard(input.checkedDelivery);
  const guard = checked ? input.checkedDelivery! : undefined;
  const workerId = UuidSchema.parse(input.workerId);
  const jobId = UuidSchema.parse(input.jobId);
  const leaseToken = UuidSchema.parse(input.leaseToken);
  const sql = getDatabase();
  const isolation = guard ? 'isolation level read committed' : '';
  const lease = { workerId, jobId, leaseToken };
  await leasedTransaction(sql, isolation, lease, async (transaction, job) => {
    const stopped = queueStopCause(job, new Date());
    if (stopped) {
      await transitionStoppedJob(transaction, job, stopped, 'worker_returned');
      return;
    }
    if (await stopUnauthorizedTechnicalJob(transaction, job)) return;
    if (!(await repositoryActionCompletionAllowed(transaction, job))) {
      const timedOut = job.timeout_at <= new Date();
      await transitionTerminal(transaction, job, {
        jobStatus: 'failed',
        runStatus: 'failed',
        eventType: 'run.failed',
        code: timedOut ? 'JOB_TIMEOUT' : 'REPOSITORY_RECEIPT_REQUIRED',
        message: 'Repository action has no complete durable receipt',
        payload: {
          code: timedOut ? 'JOB_TIMEOUT' : 'REPOSITORY_RECEIPT_REQUIRED',
        },
      });
      return;
    }
    if (!(await repositoryMergeCompletionAllowed(transaction, job))) {
      await transitionTerminal(transaction, job, {
        jobStatus: 'failed',
        runStatus: 'failed',
        eventType: 'run.failed',
        code: 'REPOSITORY_MERGE_RECEIPT_REQUIRED',
        message: 'Repository merge has no complete exact remote receipt',
        payload: { code: 'REPOSITORY_MERGE_RECEIPT_REQUIRED' },
      });
      return;
    }
    if (!(await platformQualityCompletionAllowed(transaction, job))) {
      await transitionTerminal(transaction, job, {
        jobStatus: 'failed',
        runStatus: 'failed',
        eventType: 'run.failed',
        code: 'QUALITY_EVIDENCE_REQUIRED',
        message: 'The fixed case has no complete durable verification evidence',
        payload: { code: 'QUALITY_EVIDENCE_REQUIRED' },
      });
      return;
    }
    if (!(await repositoryReviewCompletionAllowed(transaction, job))) {
      await transitionTerminal(transaction, job, {
        jobStatus: 'failed',
        runStatus: 'failed',
        eventType: 'run.failed',
        code: 'REPOSITORY_REVIEW_REQUIRED',
        message:
          'Repository review has no complete attributed evidence and delivery',
        payload: { code: 'REPOSITORY_REVIEW_REQUIRED' },
      });
      return;
    }
    if (
      (job.payload as { type?: unknown })?.type === platformTechnicalJobType
    ) {
      if (job.timeout_at <= new Date()) {
        await transitionTerminal(transaction, job, {
          jobStatus: 'failed',
          runStatus: 'failed',
          eventType: 'run.failed',
          code: 'JOB_TIMEOUT',
          message: 'Technical task deadline elapsed',
          payload: { code: 'JOB_TIMEOUT' },
        });
        return;
      }
      if (await stopUnauthorizedTechnicalJob(transaction, job)) return;
      const [receipt] =
        await transaction`select id from allrice_run_events where run_id=${job.run_id}
        and event_type='tool.completed' and payload->>'source'='platform_technical_receipt'
        and payload->>'jobAttempt'=${String(job.attempt)} limit 1`;
      if (!receipt) {
        await transitionTerminal(transaction, job, {
          jobStatus: 'failed',
          runStatus: 'failed',
          eventType: 'run.failed',
          code: 'TECHNICAL_DIAGNOSTIC_RECEIPT_REQUIRED',
          message: 'No durable diagnostic evidence was collected',
          payload: { code: 'TECHNICAL_DIAGNOSTIC_RECEIPT_REQUIRED' },
        });
        return;
      }
    }
    const result = input.result;
    const deliveryCheck = guard
      ? await guard.assertCurrent(transaction, job, result)
      : undefined;
    await transitionTerminal(transaction, job, {
      jobStatus: 'succeeded',
      runStatus: 'succeeded',
      eventType: 'run.succeeded',
      result,
      payload: { result },
      skipMemorySourceCapture: !!(
        result &&
        typeof result === 'object' &&
        'waitingForUser' in result &&
        result.waitingForUser
      ),
    });
    await deliveryCheck?.assertCommitted();
  });
}

export async function failJob(input: {
  workerId: string;
  jobId: string;
  leaseToken: string;
  code: string;
  message: string;
  retryable: boolean;
  retryBaseMs?: number;
}) {
  const workerId = UuidSchema.parse(input.workerId);
  const jobId = UuidSchema.parse(input.jobId);
  const leaseToken = UuidSchema.parse(input.leaseToken);
  const sql = getDatabase();
  const lease = { workerId, jobId, leaseToken };
  return leasedTransaction(sql, '', lease, async (transaction, job) => {
    const stopped = queueStopCause(job, new Date());
    if (stopped) {
      await transitionStoppedJob(transaction, job, stopped, 'worker_returned');
      return { retrying: false };
    }
    if (
      [
        platformTechnicalJobType,
        repositoryPublicationJobType,
        repositoryMergeJobType,
      ].includes(String((job.payload as { type?: unknown })?.type)) &&
      job.timeout_at <= new Date()
    ) {
      await transitionTerminal(transaction, job, {
        jobStatus: 'failed',
        runStatus: 'failed',
        eventType: 'run.failed',
        code: 'JOB_TIMEOUT',
        message: 'Technical task deadline elapsed',
        payload: { code: 'JOB_TIMEOUT' },
      });
      return { retrying: false };
    }
    const failure = await readTerminalModelFailure(
      transaction,
      {
        organizationId: job.organization_id,
        workspaceId: job.workspace_id,
        runId: job.run_id,
        attempt: job.attempt,
      },
      input.code,
      input.message,
    );
    const message = failure?.upstreamMessage ?? input.message;
    const canRetry =
      input.retryable &&
      job.attempt < job.max_attempts &&
      job.timeout_at > new Date();
    if (canRetry) {
      const availableAt = retryAvailableAt(
        job.attempt,
        input.retryBaseMs ?? 1_000,
      );
      await settleManagedBrowserTasksForJobAttempt(transaction, job, {
        status: 'failed',
        errorCode: 'BROWSER_JOB_ATTEMPT_RETRY',
      });
      await transaction`
        update allrice_jobs
        set status = 'retry_wait', available_at = ${availableAt},
            worker_id = null, lease_token = null, claimed_at = null,
            heartbeat_at = null, lease_expires_at = null,
            last_error_code = ${input.code}, last_error_message = ${message},
            updated_at = now()
        where id = ${job.id}
      `;
      await notifyJobReady(transaction, availableAt);
      await transaction`
        update allrice_runs set state = 'queued', updated_at = now()
        where id = ${job.run_id}
      `;
      await transaction`
        update allrice_employee_runs set status = 'queued'
        where run_id = ${job.run_id}
      `;
      await refreshTaskClock(transaction, job.run_id);
      await appendEvent(transaction, {
        organizationId: job.organization_id,
        workspaceId: job.workspace_id,
        runId: job.run_id,
        type: 'run.retrying',
        payload: {
          outcome: 'retry_scheduled',
          code: input.code,
          attempt: job.attempt,
          availableAt: availableAt.toISOString(),
        },
      });
      return { retrying: true, availableAt: availableAt.toISOString() };
    }
    const deadLetter = input.retryable && job.attempt >= job.max_attempts;
    await transitionTerminal(transaction, job, {
      jobStatus: deadLetter ? 'dead_letter' : 'failed',
      runStatus: 'failed',
      eventType: 'run.failed',
      code: input.code,
      message,
      modelFailure: failure,
      payload: {
        code: input.code,
        message,
        ...(failure ? { modelFailure: failure } : {}),
        attempt: job.attempt,
        deadLetter,
      },
    });
    return { retrying: false };
  });
}

export async function maintainQueue(limit = 100) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1_000) {
    throw new Error('maintenance limit must be between 1 and 1000');
  }
  const now = new Date();
  const sql = getDatabase();
  await resumeManagedMcpConnections(limit, sql);
  await wakeNativeQuestionWaits(limit, sql);
  const rows = await sql<JobRow[]>`
      select * from allrice_jobs
      where status in ('queued', 'claimed', 'running', 'retry_wait', 'waiting_approval')
        and (
          cancel_requested_at is not null
          or (status <> 'waiting_approval' and timeout_at <= ${now})
          or (status = 'retry_wait' and available_at <= ${now})
          or (status in ('claimed', 'running') and lease_expires_at <= ${now})
        )
      order by updated_at, id
      limit ${limit}
    `;
  const counts: Record<Exclude<MaintenanceAction, 'none'>, number> = {
    promote_retry: 0,
    cancel: 0,
    timeout: 0,
    recover_lease: 0,
    dead_letter: 0,
  };
  for (const candidate of rows) {
    // Same root -> clock -> job order as dispatch; one root per transaction.
    await sql.begin(async (transaction) => {
      await lockRootCreation(transaction, candidate.run_id);
      await refreshTaskClockForJob(transaction, candidate.id);
      const [job] = await transaction<
        JobRow[]
      >`select * from allrice_jobs where id=${candidate.id} for update`;
      if (
        !job ||
        ![
          'queued',
          'claimed',
          'running',
          'retry_wait',
          'waiting_approval',
        ].includes(job.status)
      )
        return;
      const action = queueMaintenanceAction(job, new Date());
      if (action === 'none') return;
      if (action === 'cancel' || action === 'timeout') {
        const result = await stopJobOrDrain(transaction, job, action);
        if (!result.draining) counts[action] += 1;
        return;
      }
      counts[action] += 1;
      if (action === 'promote_retry') {
        await transaction`
          update allrice_jobs set status = 'queued', updated_at = ${now}
          where id = ${job.id}
        `;
        return;
      }
      if (action === 'dead_letter') {
        await transitionTerminal(transaction, job, {
          jobStatus: 'dead_letter',
          runStatus: 'failed',
          eventType: 'run.failed',
          code: 'LEASE_EXHAUSTED',
          message: 'Worker lease expired after the final attempt',
          payload: { code: 'LEASE_EXHAUSTED', attempt: job.attempt },
        });
        return;
      }
      await settleManagedBrowserTasksForJobAttempt(transaction, job, {
        status: 'failed',
        errorCode: 'BROWSER_WORKER_LEASE_LOST',
      });
      await transaction`
        update allrice_jobs
        set status = 'queued', worker_id = null, lease_token = null,
            claimed_at = null, heartbeat_at = null, lease_expires_at = null,
            available_at = ${now}, updated_at = ${now}
        where id = ${job.id}
      `;
      await transaction`
        update allrice_runs set state = 'queued', updated_at = ${now}
        where id = ${job.run_id}
      `;
      await transaction`
        update allrice_employee_runs set status = 'queued'
        where run_id = ${job.run_id}
      `;
      await appendEvent(transaction, {
        organizationId: job.organization_id,
        workspaceId: job.workspace_id,
        runId: job.run_id,
        type: 'heartbeat',
        payload: {
          kind: 'lease.recovered',
          previousWorkerId: job.worker_id,
          attempt: job.attempt,
        },
      });
      await refreshTaskClock(transaction, job.run_id);
    });
  }
  return counts;
}

export async function queueSummary(signal?: AbortSignal) {
  const read = (sql: postgres.ISql) =>
    sql<{ status: JobStatus; count: number | string }[]>`
    select status, count(*)::bigint as count
    from allrice_jobs
    where status not in ('succeeded', 'failed', 'dead_letter', 'canceled')
    group by status
  `;
  const sql = getDatabase();
  const rows = await (signal
    ? withDatabaseShortReadProjection(signal, read, sql)
    : read(sql));
  return Object.fromEntries(rows.map((row) => [row.status, Number(row.count)]));
}
