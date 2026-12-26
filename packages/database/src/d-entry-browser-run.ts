import {
  BrowserCommandSchema,
  BrowserActionSchema,
  BrowserObservationSchema,
  browserObservationCurrent,
  BrowserNavigationUrlSchema,
  BrowserProfileSchema,
  BrowserUrlSchema,
  BrowserVerificationPlanSchema,
  ExecutionLocationSchema,
  StaticBrowserReferenceSchema,
  StaticBrowserTargetSchema,
  staticBrowserDocumentUrl,
  runtimePolicyActionDecision,
  browserOriginAllowed,
  sidebarBrowserEnabled,
  RuntimeActionBindingSchema,
  RuntimeOperationSnapshotSchema,
  runtimeContractEqual,
  RuntimeTaskRefSchema,
  UuidSchema,
  type BrowserCommand,
  type BrowserObservation,
  type BrowserProfile,
  type RuntimeActionBinding,
  type RuntimeOperationSnapshot,
  type RuntimeUsageObservation,
  type BrowserVerificationOutcome,
} from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { z } from 'zod';
import {
  browserCommandBinding,
  browserControlEnabled,
} from './browser-control-authority.ts';
import { browserGrantOriginDenial } from './browser-control-origin.ts';
import {
  advanceDEntryBrowserFence,
  createBrowserOperationLedger,
} from './browser-control.ts';
import { cloudStableId } from './cloud-execution.ts';
import { getDatabase } from './core/client.ts';
import { withRetryableTransaction } from './core/transaction-retries.ts';
import {
  assertDEntryToolClaimWitness,
  type DEntryToolOperationClaim,
} from './d-entry-tool-operation-claim.ts';
import {
  lockDEntryToolHost,
  withDEntryToolOperationPolicy,
} from './d-entry-tool-operation.ts';
import {
  withDEntryDataAction,
  type DEntryDataAction,
} from './d-entry-data-action.ts';
import { dEntryBrowserContinuations } from './d-entry-browser-continuation.ts';
import { assertDEntryOperationLease } from './d-entry-operation-lease.ts';
import {
  hasBrowserAccountSlot,
  tryBrowserAccountLock,
} from './browser-capacity.ts';
import {
  dEntryTaskWakeChannel,
  stageDEntryTaskWake,
} from './d-entry-task-queue/wakeups.ts';
import { saveSidebarBrowserLogin } from './sidebar-browser-login.ts';
import { prepareTenantCloudGrants } from './employees/development-cloud-grants.ts';
import { ensureRuntimeOperationRoot } from './runtime-ledger/root-service.ts';
import { readArtifact } from './artifact-review.ts';
import { readDEntryOperationInputFile } from './d-entry-operation-files.ts';
import { lockWorkspaceStorageQuota } from './core/storage-quota.ts';
import { readWorkAutomation } from './work-automation.ts';
import {
  RuntimePolicyError,
  runtimePolicyDigest as digest,
} from './runtime-policy-digest.ts';
import {
  createRuntimePolicyAdmission,
  readRuntimePolicyControls,
  type RuntimePolicyPrincipal,
} from './runtime-policy.ts';

const runArguments = z.strictObject({
  url: BrowserUrlSchema,
  steps: z
    .array(
      z.discriminatedUnion('type', [
        z.strictObject({
          type: z.literal('waitFor'),
          selector: z.string().trim().min(1).max(512),
          timeoutMs: z.int().positive().max(30_000).default(10_000),
        }),
        z.strictObject({
          type: z.literal('followLink'),
          selector: z.string().trim().min(1).max(512),
        }),
        z.strictObject({
          type: z.literal('scroll'),
          direction: z.enum(['up', 'down']).default('down'),
          pixels: z.int().positive().max(5_000).default(800),
        }),
      ]),
    )
    .max(12)
    .default([]),
  captureScreenshot: z.boolean().default(true),
  maxCharacters: z.int().positive().max(100_000).default(30_000),
});
const source = z.strictObject({
  kind: z.enum([
    'd-entry-a5-browser-run',
    'd-entry-a5-browser-workspace',
    'd-entry-a5-static-browser',
  ]),
  operationId: UuidSchema,
  arguments: z.unknown(),
});
const workspaceOpen = z.strictObject({
  command: z.literal('open'),
  url: BrowserNavigationUrlSchema,
  grantId: UuidSchema.optional(),
  location: ExecutionLocationSchema.optional(),
  requireLocalInputs: z.boolean().optional(),
});
const staticVerify = z.strictObject({
  command: z.literal('verify'),
  artifact: StaticBrowserReferenceSchema,
  plan: BrowserVerificationPlanSchema,
  location: ExecutionLocationSchema.optional(),
});
const workspaceAct = z.strictObject({
  command: z.literal('act'),
  workspaceId: UuidSchema,
  profileId: UuidSchema,
  fence: z.int().positive(),
  observationId: UuidSchema.nullable(),
  action: BrowserActionSchema.refine((action) =>
    ['observe', 'click', 'navigate'].includes(action.type),
  ),
});
const workspaceClose = z.strictObject({
  command: z.literal('close'),
  workspaceId: UuidSchema,
  fence: z.int().positive(),
});
const denied = () => new RuntimePolicyError('browser_authority_unavailable');
type Database = ReturnType<typeof getDatabase>;

function allowed(profile: BrowserProfile, url: string) {
  return (
    profile.network !== 'local_sites' &&
    !browserGrantOriginDenial(url) &&
    browserOriginAllowed(url, profile)
  );
}

function permittedIntent(
  profile: BrowserProfile,
  intent: Awaited<ReturnType<typeof browserIntent>>,
) {
  return intent.kind === 'd-entry-a5-static-browser'
    ? profile.network !== 'local_sites' &&
        browserOriginAllowed(intent.args.url, profile)
    : allowed(profile, intent.args.url);
}

function commandBinding(
  command: BrowserCommand,
  profile: BrowserProfile,
  args: unknown,
) {
  return {
    ...browserCommandBinding(command, profile, 'cloud'),
    argumentsDigest: digest({ command, args }),
  };
}

async function browserIntent(
  tx: TransactionSql,
  claim: Pick<DEntryToolOperationClaim, 'tool' | 'session'>,
  input: unknown,
) {
  if (claim.tool === 'browser.run') {
    const args = runArguments.parse(input);
    return {
      kind: 'd-entry-a5-browser-run' as const,
      args,
      input: args,
      grantId: null,
    };
  }
  if (claim.tool !== 'browser.workspace') throw denied();
  const open = workspaceOpen.safeParse(input);
  if (open.success) {
    if (open.data.location === 'local' || open.data.requireLocalInputs)
      throw denied();
    return {
      kind: 'd-entry-a5-browser-workspace' as const,
      args: runArguments.parse({ url: open.data.url }),
      input: open.data,
      grantId: open.data.grantId ?? null,
    };
  }
  const verify = staticVerify.parse(input);
  if (verify.location === 'local') throw denied();
  const { organizationId, workspaceId, personId, threadId } = claim.session;
  const artifact = await readArtifact(
    tx,
    {
      actor: { type: 'user', id: personId },
      organizationId,
      workspaceId,
    },
    threadId,
    verify.artifact.versionId,
  );
  const object = await readDEntryOperationInputFile(tx, claim.session, {
    objectId: artifact.object.id,
    checksum: verify.artifact.checksum,
  });
  const target = StaticBrowserTargetSchema.parse({
    ...verify.artifact,
    version: 1,
    objectId: object.id,
    sizeBytes: object.sizeBytes,
    mediaType: object.mediaType,
    fileName: artifact.version.fileName,
    sourceOperationId: artifact.provenance.operationId,
    sourceSessionId: threadId,
  });
  return {
    kind: 'd-entry-a5-static-browser' as const,
    args: runArguments.parse({ url: staticBrowserDocumentUrl(target) }),
    input: { ...verify, target },
    object,
    grantId: null,
  };
}

/** Shared policy for the existing ledger's approval, dispatch and heartbeat.
 * The ordered steps remain private; the approval binds their exact digest. */
