import { randomUUID } from 'node:crypto';
import type { RuntimeActionBinding } from '@allrice/contracts';
import type { Sql } from 'postgres';
import type { DEntryToolOperationClaim } from './d-entry-tool-operation-claim.ts';
import { runtimePolicyDigest } from './runtime-policy-digest.ts';

/** Synthetic Native Host evidence for testing ledger semantics with real PG. */
export async function pinDEntryToolOperationFixture(
  db: Sql,
  binding: RuntimeActionBinding,
  input: {
    tool?: string;
    employeeInstanceId?: string;
    skillIds?: string[];
    occurrence?: Pick<DEntryToolOperationClaim, 'callId' | 'turn'> & {
      nativeSessionId: string;
    };
  } = {},
) {
  const { runId, scope, chatSessionId } = binding.task;
  if (!chatSessionId) throw Error('A5 fixture requires a thread');
  binding.attempt.generation ||= 1;
  const tool = input.tool ?? 'cloud.process.execute';
  const nativeSessionId = input.occurrence?.nativeSessionId ?? randomUUID();
  const turn = input.occurrence?.turn ?? 1;
  const callId = input.occurrence?.callId ?? randomUUID();
  const executionId = randomUUID();
  const attemptId = randomUUID();
  const witnessId = randomUUID();
  const digest = runtimePolicyDigest(tool);
  const witness = {
    executionId,
    nativeSessionId,
    attemptId,
    turn,
    cursor: 1,
    assistantSequence: 2,
    callSequence: 3,
    callId,
    tool,
    toolVersion: digest,
    toolSchemaDigest: digest,
    argumentsDigest: digest,
  };
  const claim: DEntryToolOperationClaim = {
    ...witness,
    source: 'dsh-native-tool-operation-v1',
    kind: 'claim',
    callKey: runtimePolicyDigest([nativeSessionId, turn, callId]),
    operationId: binding.attempt.operationId,
    operationDigest: runtimePolicyDigest({ ...binding, policy: null }),
    session: {
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
      personId: binding.requestedBy.id,
      threadId: chatSessionId,
      nativeSessionId,
      employeeInstanceId: input.employeeInstanceId ?? randomUUID(),
      vmId: randomUUID(),
      parentNativeSessionId: null,
      nativeWorkspaceId: randomUUID(),
      cwd: '/work/employee',
      preset: {
        employeeRevision: 1,
        employeeVersionId: randomUUID(),
        agentPreset: 'sealed-fixture',
      },
    },
    instanceId: randomUUID(),
    leaseEpoch: binding.attempt.generation,
    generation: randomUUID(),
    taskId: randomUUID(),
    taskClaimId: randomUUID(),
    loginSessionId: randomUUID(),
    witnessId,
    skillPins: (input.skillIds ?? [randomUUID()]).map((id) => ({
      id,
      revision: digest,
    })),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  binding.policy = {
    source: 'd-entry-a5',
    snapshotId: randomUUID(),
    digest: runtimePolicyDigest(claim),
  };
  await db.begin(async (tx) => {
    await tx`select id from allrice_runs where id=${runId} for no key update`;
    await tx`update allrice_runs
      set execution_spec=jsonb_set(execution_spec,'{generation}','"4.0"')
      where id=${runId} and execution_spec->>'generation' is distinct from '4.0'`;
    const [position] = await tx<{ sequence: number }[]>`
      select coalesce(max(sequence)+1,0) as sequence from allrice_run_events where run_id=${runId}`;
    const sequence = Number(position?.sequence ?? 0);
    const request = {
      source: 'dsh-native-execution-evidence-v1',
      kind: 'request',
      b: runId,
      executionId,
      nativeAttemptId: attemptId,
      nativeCursor: witness.cursor,
      turn,
      managedTools: { [tool]: { version: digest, schemaDigest: digest } },
    };
    await tx`insert into allrice_run_events
      (id,organization_id,workspace_id,run_id,sequence,event_type,payload)
      values(${randomUUID()},${scope.organizationId},${scope.workspaceId},${runId},${sequence},
        'harness.native',${tx.json(request)}),
      (${witnessId},${scope.organizationId},${scope.workspaceId},${runId},${sequence + 1},
        'harness.native',${tx.json({ ...witness, source: claim.source, kind: 'witness' })})`;
  });
  return claim;
}
