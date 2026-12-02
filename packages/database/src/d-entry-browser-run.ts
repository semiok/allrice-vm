import {
  BrowserCommandSchema,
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
  RuntimeActionBindingSchema,
  RuntimeOperationSnapshotSchema,
  runtimeContractEqual,
  RuntimeTaskRefSchema,
  UuidSchema,
  type BrowserCommand,
  type BrowserProfile,
  type RuntimeActionBinding,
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
import { createBrowserOperationLedger } from './browser-control.ts';
import { cloudStableId } from './cloud-execution.ts';
import { getDatabase } from './core/client.ts';
import {
  assertDEntryToolClaimWitness,
  type DEntryToolOperationClaim,
} from './d-entry-tool-operation-claim.ts';
import { withDEntryToolOperationPolicy } from './d-entry-tool-operation.ts';
import { assertDEntryOperationLease } from './d-entry-operation-lease.ts';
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
) {
  if (
    !browserControlEnabled() ||
    binding.action !== 'cloud.browser.act' ||
    binding.policy.source !== 'd-entry-a5'
  )
    throw denied();
  const [saved] = await tx<{ payload: unknown }[]>`
    select payload from allrice_browser_operation_inputs where operation_id=${binding.attempt.operationId}
      and binding=${tx.json(binding)} for share`;
  if (!saved) throw denied();
  const command = BrowserCommandSchema.parse(saved.payload);
  const [row] = await tx<
    {
      a5_call_id: string;
      worker_id: string;
      target_id: string;
      grant_id: string;
      grant_version: number;
      profile_id: string;
      profile: unknown;
      execution_context: unknown;
      expires_at: Date;
      deadline: Date;
      task_id: string;
    }[]
  >`
    select w.a5_call_id,w.worker_id,t.id as target_id,w.grant_id,w.grant_version,
      w.profile_id,w.profile,w.execution_context,w.expires_at,
      least(w.expires_at,task.created_at+t.timeout_seconds*interval '1 second') as deadline,
      task.id as task_id
    from allrice_browser_workspaces w
    join allrice_managed_browser_tasks task on task.id=w.task_id and task.run_id=w.run_id
      and task.organization_id=w.organization_id and task.workspace_id=w.workspace_id
      and task.a5_call_id=w.a5_call_id and task.job_id is null
      and task.target_id=${binding.execution.targetId}
    join allrice_browser_control_grants g on g.id=w.grant_id
      and g.organization_id=w.organization_id and g.workspace_id=w.workspace_id and g.owner_id=w.owner_id
      and g.enabled and g.revoked_at is null and g.transport='cloud'
      and g.version=w.grant_version and g.profile=w.profile
    join allrice_execution_targets t on t.id=g.target_id
      and t.organization_id=w.organization_id and t.workspace_id=w.workspace_id
      and t.kind='cloud_sandbox' and t.state='online' and t.capabilities ? 'browser.navigate'
      and (t.metadata->>'healthManaged' is distinct from 'true'
        or t.last_heartbeat_at between clock_timestamp()-interval '120 seconds' and clock_timestamp())
    where w.id=${command.workspaceId} and w.profile_id=${command.profileId}
      and w.control_fence=${command.fence} and w.desired_control='agent'
      and w.job_id is null and w.transport='cloud' and w.state in ('starting','agent')
      and w.organization_id=${ctx.organizationId} and w.workspace_id=${ctx.workspaceId}
      and w.owner_id=${ctx.actor.id} and w.run_id=${binding.task.runId}
      and w.session_id=${binding.task.chatSessionId} and w.a5_call_id=${binding.policy.snapshotId}
      and task.status in ('queued','running') and task.cancel_requested_at is null
      and least(w.expires_at,task.created_at+t.timeout_seconds*interval '1 second')>clock_timestamp()
    for share of w,task,g,t`;
  if (!row) throw denied();
  const recorded = source.parse(row.execution_context);
  const profile = BrowserProfileSchema.parse(row.profile);
  return withDEntryToolOperationPolicy(
    tx,
    binding,
    ctx.requestId,
    async ({ claim }) => {
      const operationId = binding.attempt.operationId;
      const intent = await browserIntent(tx, claim, recorded.arguments);
      const { args } = intent;
      if (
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

export function reserveDEntryBrowserRun(
  op: Created,
  leaseToken: string,
  db: Database = getDatabase(),
) {
  const { binding } = op.snapshot;
  const { scope } = binding.task;
  return db.begin(async (tx) => {
    await assertDEntryOperationLease(tx, { binding, leaseToken });
    const [target] = await tx<{ concurrency_limit: number }[]>`
      select concurrency_limit from allrice_execution_targets
      where id=${binding.execution.targetId} and organization_id=${scope.organizationId}
        and workspace_id=${scope.workspaceId} and state='online' for update`;
    if (!target) throw denied();
    const current = await checkDEntryBrowserRun(tx, op.ctx, binding);
    if (current.taskId !== op.taskId) throw denied();
    const [load] = await tx<{ active: number }[]>`
      select count(*)::int as active from allrice_managed_browser_tasks
      where organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
        and target_id=${binding.execution.targetId} and status='running'`;
    if ((load?.active ?? 0) >= target.concurrency_limit) return null;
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

/** Record the exact dispatcher’s close proof even after login or Skill
 * withdrawal. Unknown closure leaves the physical resource charged. */
export function finishDEntryBrowserRun(
  op: Created,
  leaseToken: string,
  outcome: 'succeeded' | 'failed' | 'canceled' | 'unknown',
  receipt: Parameters<Created['ledger']['recordReceipt']>[0],
  db: Database = getDatabase(),
  staticResult?: (tx: TransactionSql) => Promise<{
    outcome: BrowserVerificationOutcome;
    reportId: string;
    screenshotId: string;
  }>,
) {
  const { binding } = op.snapshot;
  return db.begin(async (tx) => {
    const { scope } = binding.task;
    if (op.intent.kind === 'd-entry-a5-static-browser')
      await lockWorkspaceStorageQuota(
        tx,
        scope.organizationId,
        scope.workspaceId,
      );
    await tx`select root_run_id from allrice_runtime_roots
      where root_run_id=${binding.task.rootRunId} and organization_id=${scope.organizationId}
        and workspace_id=${scope.workspaceId} for update`;
    let verified:
      Awaited<ReturnType<NonNullable<typeof staticResult>>> | undefined;
    if (outcome === 'succeeded') {
      try {
        await tx.savepoint(async (check) => {
          await assertDEntryOperationLease(check, { binding, leaseToken });
          await createRuntimePolicyAdmission(op.ledger.policyOptions)({
            transaction: check,
            binding,
            now: new Date(),
            phase: 'heartbeat',
          });
          if (op.intent.kind === 'd-entry-a5-static-browser') {
            if (!staticResult) throw denied();
            verified = await staticResult(check);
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
    if (op.intent.kind === 'd-entry-a5-static-browser') {
      const [updated] = await tx`update allrice_static_browser_verifications
        set state=${outcome === 'unknown' ? 'unknown' : verified ? 'completed' : 'failed'},
          completed_at=${stopped ? new Date() : null},
          outcome=${verified ? tx.json(verified.outcome) : null},
          report_version_id=${verified?.reportId ?? null},screenshot_version_id=${verified?.screenshotId ?? null}
        where id=${binding.attempt.operationId} and a5_call_id=${binding.policy.snapshotId}
          and state in ('admitted','running') returning id`;
      if (!updated) throw denied();
    }
    const recorded = await op.ledger.recordReceipt(receipt, tx);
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
  });
}