export async function checkDEntryBrowserRun(
  tx: TransactionSql,
  ctx: RuntimePolicyPrincipal,
  binding: RuntimeActionBinding,
  {
    reserving = false,
    workspaceWrite = false,
    allowBrowserContinuation = false,
  } = {},
) {
  if (
    !browserControlEnabled() ||
    !['cloud.browser.act', 'cloud.browser.observe'].includes(binding.action) ||
    binding.policy.source !== 'd-entry-a5'
  )
    throw denied();
  const [saved] = await tx<{ payload: unknown; observation: unknown }[]>`
    select payload,observation from allrice_browser_operation_inputs where operation_id=${binding.attempt.operationId}
      and binding=${tx.json(binding)} for share`;
  if (!saved) throw denied();
  const command = BrowserCommandSchema.parse(saved.payload);
  // A join's LockRows order depends on the plan. Pin the exact grant first,
  // matching revocation's grant -> browser workspace order.
  const [grant] = await tx`select id from allrice_browser_control_grants
    where id=${binding.execution.grantId} and target_id=${binding.execution.targetId}
      and organization_id=${ctx.organizationId} and workspace_id=${ctx.workspaceId}
      and owner_id=${ctx.actor.id} and version=${binding.execution.grantVersion}
      and transport='cloud' and enabled and revoked_at is null for share`;
  if (!grant) throw denied();
  const queuedDeadline = tx`least(w.expires_at,
    case when ${sidebarBrowserEnabled()} and w.execution_context->>'kind'='d-entry-a5-browser-workspace'
      then coalesce(task.started_at,clock_timestamp())+t.timeout_seconds*interval '1 second'
      else task.created_at+t.timeout_seconds*interval '1 second'
    end)`;
  const [row] = await tx<
    {
      a5_call_id: string;
      worker_id: string;
      run_id: string;
      target_id: string;
      grant_id: string;
      grant_version: number;
      profile_id: string;
      profile: unknown;
      execution_context: unknown;
      expires_at: Date;
      observation: unknown;
      state: string;
      acknowledged_fence: number;
      deadline: Date;
      task_id: string;
    }[]
  >`
    select w.a5_call_id,w.worker_id,w.run_id,t.id as target_id,w.grant_id,w.grant_version,
      w.profile_id,w.profile,w.execution_context,w.expires_at,w.observation,w.state,w.acknowledged_fence,
      ${queuedDeadline} as deadline,
      task.id as task_id
    from allrice_browser_workspaces w
    join allrice_managed_browser_tasks task on task.id=w.task_id and task.run_id=w.run_id
      and task.organization_id=w.organization_id and task.workspace_id=w.workspace_id
      and task.a5_call_id=w.a5_call_id and task.job_id is null
      and task.target_id=${binding.execution.targetId}
    join allrice_browser_control_grants g on g.id=w.grant_id and g.id=${grant.id}
      and g.organization_id=w.organization_id and g.workspace_id=w.workspace_id and g.owner_id=w.owner_id
      and g.enabled and g.revoked_at is null and g.transport='cloud'
      and g.version=w.grant_version and g.profile=w.profile
    join allrice_execution_targets t on t.id=g.target_id
      and t.organization_id=w.organization_id and t.workspace_id=w.workspace_id
      and t.kind='cloud_sandbox' and t.state='online' and t.capabilities ? 'browser.navigate'
      and (t.metadata->>'healthManaged' is distinct from 'true'
        or t.last_heartbeat_at between clock_timestamp()-interval '120 seconds' and clock_timestamp())
    where w.id=${command.workspaceId} and w.profile_id=${command.profileId}
      and w.job_id is null and w.transport='cloud'
      and (
        (w.control_fence=${command.fence} and w.desired_control='agent' and w.state in ('starting','agent'))
        or (${sidebarBrowserEnabled()} and w.a5_call_id=${binding.policy.snapshotId}
          and w.execution_context->>'kind'='d-entry-a5-browser-workspace'
          and w.state in ('agent','takeover_pending','human','resume_pending','paused'))
      )
      and w.organization_id=${ctx.organizationId} and w.workspace_id=${ctx.workspaceId}
      and w.owner_id=${ctx.actor.id} and w.stopped_at is null
      and w.session_id=${binding.task.chatSessionId} and w.a5_call_id is not null
      and task.status in ('queued','running') and task.cancel_requested_at is null
      and ${queuedDeadline}>clock_timestamp()
    ${workspaceWrite ? tx`for no key update of w` : tx`for share of w`}
    ${reserving ? tx`for no key update of task` : tx`for share of task,t`}`;
  if (!row) throw denied();
  const recorded = source.parse(row.execution_context);
  const profile = BrowserProfileSchema.parse(row.profile);
  return withDEntryToolOperationPolicy(
    tx,
    binding,
    ctx.requestId,
    async ({ claim }) => {
      const operationId = binding.attempt.operationId;
      if (row.a5_call_id !== binding.policy.snapshotId) {
        const original = workspaceAct.parse({
          command: 'act',
          workspaceId: command.workspaceId,
          profileId: command.profileId,
          fence: command.fence,
          observationId: command.observationId,
          action: command.action,
        });
        const [opening] = await tx`select o.id from allrice_runtime_operations o
          join allrice_run_events e on e.id=${row.a5_call_id} and e.run_id=o.run_id
            and e.organization_id=o.organization_id and e.workspace_id=o.workspace_id
          where o.id=${recorded.operationId} and o.run_id=${row.run_id}
            and o.organization_id=${ctx.organizationId} and o.workspace_id=${ctx.workspaceId}
            and o.snapshot#>>'{binding,policy,snapshotId}'=e.id::text
            and o.snapshot->>'status'='running' and o.snapshot->>'cancelRequestId' is null
            and o.lease_expires_at>clock_timestamp()
            and e.payload->'session'=${tx.json(claim.session)}
            and e.payload->>'loginSessionId'=${claim.loginSessionId}
            and (o.run_id=${binding.task.runId} or exists (
              ${dEntryBrowserContinuations(
                tx,
                {
                  ...binding.task.scope,
                  runId: row.run_id,
                  browserId: command.workspaceId,
                  operationId: recorded.operationId,
                  claim,
                  workerId: row.worker_id,
                },
                'live',
              )}
            ))`;
        if (
          !opening ||
          recorded.kind !== 'd-entry-a5-browser-workspace' ||
          row.state !== 'agent' ||
          row.acknowledged_fence !== command.fence ||
          claim.tool !== 'browser.workspace' ||
          claim.argumentsDigest !== digest(original) ||
          command.actor !== 'agent' ||
          binding.action !==
            (command.action.type === 'observe'
              ? 'cloud.browser.observe'
              : 'cloud.browser.act') ||
          binding.inputDigest !== digest(command) ||
          binding.baseline.length ||
          binding.dataScope.length ||
          binding.execution.targetKind !== 'cloud_sandbox' ||
          binding.execution.targetId !== row.target_id ||
          binding.execution.grantId !== row.grant_id ||
          binding.execution.grantVersion !== row.grant_version ||
          binding.execution.scopeDigest !== digest(profile) ||
          binding.execution.workCopy.id !== row.profile_id ||
          !runtimeContractEqual(
            binding.command,
            commandBinding(command, profile, original),
          ) ||
          (command.action.type === 'navigate' &&
            !allowed(profile, command.action.url)) ||
          !runtimeContractEqual(saved.observation, row.observation)
        )
          throw denied();
        const observation = BrowserObservationSchema.parse(saved.observation);
        if (
          (command.action.type === 'click' &&
            (observation.id !== command.observationId ||
              !browserObservationCurrent(observation, {
                profileId: command.profileId,
                fence: command.fence,
                now: Date.now(),
              }))) ||
          (command.action.type === 'click' &&
            !observation.elements.some(
              ({ id, tag, sensitive }) =>
                command.action.type === 'click' &&
                id === command.action.elementId &&
                ['a', 'button'].includes(tag) &&
                !sensitive,
            ))
        )
          throw denied();
        return {
          binding,
          payload: command,
          profile,
          continuation: { observation },
          taskId: row.task_id,
          deadlineAt: row.deadline.toISOString(),
        };
      }
      const intent = await browserIntent(tx, claim, recorded.arguments);
      const { args } = intent;
      if (
        row.run_id !== binding.task.runId ||
        !claim.skillPins.length ||
        intent.kind !== recorded.kind ||
        recorded.operationId !== operationId ||
        claim.argumentsDigest !== digest(recorded.arguments) ||
        binding.inputDigest !== digest(command) ||
        binding.baseline.length !== 0 ||
        binding.dataScope.length !== 0 ||
        command.actor !== 'agent' ||
        command.observationId !== null ||
        command.action.type !== 'navigate' ||
        command.action.url !== args.url ||
        !permittedIntent(profile, intent) ||
        binding.execution.targetKind !== 'cloud_sandbox' ||
        binding.execution.targetId !== row.target_id ||
        binding.execution.grantId !== row.grant_id ||
        binding.execution.grantVersion !== row.grant_version ||
        binding.execution.scopeDigest !== digest(profile) ||
        binding.execution.workCopy.kind !== 'cloud_copy' ||
        binding.execution.workCopy.id !== row.profile_id ||
        !runtimeContractEqual(
          binding.command,
          commandBinding(command, profile, intent.input),
        )
      )
        throw denied();
      if (intent.kind === 'd-entry-a5-static-browser') {
        const [verification] = await tx`
          select id from allrice_static_browser_verifications
          where id=${operationId} and a5_call_id=${binding.policy.snapshotId}
            and state in ('admitted','running') and deadline_at>clock_timestamp()
            and target=${tx.json(intent.input.target)} and plan=${tx.json(intent.input.plan)}
            and target_id=${row.target_id} and parent_grant_id=${row.grant_id}
          for share`;
        if (!verification) throw denied();
        const controls = await readRuntimePolicyControls(tx, ctx, true);
        const automation = await readWorkAutomation(
          tx,
          {
            organizationId: claim.session.organizationId,
            workspaceId: claim.session.workspaceId,
            userId: claim.session.personId,
          },
          true,
        );
        if (
          runtimePolicyActionDecision(
            controls,
            'cloud.browser.observe',
            [],
            automation.settings,
          ).effect !== 'allow'
        )
          throw denied();
      }
      return {
        binding,
        payload: command,
        profile,
        args,
        intent,
        taskId: row.task_id,
        deadlineAt: row.deadline.toISOString(),
      };
    },
    { continuingBrowser: allowBrowserContinuation },
  );
}

/** Atomic registration from the actual native invocation; existing browser
 * targets, read-only renderer and P04 policies govern the new source. */
