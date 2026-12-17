import {
  ChecksumSchema,
  DEntryEmployeeSessionBindingSchema,
  DEntryTeamReturnToolAuthoritySchema,
  runtimeFeatureEnabled,
  TimestampSchema,
  UuidSchema,
  type RuntimeActionBinding,
} from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { z } from 'zod';
import {
  runtimePolicyDigest,
  RuntimePolicyError,
} from './runtime-policy-digest.ts';

export const dEntryToolOperationClaim = z.strictObject({
  source: z.literal('dsh-native-tool-operation-v1'),
  kind: z.literal('claim'),
  callKey: ChecksumSchema,
  operationId: UuidSchema,
  operationDigest: ChecksumSchema,
  session: DEntryEmployeeSessionBindingSchema,
  instanceId: UuidSchema,
  leaseEpoch: z.int().positive(),
  generation: UuidSchema,
  taskId: UuidSchema,
  taskClaimId: UuidSchema,
  loginSessionId: UuidSchema,
  executionId: UuidSchema,
  attemptId: z.string().min(1).max(512),
  callId: z.string().min(1).max(256),
  turn: z.int().positive(),
  cursor: z.int().nonnegative(),
  assistantSequence: z.int().nonnegative(),
  callSequence: z.int().nonnegative(),
  witnessId: UuidSchema,
  toolSchemaDigest: ChecksumSchema,
  tool: z.string().min(1).max(160),
  toolVersion: ChecksumSchema,
  argumentsDigest: ChecksumSchema,
  skillPins: z
    .array(z.strictObject({ id: UuidSchema, revision: ChecksumSchema }))
    .min(1)
    .max(32),
  expiresAt: TimestampSchema,
  teamReturn: DEntryTeamReturnToolAuthoritySchema.optional(),
});

export type DEntryToolOperationClaim = z.infer<typeof dEntryToolOperationClaim>;

const cloudExecutionOnlyVocationalTools = new Set([
  'python.execute',
  'cloud.process.execute',
  'workspace.reconciliation.export',
]);
const browserControlOnlyVocationalTools = new Set([
  'browser.workspace',
  'browser.run',
]);

/** Align 4.2 vocational tool advertisement and admission with 3.x feature gates. */
export function vocationalToolFeatureEnabled(ref: string): boolean {
  if (cloudExecutionOnlyVocationalTools.has(ref))
    return (
      runtimeFeatureEnabled('ALLRICE_CLOUD_RUNNER_ENABLED') &&
      runtimeFeatureEnabled('ALLRICE_RUNTIME_POLICY_ENABLED')
    );
  if (browserControlOnlyVocationalTools.has(ref))
    return (
      runtimeFeatureEnabled('ALLRICE_BROWSER_CONTROL_ENABLED') &&
      runtimeFeatureEnabled('ALLRICE_RUNTIME_POLICY_ENABLED')
    );
  return true;
}

/** A skill's enabled managed tools must all be declared; disabled cloud/browser
 * tools are excluded so sibling local/document/export tools stay usable. */
export function requiredVocationalToolRefsDeclared(
  requiredToolRefs: readonly string[],
  declaredTools: ReadonlySet<string | undefined>,
): boolean {
  return requiredToolRefs.every(
    (ref) => declaredTools.has(ref) || !vocationalToolFeatureEnabled(ref),
  );
}

export const managedToolDeclarations = z.record(
  z.string().min(1).max(160),
  z.strictObject({
    version: ChecksumSchema,
    schemaDigest: ChecksumSchema,
  }),
);

type WitnessRequest = {
  binding: Pick<RuntimeActionBinding, 'task'>;
  proof: Omit<DEntryToolOperationClaim, 'operationId' | 'operationDigest'>;
};

