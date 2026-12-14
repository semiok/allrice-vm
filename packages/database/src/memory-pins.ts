import type { Sql, TransactionSql } from 'postgres';
import type { ContentPrincipal, MemoryIndexPin } from '@allrice/contracts';
import type { EmployeeMemoryScope } from './workspace/employee-memory.ts';
import { ordinaryMemoryPredicate } from './workspace/employee-memory-primitives.ts';
import { activeMemory } from './workspace/employee-memory-read.ts';
import { ownArchives, operationScope } from './workspace/memory-action.ts';
import { readContentPrincipal } from './content-maintenance.ts';
import { brandMediaAiObject } from './brand-media/account-root.ts';
import {
  readWorkbenchFilePolicies,
  scienceReceiptSchemaReady,
} from './workbench-file-access.ts';
import {
  nativeMemoryMetadataKey,
  nativeMemorySource,
} from './memory-native-source.ts';
import { DataAccessError } from './data.ts';
import { runtimePolicyDigest } from './runtime-policy-digest.ts';
import { residentNativeSourceQualifier } from './memory-runtime-workflow.ts';
type Tx = Sql | TransactionSql;
export type Origin = {
  id: string;
  source_type: string;
  source_id: string | null;
  metadata: unknown;
  native_source: boolean;
};
type Row = Origin & {
  current_revision: number;
  current_summary: string | null;
  current_details: string | null;
  summary: string | null;
  details: string | null;
  archived_at: Date | null;
};
const identity = (r: Origin) =>
  runtimePolicyDigest([r.source_type, r.source_id, r.metadata]);
type LockedPrincipal = ContentPrincipal & { workspaceId: string };
type Caller = { messageId: string; sessionId?: string };
export type SourceQualifier = (
  rows: Origin[],
  roots: ReadonlyMap<string, unknown>,
) => Promise<{ allowed: ReadonlySet<string>; principal?: LockedPrincipal }>;
type SourceMode = 'resident' | ReadonlyMap<string, string>;

export async function lockOrigins(
  tx: Tx,
  s: EmployeeMemoryScope,
  rows: Origin[],
  qualify?: SourceQualifier,
  caller?: Caller,
  lockedPrincipal?: LockedPrincipal,
) {
  return (
    await qualifyMemoryOrigins(tx, s, rows, {
      qualify,
      caller,
      lockedPrincipal,
    })
  ).permitted;
}