export async function createDEntryBrowserRun(
  input: {
    transaction: TransactionSql;
    runId: string;
    workerId: string;
    requestId: string;
    claim: Omit<DEntryToolOperationClaim, 'operationId' | 'operationDigest'>;
    arguments: unknown;
    signal: AbortSignal;
  },
  db: Database = getDatabase(),
) {
  const { claim, runId, signal } = input;
  const { organizationId, workspaceId, personId, threadId } = claim.session;
  if (
    !browserControlEnabled() ||
    !['browser.run', 'browser.workspace'].includes(claim.tool) ||
    claim.argumentsDigest !== digest(input.arguments)
  )
    throw denied();
  const workerId = UuidSchema.parse(input.workerId);
  const ctx = {
    actor: { type: 'user' as const, id: personId },
    organizationId,
    workspaceId,
    requestId: input.requestId,
  };
  const ledger = createBrowserOperationLedger(ctx, db);
  return input.transaction.savepoint(async (tx) => {
    signal.throwIfAborted();
    const [run] = await tx<{ execution_spec: unknown }[]>`
      select execution_spec from allrice_runs where id=${runId}
        and organization_id=${organizationId} and workspace_id=${workspaceId}
        and owner_id=${personId} and state='running' and visibility='private'
        and execution_spec->>'generation'='4.0'`;
    if (!run) throw denied();
    const task = RuntimeTaskRefSchema.parse({
      scope: { organizationId, workspaceId, projectId: null },
      chatSessionId: threadId,
      runId,
      rootRunId: runId,
      parentRunId: null,
      frozenConfiguration: {
        employeeVersionId: claim.session.preset.employeeVersionId,
        digest: digest(run.execution_spec),
      },
    });
    await assertDEntryToolClaimWitness(tx, { task }, claim);
    const intent = await browserIntent(tx, claim, input.arguments);
    const { args } = intent;
    const key = `d-entry-browser-run:${runId}:${claim.callKey}`;
    const operationId = cloudStableId(key);
    const id = cloudStableId(key + ':workspace');
    const taskId = cloudStableId(key + ':task');
    const profileId = cloudStableId(key + ':profile');
    const [previous] = await tx<{ grant_id: string; worker_id: string }[]>`
      select grant_id,worker_id from allrice_browser_workspaces
      where id=${id} and organization_id=${organizationId} and workspace_id=${workspaceId}
        and run_id=${runId} and owner_id=${personId} and job_id is null`;
    if (previous && previous.worker_id !== workerId) throw denied();
    const grants = await tx<
      { id: string; version: number; target_id: string; profile: unknown }[]
    >`
      select g.id,g.version,g.target_id,g.profile from allrice_browser_control_grants g
      join allrice_execution_targets t on t.id=g.target_id
        and t.organization_id=g.organization_id and t.workspace_id=g.workspace_id
      where g.organization_id=${organizationId} and g.workspace_id=${workspaceId}
        and g.owner_id=${personId} and g.enabled and g.revoked_at is null and g.transport='cloud'
        and t.kind='cloud_sandbox' and t.state='online' and t.capabilities ? 'browser.navigate'
        and (${previous?.grant_id ?? null}::uuid is null or g.id=${previous?.grant_id ?? null}::uuid)
        and (${intent.grantId}::uuid is null or g.id=${intent.grantId}::uuid)
      order by g.created_at desc,g.id`;
    const grant = grants.find((g) =>
      permittedIntent(BrowserProfileSchema.parse(g.profile), intent),
    );
    if (!grant) throw denied();
    const profile = BrowserProfileSchema.parse(grant.profile);
    const command = BrowserCommandSchema.parse({
      version: 1,
      workspaceId: id,
      profileId,
      actor: 'agent',
      fence: 1,
      observationId: null,
      action: { type: 'navigate', url: args.url },
    });
    const plan = {
      task,
      attempt: {
        operationId,
        attemptId: cloudStableId(key + ':attempt'),
        attemptNumber: 1,
        generation: claim.leaseEpoch,
        fence: 1,
      },
      requestedBy: ctx.actor,
      execution: {
        targetId: grant.target_id,
        targetKind: 'cloud_sandbox',
        deviceId: null,
        grantId: grant.id,
        grantVersion: grant.version,
        scopeDigest: digest(profile),
        workCopy: { id: profileId, kind: 'cloud_copy' },
      },
      action: 'cloud.browser.act',
      inputDigest: digest(command),
      command: commandBinding(command, profile, intent.input),
      baseline: [],
      dataScope: [],
    };
    const proof: DEntryToolOperationClaim = {
      ...claim,
      operationId,
      operationDigest: digest({ ...plan, policy: null }),
    };
    const binding = RuntimeActionBindingSchema.parse({
      ...plan,
      policy: {
        source: 'd-entry-a5',
        snapshotId: cloudStableId(key + ':claim'),
        digest: digest(proof),
      },
    });
    await lockDEntryToolHost(tx, claim);
    const budgets = await ensureRuntimeOperationRoot(
      ledger,
      task,
      claim.expiresAt,
      db,
      tx,
    );
    const snapshot = await ledger.createOperation(
      {
        snapshot: RuntimeOperationSnapshotSchema.parse({
          contractVersion: 1,
          binding,
          stepId: null,
          agentInstanceId: null,
          processId: null,
          cancelRequestId: null,
          status: 'planned',
          result: null,
          idempotencyKey: cloudStableId(key + ':delivery'),
        }),
        reservations: budgets.map(({ metric }) => ({
          metric,
          amount:
            metric === 'tool_calls'
              ? 1
              : metric === 'wall_time'
                ? 30_000
                : metric === 'output_bytes'
                  ? 1_000_000
                  : 0,
          accountingId: cloudStableId(key + ':meter:' + metric),
        })),
        dEntrySource: {
          claim: proof,
          async registerBackendInputs(transaction) {
            const frozen = source.parse({
              kind: intent.kind,
              operationId,
              arguments: input.arguments,
            });
            const steps = args.steps.map((step) =>
              step.type === 'waitFor'
                ? {
                    type: 'wait_for',
                    selector: step.selector,
                    timeoutMs: step.timeoutMs,
                  }
                : step.type === 'followLink'
                  ? { type: 'follow_link', selector: step.selector }
                  : {
                      type: 'scroll',
                      direction: step.direction,
                      distancePx: step.pixels,
                    },
            );
            await transaction`insert into allrice_managed_browser_tasks
            (id,organization_id,workspace_id,run_id,target_id,a5_call_id,tool_call_id,start_url,allowed_domains,steps)
            values(${taskId},${organizationId},${workspaceId},${runId},${grant.target_id},
              ${binding.policy.snapshotId},${claim.callId},${args.url},
              ${transaction.json([new URL(args.url).hostname])},${transaction.json(steps)})`;
            await transaction`insert into allrice_browser_workspaces
            (id,organization_id,workspace_id,owner_id,run_id,session_id,worker_id,task_id,a5_call_id,
              grant_id,grant_version,profile_id,profile,execution_context,expires_at)
            values(${id},${organizationId},${workspaceId},${personId},${runId},${threadId},${workerId},${taskId},
              ${binding.policy.snapshotId},${grant.id},${grant.version},${profileId},${transaction.json(profile)},
              ${transaction.json(frozen as Parameters<TransactionSql['json']>[0])},
              least(${claim.expiresAt}::timestamptz,clock_timestamp()+${profile.lifetimeMs}*interval '1 millisecond'))`;
            await transaction`insert into allrice_browser_operation_inputs
            (operation_id,browser_workspace_id,binding,payload)
            values(${operationId},${id},${transaction.json(binding)},${transaction.json(command)})`;
            if (intent.kind === 'd-entry-a5-static-browser') {
              await transaction`insert into allrice_static_browser_verifications
                (id,organization_id,workspace_id,owner_id,run_id,session_id,worker_id,a5_call_id,
                 call_id,request_digest,target,plan,execution_context,location,execution_reason,
                 target_id,parent_grant_id,parent_grant_version,attempt_id,deadline_at)
                values(${operationId},${organizationId},${workspaceId},${personId},${runId},${threadId},
                 ${workerId},${binding.policy.snapshotId},${claim.callId},${claim.argumentsDigest},
                 ${transaction.json(intent.input.target)},${transaction.json(intent.input.plan)},${transaction.json(frozen as Parameters<TransactionSql['json']>[0])},
                 'cloud','bound_execution',${grant.target_id},${grant.id},${grant.version},
                 ${binding.attempt.attemptId},${claim.expiresAt})`;
            }
          },
        },
      },
      tx,
    );
    // The task insert already acquired the target FK lock. Never wait for an
    // account holder while this transaction still owns its upstream locks.
    if (sidebarBrowserEnabled() && !(await tryBrowserAccountLock(tx, personId)))
      throw Object.assign(Error('BROWSER_QUEUE_RETRY'), { code: '55P03' });
    signal.throwIfAborted();
    return {
      snapshot,
      ledger,
      ctx,
      claim,
      arguments: input.arguments,
      args,
      intent,
      profile,
      workerId,
      taskId,
      workspaceId: id,
    };
  });
}

type Created = Awaited<ReturnType<typeof createDEntryBrowserRun>>;

export function requestDEntrySidebarControl(
  op: Created,
  leaseToken: string,
  request: {
    effect: 'takeover' | 'return' | 'close' | 'login';
    fence: number;
    requestId: string;
  },
  db: Database = getDatabase(),
) {
  return withRetryableTransaction(
    db,
    async (tx) => {
      await checkDEntrySidebarLease(tx, op, leaseToken);
      return advanceDEntryBrowserFence(
        tx,
        op.workspaceId,
        request.fence,
        request.requestId,
        request.effect,
      );
    },
    { site: 'sidebar-browser-control-request', retryLockTimeout: true },
  );
}

