import { AsyncLocalStorage } from 'node:async_hooks';
import type { TransactionSql } from 'postgres';
import {
  BrandMediaAiTicketSchema,
  brandMediaRelease,
} from '@allrice/contracts';
import type { ContentIdentity } from '../content-maintenance.ts';
import {
  EmployeeModuleError,
  requireEmployeeModuleBinding,
} from '../employees/employee-module-bindings.ts';
import {
  ReferenceRuntimeError,
  readReferenceSelection,
} from '../reference-runtime.ts';
import { workbenchOriginFileAccess } from '../workbench-file-access.ts';

type FileWalk = {
  tx: TransactionSql;
  checked: Map<string, boolean>;
  visiting: Set<string>;
};
const fileWalk = new AsyncLocalStorage<FileWalk>();

/** Derived drafts keep the authority of their fixed inputs on every file
 * surface, including downloads outside the BrandMedia panel. */
export function canReadBrandMediaDelivery(
  tx: TransactionSql,
  context: ContentIdentity,
  objectId: string,
  input: unknown,
  lock: boolean,
): Promise<boolean> {
  const key = String(lock) + ':' + objectId;
  async function check(walk: FileWalk) {
    const cached = walk.checked.get(key);
    if (cached !== undefined) return cached;
    if (walk.visiting.has(key)) return false;
    walk.visiting.add(key);
    try {
      const allowed = await authorize();
      walk.checked.set(key, allowed);
      return allowed;
    } finally {
      walk.visiting.delete(key);
    }
  }
  async function authorize() {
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
      for (const pin of ticket.sources.references) {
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
  if (active?.tx === tx) return check(active);
  const root = {
    tx,
    checked: new Map<string, boolean>(),
    visiting: new Set<string>(),
  };
  return fileWalk.run(root, () => check(root));
}