export async function readDEntryToolClaimWitnesses(
  tx: TransactionSql,
  claims: readonly WitnessRequest[],
) {
  const inputs = claims.flatMap(({ binding, proof }, index) => {
    if (
      proof.callKey !==
        runtimePolicyDigest([
          proof.session.nativeSessionId,
          proof.turn,
          proof.callId,
        ]) ||
      proof.assistantSequence <= proof.cursor ||
      proof.callSequence <= proof.assistantSequence
    )
      return [];
    return [
      {
        claim_index: index,
        witness_id: proof.witnessId,
        run_id: binding.task.runId,
        organization_id: binding.task.scope.organizationId,
        workspace_id: binding.task.scope.workspaceId,
        team_return: proof.teamReturn ?? null,
        declaration: {
          version: proof.toolVersion,
          schemaDigest: proof.toolSchemaDigest,
        },
        expected: {
          source: 'dsh-native-tool-operation-v1',
          kind: 'witness',
          executionId: proof.executionId,
          nativeSessionId: proof.session.nativeSessionId,
          attemptId: proof.attemptId,
          turn: proof.turn,
          cursor: proof.cursor,
          assistantSequence: proof.assistantSequence,
          callSequence: proof.callSequence,
          callId: proof.callId,
          tool: proof.tool,
          toolVersion: proof.toolVersion,
          toolSchemaDigest: proof.toolSchemaDigest,
          argumentsDigest: proof.argumentsDigest,
        },
      },
    ];
  });
  const verified = new Map<number, ReadonlySet<string>>();
  if (!inputs.length) return verified;
  const matches = await tx<
    { claim_index: number; declared_tools: unknown[] }[]
  >`
    select input.claim_index, jsonb_agg(matched.declared_tools) as declared_tools
    from jsonb_to_recordset(${tx.json(inputs)}::jsonb)
      as input(claim_index int,witness_id uuid,run_id uuid,organization_id uuid,workspace_id uuid,declaration jsonb,expected jsonb,team_return jsonb)
    cross join lateral (
      select request.payload->'managedTools' as declared_tools
      from allrice_run_events witness
      join allrice_run_events request on request.run_id=witness.run_id
        and request.organization_id=witness.organization_id and request.workspace_id=witness.workspace_id
        and request.event_type='harness.native'
        and request.payload->>'source'='dsh-native-execution-evidence-v1'
        and request.payload->>'kind'='request'
        and request.payload->>'b'=witness.run_id::text
        and request.payload->>'executionId'=input.expected->>'executionId'
        and request.payload->>'nativeAttemptId'=input.expected->>'attemptId'
        and request.payload->>'nativeCursor'=input.expected->>'cursor'
        and request.payload->>'turn'=input.expected->>'turn'
        and (request.payload->'teamReturnAuthority') is not distinct from input.team_return
        and request.payload->'managedTools'->(input.expected->>'tool')=input.declaration
        and request.sequence<witness.sequence
      where witness.id=input.witness_id and witness.run_id=input.run_id
        and witness.organization_id=input.organization_id and witness.workspace_id=input.workspace_id
        and witness.event_type='harness.native' and witness.payload=input.expected
      order by request.sequence
      limit 2 for share of witness,request
    ) matched group by input.claim_index`;
  for (const { claim_index, declared_tools } of matches) {
    if (declared_tools.length !== 1) continue;
    const declarations = managedToolDeclarations.safeParse(declared_tools[0]);
    if (!declarations.success) continue;
    const names = Object.keys(declarations.data);
    if (names.length <= 64) verified.set(claim_index, new Set(names));
  }
  return verified;
}

export async function assertDEntryToolClaimWitness(
  tx: TransactionSql,
  binding: WitnessRequest['binding'],
  proof: WitnessRequest['proof'],
) {
  const tools = (
    await readDEntryToolClaimWitnesses(tx, [{ binding, proof }])
  ).get(0);
  if (!tools)
    throw new RuntimePolicyError('d_entry_tool_authority_unavailable');
  return tools;
}

/** The adapter supplies the observed native tool fact, never the model or
 * browser. Store the single-use claim under the Run's existing sequence
 * lock, in the same transaction as the operation and its backend inputs. */
export async function insertDEntryToolOperationClaim(
  tx: TransactionSql,
  binding: RuntimeActionBinding,
  input: DEntryToolOperationClaim,
) {
  const proof = dEntryToolOperationClaim.parse(input);
  const { scope, runId } = binding.task;
  if (
    binding.policy.source !== 'd-entry-a5' ||
    runtimePolicyDigest(proof) !== binding.policy.digest ||
    runtimePolicyDigest({ ...binding, policy: null }) !==
      proof.operationDigest ||
    binding.attempt.operationId !== proof.operationId ||
    runId !== binding.task.rootRunId ||
    binding.requestedBy.type !== 'user' ||
    binding.requestedBy.id !== proof.session.personId ||
    scope.organizationId !== proof.session.organizationId ||
    scope.workspaceId !== proof.session.workspaceId ||
    binding.task.chatSessionId !== proof.session.threadId
  )
    throw new RuntimePolicyError('d_entry_tool_authority_unavailable');
  const [run] = await tx`select r.id from allrice_runs r
    where r.id=${runId} and r.organization_id=${scope.organizationId} and r.workspace_id=${scope.workspaceId}
      and r.owner_id=${binding.requestedBy.id} and r.state='running' and r.visibility='private'
      and r.execution_spec->>'generation'='4.0' and ${proof.expiresAt}::timestamptz>clock_timestamp()
    for no key update of r`;
  if (!run) throw new RuntimePolicyError('d_entry_tool_authority_unavailable');
  await assertDEntryToolClaimWitness(tx, binding, proof);
  await tx`insert into allrice_run_events(id,organization_id,workspace_id,run_id,sequence,event_type,payload)
    select ${binding.policy.snapshotId},${scope.organizationId},${scope.workspaceId},${runId},
      coalesce(max(sequence)+1,0),'harness.native',${tx.json(proof)}
    from allrice_run_events where run_id=${runId}`;
}