async function checkDEntrySidebarLease(
  tx: TransactionSql,
  op: Created,
  leaseToken: string,
) {
  if (
    !sidebarBrowserEnabled() ||
    op.intent.kind !== 'd-entry-a5-browser-workspace'
  )
    throw denied();
  const { binding } = op.snapshot;
  await tx`set local lock_timeout='500ms'`;
  await assertDEntryOperationLease(tx, { binding, leaseToken });
  await createRuntimePolicyAdmission(op.ledger.policyOptions)(
    {
      transaction: tx,
      binding,
      phase: 'replay',
      now: new Date(),
      allowBrowserContinuation: true,
    },
    { browserWorkspaceWrite: true },
  );
}

export function acknowledgeDEntrySidebarControl(
  op: Created,
  leaseToken: string,
  fence: number,
  observation: BrowserObservation | null,
  db: Database = getDatabase(),
  save?: { origin: string; cookies: unknown },
) {
  return withRetryableTransaction(
    db,
    async (tx) => {
      await checkDEntrySidebarLease(tx, op, leaseToken);
      const parsed = observation && BrowserObservationSchema.parse(observation);
      if (
        parsed &&
        (parsed.screenshotObjectId !== null ||
          !browserObservationCurrent(parsed, {
            profileId: op.snapshot.binding.execution.workCopy.id,
            fence,
            now: Date.now(),
          }))
      )
        throw denied();
      const [changed] = await tx`update allrice_browser_workspaces
      set state=desired_control,acknowledged_fence=control_fence,observation=${parsed ? tx.json(parsed) : null},
        last_heartbeat_at=clock_timestamp()
      where id=${op.workspaceId} and worker_id=${op.workerId} and control_fence=${fence} and
        state=${parsed ? 'resume_pending' : 'takeover_pending'} and
        desired_control=${parsed ? 'agent' : 'human'} returning id`;
      if (!changed) throw denied();
      if (parsed) await recordSidebarOpeningReady(tx, op, parsed);
      if (parsed && save && op.profile.allowHumanCredentials) {
        // Optional persistence must leave the acknowledged return intact if the
        // site's cookies are ineligible or login-state storage is unavailable.
        await tx
          .savepoint((storage) =>
            saveSidebarBrowserLogin(
              storage,
              op.claim.session,
              save.origin,
              save.cookies,
            ),
          )
          .catch(() => undefined);
      }
      return parsed;
    },
    { site: 'sidebar-browser-control-acknowledge', retryLockTimeout: true },
  );
}

async function currentContinuingWorkspace(
  tx: TransactionSql,
  input: DEntryDataAction & { workerId: string },
  open?: z.infer<typeof workspaceOpen>,
) {
  if (open?.location === 'local' || open?.requireLocalInputs) return null;
  const { organizationId, workspaceId } = input.claim.session;
  const rows = dEntryBrowserContinuations(
    tx,
    {
      organizationId,
      workspaceId,
      claim: input.claim,
      workerId: input.workerId,
    },
    'live',
  );
  const [workspace] = await tx<
    {
      id: string;
      profile_id: string;
      control_fence: number;
      state: string;
      grant_id: string;
      profile: unknown;
    }[]
  >`select live.id,live.profile_id,live.control_fence,live.state,w.grant_id,w.profile from (${rows}) live
    join allrice_browser_workspaces w on w.id=live.id
    order by live.id limit 1`;
  if (
    workspace &&
    open &&
    ((open.grantId && open.grantId !== workspace.grant_id) ||
      !allowed(BrowserProfileSchema.parse(workspace.profile), open.url))
  )
    throw denied();
  return workspace
    ? {
        workspaceId: workspace.id,
        profileId: workspace.profile_id,
        fence: workspace.control_fence,
        state: workspace.state,
      }
    : null;
}

export async function readDEntryContinuingBrowserWorkspace(
  input: DEntryDataAction & { transaction: TransactionSql; workerId: string },
) {
  if (!sidebarBrowserEnabled() || !browserControlEnabled()) return null;
  return withDEntryDataAction(
    input.transaction,
    input,
    'browser.workspace',
    () =>
      currentContinuingWorkspace(
        input.transaction,
        input,
        workspaceOpen.parse(input.arguments),
      ),
    'read',
  );
}

export async function listDEntryBrowserProfiles(
  input: DEntryDataAction & { workerId?: string },
  db: Database = getDatabase(),
) {
  z.strictObject({ command: z.literal('profiles') }).parse(input.arguments);
  return db.begin((tx) =>
    withDEntryDataAction(tx, input, 'browser.workspace', async () => {
      if (!browserControlEnabled()) throw denied();
      const { organizationId, workspaceId, personId } = input.claim.session;
      const readRows = () =>
        tx<{ id: string; profile: unknown }[]>`
        select g.id,g.profile from allrice_browser_control_grants g
        join allrice_execution_targets t on t.id=g.target_id and t.organization_id=g.organization_id
          and t.workspace_id=g.workspace_id and t.kind='cloud_sandbox' and t.state='online'
          and t.capabilities ? 'browser.navigate'
        where g.organization_id=${organizationId} and g.workspace_id=${workspaceId}
          and g.owner_id=${personId} and g.enabled and g.revoked_at is null and g.transport='cloud'
        order by g.created_at desc,g.id limit 32`;
      let rows = await readRows();
      if (!rows.length) {
        // Skip workspace lock contention when the user already has any paused
        // or revoked cloud browser grant history (which must never be restored).
        const [anyCloudGrant] = await tx`
          select 1 from allrice_browser_control_grants
          where organization_id=${organizationId} and workspace_id=${workspaceId}
            and owner_id=${personId} and transport='cloud' limit 1`;
        if (!anyCloudGrant) {
          await prepareTenantCloudGrants(tx, {
            organizationId,
            workspaceId,
            personIds: [personId],
            kinds: ['browser'],
          });
          rows = await readRows();
        }
      }
      const workspace =
        sidebarBrowserEnabled() && input.workerId
          ? await currentContinuingWorkspace(tx, {
              ...input,
              workerId: input.workerId,
            })
          : null;
      return {
        ...(workspace && { workspace }),
        profiles: rows.flatMap(({ id, profile }) => {
          const settings = BrowserProfileSchema.parse(profile);
          return settings.network === 'local_sites'
            ? []
            : [
                {
                  grantId: id,
                  executionLocation: 'cloud',
                  network: settings.network ?? 'exact_public_sites',
                  origins: settings.origins,
                  readOnly: true,
                },
              ];
        }),
      };
    }),
  );
}

export async function createDEntryBrowserAction(
  input: Parameters<typeof createDEntryBrowserRun>[0],
  db: Database = getDatabase(),
) {
  const args = workspaceAct.parse(input.arguments);
  const { organizationId, workspaceId, personId, threadId } =
    input.claim.session;
  const ctx = {
    actor: { type: 'user' as const, id: personId },
    organizationId,
    workspaceId,
    requestId: input.requestId,
  };
  const ledger = createBrowserOperationLedger(ctx, db);
  // Production admission already holds Host -> Run. Never queue behind a
  // heartbeat that owns Root and may need that Run. Roll back before dispatch.
  const tx = input.transaction;
  await tx`select root_run_id from allrice_runtime_roots where root_run_id=${input.runId}
    and organization_id=${organizationId} and workspace_id=${workspaceId} for update nowait`;
  return withDEntryDataAction(
    input.transaction,
    input,
    'browser.workspace',
    async (task) => {
      const tx = input.transaction;
      const [owner] = await tx<
        { binding: unknown; observation: unknown; profile: unknown }[]
      >`
      select i.binding,w.observation,w.profile from allrice_browser_workspaces w
      join allrice_browser_operation_inputs i on i.operation_id=(w.execution_context->>'operationId')::uuid and i.browser_workspace_id=w.id
      where w.id=${args.workspaceId} and w.profile_id=${args.profileId} and w.control_fence=${args.fence}
        and w.acknowledged_fence=${args.fence} and w.state='agent' and w.desired_control='agent'
        and w.execution_context->>'kind'='d-entry-a5-browser-workspace'
        and w.organization_id=${organizationId} and w.workspace_id=${workspaceId}
        and w.owner_id=${personId} and w.session_id=${threadId}
        and w.worker_id=${input.workerId} and w.expires_at>clock_timestamp()
        and w.stopped_at is null and (
          w.run_id=${input.runId} or exists (
            ${dEntryBrowserContinuations(
              tx,
              {
                organizationId,
                workspaceId,
                browserId: args.workspaceId,
                claim: input.claim,
                workerId: input.workerId,
              },
              'live',
            )}
          )
        )`;
      if (!owner) throw denied();
      const opening = RuntimeActionBindingSchema.parse(owner.binding);
      const profile = BrowserProfileSchema.parse(owner.profile);
      const command = BrowserCommandSchema.parse({
        version: 1,
        workspaceId: args.workspaceId,
        profileId: args.profileId,
        actor: 'agent',
        fence: args.fence,
        observationId: args.observationId,
        action: args.action,
      });
      const observation = BrowserObservationSchema.parse(owner.observation);
      if (args.action.type === 'click' && observation.id !== args.observationId)
        throw denied();
      const key = `d-entry-browser-act:${task.runId}:${input.claim.callKey}`;
      const operationId = cloudStableId(key);
      const plan = {
        task,
        attempt: {
          operationId,
          attemptId: cloudStableId(key + ':attempt'),
          attemptNumber: 1,
          generation: input.claim.leaseEpoch,
          // Each ledger operation starts at 1; the command binds browser control.
          fence: 1,
        },
        requestedBy: ctx.actor,
        execution: opening.execution,
        action:
          command.action.type === 'observe'
            ? 'cloud.browser.observe'
            : 'cloud.browser.act',
        inputDigest: digest(command),
        command: commandBinding(command, profile, args),
        baseline: [],
        dataScope: [],
      };
      const proof: DEntryToolOperationClaim = {
        ...input.claim,
        operationId,
        operationDigest: digest({ ...plan, policy: null }),
      };
      const binding = RuntimeActionBindingSchema.parse({
        ...plan,
        policy: {
          source: 'd-entry-a5',
          snapshotId: cloudStableId(key + ':claim'),
          digest: digest(proof),
        },
      });
      const budgets = await ensureRuntimeOperationRoot(
        ledger,
        task,
        proof.expiresAt,
        db,
        tx,
      );
      const snapshot = await ledger.createOperation(
        {
          snapshot: RuntimeOperationSnapshotSchema.parse({
            contractVersion: 1,
            binding,
            stepId: null,
            agentInstanceId: null,
            processId: null,
            cancelRequestId: null,
            status: 'planned',
            result: null,
            idempotencyKey: cloudStableId(key + ':delivery'),
          }),
          reservations: budgets.map(({ metric }) => ({
            metric,
            amount: metric === 'tool_calls' ? 1 : 0,
            accountingId: cloudStableId(key + ':meter:' + metric),
          })),
          dEntrySource: {
            claim: proof,
            async registerBackendInputs(transaction) {
              await transaction`insert into allrice_browser_operation_inputs
            (operation_id,browser_workspace_id,binding,payload,observation)
            values(${operationId},${command.workspaceId},${transaction.json(binding)},
              ${transaction.json(command)},${transaction.json(observation)})`;
            },
          },
        },
        tx,
      );
      return {
        snapshot,
        ledger,
        ctx,
        claim: input.claim,
        workerId: input.workerId,
        command,
        observation,
      };
    },
    true,
  );
}

