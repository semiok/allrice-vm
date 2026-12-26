import {
  isTeamReturnVocationalTool,
  sidebarBrowserEnabled,
  type DEntryAccountHostKey,
  type RequestContext,
  type RuntimeActionBinding,
  type RuntimeTaskRef,
} from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import {
  assertDEntryToolClaimWitness,
  dEntryToolOperationClaim,
  requiredVocationalToolRefsDeclared,
  vocationalToolFeatureEnabled,
  type DEntryToolOperationClaim,
} from './d-entry-tool-operation-claim.ts';
import { dEntryBrowserContinuations } from './d-entry-browser-continuation.ts';
import { assertDEntryAccountHostWriter } from './d-entry-account-host.ts';
import {
  assertDEntryBusinessRunOrigin,
  assertDEntryTeamReturnHumanOrigin,
  type DEntryBusinessSource,
  withDEntryBusinessAuthority,
  type DEntryBusinessScope,
} from './d-entry-business-authority.ts';
import {
  dEntryTeamReturnRequestId,
  lockDEntryTeamReturnToolDelivery,
  type DEntryTeamReturn,
} from './d-entry-team-returns.ts';
import { readActiveOfficialToolSkills } from './employees/vocational-skill-state.ts';
import { z } from 'zod';
import { dEntryDerivedExportObject } from './d-entry-file-protection.ts';
import {
  pinDEntryReturnFileProofValidity,
  recordDEntryDerivedFileMentions,
} from './d-entry-operation-files.ts';

import {
  runtimePolicyDigest,
  RuntimePolicyError,
} from './runtime-policy-digest.ts';

type DEntryNativeToolCall = Omit<
  DEntryToolOperationClaim,
  'operationId' | 'operationDigest'
>;
export type CurrentNativeToolCall<
  T extends DEntryNativeToolCall = DEntryNativeToolCall,
> = {
  claim: T;
  scope: DEntryBusinessScope;
  context: RequestContext;
  expiresAt: Date;
  continuedBrowser?: true;
  skills: Awaited<ReturnType<typeof readActiveOfficialToolSkills>>['skills'];
  readSkillAsset: Awaited<
    ReturnType<typeof readActiveOfficialToolSkills>
  >['read'];
  signal: AbortSignal;
};

export type LockDEntryTeamReturnToolAuthority = (
  tx: TransactionSql,
  signal: AbortSignal,
  delivery: DEntryTeamReturn,
) => Promise<void>;

const denied = () =>
  new RuntimePolicyError('d_entry_tool_authority_unavailable');

const exportFileSources = 'dsh-workspace-export-file-sources-v1';
type ExportFileCall = Pick<
  DEntryNativeToolCall,
  'session' | 'witnessId' | 'executionId' | 'argumentsDigest' | 'tool'
>;

async function readWorkspaceExportFileSources(
  tx: TransactionSql,
  runId: string,
  claim: ExportFileCall,
) {
  const { session, witnessId, executionId, argumentsDigest } = claim;
  const [row] = await tx<{ ids: unknown }[]>`
    select payload->'returnFileProofIds' as ids from allrice_run_events
    where run_id=${runId} and organization_id=${session.organizationId}
      and workspace_id=${session.workspaceId} and event_type='harness.native'
      and payload @> ${tx.json({
        source: exportFileSources,
        witnessId,
        executionId,
        argumentsDigest,
        threadId: session.threadId,
        nativeSessionId: session.nativeSessionId,
      })}`;
  return row && z.array(z.uuid()).min(1).parse(row.ids);
}

/** The native witness and its source proofs commit together. Checked source
 * IDs belong to the observed turn, never to the model's arguments. */