export async function qualifyMemoryOrigins(
  tx: Tx,
  s: EmployeeMemoryScope,
  rows: Origin[],
  {
    qualify,
    caller,
    lockedPrincipal,
    sourceMode,
    lock = true,
  }: {
    qualify?: SourceQualifier;
    caller?: Caller;
    lockedPrincipal?: LockedPrincipal;
    sourceMode?: SourceMode;
    lock?: boolean;
  },
) {
  // Management reads from its authorized snapshot. Writers can additionally
  // supply the native execution's already-bound principal and source reader.
  const readResidentProof = !lock && sourceMode === 'resident';
  const checkNative = sourceMode === 'resident' || qualify !== undefined;
  // Resolve aliases first: multiple messages, checkpoints, the caller and a
  // native root may refer to the same session. Only the ordered set takes locks.
  const keys = new Map<string, { kind: string; id: string }>();
  const archivedThreads = new Set<string>();
  for (const row of rows) {
    if (row.native_source) {
      if (checkNative) {
        const id = nativeMemorySource(row.metadata, true)?.threadId;
        if (id) {
          keys.set('native:' + id, { kind: 'native', id });
          if (sourceMode === 'resident' || sourceMode?.has(row.id))
            archivedThreads.add(id);
        }
      }
    } else if (
      row.source_id &&
      ['message', 'checkpoint'].includes(row.source_type)
    ) {
      keys.set(row.source_type + ':' + row.source_id, {
        kind: row.source_type,
        id: row.source_id,
      });
    }
  }
  if (caller) keys.set('caller', { kind: 'caller', id: caller.messageId });
  const origins = [...keys.values()];
  const allowed = new Set<string>();
  const roots = new Map<string, unknown>();
  const archiveByThread = new Map<string, string>();
  if (origins.length) {
    const found = await tx<
      {
        kind: string;
        id: string;
        session_id: string;
        root: unknown;
        archive: string | null;
      }[]
    >`
 with sources as materialized (
 select k.kind,k.id,case when k.kind='native' then k.id else coalesce(msg.session_id,cp.session_id) end session_id
 from unnest(${origins.map((o) => o.kind)}::text[],${origins.map((o) => o.id)}::uuid[]) k(kind,id)
 left join allrice_messages msg on (k.kind='message' or (k.kind='caller' and msg.role='user')) and msg.id=k.id and msg.organization_id=${s.organizationId} and msg.workspace_id=${s.workspaceId} and msg.owner_id=${s.ownerId}
 left join allrice_context_checkpoints cp on k.kind='checkpoint' and cp.id=k.id and cp.organization_id=${s.organizationId} and cp.workspace_id=${s.workspaceId} and cp.owner_id=${s.ownerId}
 ), locked as materialized (
 select s.id,s.execution_generation,s.d_entry_native_root,s.archived_at,s.visibility
 from allrice_chat_sessions s
 where s.id in (select session_id from sources) and s.organization_id=${s.organizationId} and s.workspace_id=${s.workspaceId} and s.owner_id=${s.ownerId}
 and coalesce(s.employee_instance_id,s.employee_assignment_id)=${s.instanceId}
 and (s.archived_at is null ${
   archivedThreads.size
     ? tx`or s.id=any(${[...archivedThreads]}::uuid[])`
     : tx``
 })
 order by s.id ${lock ? tx`for share of s` : tx``})
 select k.kind,k.id,s.id session_id,case when k.kind='native' then s.d_entry_native_root end root,
   to_char(s.archived_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') archive
 from sources k join locked s on k.session_id=s.id
 where (k.kind<>'native' and s.archived_at is null)
   or (k.kind='native' and s.execution_generation='4.0' and s.visibility='private')`;
    for (const row of found) {
      if (row.kind === 'native') {
        roots.set(row.session_id, row.root);
        if (row.archive) archiveByThread.set(row.session_id, row.archive);
      } else if (
        row.kind !== 'caller' ||
        !caller?.sessionId ||
        caller.sessionId === row.session_id
      )
        allowed.add(row.kind + ':' + row.id);
    }
  }
  if (archiveByThread.size) {
    // The positive Guest archive receipt and a retirement can land while
    // waiting for the Session lock. Historic rows without either reason are
    // ambiguous and must not attest an independently readable source.
    const qualifiedArchives = await tx<{ id: string }[]>`
      select s.id from allrice_chat_sessions s join allrice_audit_events e
        on e.organization_id=s.organization_id and e.occurred_at=s.archived_at
        and e.workspace_id=s.workspace_id and e.actor_id=s.owner_id and e.resource_id=s.id
      where s.id=any(${[...archiveByThread.keys()]}::uuid[])
        and e.resource_type='chat_session' and e.action='session.archive_native_root'
        and e.decision='recorded' and e.reason='native_archive_confirmed'
        and not exists (
          select 1 from allrice_audit_events retired
          where retired.organization_id=s.organization_id and retired.workspace_id=s.workspace_id
            and retired.actor_id=s.owner_id and retired.resource_id=s.id
            and retired.resource_type='chat_session' and retired.action='session.retire_native_root'
            and retired.occurred_at=s.archived_at
        )`;
    const confirmed = new Set(qualifiedArchives.map(({ id }) => id));
    for (const id of archiveByThread.keys()) {
      if (!confirmed.has(id)) roots.delete(id);
    }
  }
  if (caller && !allowed.has('caller:' + caller.messageId))
    throw new DataAccessError('authorization_denied');
  // Writers lock the roots before the Runs, and files last.
  const qualified = rows.length
    ? readResidentProof
      ? await residentNativeSourceQualifier(tx, s, false)(rows, roots)
      : await qualify?.(rows, roots)
    : undefined;
  const files = [
    ...new Set(
      rows.flatMap((r) =>
        r.source_type === 'file' && r.source_id ? [r.source_id] : [],
      ),
    ),
  ];
  if (files.length) {
    // The native caller and Broker lock the owner before the instance and
    // source sessions. Reuse that transaction's principal for file policies.
    const held = lockedPrincipal ?? qualified?.principal;
    if (held && held.workspaceId !== s.workspaceId)
      throw new DataAccessError('authorization_denied');
    const principal =
      held ??
      (await readContentPrincipal(
        {
          organizationId: s.organizationId,
          workspaceId: s.workspaceId,
          actor: { type: 'user', id: s.ownerId },
        },
        tx,
        lock,
      ));
    if (
      principal?.organizationId === s.organizationId &&
      principal.userId === s.ownerId
    ) {
      const policy = await readWorkbenchFilePolicies(
        tx,
        principal,
        files,
        lock,
      );
      const science = await scienceReceiptSchemaReady(tx);
      // Ordinary files exclude knowledge, company and brand-media retained copies.
      const found = await tx<
        { id: string }[]
      >`select o.id from allrice_storage_objects o
 join allrice_workspaces w on w.id=o.workspace_id and w.archived_at is null
 where o.id=any(${files}::uuid[]) and o.organization_id=${s.organizationId} and o.workspace_id=${s.workspaceId}
 and o.owner_id=${s.ownerId} and o.state='ready' and o.deleted_at is null
 and (o.retention_until is null or o.retention_until>clock_timestamp()) and not ${brandMediaAiObject(tx, 'o')}
 and not exists(select 1 from allrice_company_asset_revisions r where r.snapshot_object_id=o.id)
 and not exists(select 1 from allrice_knowledge_revisions r where r.file_object_id=o.id)
 and not exists(select 1 from allrice_company_asset_materials a where a.object_id=o.id)
 and not exists(select 1 from allrice_company_run_assets a where a.material_object_id=o.id)
 ${science ? tx`and not exists(select 1 from allrice_science_delivery_receipts r where r.organization_id=o.organization_id and r.workspace_id=o.workspace_id and r.draft_object_id=o.id and r.deliverable_version_id is null)` : tx``}
 order by o.id ${lock ? tx`for share of o,w` : tx``}`;
      for (const { id } of found)
        if (policy.get(id)?.canRead !== false) allowed.add('file:' + id);
    }
  }
  const archive = (row: Origin) =>
    archiveByThread.get(nativeMemorySource(row.metadata, true)?.threadId ?? '');
  return {
    archive,
    permitted(row: Origin) {
      if (row.native_source && checkNative)
        return (
          qualified?.allowed.has(row.id) === true &&
          (sourceMode === 'resident' ||
            archive(row) === sourceMode?.get(row.id))
        );
      return (
        !['message', 'checkpoint', 'file'].includes(row.source_type) ||
        row.native_source ||
        allowed.has(row.source_type + ':' + row.source_id)
      );
    },
  };
}
export type SourceCheck = (r: Origin) => boolean;
export function retryMemorySource(): never {
  throw Object.assign(Error('memory source changed'), { code: '40001' });
}
export async function prepareMemoryOrigins(
  tx: Tx,
  s: EmployeeMemoryScope,
  ids: string[],
  qualify?: SourceQualifier,
  operationKey?: string,
  caller?: Caller,
  lockedPrincipal?: LockedPrincipal,
  pins?: readonly MemoryIndexPin[],
) {
  // Locate both the result and the predecessor before the scope order lock.
  // Never use the creator's metadata as proof of the modifying invocation.
  const prior = operationKey
    ? tx`or m.id in (select unnest(array[memory_id,(response->>'archivedMemoryId')::uuid])
    from allrice_employee_memory_operations where ${operationScope(tx, s)} and operation_key=${operationKey})`
    : tx``;
  const before =
    ids.length || operationKey
      ? await tx<
          Origin[]
        >`select m.id,m.source_type,m.source_id,m.metadata,m.metadata ? ${nativeMemoryMetadataKey} native_source
 from allrice_memories m where (m.id=any(${ids}::uuid[]) ${prior}) and ${ordinaryMemoryPredicate(tx, s)}`
      : [];
  const sourceMode = new Map(
    pins?.flatMap((pin) =>
      pin.sourceArchive ? [[pin.id, pin.sourceArchive] as const] : [],
    ) ?? [],
  );
  const { permitted } = await qualifyMemoryOrigins(tx, s, before, {
    qualify,
    caller,
    lockedPrincipal,
    sourceMode,
  });
  const checked = new Map(before.map((row) => [row.id, identity(row)]));
  return (row: Origin) => {
    if (checked.get(row.id) !== identity(row)) retryMemorySource();
    return permitted(row);
  };
}
export async function loadMemoryPins(
  tx: Tx,
  s: EmployeeMemoryScope,
  pins: MemoryIndexPin[],
  root: string | undefined,
  unavailable: () => never,
  check?: SourceCheck,
  qualify?: SourceQualifier,
) {
  const empty = {
    rows: [] as Row[],
    invalid: new Set<number>(),
    permitted: (): boolean => true,
  };
  if (!pins.length) return empty;
  const fields = tx`m.id,m.source_type,m.source_id,m.metadata,m.metadata ? ${nativeMemoryMetadataKey} native_source`;
  const where = tx`${ordinaryMemoryPredicate(tx, s)} and ${activeMemory(tx)} and (m.expires_at is null or m.expires_at>clock_timestamp())`;
  const ids = pins.map((p) => p.id);
  const permitted =
    check ??
    (await prepareMemoryOrigins(
      tx,
      s,
      ids,
      qualify,
      undefined,
      undefined,
      undefined,
      pins,
    ));
  const rows = await tx<
    Row[]
  >`select ${fields},m.archived_at,m.revision current_revision,m.summary current_summary,m.details current_details,r.summary,r.details
 from unnest(${ids}::uuid[],${pins.map((p) => p.revision)}::int[]) p(id,revision)
 join allrice_memories m on m.id=p.id
 join allrice_memory_revisions r on r.memory_id=m.id and r.revision=p.revision and r.organization_id=m.organization_id and r.workspace_id=m.workspace_id
 where ${where} order by m.id for share of m,r`;
  if (rows.length !== pins.length) return unavailable();
  for (const row of rows) {
    if (!permitted(row) && (qualify || row.archived_at)) return unavailable();
  }
  const archived = new Map(
    rows.filter((r) => r.archived_at).map((r) => [r.id, r.current_revision]),
  );
  if (!archived.size) return { rows, permitted, invalid: empty.invalid };
  if (!root) return unavailable();
  const missing = pins.filter((p) => archived.get(p.id) === p.revision + 1);
  const invalid = await ownArchives(tx, s, root, missing);
  if (archived.size !== invalid.size) return unavailable();
  return { rows, permitted, invalid };
}
