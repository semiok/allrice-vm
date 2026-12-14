import {
  memoryIndexSoftThresholdBytes,
  MemoryOrdinalOutsideIndexError,
  MemoryTargetInvalidatedError,
  type MemoryAction,
  type MemoryIndexPin,
  type RequestContext,
} from '@allrice/contracts';
import type { Sql, TransactionSql, JSONValue } from 'postgres';
import type { Origin, SourceCheck } from '../memory-pins.ts';
import { DataAccessError } from '../data.ts';
import { runtimePolicyDigest as digest } from '../runtime-policy-digest.ts';
import { renderPinnedMemoryIndexV2 } from '../memory-context-render.ts';
import {
  EmployeeMemoryConflict,
  type EmployeeMemoryScope,
} from './employee-memory.ts';
import {
  ordinaryMemoryPredicate,
  memoryPairDigest,
} from './employee-memory-primitives.ts';
import {
  insertEmployeeMemoryPair,
  revisionFromChanged,
  type MemoryRow,
} from './employee-memory-mutation.ts';
import { activeMemory, residentRows } from './employee-memory-read.ts';

type Tx = Sql | TransactionSql;
type Scope = EmployeeMemoryScope;
type Evidence = {
  sourceMessageId?: string;
  action: MemoryAction['action'] | 'clear';
  rootContextRef: string;
  sourceDigest: string;
  nativeFactDigest?: string;
  originalPairDigest?: string;
};
export type MemoryActionReceipt = Evidence & {
  actor: 'owner' | 'assistant';
  kind: 'clear' | 'memory';
  version: 3;
  binding: string;
  revision: number;
  status: 'applied' | 'no_change';
  budgetTight?: boolean;
  archivedMemoryId?: string;
  oldRevision?: number;
  oldDigest?: string;
  archiveRevision?: number;
  clearKey?: string | null;
};
type Receipt = MemoryActionReceipt;
export function operationScope(tx: Tx, s: Scope) {
  return tx`organization_id=${s.organizationId} and workspace_id=${s.workspaceId} and owner_id=${s.ownerId} and instance_id=${s.instanceId}`;
}
export function lastClear(tx: Tx, s: Scope) {
  return tx`select operation_key from allrice_employee_memory_operations where ${operationScope(tx, s)}
 and response->>'kind'='clear' order by created_at desc limit 1`;
}
function binding(s: Scope, key: string, requestDigest: string, e: Evidence) {
  return digest([
    3,
    s.organizationId,
    s.workspaceId,
    s.ownerId,
    s.instanceId,
    s.employeeId,
    e.action === 'clear' ? 'owner' : 'assistant',
    key,
    requestDigest,
    e.action,
    e.sourceDigest,
    e.rootContextRef,
    e.sourceMessageId ?? null,
    ...(e.nativeFactDigest ? [e.nativeFactDigest, e.originalPairDigest] : []),
  ]);
}
export function effect(key: string, r: Receipt, current: boolean) {
  return {
    operationKey: key,
    status: r.status,
    current,
    ...(r.budgetTight && { budgetTight: true }),
  };
}
export function verifyReceipt(
  s: Scope,
  key: string,
  requestDigest: string,
  r: Receipt,
  sourceDigest: string,
) {
  if (
    r.actor !== (r.action === 'clear' ? 'owner' : 'assistant') ||
    r.version !== 3 ||
    r.sourceDigest !== sourceDigest ||
    r.binding !== binding(s, key, requestDigest, r)
  )
    throw new EmployeeMemoryConflict({
      domain: 'employee_memory',
      reason: 'idempotency_conflict',
    });
}
export async function originalOperation(
  tx: Tx,
  s: Scope,
  key: string,
  sourceDigest: string,
  requestDigest?: string,
  check?: SourceCheck,
  allowLegacy = false,
) {
  await tx`select pg_advisory_xact_lock(hashtextextended(${`employee-memory:${s.organizationId}:${s.workspaceId}:${s.ownerId}:${s.instanceId}:${key}`},0))`;
  const [op] = await tx<
    { memory_id: string; request_digest: string; response: Receipt }[]
  >`select memory_id,request_digest,response from allrice_employee_memory_operations
 where ${operationScope(tx, s)} and operation_key=${key} for share`;
  if (!op) return;
  const r = op.response;
  if (allowLegacy && r.version !== 3) return;
  verifyReceipt(s, key, requestDigest ?? op.request_digest, r, sourceDigest);
  if (op.request_digest !== (requestDigest ?? op.request_digest))
    throw new EmployeeMemoryConflict();
  const ids = [
    ...new Set([
      op.memory_id,
      ...(r.archivedMemoryId ? [r.archivedMemoryId] : []),
    ]),
  ];
  const rows = await tx<
    (Origin & { revision: number; archived_at: Date | null })[]
  >`
    select m.id,m.revision,m.archived_at,m.source_type,m.source_id,m.metadata,m.metadata ? 'allriceEmployeeMemoryV4' native_source
    from allrice_memories m where ${ordinaryMemoryPredicate(tx, s)} and m.id=any(${ids}::uuid[])
    ${r.action === 'clear' ? tx`` : tx`and (m.expires_at is null or m.expires_at>clock_timestamp())`}
    order by m.id for share of m`;
  const m = rows.find((row) => row.id === op.memory_id);
  if (
    !m ||
    rows.length !== ids.length ||
    (r.action !== 'clear' && (!check || rows.some((row) => !check(row))))
  )
    throw new DataAccessError('authorization_denied');
  if (r.action === 'clear') {
    const [latest] = await lastClear(tx, s);
    return effect(key, r, latest?.operation_key === key);
  }
  return effect(
    key,
    r,
    m.revision === r.revision &&
      Boolean(m.archived_at) === (r.action === 'forget'),
  );
}
export async function saveOperation(
  tx: Tx,
  s: Scope,
  key: string,
  requestDigest: string,
  id: string,
  receipt: Omit<Receipt, 'binding' | 'version' | 'actor'>,
) {
  const r: Receipt = {
    ...receipt,
    actor: receipt.action === 'clear' ? 'owner' : 'assistant',
    version: 3,
    binding: binding(s, key, requestDigest, receipt),
  };
  const op =
    r.action === 'remember'
      ? 'create'
      : r.action === 'update'
        ? 'correct'
        : 'archive';
  await tx`insert into allrice_employee_memory_operations(organization_id,workspace_id,owner_id,instance_id,operation_key,operation,request_digest,memory_id,response,created_at)
 values(${s.organizationId},${s.workspaceId},${s.ownerId},${s.instanceId},${key},${op},${requestDigest},${id},${tx.json(r)},
 ${
   r.kind === 'clear'
     ? tx`greatest(clock_timestamp(),(select created_at from allrice_employee_memory_operations where ${operationScope(tx, s)}
 and response->>'kind'='clear' order by created_at desc limit 1)+interval '1 microsecond')`
     : tx`clock_timestamp()`
 })`;
  return effect(key, r, true);
}
export async function ownArchives(
  tx: Tx,
  s: Scope,
  root: string,
  pins: MemoryIndexPin[],
) {
  const invalid = new Set<number>();
  if (!pins.length) return invalid;
  const rows = await tx<
    { operation_key: string; request_digest: string; response: Receipt }[]
  >`
 select operation_key,request_digest,response from allrice_employee_memory_operations
 where ${operationScope(tx, s)} and response->>'rootContextRef'=${root}
 and (response->>'archivedMemoryId') is not null and response->>'archivedMemoryId'=any(${pins.map((p) => p.id)}::text[])
 and response->>'clearKey' is not distinct from (${lastClear(tx, s)})`;
  const byId = new Map(pins.map((p) => [p.id, p]));
  for (const row of rows) {
    const r = row.response,
      p = byId.get(r.archivedMemoryId!);
    verifyReceipt(s, row.operation_key, row.request_digest, r, r.sourceDigest);
    if (
      p &&
      r.status === 'applied' &&
      (r.action === 'update' || r.action === 'forget') &&
      r.oldRevision === p.revision &&
      r.oldDigest === p.pairDigest &&
      r.archiveRevision === p.revision + 1
    )
      invalid.add(p.number);
  }
  return invalid;
}
type ActionSource = {
  sourceId: string | null;
  metadata: Record<string, JSONValue>;
  sourceDigest: string;
  factSource: string;
  reauthorizedBy?: string;
  nativeFactDigest?: string;
};