export async function recordDEntryWorkspaceExportFileSources(
  tx: TransactionSql,
  runId: string,
  claim: ExportFileCall,
  proofIds: readonly string[] | undefined,
  teamReturn: DEntryNativeToolCall['teamReturn'],
  derivedMentions: Parameters<typeof recordDEntryDerivedFileMentions>[4] = [],
) {
  if (claim.tool !== 'workspace.export.create') throw denied();
  const { session, witnessId, executionId, argumentsDigest } = claim;
  const recorded = await readWorkspaceExportFileSources(tx, runId, claim);
  if (recorded && proofIds?.some((id) => !recorded.includes(id)))
    throw new RuntimePolicyError('d_entry_export_replay_conflict');
  const currentReturnFiles =
    !recorded && teamReturn
      ? (
          await tx<{ id: string }[]>`
          select event.id from allrice_run_events event where run_id=${runId}
            and organization_id=${session.organizationId} and workspace_id=${session.workspaceId}
            and event_type='harness.native' and payload @> ${tx.json({
              source: 'dsh-native-tool-operation-v1',
              kind: 'return-document',
              ownerId: session.personId,
              nativeSessionId: session.nativeSessionId,
              threadId: session.threadId,
            })} and (
              payload ? 'referenceId'
              or ${dEntryDerivedExportObject(tx, tx`(event.payload->>'objectId')::uuid`)}
            )
          union
          select source.id::uuid from allrice_d_entry_task_queue q
          cross join lateral jsonb_array_elements_text(q.input->'returnFileProofIds') as source(id)
          where q.id=any(${teamReturn.memberIds}::uuid[]) and q.organization_id=${session.organizationId}
            and q.person_id=${session.personId} and q.vm_id=${session.vmId} and q.source='delegation'
            and q.input->'delegation'->>'runId'=${teamReturn.issuer.runId}
            and q.input->'delegation'->>'nativeSessionId'=${session.nativeSessionId}
            and q.input->'teamReturnAuthorization'=${tx.json(teamReturn.authorization)}`
        ).map(({ id }) => id)
      : [];
  const ids = recorded ?? [
    ...(proofIds ?? []),
    ...currentReturnFiles,
    ...(await recordDEntryDerivedFileMentions(
      tx,
      session,
      runId,
      witnessId,
      derivedMentions,
    )),
  ];
  const { assertCurrent } = await pinDEntryReturnFileProofValidity(
    tx,
    session,
    ids,
    () => {
      throw denied();
    },
  );
  const fileProofs = [...new Set(ids)].sort();
  if (recorded) {
    if (JSON.stringify(recorded) !== JSON.stringify(fileProofs))
      throw new RuntimePolicyError('d_entry_export_replay_conflict');
    assertCurrent();
    return;
  }
  if (!fileProofs.length) return;
  assertCurrent();
  await tx`
    insert into allrice_run_events(organization_id,workspace_id,run_id,sequence,event_type,payload)
    select ${session.organizationId},${session.workspaceId},${runId},coalesce(max(sequence)+1,0),
      'harness.native',${tx.json({
        source: exportFileSources,
        witnessId,
        executionId,
        argumentsDigest,
        threadId: session.threadId,
        nativeSessionId: session.nativeSessionId,
        returnFileProofIds: fileProofs,
      })}
    from allrice_run_events where run_id=${runId}`;
  assertCurrent();
}

/** Called under the same transaction as reservation or final publication. */
export async function lockDEntryWorkspaceExportFileSources(
  tx: TransactionSql,
  runId: string,
  claim: ExportFileCall,
) {
  if (claim.tool !== 'workspace.export.create') throw denied();
  const ids = await readWorkspaceExportFileSources(tx, runId, claim);
  if (!ids) return;
  const pinned = await pinDEntryReturnFileProofValidity(
    tx,
    claim.session,
    ids,
    () => {
      throw denied();
    },
  );
  return { ...pinned, ids };
}

/** Pin cutover -> physical VM -> exact Host before any Run lock,
 * including the sequence writer and runtime root registration. */
export async function lockDEntryToolHost<Claim extends DEntryNativeToolCall>(
  tx: TransactionSql,
  proof: Claim,
  lockTeamReturn?: LockDEntryTeamReturnToolAuthority,
  signal?: AbortSignal,
) {
  const { session, teamReturn } = proof;
  if (
    teamReturn &&
    (!lockTeamReturn || !isTeamReturnVocationalTool(proof.tool))
  )
    throw denied();
  const host = {
    personId: session.personId,
    organizationId: session.organizationId,
    vmId: session.vmId,
    instanceId: proof.instanceId,
    leaseEpoch: proof.leaseEpoch,
    generation: proof.generation,
  };
  await assertDEntryAccountHostWriter(tx, host, true);
  if (teamReturn && lockTeamReturn) {
    const active = signal ?? AbortSignal.timeout(3_000);
    active.throwIfAborted();
    const delivery = await lockDEntryTeamReturnToolDelivery(
      tx,
      host,
      session,
      proof.loginSessionId,
      teamReturn,
    );
    await lockTeamReturn(tx, active, delivery);
  }
  // Carry the exact transaction and claim through the locked Run read.
  return <T>(
    task: RuntimeTaskRef,
    requestId: string,
    use: (input: CurrentNativeToolCall<Claim>) => Promise<T>,
    continuation?: { projectLeaseExpiry?: Date; continuedBrowser?: true },
  ) =>
    withDEntryNativeToolCallAuthority(
      tx,
      task,
      proof,
      host,
      requestId,
      use,
      continuation,
    );
}