/** A read using the old fence can discover a verified handoff. The old
 * fence never authorizes a click, navigation, or new physical observation. */
export async function readDEntryBrowserHandoff(
  input: Parameters<typeof createDEntryBrowserRun>[0],
  db: Database = getDatabase(),
) {
  if (!sidebarBrowserEnabled()) return null;
  const args = workspaceAct.parse(input.arguments);
  if (args.action.type !== 'observe') return null;
  const { organizationId, workspaceId, personId, threadId } =
    input.claim.session;
  const tx = input.transaction;
  const [changed] = await tx`select id from allrice_browser_workspaces
    where id=${args.workspaceId} and organization_id=${organizationId} and workspace_id=${workspaceId}
      and owner_id=${personId} and session_id=${threadId}
      and profile_id=${args.profileId} and control_fence>${args.fence} and state='agent'`;
  if (!changed) return null;
  await tx`select root_run_id from allrice_runtime_roots where root_run_id=${input.runId}
    and organization_id=${organizationId} and workspace_id=${workspaceId} for update nowait`;
  return withDEntryDataAction(
    tx,
    input,
    'browser.workspace',
    async () => {
      await lockDEntryBrowserWorkspaceGrant(tx, input, args.workspaceId);
      const [row] = await tx<
        {
          binding: unknown;
          observation: unknown;
          control_fence: number;
          run_id: string;
        }[]
      >`
      select i.binding,w.observation,w.control_fence,w.run_id from allrice_browser_workspaces w
      join allrice_browser_operation_inputs i on i.operation_id=(w.execution_context->>'operationId')::uuid
        and i.browser_workspace_id=w.id
      join allrice_run_events e on e.id=w.a5_call_id and e.run_id=w.run_id
        and e.payload->'session'=${tx.json(input.claim.session)}
        and e.payload->>'loginSessionId'=${input.claim.loginSessionId}
      join allrice_runtime_operations o on o.id=i.operation_id and o.run_id=w.run_id
        and o.snapshot->>'status'='running' and o.snapshot->>'cancelRequestId' is null
        and o.lease_expires_at>clock_timestamp()
      where w.id=${args.workspaceId} and w.profile_id=${args.profileId}
        and w.organization_id=${organizationId} and w.workspace_id=${workspaceId}
        and w.owner_id=${personId} and w.session_id=${threadId}
        and w.worker_id=${input.workerId} and w.expires_at>clock_timestamp()
        and w.stopped_at is null and (
          w.run_id=${input.runId} or exists (
            ${dEntryBrowserContinuations(
              tx,
              {
                organizationId,
                workspaceId,
                browserId: args.workspaceId,
                claim: input.claim,
                workerId: input.workerId,
              },
              'live',
            )}
          )
        )
        and w.control_fence>${args.fence} and w.control_fence=w.acknowledged_fence
        and w.state='agent' and w.desired_control='agent' and w.observation is not null
      for share of w nowait`;
      if (!row) throw denied();
      if (row.run_id === input.runId) {
        const binding = RuntimeActionBindingSchema.parse(row.binding);
        const ctx = {
          organizationId,
          workspaceId,
          actor: { type: 'user' as const, id: personId },
          requestId: input.requestId,
        };
        const ledger = createBrowserOperationLedger(ctx, db);
        await createRuntimePolicyAdmission(ledger.policyOptions)({
          transaction: tx,
          binding,
          phase: 'replay',
          now: new Date(),
        });
      }
      const observation = BrowserObservationSchema.parse(row.observation);
      if (
        observation.screenshotObjectId !== null ||
        observation.fence !== row.control_fence
      )
        throw denied();
      return {
        workspaceId: args.workspaceId,
        profileId: args.profileId,
        fence: row.control_fence,
        executionLocation: 'cloud' as const,
        trusted: false as const,
        observation,
      };
    },
    true,
  );
}

/** Preserve the opening's first delivered observation across later human
 * control fences, where the workspace's readable observation is cleared. */
async function recordSidebarOpeningReady(
  tx: TransactionSql,
  op: Created,
  observation: BrowserObservation,
) {
  await tx`update allrice_browser_operation_inputs
    set result_observation_id=${observation.id}
    where operation_id=${op.snapshot.binding.attempt.operationId}
      and browser_workspace_id=${op.workspaceId} and result_observation_id is null`;
}

export async function recordDEntryBrowserObservation(
  op: Created,
  leaseToken: string,
  observation: BrowserObservation,
  db: Database = getDatabase(),
  publish?: (tx: TransactionSql) => Promise<string>,
) {
  const { binding } = op.snapshot;
  return db.begin(async (tx) => {
    await tx`set local lock_timeout='500ms'`;
    if (publish)
      await lockWorkspaceStorageQuota(
        tx,
        op.ctx.organizationId,
        op.ctx.workspaceId,
      );
    await assertDEntryOperationLease(tx, { binding, leaseToken });
    await checkDEntryBrowserRun(tx, op.ctx, binding, { workspaceWrite: true });
    const parsed = BrowserObservationSchema.parse({
      ...observation,
      ...(publish ? { screenshotObjectId: await publish(tx) } : {}),
    });
    const [current] = await tx`update allrice_browser_workspaces
      set state='agent',acknowledged_fence=control_fence,observation=${tx.json(parsed)},
        last_heartbeat_at=clock_timestamp()
      where id=${op.workspaceId} and a5_call_id=${binding.policy.snapshotId}
        and profile_id=${parsed.profileId} and control_fence=${parsed.fence}
        and desired_control='agent' and state='starting' returning id`;
    if (!current) throw denied();
    if (
      sidebarBrowserEnabled() &&
      op.intent.kind === 'd-entry-a5-browser-workspace'
    )
      await recordSidebarOpeningReady(tx, op, parsed);
    return parsed;
  });
}

