import { createHash } from 'node:crypto';
import type { TransactionSql } from 'postgres';
import {
  UuidSchema,
  type RequestContext,
  type MemoryConflictDetails,
} from '@allrice/contracts';
import type { z } from 'zod';
import { DataAccessError } from '../data.ts';
import type { getDatabase } from '../core/client.ts';
import {
  readContentPrincipal,
  type ContentIdentity,
} from '../content-maintenance.ts';
import {
  lockEmployeeMemoryInstance,
  resolveEmployeeSessionInstance,
} from '../employees/employee-instances.ts';
import type { ResourcePrincipal } from '../resource-principal.ts';
import {
  memoryPairDigest,
  memoryScopePredicate,
  ordinaryMemoryPredicate,
} from './employee-memory-primitives.ts';
export {
  memoryPairDigest,
  ordinaryMemoryPredicate,
} from './employee-memory-primitives.ts';

type Sql = ReturnType<typeof getDatabase> | TransactionSql;
export type EmployeeMemoryIdentity = ResourcePrincipal &
  Partial<Pick<RequestContext, 'sessionId'>>;
export type EmployeeMemoryScope = {
  organizationId: string;
  workspaceId: string;
  ownerId: string;
  instanceId: string;
  employeeId: string;
};

export class EmployeeMemoryConflict extends Error {
  constructor(
    readonly details: MemoryConflictDetails = {
      domain: 'employee_memory',
      reason: 'cas_conflict',
    },
  ) {
    super('employee_memory_conflict');
  }
}

export class EmployeeMemoryContractChanged extends EmployeeMemoryConflict {
  readonly code = 'employee_memory_contract_changed';
  constructor() {
    super({
      domain: 'employee_memory',
      reason: 'contract_changed',
      requiredSchemaVersion: 2,
    });
    this.message = this.code;
  }
}

export class EmployeeMemoryCapacityError extends Error {
  constructor(public readonly remainingBytes: number) {
    super('employee_memory_capacity');
  }
}

export const memoryContentDigest = (content: string) =>
  `sha256:${createHash('sha256').update(content).digest('hex')}`;

export function assertMemoryPairRevision(
  current: { revision: number; summary: string | null; details: string | null },
  expected: { expectedRevision: number; pairDigest: string },
) {
  if (current.summary === null) throw new EmployeeMemoryContractChanged();
  if (
    current.revision !== expected.expectedRevision ||
    memoryPairDigest({ summary: current.summary, details: current.details }) !==
      expected.pairDigest
  )
    throw new EmployeeMemoryConflict();
}

/** The browser selects an instance, never an owner. Resolve current persisted
 * membership and the existing assignment/instance gate inside the transaction.
 * Read-only callers do not materialize legacy instances. */
// Match readContentPrincipal's lock order with materialized dependencies.
// A fresh statement then checks eligibility after any lock wait.
export async function lockMemoryPrincipal(
  who: ContentIdentity & { workspaceId: string },
  tx: Sql,
) {
  if (who.actor.type !== 'user')
    throw new DataAccessError('authentication_required');
  const id = who.actor.id,
    org = who.organizationId,
    workspace = who.workspaceId;
  await tx`with org as materialized (
    select id from allrice_organizations where id=${org} for share
  ), workspace as materialized (
    select w.id from allrice_workspaces w join org on org.id=w.organization_id where w.id=${workspace} for share of w
  ), person as materialized (
    select u.id from allrice_users u where u.id=${id} and exists(select from workspace) for share of u
  ), login as materialized (
    select s.id from allrice_sessions s join person p on s.user_id=p.id where s.id=${who.sessionId ?? null} for share of s
  ), memberships as materialized (
    select m.id from allrice_memberships m join person p on p.id=m.user_id where m.organization_id=${org}
      and m.active and (m.workspace_id is null or m.workspace_id=${workspace})
      and (${who.sessionId ?? null}::uuid is null or exists(select from login)) order by m.id for share of m
  ) select user_id from allrice_organization_people where organization_id=${org} and user_id=${id}
    and (select count(*) from memberships)>0 for share`;
  return readContentPrincipal(who, tx);
}
export async function employeeMemoryScope(
  ...args: Parameters<typeof employeeMemoryAccess>
): Promise<EmployeeMemoryScope> {
  return (await employeeMemoryAccess(...args)).scope;
}