/** A5 approval and renewals read the immutable exact operation call. The
 * originating login, Run, native step, Host and A4 task remain independent
 * current authorities. The caller holds the existing ledger root lock. */
export function requireDEntryToolOperationPolicy(
  tx: TransactionSql,
  binding: RuntimeActionBinding,
  requestId: string,
  continuingBrowser: boolean,
) {
  return withDEntryToolOperationPolicy(
    tx,
    binding,
    requestId,
    ({ expiresAt, continuedBrowser }) =>
      Promise.resolve({ expiresAt, continuedBrowser }),
    { continuingBrowser },
  );
}

export async function withDEntryToolOperationPolicy<T>(
  tx: TransactionSql,
  binding: RuntimeActionBinding,
  requestId: string,
  use: (input: CurrentNativeToolCall<DEntryToolOperationClaim>) => Promise<T>,
  options?: { continuingProjectLease?: true; continuingBrowser?: boolean },
) {
  if (binding.policy.source !== 'd-entry-a5') throw denied();
  const { scope, runId } = binding.task;
  // Discovery is not authority. Re-read the identical claim under lock
  // after pinning its Host, together with the current Run and service.
  const [candidate] = await tx<{ payload: unknown }[]>`
    select payload, set_config('lock_timeout','500ms',true)
    from allrice_run_events where id=${binding.policy.snapshotId}
      and run_id=${runId} and organization_id=${scope.organizationId}
      and workspace_id=${scope.workspaceId} and event_type='harness.native'`;
  const claim = dEntryToolOperationClaim.safeParse(candidate?.payload);
  if (
    !claim.success ||
    runtimePolicyDigest(claim.data) !== binding.policy.digest
  )
    throw denied();
  const proof = claim.data;
  const { session } = proof;
  if (
    proof.operationId !== binding.attempt.operationId ||
    runtimePolicyDigest({ ...binding, policy: null }) !==
      proof.operationDigest ||
    binding.requestedBy.type !== 'user' ||
    binding.requestedBy.id !== session.personId ||
    scope.organizationId !== session.organizationId ||
    scope.workspaceId !== session.workspaceId ||
    binding.task.chatSessionId !== session.threadId ||
    binding.attempt.generation !== proof.leaseEpoch
  )
    throw denied();
  const authorize = await lockDEntryToolHost(tx, proof);
  const mayContinueBrowser =
    options?.continuingBrowser === true &&
    proof.tool === 'browser.workspace' &&
    binding.action === 'cloud.browser.act';
  const [record] = await tx<
    {
      occurred_at: Date;
      state: string;
      execution_spec: unknown;
      service_expires: Date | null;
    }[]
  >`
    select event.occurred_at,run.state,run.execution_spec,
      case when ${options?.continuingProjectLease === true}
        then (select least(s.expires_at,s.hard_deadline_at)
          from allrice_project_services s
          join allrice_runtime_operations o on o.id=s.id and o.run_id=s.run_id
            and o.organization_id=s.organization_id and o.workspace_id=s.workspace_id
          join allrice_cloud_execution_attempts a on a.operation_id=s.id
          where s.id=${binding.attempt.operationId} and s.run_id=run.id
            and s.organization_id=run.organization_id and s.workspace_id=run.workspace_id
            and s.owner_id=run.owner_id and s.session_id=${binding.task.chatSessionId}
            and s.backend='cloud' and not s.stop_requested and a.outcome is null
            and a.cleanup_confirmed_at is null
            and o.snapshot->'binding'=${tx.json(binding)} and o.snapshot->>'status'='running'
            and o.snapshot->>'cancelRequestId' is null
            and o.lease_expires_at>clock_timestamp()
            and least(s.expires_at,s.hard_deadline_at)>clock_timestamp()
          for share of s,a nowait)
        else null end as service_expires
    from allrice_run_events event
    join allrice_runs run on run.id=event.run_id
    where event.id=${binding.policy.snapshotId} and event.run_id=${runId}
      and event.organization_id=${scope.organizationId}
      and event.workspace_id=${scope.workspaceId} and event.event_type='harness.native'
      and event.payload=${tx.json(proof)}
      and run.owner_id=${binding.requestedBy.id}
      and (run.state='running' or (
        ${options?.continuingProjectLease === true || mayContinueBrowser} and run.state='succeeded'
      ))
      and run.execution_spec->>'generation'='4.0'
      and (${options?.continuingProjectLease === true} or (event.payload->>'expiresAt')::timestamptz>clock_timestamp())
    for share of event,run`;
  if (
    !record ||
    (options?.continuingProjectLease &&
      (!record.service_expires || proof.tool !== 'workspace.project')) ||
    runtimePolicyDigest(record.execution_spec) !==
      binding.task.frozenConfiguration.digest ||
    new Date(proof.expiresAt) <= record.occurred_at
  )
    throw denied();
  const continuedBrowser = mayContinueBrowser && record.state === 'succeeded';
  if (continuedBrowser) {
    const [live] = await dEntryBrowserContinuations(
      tx,
      {
        ...scope,
        runId,
        operationId: binding.attempt.operationId,
        claim: proof,
      },
      'live',
    );
    if (!live) throw denied();
  }
  return authorize(binding.task, requestId, use, {
    projectLeaseExpiry: record.service_expires ?? undefined,
    ...(continuedBrowser && { continuedBrowser: true }),
  });
}

