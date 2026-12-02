import type { RuntimeActionBinding } from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { RuntimePolicyError } from './runtime-policy-digest.ts';

export type DEntryOperationLease = Readonly<{
  binding: RuntimeActionBinding;
  leaseToken: string;
}>;

/** Authority to continue effects expires on cancellation or lease loss.
 * Receipt-only physical cleanup uses its original backend journal separately. */
export async function assertDEntryOperationLease(
  tx: TransactionSql,
  { binding, leaseToken }: DEntryOperationLease,
) {
  if (binding.policy.source !== 'd-entry-a5')
    throw new RuntimePolicyError('d_entry_operation_lease_lost');
  const { scope, rootRunId, runId } = binding.task;
  const [root] = await tx`select root_run_id from allrice_runtime_roots
    where root_run_id=${rootRunId} and organization_id=${scope.organizationId}
      and workspace_id=${scope.workspaceId} and cancel_request_id is null
      and deadline_at>clock_timestamp() for update`;
  const [current] = root
    ? await tx`select id from allrice_runtime_operations
    where id=${binding.attempt.operationId} and root_run_id=${rootRunId} and run_id=${runId}
      and organization_id=${scope.organizationId} and workspace_id=${scope.workspaceId}
      and snapshot->'binding'=${tx.json(binding)} and snapshot->>'status'='running'
      and snapshot->>'cancelRequestId' is null and lease_expires_at>clock_timestamp()
      and lease_token_hash=encode(sha256(convert_to(${leaseToken},'UTF8')),'hex') for share`
    : [];
  if (!current) throw new RuntimePolicyError('d_entry_operation_lease_lost');
}