export async function employeeMemoryAccess(
  context: EmployeeMemoryIdentity,
  workspaceId: string,
  instanceId: string,
  tx: Sql,
  lock: boolean | 'read' = false,
) {
  if (context.actor.type !== 'user')
    throw new DataAccessError('authentication_required');
  const who = { ...context, workspaceId: UuidSchema.parse(workspaceId) };
  const principal = lock
    ? await lockMemoryPrincipal(who, tx)
    : await readContentPrincipal(who, tx);
  if (!principal || (lock && !principal.writable))
    throw new DataAccessError('authorization_denied');
  let [row] = await tx<{ assignment_id: string; employee_id: string }[]>`
    select i.assignment_id,a.employee_id from allrice_employee_instances i
    join allrice_employee_assignments a on a.id=i.assignment_id
      and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id
    where i.id=${UuidSchema.parse(instanceId)} and i.organization_id=${context.organizationId}
      and i.workspace_id=${who.workspaceId} and i.owner_id=${context.actor.id}`;
  if (lock === true && !row) {
    // The existing general-instance resolver owns this mapping. This creates
    // no memory mapping and cannot select a different user's assignment.
    await resolveEmployeeSessionInstance(who, instanceId, undefined, tx, true);
    [row] = await tx<{ assignment_id: string; employee_id: string }[]>`
      select id assignment_id,employee_id from allrice_employee_assignments where id=${instanceId}`;
  }
  if (!row) throw new DataAccessError('not_found');
  if (lock) {
    const current = await lockEmployeeMemoryInstance(
      who,
      row.assignment_id,
      instanceId,
      tx,
    );
    if (current !== row.employee_id)
      throw new DataAccessError('authorization_denied');
  } else
    await resolveEmployeeSessionInstance(
      who,
      row.assignment_id,
      instanceId,
      tx,
      false,
    );
  const scope: EmployeeMemoryScope = {
    organizationId: context.organizationId,
    workspaceId: who.workspaceId,
    ownerId: context.actor.id,
    instanceId,
    employeeId: row.employee_id,
  };
  return { scope, principal: { ...principal, workspaceId: who.workspaceId } };
}

/** Authority for model reads comes from the Run/Session row, not tool args or
 * a model-supplied employee ID. This helper only narrows an existing read. */
export async function memoryInstanceForRun(
  sql: Sql,
  scope: {
    organizationId: string;
    workspaceId: string;
    ownerId: string;
    runId: string;
  },
) {
  return (await memoryScopeForRun(sql, scope))?.instanceId ?? null;
}

/** Same current Run/instance gate as v1, with its trusted assignment employee
 * for the shared ordinary-memory predicate. No model-supplied identity. */
export async function memoryScopeForRun(
  sql: Sql,
  scope: {
    organizationId: string;
    workspaceId: string;
    ownerId: string;
    runId: string;
  },
): Promise<EmployeeMemoryScope | null> {
  if (
    !(await readContentPrincipal(
      {
        actor: { type: 'user', id: scope.ownerId },
        organizationId: scope.organizationId,
        workspaceId: scope.workspaceId,
      },
      sql,
    ))
  )
    return null;
  const [row] = await sql<{ instance_id: string; employee_id: string }[]>`
    select i.id instance_id,a.employee_id from allrice_employee_runs r
    join allrice_chat_sessions s on s.id=r.session_id and s.organization_id=r.organization_id
      and s.workspace_id=r.workspace_id and s.owner_id=r.owner_id
    join allrice_employee_instances i on i.id=coalesce(s.employee_instance_id,s.employee_assignment_id)
      and i.organization_id=s.organization_id and i.workspace_id=s.workspace_id and i.owner_id=s.owner_id
    join allrice_employee_assignments a on a.id=i.assignment_id and a.id=r.employee_assignment_id
      and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id and a.user_id=i.owner_id
    join allrice_employees e on e.id=a.employee_id and e.organization_id=a.organization_id
      and e.workspace_id=a.workspace_id
    where r.run_id=${scope.runId} and r.organization_id=${scope.organizationId}
      and r.workspace_id=${scope.workspaceId} and r.owner_id=${scope.ownerId}
      and s.archived_at is null and i.archived_at is null and a.active and e.status='active'
      and not exists(select 1 from allrice_platform_employee_tenant_assignments d
        where d.organization_id=a.organization_id and d.workspace_id=a.workspace_id
          and d.tenant_employee_id=a.employee_id and not d.active)`;
  return row
    ? {
        organizationId: scope.organizationId,
        workspaceId: scope.workspaceId,
        ownerId: scope.ownerId,
        instanceId: row.instance_id,
        employeeId: row.employee_id,
      }
    : null;
}

