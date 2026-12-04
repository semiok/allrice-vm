import { AsyncLocalStorage } from 'node:async_hooks';
import {
  BrandMediaAiTicketSchema,
  brandMediaRelease,
} from '@allrice/contracts';
import { DataAccessError } from '../data.ts';
import { brandMediaAiDeliveryPattern } from './account-root.ts';
import type { ContentIdentity } from '../content-maintenance.ts';
import {
  EmployeeModuleError,
  requireEmployeeModuleBinding,
} from '../employees/employee-module-bindings.ts';
import {
  ReferenceRuntimeError,
  readReferenceSelection,
} from '../reference-runtime.ts';
import {
  workbenchOriginFileAccess,
  type FilePolicyDatabase,
} from '../workbench-file-access.ts';

type FileWalk = {
  tx: FilePolicyDatabase;
  checked: Map<string, boolean>;
  visiting: Set<string>;
};
const fileWalk = new AsyncLocalStorage<FileWalk>();

/** Derived drafts keep the authority of their fixed inputs on every file
 * surface, including downloads outside the BrandMedia panel. */
export function canReadBrandMediaDelivery(
  tx: FilePolicyDatabase,
  context: ContentIdentity,
  objectId: string,
  input: unknown,
  lock: boolean,
): Promise<boolean> {
  async function check(walk: FileWalk, lock: boolean) {
    const key = String(lock) + ':' + objectId;
    const cached = walk.checked.get(key);
    if (cached !== undefined) return cached;
    if (walk.visiting.has(key)) return false;
    walk.visiting.add(key);
    try {
      const allowed = await authorize(lock);
      walk.checked.set(key, allowed);
      return allowed;
    } finally {
      walk.visiting.delete(key);
    }
  }
  async function authorize(lock: boolean) {
    const ticket = BrandMediaAiTicketSchema.safeParse(input).data;
    if (!ticket?.sources || ticket.input.operation === 'topics') return false;
    const identity = ticket.identity;
    if (
      context.actor.type !== 'user' ||
      context.actor.id !== identity.personId ||
      context.organizationId !== identity.organizationId ||
      (context.workspaceId && context.workspaceId !== identity.workspaceId)
    )
      return false;
    const scope = {
      organizationId: identity.organizationId,
      workspaceId: identity.workspaceId,
      ownerId: identity.personId,
      instanceId: identity.employeeInstanceId,
    };
    const [current] = await tx`select i.id from allrice_employee_instances i
      join allrice_employee_assignments a on a.id=i.assignment_id and a.user_id=i.owner_id
        and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id
      where i.id=${scope.instanceId} and i.organization_id=${scope.organizationId}
        and i.workspace_id=${scope.workspaceId} and i.owner_id=${scope.ownerId}
        and i.archived_at is null and a.active ${lock ? tx`for share of i,a` : tx``}`;
    if (!current) return false;
    const files: { objectId: string; checksum: string; versionId?: string }[] =
      ticket.sources.body ? [ticket.sources.body] : [];
    try {
      await requireEmployeeModuleBinding(
        tx,
        scope,
        brandMediaRelease,
        undefined,
        lock,
      );
      for (const pin of [
        ...ticket.sources.references,
        ...(ticket.sources.topicReferences ?? []),
      ]) {
        if (pin.origin !== 'reference') {
          files.push(pin.file);
          continue;
        }
        const selected = await readReferenceSelection(
          context,
          pin.revisionId,
          tx,
          lock,
        );
        if (selected.selection.sourceId !== pin.sourceId) return false;
      }
    } catch (error) {
      if (
        error instanceof ReferenceRuntimeError ||
        error instanceof EmployeeModuleError
      )
        return false;
      throw error;
    }
    for (const file of files) {
      const access = await workbenchOriginFileAccess(
        context,
        file.objectId,
        tx,
        lock,
      );
      if (!access.canRead) return false;
      const [pinned] = await tx`select o.id from allrice_storage_objects o
        where o.id=${file.objectId} and o.organization_id=${scope.organizationId}
          and o.workspace_id=${scope.workspaceId} and o.owner_id=${scope.ownerId}
          and o.checksum=${file.checksum} and o.immutable
          and o.state='ready' and o.deleted_at is null
          and (o.retention_until is null or o.retention_until>clock_timestamp())
          ${
            file.versionId
              ? tx`and exists (
            select 1 from allrice_deliverable_versions v where v.id=${file.versionId}
              and v.object_id=o.id and v.organization_id=o.organization_id
              and v.workspace_id=o.workspace_id and v.owner_id=o.owner_id
          )`
              : tx``
          }
          ${lock ? tx`for share of o` : tx``}`;
      if (!pinned) return false;
    }
    return true;
  }
  const active = fileWalk.getStore();
  const walk =
    active?.tx === tx
      ? active
      : {
          tx,
          checked: new Map<string, boolean>(),
          visiting: new Set<string>(),
        };
  return lock
    ? fileWalk.run(walk, () => check(walk, true))
    : fileWalk.run(walk, () => check(walk, false));
}

/** Keep retention expiry inside the existing physical first-write barrier. */
export async function readBrandMediaSourceDeadline(
  tx: FilePolicyDatabase,
  objects: string[],
  revisions: string[] = [],
) {
  if (!objects.length && !revisions.length) return;
  const started = performance.now();
  const [remaining] = await tx<{ ms: number | null }[]>`
    with recursive source_objects(id) as (
      (select unnest(${objects}::uuid[])
       union select r.file_object_id from allrice_knowledge_revisions r
         where r.id=any(${revisions}::uuid[])
       union select b.origin_object_id from allrice_knowledge_revisions r
         join allrice_workbench_reference_bindings b on b.source_id=r.knowledge_source_id
         where r.id=any(${revisions}::uuid[]))
      union
      select child.id from source_objects s
        join allrice_deliverable_versions v on v.object_id=s.id
        join allrice_workbench_artifacts a on a.version_id=v.id
          and a.request_id like ${brandMediaAiDeliveryPattern}
        join allrice_d_entry_task_queue q on q.id=a.run_id
        cross join lateral (
          select (q.input#>>'{brandMediaAi,sources,body,objectId}')::uuid as id
          union select pinned.id
            from jsonb_array_elements(
              coalesce(q.input#>'{brandMediaAi,sources,references}','[]'::jsonb)
              || coalesce(q.input#>'{brandMediaAi,sources,topicReferences}','[]'::jsonb)
            ) pin
            left join allrice_knowledge_revisions r on r.id=(pin->>'revisionId')::uuid
            left join allrice_workbench_reference_bindings b on b.source_id=r.knowledge_source_id
            cross join lateral (values
              ((pin->'file'->>'objectId')::uuid), (r.file_object_id), (b.origin_object_id)
            ) pinned(id)
        ) child where child.id is not null
    )
    select extract(epoch from (min(o.retention_until)-clock_timestamp()))::float8 * 1000 as ms
    from source_objects s join allrice_storage_objects o on o.id=s.id`;
  if (remaining?.ms == null) return;
  const deadline = started + remaining.ms;
  return () => {
    if (performance.now() >= deadline)
      throw new DataAccessError('authorization_denied');
  };
}