function matchesArchivedFact(
  tx: Tx,
  alias: 'm' | 'old',
  pair: { summary: string; details: string | null },
) {
  const summary = tx(alias + '.summary');
  const details = tx(alias + '.details');
  return tx`(
    coalesce(${details},${summary})=coalesce(${pair.details}::text,${pair.summary})
    or ${details}=${pair.summary}
    or ${summary}=${pair.details}::text
    or (${summary}=${pair.summary} and (
      ${pair.details}::text is null or ${details} is null
      or strpos(${details},${pair.details}::text)>0 or strpos(${pair.details}::text,${details})>0
    ))
  )`;
}
type Snapshot = {
  rootContextRef: string;
  pins: MemoryIndexPin[];
  invalid: Set<number>;
  /** Issued only by the native owner path after verifying the adopted human. */
  ownerMutation?: {
    action: 'update' | 'forget';
    pin: MemoryIndexPin;
  };
};
export async function applyMemoryAction(
  tx: Tx,
  context: RequestContext,
  s: Scope,
  key: string,
  action: MemoryAction,
  source: ActionSource,
  check: SourceCheck,
  load: () => Promise<Snapshot>,
) {
  const request = digest(action);
  const prior = await originalOperation(
    tx,
    s,
    key,
    source.sourceDigest,
    request,
    check,
  );
  if (prior) return prior;
  const { rootContextRef, pins, invalid, ownerMutation } = await load();
  const receipt: Omit<Receipt, 'binding' | 'version' | 'actor'> = {
    action: action.action,
    kind: 'memory',
    sourceDigest: source.sourceDigest,
    ...(source.sourceId ? { sourceMessageId: source.sourceId } : {}),
    rootContextRef,
    status: 'applied',
    revision: 1,
  };
  const pinFor = (number: number) => {
    const p = pins[number - 1];
    if (!p) throw new MemoryOrdinalOutsideIndexError();
    if (invalid.has(number)) throw new MemoryTargetInvalidatedError();
    return p;
  };
  const target = 'number' in action ? pinFor(action.number) : undefined;
  const keep = 'keepNumber' in action ? pinFor(action.keepNumber) : undefined;
  const pair =
    action.action === 'forget'
      ? null
      : { summary: action.summary, details: action.details };
  // Only technical credential formats. Intent and persona belong to the model.
  if (
    pair &&
    /(?:-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|(?:sk-|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{16,}|AKIA[A-Z0-9]{16}|Bearer [A-Za-z0-9._~-]{16,})/u.test(
      pair.summary + '\n' + (pair.details ?? ''),
    )
  )
    throw new DataAccessError('authorization_denied');
  const ids = [target, keep].flatMap((p) => (p ? [p.id] : []));
  const rows = await tx<
    MemoryRow[]
  >`select m.* from allrice_memories m where ${ordinaryMemoryPredicate(tx, s)} and
 ((m.archived_at is null and ${activeMemory(tx)} and (m.expires_at is null or m.expires_at>clock_timestamp())
 and (m.id=any(${ids}::uuid[]) ${pair ? tx`or m.summary=${pair.summary}` : tx``})) ${
   pair
     ? tx`or (m.archived_at is not null
 and (${matchesArchivedFact(tx, 'm', pair)}
   or exists (
     select 1 from allrice_memory_revisions old
     where old.memory_id=m.id and old.organization_id=m.organization_id and old.workspace_id=m.workspace_id
       and ${matchesArchivedFact(tx, 'old', pair)}
   ))
 and (m.metadata->>'factSource' is not distinct from ${source.factSource}
   or not exists (
     select 1 from allrice_runs r where r.id=${source.reauthorizedBy ?? null}::uuid
       and r.organization_id=m.organization_id and r.workspace_id=m.workspace_id
       and r.owner_id=m.owner_id and r.created_at>m.archived_at
   )))`
     : tx``
 })
 order by m.id for update of m`;
  function cas(p: MemoryIndexPin) {
    const row = rows.find((r) => r.id === p.id);
    if (
      !row ||
      row.archived_at ||
      row.revision !== p.revision ||
      !row.summary ||
      memoryPairDigest({ summary: row.summary, details: row.details }) !==
        p.pairDigest
    )
      throw new EmployeeMemoryConflict();
    return row;
  }
  const old = target && cas(target);
  const canMutateConfirmed =
    old?.trust_level === 'user_confirmed' &&
    ownerMutation?.action === action.action &&
    target !== undefined &&
    ownerMutation.pin.number === target.number &&
    ownerMutation.pin.id === target.id &&
    ownerMutation.pin.revision === target.revision &&
    ownerMutation.pin.pairDigest === target.pairDigest;
  if (
    old &&
    !canMutateConfirmed &&
    (old.trust_level !== 'derived' ||
      old.metadata?.memoryWriteVersion !== 3 ||
      old.last_verified_at !== null)
  )
    throw new EmployeeMemoryConflict();
  if (keep && old) {
    const survivor = cas(keep);
    if (
      survivor.id === old.id ||
      survivor.memory_class !== old.memory_class ||
      target!.pairDigest !== keep.pairDigest ||
      (old.trust_level === 'user_confirmed' &&
        survivor.trust_level !== 'user_confirmed')
    )
      throw new EmployeeMemoryConflict();
  }
  if (pair && action.action !== 'forget') {
    const same = rows.find(
      (r) =>
        r.summary === pair.summary &&
        r.details === pair.details &&
        r.lifecycle_state === 'durable',
    );
    if (
      rows.some(
        (r) =>
          r.archived_at ||
          (r.summary === pair.summary &&
            r.trust_level === 'user_confirmed' &&
            !(canMutateConfirmed && r.id === old?.id) &&
            r.details !== pair.details),
      )
    )
      throw new EmployeeMemoryConflict();
    if (
      same &&
      (!old || same.id === old.id) &&
      same.lifecycle_state === 'durable' &&
      same.memory_class === action.memoryClass
    )
      return saveOperation(tx, s, key, request, same.id, {
        ...receipt,
        status: 'no_change',
        revision: same.revision,
      });
    if (same && same.id !== old?.id) throw new EmployeeMemoryConflict();
  }
  let result = old;
  if (old) {
    const [archived] = await tx<
      (MemoryRow & { clear_key: string | null })[]
    >`with changed as (
      update allrice_memories set archived_at=clock_timestamp(),updated_at=clock_timestamp(),revision=revision+1
      where id=${old.id} and revision=${old.revision} and archived_at is null returning *
    ), revision as (${revisionFromChanged(tx, context, 'assistant ' + action.action)})
    select changed.*, (${lastClear(tx, s)}) clear_key from changed`;
    if (!archived) throw new EmployeeMemoryConflict();
    Object.assign(receipt, {
      archivedMemoryId: old.id,
      oldRevision: old.revision,
      oldDigest: target!.pairDigest,
      archiveRevision: archived.revision,
      clearKey: archived.clear_key,
    });
    result = archived;
    if (action.action === 'forget')
      await tx`insert into allrice_audit_events(organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,request_id)
 values(${s.organizationId},${s.workspaceId},${s.ownerId},'memory.delete','memory',${old.id},'allowed',${action.reason},${context.requestId})`;
  }
  if (action.action !== 'forget' && pair) {
    if (source.nativeFactDigest) {
      receipt.nativeFactDigest = source.nativeFactDigest;
      receipt.originalPairDigest = memoryPairDigest(pair);
    }
    result = await insertEmployeeMemoryPair(tx, context, s, pair, {
      sourceType: 'message',
      sourceId: source.sourceId,
      sourceLabel: '员工记住',
      trust: 'derived',
      confidence: 0.8,
      lifecycleState: 'durable',
      memoryClass: action.memoryClass,
      supersedes: old?.id,
      metadata: {
        ...source.metadata,
        memoryWriteVersion: 3,
        actor: 'assistant',
        operationKey: key,
        factSource: source.factSource,
      },
    });
  }
  if (!result) throw new EmployeeMemoryConflict();
  const native = source.sourceId === null;
  const { rows: current, overflow } = await residentRows(tx, s, native);
  const currentPins = current.map((r, i) => ({
    id: r.id,
    revision: r.revision,
    number: i + 1,
    pairDigest: memoryPairDigest({ summary: r.summary, details: r.details }),
    hasDetails: r.details !== null,
  }));
  if (
    overflow ||
    Buffer.byteLength(
      renderPinnedMemoryIndexV2(
        current,
        currentPins,
        native ? 'mcp__allrice__memory_read' : 'workspace_memory_read',
      ),
    ) >= memoryIndexSoftThresholdBytes
  )
    receipt.budgetTight = true;
  return saveOperation(tx, s, key, request, result.id, {
    ...receipt,
    revision: result.revision,
  });
}