/** Native authorization for a control-plane-only action in its owning
 * transaction. Physical adapters additionally require a ledger operation. */
async function withDEntryNativeToolCallAuthority<
  Claim extends DEntryNativeToolCall,
  T,
>(
  tx: TransactionSql,
  task: RuntimeTaskRef,
  proof: Claim,
  host: DEntryAccountHostKey,
  requestId: string,
  use: (input: CurrentNativeToolCall<Claim>) => Promise<T>,
  {
    projectLeaseExpiry,
    continuedBrowser,
  }: {
    projectLeaseExpiry?: Date;
    continuedBrowser?: true;
  } = {},
) {
  const { session } = proof;
  const { scope, runId } = task;
  if (
    scope.organizationId !== session.organizationId ||
    scope.workspaceId !== session.workspaceId ||
    task.chatSessionId !== session.threadId ||
    task.rootRunId !== runId ||
    task.frozenConfiguration.employeeVersionId !==
      session.preset.employeeVersionId
  )
    throw denied();
  const expiresAt = projectLeaseExpiry ?? new Date(proof.expiresAt);
  const declaredTools = await assertDEntryToolClaimWitness(tx, { task }, proof);
  const [login] = await tx<{ authenticated_at: Date; expires_at: Date }[]>`
    select created_at as authenticated_at,expires_at from allrice_sessions where id=${proof.loginSessionId}
      and user_id=${session.personId} and revoked_at is null
      and expires_at>clock_timestamp() for share`;
  if (!login) throw denied();
  const context: RequestContext = {
    requestId,
    sessionId: proof.loginSessionId,
    actor: { type: 'user', id: session.personId },
    organizationId: session.organizationId,
    workspaceId: session.workspaceId,
    authenticatedAt: login.authenticated_at.toISOString(),
    memberships: [],
  };
  const signal = AbortSignal.timeout(3_000);
  const { teamReturn } = proof;
  const source: DEntryBusinessSource = teamReturn
    ? {
        kind: 'delegation',
        loginSessionId: proof.loginSessionId,
        executionId: proof.taskId,
        issuer: teamReturn.issuer,
      }
    : { kind: 'human', context };
  if (
    teamReturn &&
    (projectLeaseExpiry ||
      continuedBrowser ||
      proof.taskId !== runId ||
      teamReturn.issuer.runId === runId ||
      teamReturn.issuer.nativeSessionId !== session.nativeSessionId ||
      teamReturn.issuer.callId !==
        dEntryTeamReturnRequestId(teamReturn.issuer.runId))
  )
    throw denied();
  return withDEntryBusinessAuthority(
    {
      address: session,
      host,
      source,
      // A live browser lease can wait within the authority transaction's
      // lock budget for a profile edit to commit before reading the roster.
      ...(proof.tool === 'browser.workspace' &&
        sidebarBrowserEnabled() && { waitForEmployeeLocks: true }),
    },
    signal,
    async (current, transaction, active) => {
      await assertDEntryBusinessRunOrigin(
        transaction,
        current,
        runId,
        source,
        continuedBrowser ? 'continued-browser' : Boolean(projectLeaseExpiry),
      );
      if (
        current.currentEmployeeRelease !==
        task.frozenConfiguration.employeeVersionId
      )
        throw denied();
      if (teamReturn)
        await assertDEntryTeamReturnHumanOrigin(
          transaction,
          current,
          context,
          teamReturn.issuer.runId,
        );
      const [exact] =
        projectLeaseExpiry || continuedBrowser
          ? [true]
          : await transaction`
        select queue.id from allrice_d_entry_task_queue queue
        join allrice_d_entry_account_execution_fences fence
          on fence.person_id=queue.person_id and fence.organization_id=queue.organization_id
          and fence.execution_id=queue.id and fence.generation=queue.claim_generation
          and fence.vm_id=queue.vm_id and fence.native_session_id=queue.native_session_id
          and fence.message_id=queue.native_message_id and fence.cursor=queue.native_cursor
        join allrice_run_events step on step.id=${proof.executionId} and step.run_id=${runId}
          and step.organization_id=queue.organization_id and step.workspace_id=queue.workspace_id
        where queue.id=${proof.taskId} and queue.claim_id=${proof.taskClaimId}
          and queue.person_id=${session.personId} and queue.organization_id=${session.organizationId}
          and queue.workspace_id=${session.workspaceId} and queue.vm_id=${session.vmId}
          and queue.thread_id=${session.threadId} and queue.employee_instance_id=${session.employeeInstanceId}
          and queue.native_session_id=${session.nativeSessionId} and queue.state='running'
          and queue.login_session_id=${proof.loginSessionId}
          ${
            teamReturn
              ? transaction`and queue.source='delegation'
                and queue.input->'teamReturnToLead'='true'::jsonb
                and queue.input->'delegation'=${transaction.json(teamReturn.issuer)}
                and queue.input->'teamReturnAuthorization'=${transaction.json(teamReturn.authorization)}
                and queue.input->'teamReturnDisclosedMemberIds'=${transaction.json(teamReturn.memberIds)}
                and queue.request_id=${teamReturn.issuer.callId}
                and queue.native_message_id=${teamReturn.messageId}
                and step.payload->'contributingRequestIds'=${transaction.json([teamReturn.issuer.callId])}
                and step.payload->'parentSessionId'='null'::jsonb`
              : transaction`and queue.source='prompt'`
          }
          and queue.claim_generation=${host.generation} and queue.claim_instance_id=${host.instanceId}
          and queue.claim_epoch=${host.leaseEpoch} and queue.native_receipt_id is not null
          and queue.native_generation=${host.generation} and queue.native_instance_id=${host.instanceId}
          and queue.native_epoch=${host.leaseEpoch}
          and fence.superseded_by is null and fence.stage in ('accepted','streaming')
          and step.event_type='step.started' and step.payload->>'source'='dsh-native-attempt'
          and step.payload->>'kind'='assistant'
          and step.payload->>'sessionId'=${session.nativeSessionId}
          and step.payload->>'attemptId'=${proof.attemptId}
          and step.payload->>'turn'=${String(proof.turn)}
          and step.payload->>'cursor'=${String(proof.cursor)}
          and step.payload->>'vmInstanceId'=${host.instanceId}
          and step.payload->>'leaseEpoch'=${String(host.leaseEpoch)}
          and (step.payload->'contributingRequestIds') ? queue.request_id
        for share of queue,fence,step`;
      if (!exact) throw denied();
      await transaction`select pg_advisory_xact_lock_shared(hashtextextended(${'employee-content:' + session.organizationId}, 0))`;
      if (!vocationalToolFeatureEnabled(proof.tool)) throw denied();
      const { skills, read } = await readActiveOfficialToolSkills(
        context,
        session.employeeInstanceId,
        active,
        transaction,
      );
      const pinned = skills.filter(
        ({ source: skill, revision }) =>
          skill.requiredToolRefs.some((tool) => tool === proof.tool) &&
          // Enabled official skills are read in full above. The return
          // request only needs the exact tool it can execute.
          (teamReturn ||
            requiredVocationalToolRefsDeclared(
              skill.requiredToolRefs,
              declaredTools,
            )) &&
          proof.skillPins.some(
            (pin) => pin.id === skill.id && pin.revision === revision,
          ),
      );
      if (!pinned.length) throw denied();
      const result = await use({
        claim: proof,
        scope: current,
        context,
        expiresAt,
        ...(continuedBrowser && { continuedBrowser }),
        skills: pinned,
        readSkillAsset: read,
        signal: active,
      });
      const [valid] = await transaction`select 1
        where ${expiresAt}::timestamptz>clock_timestamp()
          and ${login.expires_at}::timestamptz>clock_timestamp()`;
      if (!valid) throw denied();
      return result;
    },
    (run) => run(tx),
  );
}