export async function finishDEntryBrowserAction(
  op: Awaited<ReturnType<typeof createDEntryBrowserAction>>,
  leaseToken: string,
  observation: BrowserObservation | null,
  db: Database = getDatabase(),
  {
    publish,
    beforeStart = false,
  }: {
    publish?: (tx: TransactionSql) => Promise<string>;
    beforeStart?: boolean;
  } = {},
) {
  const { binding } = op.snapshot;
  const { scope } = binding.task;
  const { operationId } = binding.attempt;
  return db.begin(async (tx) => {
    if (publish)
      await lockWorkspaceStorageQuota(
        tx,
        op.ctx.organizationId,
        op.ctx.workspaceId,
      );
    await tx`select root_run_id from allrice_runtime_roots
      where root_run_id=${binding.task.rootRunId} and organization_id=${scope.organizationId}
        and workspace_id=${scope.workspaceId} for update`;
    if (beforeStart) {
      const [unstarted] =
        await tx`select op.id from allrice_runtime_operations op
        where op.id=${operationId} and op.root_run_id=${binding.task.rootRunId}
          and op.run_id=${binding.task.runId} and op.organization_id=${scope.organizationId}
          and op.workspace_id=${scope.workspaceId} and op.snapshot->'binding'=${tx.json(binding)}
          and op.lease_token_hash=encode(sha256(convert_to(${leaseToken},'UTF8')),'hex')
          and op.snapshot->>'status' in ('dispatched','cancel_requested','unknown')
          and not exists (
            select 1 from allrice_runtime_operation_events event
            where event.operation_id=op.id and event.payload#>>'{signal,type}'='operation.started'
          )
        for update`;
      if (!unstarted || observation || publish) throw denied();
    }
    const [input] = await tx<{ created_at: Date }[]>`
      select created_at from allrice_browser_operation_inputs
      where operation_id=${operationId} and browser_workspace_id=${op.command.workspaceId}
        and binding=${tx.json(binding)} and lease_token=${leaseToken} and result is null for update`;
    if (!input) throw denied();
    let result: BrowserObservation | null = null;
    if (observation) {
      try {
        result = await tx.savepoint(async (current) => {
          await assertDEntryOperationLease(current, { binding, leaseToken });
          await createRuntimePolicyAdmission(op.ledger.policyOptions)(
            {
              transaction: current,
              binding,
              now: new Date(),
              phase: 'heartbeat',
            },
            { browserWorkspaceWrite: true },
          );
          const value = BrowserObservationSchema.parse({
            ...observation,
            ...(publish ? { screenshotObjectId: await publish(current) } : {}),
          });
          if (
            value.id === op.observation.id ||
            value.revision <= op.observation.revision ||
            value.fence !== op.command.fence ||
            value.profileId !== op.command.profileId
          )
            throw denied();
          const [changed] = await current`update allrice_browser_workspaces
            set observation=${current.json(value)},last_heartbeat_at=clock_timestamp()
            where id=${op.command.workspaceId} and state='agent' and desired_control='agent'
              and control_fence=${op.command.fence} and observation=${current.json(op.observation)}
            returning id`;
          if (!changed) throw denied();
          return value;
        });
      } catch {
        // The caller has joined the physical read-only action. The stale frame
        // is withheld even if the renderer produced a fresh capture.
      }
    }
    if (!result)
      await op.ledger.cancelDEntryOperation(
        scope,
        operationId,
        cloudStableId(operationId + ':act-cancel'),
        tx,
      );
    const outcome = result
      ? { observation: result, trusted: false }
      : { stopped: true };
    const at = new Date().toISOString();
    const evidence = {
      id: cloudStableId(operationId + ':evidence'),
      recordedAt: at,
      digest: digest(outcome),
    };
    const receipt: Parameters<typeof op.ledger.recordReceipt>[0] = {
      scope,
      operationId,
      leaseToken,
      attempt: binding.attempt,
      receiptId: cloudStableId(operationId + ':outcome'),
      signal: result
        ? {
            type: 'operation.outcome',
            result: { status: 'succeeded', effects: 'none', evidence },
          }
        : { type: 'operation.stopped', effects: 'none', evidence },
      evidence: outcome,
    };
    await tx`update allrice_browser_operation_inputs set result=${tx.json(outcome)},receipt=${tx.json(JSON.parse(JSON.stringify(receipt)))}
      where operation_id=${operationId}`;
    const recorded = await op.ledger.recordReceipt(receipt, tx);
    if (recorded.disposition !== 'applied') throw denied();
    const [meter] = await tx<
      {
        accounting_id: string;
        source: RuntimeUsageObservation['source'];
      }[]
    >`
      select r.accounting_id,b.source from allrice_runtime_reservations r
      join allrice_runtime_budgets b using(root_run_id,metric)
      where r.operation_id=${operationId} and r.metric='tool_calls'`;
    if (meter)
      await op.ledger.settleUsage(
        {
          scope,
          operationId,
          leaseToken,
          observation: {
            contractVersion: 1,
            observationId: cloudStableId(operationId + ':usage'),
            accountingId: meter.accounting_id,
            task: binding.task,
            source: meter.source,
            accountingBoundary: { kind: 'operation', attempt: binding.attempt },
            aggregation: 'self_only',
            metric: 'tool_calls',
            unit: 'calls',
            currency: null,
            state: 'settled',
            mode: 'cumulative',
            quality: 'measured',
            amount: beforeStart ? 0 : 1,
            window: {
              id: cloudStableId(operationId + ':usage-window'),
              startedAt: input.created_at.toISOString(),
              endedAt: at,
            },
            observedAt: at,
          },
        },
        tx,
      );
    return result;
  });
}

async function lockDEntryBrowserWorkspaceGrant(
  tx: TransactionSql,
  input: DEntryDataAction,
  browserId: string,
) {
  const { organizationId, workspaceId, personId, threadId } =
    input.claim.session;
  const [grant] = await tx`
    select g.id from allrice_browser_control_grants g
    join allrice_browser_workspaces w on w.grant_id=g.id and w.grant_version=g.version and w.profile=g.profile
      and w.organization_id=g.organization_id and w.workspace_id=g.workspace_id and w.owner_id=g.owner_id
    where w.id=${browserId} and w.session_id=${threadId}
      and g.organization_id=${organizationId} and g.workspace_id=${workspaceId} and g.owner_id=${personId}
      and g.enabled and g.revoked_at is null and g.transport='cloud'
    for share of g nowait`;
  if (!grant) throw denied();
}

export async function requestDEntryBrowserClose(
  input: DEntryDataAction & { workerId: string },
  db: Database = getDatabase(),
) {
  const args = workspaceClose.parse(input.arguments);
  const { organizationId, workspaceId, personId, threadId } =
    input.claim.session;
  return withRetryableTransaction(
    db,
    async (tx) => {
      await tx`select root_run_id from allrice_runtime_roots where root_run_id=${input.runId}
      and organization_id=${organizationId} and workspace_id=${workspaceId} for update nowait`;
      return withDEntryDataAction(
        tx,
        input,
        'browser.workspace',
        async () => {
          await lockDEntryBrowserWorkspaceGrant(tx, input, args.workspaceId);
          const [owned] = await tx<
            {
              state: string;
              control_fence: number;
              stopped_at: Date | null;
              live: boolean;
            }[]
          >`
      select w.state,w.control_fence,w.stopped_at,
        (w.run_id=${input.runId} or exists (
          ${dEntryBrowserContinuations(
            tx,
            {
              organizationId,
              workspaceId,
              browserId: args.workspaceId,
              claim: input.claim,
              workerId: input.workerId,
            },
            'live',
          )}
        )) as live
      from allrice_browser_workspaces w
      join allrice_run_events c on c.id=w.a5_call_id and c.run_id=w.run_id
        and c.organization_id=w.organization_id and c.workspace_id=w.workspace_id
      where w.id=${args.workspaceId} and w.organization_id=${organizationId}
        and w.workspace_id=${workspaceId} and w.owner_id=${personId} and w.session_id=${threadId}
        and w.worker_id=${input.workerId} and w.job_id is null and w.transport='cloud'
        and c.payload->'session'=${tx.json(input.claim.session)}
        and c.payload->>'loginSessionId'=${input.claim.loginSessionId}
        and w.execution_context->>'kind'='d-entry-a5-browser-workspace'
      for no key update of w nowait`;
          if (!owned) throw denied();
          const requestId = cloudStableId(
            `a5-browser-close:${input.runId}:${input.claim.callKey}`,
          );
          const [previous] = await tx<{ request: unknown }[]>`
      select request from allrice_browser_control_requests
      where workspace_id=${args.workspaceId} and request_id=${requestId}`;
          if (previous) {
            if (!runtimeContractEqual(previous.request, args)) throw denied();
            return {
              workspaceId: args.workspaceId,
              stopped: owned.stopped_at !== null,
            };
          }
          if (
            !owned.live ||
            owned.stopped_at ||
            owned.control_fence !== args.fence ||
            owned.state !== 'agent'
          )
            throw denied();
          await tx`insert into allrice_browser_control_requests(workspace_id,request_id,request,resulting_fence)
      values(${args.workspaceId},${requestId},${tx.json(args)},${args.fence + 1})`;
          await tx`update allrice_browser_workspaces
      set desired_control='closed',state='close_pending',control_fence=control_fence+1
      where id=${args.workspaceId}`;
          return { workspaceId: args.workspaceId, stopped: false };
        },
        true,
      );
    },
    {
      site: 'd-entry-browser-close',
      signal: input.signal,
      retryLockTimeout: true,
      baseDelayMs: 175,
    },
  );
}

/** Read back a durable stop for this exact attempt, including one that was
 * canceled before any Chromium was admitted. No current grant is needed. */
export async function hasDEntryBrowserWorkspaceStopped(
  op: Pick<Created, 'snapshot' | 'workspaceId' | 'workerId' | 'taskId'>,
  db: Database = getDatabase(),
) {
  const { task, policy } = op.snapshot.binding;
  const [stopped] = await db`
    select id from allrice_browser_workspaces
    where id=${op.workspaceId} and worker_id=${op.workerId} and task_id=${op.taskId}
      and run_id=${task.runId} and a5_call_id=${policy.snapshotId}
      and organization_id=${task.scope.organizationId} and workspace_id=${task.scope.workspaceId}
      and state='closed' and stopped_at is not null`;
  return Boolean(stopped);
}

export function reserveDEntryBrowserRun(
  op: Created,
  leaseToken: string,
  db: Database = getDatabase(),
) {
  const { binding } = op.snapshot;
  const { scope } = binding.task;
  return db.begin(async (tx) => {
    await tx`set local lock_timeout='500ms'`;
    await assertDEntryOperationLease(tx, { binding, leaseToken });
    const current = await checkDEntryBrowserRun(tx, op.ctx, binding, {
      reserving: true,
    });
    const [target] = await tx<{ concurrency_limit: number }[]>`
      select concurrency_limit from allrice_execution_targets
      where id=${binding.execution.targetId} and organization_id=${scope.organizationId}
        and workspace_id=${scope.workspaceId} and state='online' for no key update nowait`;
    if (!target) throw denied();
    if (
      current.taskId !== op.taskId ||
      !('intent' in current) ||
      !current.intent
    )
      throw denied();
    const [load] = await tx<{ active: number }[]>`
      select count(*)::int as active from allrice_managed_browser_tasks
      where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
        and target_id=${binding.execution.targetId} and status='running'`;
    if ((load?.active ?? 0) >= target.concurrency_limit) return null;
    if (
      sidebarBrowserEnabled() &&
      !(await hasBrowserAccountSlot(
        tx,
        op.claim.session.personId,
        op.taskId,
        op.claim.session.employeeInstanceId,
      ))
    )
      return null;
    const [reserved] = await tx`
      update allrice_managed_browser_tasks set status='running',started_at=clock_timestamp()
      where id=${current.taskId} and run_id=${binding.task.runId}
        and a5_call_id=${binding.policy.snapshotId} and status='queued'
        and cancel_requested_at is null returning id`;
    if (!reserved) throw denied();
    if (current.intent.kind === 'd-entry-a5-static-browser') {
      const [started] = await tx`update allrice_static_browser_verifications
        set state='running',started_at=clock_timestamp()
        where id=${binding.attempt.operationId} and a5_call_id=${binding.policy.snapshotId}
          and state='admitted' returning id`;
      if (!started) throw denied();
    }
    return current;
  });
}