/** Serialize source-bound mutations; deletion applies to identities, not new proposals. */
export async function lockMemorySource(
  tx: TransactionSql,
  scope: EmployeeMemoryScope,
  sourceType: string,
  sourceId: string | null,
) {
  if (!sourceId || !['message', 'checkpoint'].includes(sourceType)) return;
  await tx`select pg_advisory_xact_lock(hashtextextended(${`employee-memory-source:${scope.organizationId}:${scope.workspaceId}:${scope.ownerId}:${scope.instanceId}:${sourceType}:${sourceId}`},0))`;
}

/** The caller has already locked current identity and instance authority.
 * Persist the receipt in the same transaction as content/revisions/audit.
 * Later edits, archival or loss of ordinary scope invalidate an old receipt. */
export async function memoryOperation<
  T extends { id: string; revision: number },
>(
  tx: Sql,
  scope: EmployeeMemoryScope,
  operation: 'create' | 'correct' | 'promote' | 'archive',
  key: string,
  request: unknown,
  mutate: () => Promise<T>,
  responseSchema: z.ZodType<T>,
  qualifyOrigin?: (origin: {
    source_type: string;
    source_id: string | null;
    metadata: unknown;
  }) => Promise<boolean>,
) {
  const digest = memoryOperationDigest(operation, request);
  const prior = await readMemoryOperation(
    tx,
    scope,
    operation,
    key,
    digest,
    responseSchema,
    qualifyOrigin,
  );
  if (prior) return prior;
  const response = await mutate();
  await tx`insert into allrice_employee_memory_operations
    (organization_id,workspace_id,owner_id,instance_id,operation_key,operation,request_digest,memory_id,response)
    values(${scope.organizationId},${scope.workspaceId},${scope.ownerId},${scope.instanceId},${key},
      ${operation},${digest},${response.id},${tx.json(response)})`;
  return response;
}

export function memoryOperationDigest(operation: string, request: unknown) {
  return memoryContentDigest(JSON.stringify({ operation, request }));
}

export async function readMemoryOperation<
  T extends { id: string; revision: number },
>(
  tx: Sql,
  scope: EmployeeMemoryScope,
  operation: 'create' | 'correct' | 'promote' | 'archive',
  key: string,
  digest: string,
  responseSchema: z.ZodType<T>,
  qualifyOrigin?: (origin: {
    source_type: string;
    source_id: string | null;
    metadata: unknown;
  }) => Promise<boolean>,
) {
  const lockKey = `employee-memory:${scope.organizationId}:${scope.workspaceId}:${scope.ownerId}:${scope.instanceId}:${key}`;
  await tx`select pg_advisory_xact_lock(hashtextextended(${lockKey},0))`;
  const [prior] = await tx<
    {
      request_digest: string;
      operation: string;
      response: unknown;
      revision: number;
      archived_at: Date | null;
      ordinary_current: boolean;
      source_type: string;
      source_id: string | null;
      metadata: unknown;
    }[]
  >`
    select op.request_digest,op.operation,op.response,m.revision,m.archived_at,m.source_type,m.source_id,m.metadata,
      (${qualifyOrigin ? tx`${memoryScopePredicate(tx, scope)} and (m.expires_at is null or m.expires_at>clock_timestamp())` : ordinaryMemoryPredicate(tx, scope)}) ordinary_current
    from allrice_employee_memory_operations op join allrice_memories m
      on m.id=op.memory_id and m.organization_id=op.organization_id and m.workspace_id=op.workspace_id
      and m.owner_id=op.owner_id and m.instance_id=op.instance_id
    where op.organization_id=${scope.organizationId} and op.workspace_id=${scope.workspaceId}
      and op.owner_id=${scope.ownerId} and op.instance_id=${scope.instanceId} and op.operation_key=${key}
    for share of m`;
  if (prior) {
    if (prior.request_digest !== digest || prior.operation !== operation)
      throw new EmployeeMemoryConflict({
        domain: 'employee_memory',
        reason: 'idempotency_conflict',
      });
    const parsed = responseSchema.safeParse(prior.response);
    if (!parsed.success) throw new EmployeeMemoryContractChanged();
    const response = parsed.data;
    if (
      prior.revision !== response.revision ||
      Boolean(prior.archived_at) !== (operation === 'archive') ||
      !prior.ordinary_current ||
      (qualifyOrigin && !(await qualifyOrigin(prior)))
    )
      throw new EmployeeMemoryConflict({
        domain: 'employee_memory',
        reason: 'idempotency_conflict',
      });
    return response;
  }
}
