import {
  ClearEmployeeMemorySchema,
  type RequestContext,
} from '@allrice/contracts';
import { getDatabase } from './core/client.ts';
import { employeeAccessTransaction } from './employees/employee-access-cancellation.ts';
import {
  collectionPredicate,
  lockEmployeeMemoryOrder,
  memoryCatalog,
} from './employee-memory-management.ts';
import {
  EmployeeMemoryConflict,
  employeeMemoryScope,
  ordinaryMemoryPredicate,
} from './workspace/employee-memory.ts';
import { originalOperation, saveOperation } from './workspace/memory-action.ts';
import { runtimePolicyDigest as digest } from './runtime-policy-digest.ts';

export async function clearEmployeeMemory(
  context: RequestContext,
  input: unknown,
  checkOnly = false,
) {
  const command = ClearEmployeeMemorySchema.parse(input);
  const {
    workspaceId,
    instanceId,
    idempotencyKey: key,
    collectionVersion,
  } = command;
  return employeeAccessTransaction(getDatabase(), async (tx) => {
    await tx`set local lock_timeout='2s'`;
    await tx`set local statement_timeout='5s'`;
    const scope = await employeeMemoryScope(
      context,
      workspaceId,
      instanceId,
      tx,
      true,
    );
    await lockEmployeeMemoryOrder(tx, scope);
    const sourceDigest = digest(['clear', scope.ownerId, key]),
      request = digest(command);
    const prior = await originalOperation(
      tx,
      scope,
      key,
      sourceDigest,
      request,
    );
    if (prior || checkOnly) return prior ?? { status: 'unknown' as const };
    const predicate = collectionPredicate(tx, scope);
    const [first] =
      await tx`with locked as materialized (select m.id from allrice_memories m where ${predicate} order by m.id for update of m)
 select min(id::text) id from locked`;
    const catalog = await memoryCatalog(tx, scope);
    if (catalog.version !== collectionVersion)
      throw new EmployeeMemoryConflict();
    let record: { id: string; revision: number } | undefined;
    if (first?.id) {
      const [row] = await tx<
        { id: string; revision: number }[]
      >`with changed as (
 update allrice_memories m set archived_at=statement_timestamp(),updated_at=statement_timestamp(),revision=revision+1 where ${predicate} returning m.*),
 revisions as (insert into allrice_memory_revisions(organization_id,workspace_id,memory_id,revision,content,summary,details,trust_level,lifecycle_state,memory_class,confidence,expires_at,reason,changed_by)
 select organization_id,workspace_id,id,revision,content,summary,details,trust_level,lifecycle_state,memory_class,confidence,expires_at,'cleared by owner',${scope.ownerId} from changed order by id)
 select id,revision from changed where id=${first.id}`;
      if (!row) throw new EmployeeMemoryConflict();
      record = row;
    } else {
      [record] = await tx<
        { id: string; revision: number }[]
      >`select m.id,m.revision from allrice_memories m where ${ordinaryMemoryPredicate(tx, scope)} order by m.id limit 1 for update of m`;
      if (!record)
        return {
          status: 'no_change' as const,
          operationKey: key,
          current: true,
        };
    }
    await tx`insert into allrice_audit_events(organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,request_id,metadata)
 values(${scope.organizationId},${workspaceId},${scope.ownerId},'employee_memory.clear','employee_instance',${instanceId},'allowed','resource_owner',${context.requestId},${tx.json({ count: catalog.active + catalog.pending })})`;
    return saveOperation(tx, scope, key, request, record.id, {
      kind: 'clear',
      action: 'clear',
      revision: record.revision,
      rootContextRef: 'owner:' + key,
      sourceDigest,
      status: first?.id ? 'applied' : 'no_change',
    });
  });
}