type BrowserRunOutcome = 'succeeded' | 'failed' | 'canceled' | 'unknown';
type BrowserRunReceipt = Parameters<Created['ledger']['recordReceipt']>[0];
type BrowserRunToSettle = Pick<
  Created,
  'snapshot' | 'workspaceId' | 'workerId' | 'taskId' | 'ledger'
> & { intent: { kind: Created['intent']['kind'] } };
type PublishBrowserRun = (tx: TransactionSql) => Promise<void | {
  outcome: BrowserVerificationOutcome;
  reportId: string;
  screenshotId: string;
}>;

/** Record the exact dispatcher’s close proof even after login or Skill
 * withdrawal. Unknown closure leaves the physical resource charged. */
export function finishDEntryBrowserRun(
  op: Created,
  leaseToken: string,
  outcome: BrowserRunOutcome,
  receipt: BrowserRunReceipt,
  db: Database = getDatabase(),
  publish?: PublishBrowserRun,
) {
  return settleDEntryBrowserRun(
    op,
    leaseToken,
    { outcome, receipt, publish },
    db,
  );
}

/** The start error may follow COMMIT. Only the original lease with no durable
 * start can be settled without a physical close proof. A committed start
 * receives cancellation intent because its dispatcher failed to receive it. */
export function cancelDEntryBrowserRunBeforeStart(
  op: BrowserRunToSettle,
  leaseToken: string,
  db: Database = getDatabase(),
) {
  const { attempt, task } = op.snapshot.binding;
  const { operationId } = attempt;
  const outcome = 'canceled';
  const evidence = {
    outcome,
    physicallyStopped: true,
    output: { notExecuted: true },
  };
  return settleDEntryBrowserRun(
    op,
    leaseToken,
    {
      outcome,
      beforeStart: true,
      receipt: {
        scope: task.scope,
        attempt,
        operationId,
        leaseToken,
        receiptId: cloudStableId(operationId + ':browser-outcome'),
        signal: {
          type: 'operation.stopped',
          effects: 'none',
          evidence: {
            id: cloudStableId(operationId + ':browser-evidence'),
            recordedAt: new Date().toISOString(),
            digest: digest(evidence),
          },
        },
        evidence,
      },
    },
    db,
  );
}

function settleDEntryBrowserRun(
  op: BrowserRunToSettle,
  leaseToken: string,
  {
    outcome,
    receipt,
    publish,
    beforeStart,
  }: {
    outcome: BrowserRunOutcome;
    receipt: BrowserRunReceipt;
    publish?: PublishBrowserRun;
    beforeStart?: true;
  },
  db: Database,
) {
  const { binding } = op.snapshot;
  const settle = async (tx: TransactionSql) => {
    const { scope } = binding.task;
    if (beforeStart) await tx`set local lock_timeout='500ms'`;
    if (publish)
      await lockWorkspaceStorageQuota(
        tx,
        scope.organizationId,
        scope.workspaceId,
      );
    await tx`select root_run_id from allrice_runtime_roots
      where root_run_id=${binding.task.rootRunId} and organization_id=${scope.organizationId}
        and workspace_id=${scope.workspaceId} for update`;
    if (beforeStart) {
      const { operationId } = binding.attempt;
      // startOperation locks the same root and attempt before it appends the
      // start event. Cancellation may have already changed a running status.
      const [current] = await tx<
        { snapshot: RuntimeOperationSnapshot; started: boolean }[]
      >`
        select o.snapshot,exists(
          select 1 from allrice_runtime_operation_events e
          where e.operation_id=o.id and e.payload#>>'{signal,type}'='operation.started'
        ) as started
        from allrice_runtime_operations o
        where o.id=${operationId} and o.root_run_id=${binding.task.rootRunId}
          and o.run_id=${binding.task.runId} and o.organization_id=${scope.organizationId}
          and o.workspace_id=${scope.workspaceId} and o.snapshot->'binding'=${tx.json(binding)}
          and o.lease_owner=${op.workerId}
          and o.lease_token_hash=encode(sha256(convert_to(${leaseToken},'UTF8')),'hex')
        for update of o`;
      if (!current) throw denied();
      if (
        !current.started &&
        !['dispatched', 'cancel_requested', 'unknown'].includes(
          current.snapshot.status,
        )
      )
        return { snapshot: current.snapshot, disposition: 'stale' as const };
      const snapshot = await op.ledger.cancelDEntryOperation(
        scope,
        operationId,
        receipt.receiptId,
        tx,
      );
      // No physical stop is asserted for a committed start.
      if (current.started) return { snapshot, disposition: 'stale' as const };
    }
    let verified:
      | Exclude<Awaited<ReturnType<NonNullable<typeof publish>>>, void>
      | undefined;
    if (outcome === 'succeeded') {
      try {
        await tx.savepoint(async (check) => {
          await assertDEntryOperationLease(check, { binding, leaseToken });
          await createRuntimePolicyAdmission(op.ledger.policyOptions)(
            {
              transaction: check,
              binding,
              now: new Date(),
              phase: 'heartbeat',
              allowBrowserContinuation: true,
            },
            { browserWorkspaceWrite: true },
          );
          const publication = await publish?.(check);
          if (op.intent.kind === 'd-entry-a5-static-browser') {
            if (!publication) throw denied();
            verified = publication;
          }
        });
      } catch {
        // A completed renderer may lose authority between closing Chromium
        // and committing its result. Keep the exact close proof, never publish
        // the capture, and settle only the original leased operation.
        verified = undefined;
        outcome = 'canceled';
        const stop = { physicallyStopped: true, outcome };
        const { operationId } = binding.attempt;
        await op.ledger.cancelDEntryOperation(
          scope,
          operationId,
          cloudStableId(operationId + ':browser-close-authority-lost'),
          tx,
        );
        receipt = {
          ...receipt,
          signal: {
            type: 'operation.stopped',
            effects: 'none',
            evidence: {
              id: cloudStableId(operationId + ':browser-evidence'),
              recordedAt: new Date().toISOString(),
              digest: digest(stop),
            },
          },
          evidence: stop,
        };
      }
    }
    const [owned] = await tx`
      select w.id from allrice_browser_workspaces w
      join allrice_browser_operation_inputs i on i.browser_workspace_id=w.id
      where w.id=${op.workspaceId} and w.a5_call_id=${binding.policy.snapshotId}
        and w.worker_id=${op.workerId} and w.task_id=${op.taskId}
        and i.operation_id=${binding.attempt.operationId}
        and i.binding=${tx.json(binding)} and i.lease_token=${leaseToken}
        ${
          beforeStart
            ? tx`and i.started_at is null and w.state in ('starting','close_pending','closed')`
            : tx``
        }
      for update of w`;
    if (!owned) throw denied();
    const json = JSON.parse(JSON.stringify(receipt)) as Parameters<
      TransactionSql['json']
    >[0];
    const [sealed] =
      await tx`update allrice_browser_operation_inputs set receipt=${tx.json(json)},
        result=${tx.json({ physicallyStopped: outcome !== 'unknown', outcome })}
      where operation_id=${binding.attempt.operationId} and lease_token=${leaseToken}
        and (receipt is null or receipt=${tx.json(json)}) returning operation_id`;
    if (!sealed) throw denied();
    const stopped = outcome !== 'unknown';
    await tx`update allrice_browser_workspaces
      set state=${stopped ? 'closed' : 'unknown'},desired_control='closed',
        stopped_at=case when ${stopped} then coalesce(stopped_at,clock_timestamp()) else stopped_at end
      where id=${owned.id} and stopped_at is null`;
    if (stopped)
      await tx`update allrice_managed_browser_tasks
        set status=${outcome},completed_at=clock_timestamp()
        where id=${op.taskId} and a5_call_id=${binding.policy.snapshotId}
          and status in ('queued','running')`;
    if (stopped && sidebarBrowserEnabled())
      await stageDEntryTaskWake(tx, {
        personId: binding.requestedBy.id,
        kind: 'settled',
      });
    if (op.intent.kind === 'd-entry-a5-static-browser') {
      const failed = stopped && !verified;
      const failure = failed
        ? {
            version: 1,
            source: 'd-entry-a5',
            verificationId: binding.attempt.operationId,
            attemptId: binding.attempt.attemptId,
            receiptId: receipt.receiptId,
            receiptDigest: digest(receipt.evidence),
            reason: outcome,
          }
        : null;
      const [updated] = await tx`update allrice_static_browser_verifications
        set state=${outcome === 'unknown' ? 'unknown' : verified ? 'completed' : 'failed'},
          completed_at=${stopped ? new Date() : null},
          execution_failure=case when ${failed} then ${tx.json(failure)}::jsonb
            || jsonb_build_object(
              'containerId',container_id,
              'physicalState',case when container_id is null then 'not_started' else 'stopped' end,
              'physicalStopConfirmed',container_id is not null
            ) else null end,
          outcome=${verified ? tx.json(verified.outcome) : null},
          report_version_id=${verified?.reportId ?? null},screenshot_version_id=${verified?.screenshotId ?? null}
        where id=${binding.attempt.operationId} and a5_call_id=${binding.policy.snapshotId}
          and state in ('admitted','running') returning id`;
      if (!updated) throw denied();
    }
    const recorded = await op.ledger.recordReceipt(receipt, tx);
    if (beforeStart && recorded.disposition !== 'applied') throw denied();
    if (stopped && recorded.disposition === 'applied') {
      const { operationId } = binding.attempt;
      const [meter] = await tx<
        {
          accounting_id: string;
          source: RuntimeUsageObservation['source'];
          created_at: Date;
          started_at: Date | null;
          stopped_at: Date;
        }[]
      >`
        select r.accounting_id,b.source,t.created_at,t.started_at,w.stopped_at
        from allrice_runtime_reservations r
        join allrice_runtime_budgets b using(root_run_id,metric)
        join allrice_browser_workspaces w on w.id=${owned.id} and w.a5_call_id=${binding.policy.snapshotId}
        join allrice_managed_browser_tasks t on t.id=w.task_id and t.a5_call_id=w.a5_call_id
        where r.operation_id=${operationId} and r.metric='tool_calls' and r.observation_id is null`;
      if (meter) {
        const at = meter.stopped_at.toISOString();
        await op.ledger.settleUsage(
          {
            scope,
            operationId,
            leaseToken,
            observation: {
              contractVersion: 1,
              observationId: cloudStableId(operationId + ':usage'),
              accountingId: meter.accounting_id,
              task: binding.task,
              source: meter.source,
              accountingBoundary: {
                kind: 'operation',
                attempt: binding.attempt,
              },
              aggregation: 'self_only',
              metric: 'tool_calls',
              unit: 'calls',
              currency: null,
              state: 'settled',
              mode: 'cumulative',
              quality: 'measured',
              amount: meter.started_at ? 1 : 0,
              window: {
                id: cloudStableId(operationId + ':usage-window'),
                startedAt: (meter.started_at ?? meter.created_at).toISOString(),
                endedAt: at,
              },
              observedAt: at,
            },
          },
          tx,
        );
      }
    }
    return recorded;
  };
  return beforeStart
    ? withRetryableTransaction(db, settle, {
        site: 'd-entry-browser-cancel-before-start',
        retryLockTimeout: true,
      })
    : db.begin(settle);
}

