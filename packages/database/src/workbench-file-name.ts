import { DeliverableVersionSchema } from '@allrice/contracts';
import {
  personalWorkbenchOrigins,
  type PersonalFileDatabase,
} from './workbench-file-personal.ts';

/** Exact names within the UTF-16 contract, without splitting a code point. */
export function availableWorkbenchFileName(
  requested: string,
  occupied: ReadonlySet<string>,
) {
  DeliverableVersionSchema.shape.fileName.parse(requested);
  if (!occupied.has(requested)) return requested;
  const dot = requested.lastIndexOf('.');
  const extension = dot > 0 ? requested.slice(dot) : '';
  const stem = dot > 0 ? requested.slice(0, dot) : requested;
  for (let number = 2; ; number++) {
    const suffix = `（${number}）`;
    // A legal original may devote almost all 255 units to the dot tail.
    // Only when that tail cannot fit, suffix the whole name instead.
    const tail = extension.length + suffix.length <= 255 ? extension : '';
    const budget = 255 - tail.length - suffix.length;
    let prefix = '';
    for (const point of tail ? stem : requested) {
      if (prefix.length + point.length > budget) break;
      prefix += point;
    }
    const candidate = prefix + suffix + tail;
    DeliverableVersionSchema.shape.fileName.parse(candidate);
    if (!occupied.has(candidate)) return candidate;
  }
}

type WorkbenchNameRequest = { objectId: string; requested: string };

/** The suffix is bounded by the number of rows a single workspace can hold.
 * Only names in a requested collision family are returned to the caller. */
function nameFamily(requested: string) {
  const dot = requested.lastIndexOf('.');
  const extension = dot > 0 ? requested.slice(dot) : '';
  const stem = dot > 0 ? requested.slice(0, dot) : requested;
  const prefixBudget = Math.min(16, 255 - extension.length - 18);
  let prefix = '';
  for (const point of stem) {
    if (prefix.length + point.length > prefixBudget) break;
    prefix += point;
  }
  if (prefix) return { prefix, tail: null };
  return { prefix: Array.from(stem)[0]!, tail: extension };
}

/** Caller holds the existing workspace storage-quota mutex. Read the
 * relevant name families once and allocate the batch in request order. */
export async function allocateWorkbenchFileNames(
  sql: PersonalFileDatabase,
  scope: { organizationId: string; workspaceId: string; ownerId: string },
  requests: readonly WorkbenchNameRequest[],
  reserved: readonly string[] = [],
) {
  const assigned = new Map<string, string>();
  if (!requests.length) return assigned;
  const families = requests.map(({ requested }) => nameFamily(requested));
  const rows = await sql<{ id: string; file_name: string }[]>`
    with ${personalWorkbenchOrigins(sql, scope)}, candidates as (
      select id, file_name from origins
      union all
      select p.object_id, p.file_name from allrice_workbench_file_policies p
      join allrice_storage_objects o on o.id=p.object_id
        and o.organization_id=p.organization_id and o.workspace_id=p.workspace_id and o.owner_id=p.owner_id
      where p.organization_id=${scope.organizationId} and p.workspace_id=${scope.workspaceId} and p.owner_id=${scope.ownerId}
        and p.upload_request_id is not null and p.upload_digest is not null
        and o.category='uploads' and o.state='pending' and o.deleted_at is null
        and (o.retention_until is null or o.retention_until>clock_timestamp())
    )
    select c.id,c.file_name from candidates c
    where exists (
      select 1 from jsonb_to_recordset(${sql.json(families)}::jsonb) as f(prefix text, tail text)
      where starts_with(c.file_name, f.prefix)
        or (f.tail is not null and starts_with(c.file_name, '（')
          and right(c.file_name, char_length(f.tail)) = f.tail)
    )`;
  for (const { objectId, requested } of requests) {
    const occupied = new Set(
      rows.filter((row) => row.id !== objectId).map((row) => row.file_name),
    );
    for (const name of reserved) occupied.add(name);
    for (const name of assigned.values()) occupied.add(name);
    assigned.set(objectId, availableWorkbenchFileName(requested, occupied));
  }
  return assigned;
}

export async function allocateWorkbenchFileName(
  sql: PersonalFileDatabase,
  scope: { organizationId: string; workspaceId: string; ownerId: string },
  objectId: string,
  requested: string,
) {
  return (
    await allocateWorkbenchFileNames(sql, scope, [{ objectId, requested }])
  ).get(objectId)!;
}