type BrowserLeaseProof = {
  workspaceId: string;
  workerId: string;
  operationId: string;
  organizationId: string;
  tenantWorkspaceId: string;
  rootRunId: string;
  leaseDigest: string;
};

/** Rehydrate only the originally journaled lease. The settlement transaction
 * still checks for a committed start under the root and operation locks. */
export async function recoverDEntryBrowserStartCancellation(
  proof: BrowserLeaseProof,
  db: Database = getDatabase(),
) {
  const [candidate] = await db<
    {
      snapshot: unknown;
      task_id: string;
      kind: Created['intent']['kind'];
      lease_token: string;
    }[]
  >`
    select o.snapshot,w.task_id,w.execution_context->>'kind' as kind,i.lease_token
    from allrice_runtime_operations o
    join allrice_browser_operation_inputs i on i.operation_id=o.id
      and i.binding=o.snapshot->'binding'
    join allrice_browser_workspaces w on w.id=i.browser_workspace_id and w.id=${proof.workspaceId}
      and w.organization_id=o.organization_id and w.workspace_id=o.workspace_id and w.run_id=o.run_id
      and w.a5_call_id::text=o.snapshot#>>'{binding,policy,snapshotId}'
      and w.execution_context->>'operationId'=o.id::text
    where o.id=${proof.operationId} and o.root_run_id=${proof.rootRunId}
      and o.organization_id=${proof.organizationId} and o.workspace_id=${proof.tenantWorkspaceId}
      and w.worker_id=${proof.workerId} and o.lease_owner=w.worker_id
      and o.lease_token_hash=${proof.leaseDigest}
      and encode(sha256(convert_to(i.lease_token,'UTF8')),'hex')=o.lease_token_hash
      and o.snapshot#>>'{binding,policy,source}'='d-entry-a5'
      and w.execution_context->>'kind' in ('d-entry-a5-browser-run','d-entry-a5-browser-workspace','d-entry-a5-static-browser')`;
  if (!candidate) return;
  const snapshot = RuntimeOperationSnapshotSchema.parse(candidate.snapshot);
  const { scope } = snapshot.binding.task;
  const ledger = createBrowserOperationLedger(
    {
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
      actor: { type: 'user', id: snapshot.binding.requestedBy.id },
      requestId: proof.operationId,
    },
    db,
  );
  await cancelDEntryBrowserRunBeforeStart(
    {
      snapshot,
      ledger,
      workspaceId: proof.workspaceId,
      workerId: proof.workerId,
      taskId: candidate.task_id,
      intent: { kind: candidate.kind },
    },
    candidate.lease_token,
    db,
  );
}

/** A missing row can retire its journal independently of lease settlement. */
export async function readMissingSidebarBrowserStopWorkspaces(
  workspaceIds: string[],
  db: Database = getDatabase(),
) {
  if (!workspaceIds.length) return [];
  const rows = await db<{ id: string }[]>`
    select pending.id from unnest(${db.array(workspaceIds)}::uuid[]) as pending(id)
    where not exists (
      select 1 from allrice_browser_workspaces w where w.id=pending.id
    )`;
  return rows.map(({ id }) => id);
}

/** Same-node stop proofs release only their original expired leases. The
 * native result remains unknown when its original receipt did not survive. */
export async function recordRecoveredDEntryBrowserStops(
  proofs: BrowserLeaseProof[],
  db: Database = getDatabase(),
) {
  if (!proofs.length) return [];
  const accepted = await db.begin(async (tx) => {
    await tx`set local lock_timeout='250ms'`;
    // Materialize the ordered roots and operations before locking the next
    // relation. A busy root can wait for the next sweep without losing proof.
    return tx<{ id: string }[]>`
      with proof as materialized (
        select * from jsonb_to_recordset(${tx.json(proofs)}) as p(
          "workspaceId" uuid, "workerId" uuid, "operationId" uuid,
          "organizationId" uuid, "tenantWorkspaceId" uuid,
          "rootRunId" uuid, "leaseDigest" text
        )
      ), roots as materialized (
        select r.root_run_id from allrice_runtime_roots r
        where exists (select 1 from proof p where r.root_run_id=p."rootRunId"
          and r.organization_id=p."organizationId" and r.workspace_id=p."tenantWorkspaceId")
        order by r.root_run_id for update of r skip locked
      ), attempts as materialized (
        select o.id from allrice_runtime_operations o
        where o.root_run_id=any(array(select root_run_id from roots))
          and exists (select 1 from proof p where o.id=p."operationId"
            and o.root_run_id=p."rootRunId" and o.organization_id=p."organizationId"
            and o.workspace_id=p."tenantWorkspaceId" and o.lease_token_hash=p."leaseDigest")
          and not coalesce(o.lease_expires_at>clock_timestamp()
            and o.snapshot->>'status' in ('dispatched','running','cancel_requested'),false)
        order by o.id for update of o skip locked
      ), owned as materialized (
        select w.id,w.task_id,w.stopped_at from proof p
        join allrice_browser_workspaces w on w.id=p."workspaceId" and w.worker_id=p."workerId"
          and w.organization_id=p."organizationId" and w.workspace_id=p."tenantWorkspaceId"
          and w.run_id=p."rootRunId"
        join allrice_browser_operation_inputs i on i.browser_workspace_id=w.id and i.operation_id=p."operationId"
        where i.operation_id=any(array(select id from attempts))
          and w.execution_context->>'kind'='d-entry-a5-browser-workspace'
          and w.execution_context->>'operationId'=p."operationId"::text
          and encode(sha256(convert_to(i.lease_token,'UTF8')),'hex')=p."leaseDigest"
        order by w.id for update of w skip locked
      ), tasks as materialized (
        select t.id from allrice_managed_browser_tasks t
        where t.id=any(array(select task_id from owned where stopped_at is null))
        order by t.id for update of t skip locked
      ), retired as (
        update allrice_browser_workspaces w set state='closed',desired_control='closed',
          observation=null,control_fence=control_fence+1,stopped_at=clock_timestamp()
        where w.id=any(array(
          select owned.id from owned join tasks on tasks.id=owned.task_id where owned.stopped_at is null
        ))
        returning w.id,w.task_id,w.owner_id
      ), settled as (
        update allrice_managed_browser_tasks t set status='canceled',completed_at=clock_timestamp()
        where t.id=any(array(select task_id from retired)) and t.status in ('queued','running')
        returning t.id
      ), wake as materialized (
        select pg_notify(${dEntryTaskWakeChannel},jsonb_build_object('personId',owner_id,'kind','settled')::text)
        from (select distinct owner_id from retired) affected
      )
      select accepted.id from (
        select id from owned where stopped_at is not null
        union all select id from retired
      ) accepted
      cross join (select count(*) from settled) released
      cross join (select count(*) from wake) notified
      order by accepted.id`;
  });
  return accepted.map(({ id }) => id);
}
