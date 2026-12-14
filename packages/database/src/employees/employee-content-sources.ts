import type { bindCallerSourceQueries } from '../business-runtime/caller-transaction.ts';
import { personalMemoryIndexReadPredicate } from '../workspace/employee-memory-read.ts';
import {
  EmployeeContentTextSchema,
  KnowledgeDefinitionSchema,
  KnowledgeAclEntrySchema,
  type ContentOwnership,
  type ContentPrincipal,
  type ContentAccessDecision,
  type EmployeeRuntimeContent,
  type EmployeeContentReference,
  type EmployeeResolvedContent,
  type EmployeeContentIssue,
} from '@allrice/contracts';
import {
  getContentAccess,
  readContentOwnershipAccess,
  type ContentIdentity,
} from '../content-maintenance.ts';
import { runtimePolicyDigest } from '../runtime-policy.ts';
import { readEmployeeReferenceSelections } from '../reference-library.ts';
import type { OrganizationSharedReader } from '../organization-shared-reader.ts';
import {
  readReferenceSelection,
  ReferenceRuntimeError,
  ReferencePublicationRuntimeError,
  canReferencePublicationScope,
} from '../reference-runtime.ts';
import { resolveEffectiveKnowledgeAcl } from '../capabilities/capability-registry.ts';
import {
  canReferenceScope,
  type ContentScope,
  type ContentSql,
  type ContentTx,
} from './employee-content-model.ts';

export type ResolvedContentSource = {
  dto: EmployeeResolvedContent;
  dependency: unknown;
  issue?: EmployeeContentIssue;
  publish?: { contentId: string; revisionId: string };
  personalPackageBytes?: number;
};
function unavailable(
  ref: EmployeeContentReference,
  code: EmployeeContentIssue['code'] = 'source_unavailable',
): ResolvedContentSource {
  return {
    dto: {
      reference: ref,
      available: false,
      ownership: null,
      canMaintain: false,
    },
    dependency: { ref, unavailable: code },
    issue: {
      code,
      contentId: ref.contentId,
      message: '引用的资料不可用、已变化或超出当前范围。',
    },
  };
}
type ResolveInput = {
  context: ContentIdentity;
  employeeId: string;
  instanceId?: string;
  sceneId?: string | null;
  ownership: ContentScope;
  ref: EmployeeContentReference;
  sql: ContentSql;
  lock: boolean;
  allowDraft: boolean;
  snapshot?: DetailSourceSnapshot;
  frozenPublication?: boolean;
  sharedReader?: OrganizationSharedReader;
  /** Original caller-private source lifecycle; never read from a model input. */
  callerSources?: ReturnType<typeof bindCallerSourceQueries>;
};

type AssetRow = {
  kind: string;
  content_scope: ContentScope['scope'];
  organization_id: string;
  owner_id: string;
  department_id: string | null;
  content_workspace_id: string | null;
  revision: number;
  latest_revision_id: string;
  published_revision_id: string | null;
  state: string;
  digest: string;
  content: unknown;
  published: boolean;
} & { id: string; source_revision_id: string };

function assetOwnership(row: AssetRow): ContentScope {
  if (row.content_scope === 'personal')
    return {
      scope: 'personal',
      organizationId: row.organization_id,
      ownerId: row.owner_id,
    };
  if (row.content_scope === 'department')
    return {
      scope: 'department',
      organizationId: row.organization_id,
      departmentId: row.department_id!,
    };
  return { scope: 'company', organizationId: row.organization_id };
}

async function readAssetSources(
  sql: ContentSql,
  context: ContentIdentity,
  refs: readonly EmployeeContentReference[],
  lock: boolean,
) {
  if (!refs.length) return [];
  return sql<AssetRow[]>`
    select a.*,r.id source_revision_id,r.digest,r.content,
      exists(select 1 from allrice_company_asset_publications p where p.asset_id=a.id and p.revision_id=r.id) as published
    from unnest(${refs.map((r) => r.contentId)}::uuid[],${refs.map((r) => r.revisionId)}::uuid[]) p(asset_id,revision_id)
    join allrice_company_assets a on a.id=p.asset_id and a.organization_id=${context.organizationId}
      and (a.content_workspace_id is null or a.content_workspace_id=${context.workspaceId})
    join allrice_company_asset_revisions r on r.asset_id=a.id and r.id=p.revision_id
    order by a.id,r.id ${lock ? sql`for share of a,r` : sql``}`;
}

type ReferenceRequest = Pick<ResolveInput, 'ref' | 'ownership' | 'sceneId'>;

function registryRequest(request: ReferenceRequest, ordinal: number) {
  return {
    ordinal,
    content_id: request.ref.contentId,
    revision_id: request.ref.revisionId,
    personal: request.ownership.scope === 'personal',
    scene_id: request.sceneId ?? null,
  };
}
async function readRegistrySources(
  input: Pick<
    ResolveInput,
    'context' | 'sql' | 'employeeId' | 'instanceId' | 'frozenPublication'
  >,
  knowledge: boolean,
  requests: ReturnType<typeof registryRequest>[],
  lock: boolean,
) {
  if (!requests.length) return [];
  const { context, sql } = input;
  const sourceTable = knowledge
    ? 'allrice_knowledge_sources'
    : 'allrice_workflows';
  const revisionTable = knowledge
    ? 'allrice_knowledge_revisions'
    : 'allrice_workflow_revisions';
  const sourceColumn = knowledge ? 'knowledge_source_id' : 'workflow_id';
  const bindingTable = knowledge
    ? 'allrice_employee_knowledge_bindings'
    : 'allrice_employee_workflow_bindings';
  const bindingColumn = knowledge
    ? 'knowledge_revision_id'
    : 'workflow_revision_id';
  return sql<
    {
      ordinal: number;
      name: string;
      description: string;
      definition: unknown;
      checksum: string;
      binding_id: string;
      binding_instance_id: string | null;
      revision: number;
    }[]
  >`select p.ordinal,r.name,r.description,r.definition,r.checksum,r.revision,b.id as binding_id,
      ${knowledge ? sql`null::uuid` : sql`b.instance_id`} as binding_instance_id
      from jsonb_to_recordset(${sql.json(requests)}::jsonb)
        as p(ordinal integer, content_id uuid, revision_id uuid, personal boolean, scene_id uuid)
      join ${sql(sourceTable)} s on s.id=p.content_id join ${sql(revisionTable)} r on r.${sql(sourceColumn)}=s.id
      join ${sql(bindingTable)} b on b.employee_id=${input.employeeId} and (
        b.${sql(bindingColumn)}=r.id
        ${
          !knowledge && input.frozenPublication
            ? sql`or (b.instance_id=${input.instanceId ?? null}::uuid and b.workflow_id=r.workflow_id
          and exists(select 1 from allrice_workflow_packages frozen_package where frozen_package.workflow_revision_id=r.id
            and frozen_package.instance_id=b.instance_id and frozen_package.owner_id=${context.actor.id}
            and frozen_package.organization_id=${context.organizationId} and frozen_package.workspace_id=${context.workspaceId}))`
            : sql``
        }
      )
      where r.id=p.revision_id and s.organization_id=${context.organizationId}
        and s.workspace_id=${context.workspaceId} and s.status='active' and r.status='published' and b.enabled
        ${knowledge ? sql`and s.ownership is null` : sql``}
        ${
          knowledge
            ? sql``
            : sql`and (b.instance_id is null or (
          p.personal and b.instance_id=${input.instanceId ?? null}::uuid
          and b.owner_id=${context.actor.id}
          and (b.scene_id is null or b.scene_id=p.scene_id)
          and exists(select 1 from allrice_employee_instances i
            join allrice_employee_assignments a on a.id=i.assignment_id
            where i.id=b.instance_id and i.organization_id=b.organization_id and i.workspace_id=b.workspace_id
              and i.owner_id=b.owner_id and i.assignment_id=b.assignment_id and i.kind='custom'
              and i.archived_at is null and a.active and a.employee_id=b.employee_id
              and not exists(select 1 from allrice_platform_employee_tenant_assignments d
                where d.organization_id=a.organization_id and d.workspace_id=a.workspace_id
                  and d.tenant_employee_id=a.employee_id and not d.active))
        ))`
        }
      order by p.ordinal,b.id ${lock ? sql`for share of s,r,b` : sql``}`;
}

async function readMemorySources(
  input: Pick<ResolveInput, 'context' | 'employeeId' | 'sql'>,
  instanceId: string,
  workspaceId: string,
  refs: readonly EmployeeContentReference[],
  lock: boolean,
) {
  if (!refs.length) return [];
  const { sql, context } = input;
  return sql<
    {
      id: string;
      revision_id: string;
      owner_id: string;
      visibility: string;
      content: string;
      revision: number;
      trust_level: string;
      lifecycle_state: string;
      expires_at: Date | null;
    }[]
  >`select m.id,r.id revision_id,m.owner_id,m.visibility,r.content,r.revision,r.trust_level,r.lifecycle_state,m.expires_at
    from unnest(${refs.map((r) => r.contentId)}::uuid[],${refs.map((r) => r.revisionId)}::uuid[]) p(id,revision_id)
    join allrice_memories m on m.id=p.id join allrice_memory_revisions r on r.memory_id=m.id and r.revision=m.revision
    where r.id=p.revision_id and m.employee_id=${input.employeeId}
      and m.summary is not null and ${personalMemoryIndexReadPredicate(sql, {
        organizationId: context.organizationId,
        workspaceId,
        ownerId: context.actor.id,
        instanceId,
        employeeId: input.employeeId,
      })}
    ${lock ? sql`for share of m,r` : sql``}`;
}

function projectAssetSource(
  ref: EmployeeContentReference,
  ownership: ContentScope,
  row: AssetRow | undefined,
  access: ContentAccessDecision | undefined,
  allowDraft: boolean,
  frozenPublication?: boolean,
): ResolvedContentSource {
  const kind =
    ref.sourceKind === 'requirement'
      ? 'execution_requirement'
      : ref.sourceKind === 'company_rule'
        ? 'rule'
        : 'procedure';
  if (
    !row ||
    row.kind !== kind ||
    ['paused', 'withdrawn', 'archived'].includes(row.state)
  )
    return unavailable(ref);
  const sourceOwnership = assetOwnership(row);
  if (!access?.canRead) return unavailable(ref);
  if (!canReferenceScope(ownership, sourceOwnership))
    return unavailable(ref, 'source_scope_mismatch');
  if (row.digest !== ref.digest) return unavailable(ref, 'source_changed');
  if (
    ref.sourceKind === 'company_rule' &&
    !frozenPublication &&
    row.published_revision_id !== ref.revisionId
  )
    return unavailable(ref, 'source_changed');
  const draft =
    !row.published &&
    allowDraft &&
    ref.sourceKind !== 'company_rule' &&
    access.canMaintain &&
    row.latest_revision_id === ref.revisionId &&
    runtimePolicyDigest(sourceOwnership) === runtimePolicyDigest(ownership);
  if (!row.published && !draft) return unavailable(ref);
  if (row.published && row.state !== 'published') return unavailable(ref);
  const text = row.content as { title?: string; body?: string };
  if (typeof text.title !== 'string' || typeof text.body !== 'string')
    return unavailable(ref);
  const packaged =
    sourceOwnership.scope === 'personal' && ref.sourceKind === 'procedure'
      ? EmployeeContentTextSchema.safeParse(row.content)
      : null;
  return {
    ...(packaged?.success && 'skillPackage' in packaged.data
      ? { personalPackageBytes: Buffer.byteLength(packaged.data.body) }
      : {}),
    dto: {
      reference: ref,
      available: true,
      ownership: sourceOwnership,
      canMaintain: access.canMaintain,
      title: text.title,
      body: text.body,
    },
    dependency: {
      ref,
      state: row.state,
      revision: row.revision,
      latest: row.latest_revision_id,
      published: row.published_revision_id,
      sourceOwnership,
    },
    ...(draft
      ? { publish: { contentId: ref.contentId, revisionId: ref.revisionId } }
      : {}),
  };
}

const sourceRevisionKey = (
  ref: Pick<EmployeeContentReference, 'contentId' | 'revisionId'>,
) => ref.contentId + '/' + ref.revisionId;
const registryKey = ({ ref, ownership, sceneId }: ReferenceRequest) =>
  JSON.stringify([
    ref.sourceKind,
    ref.contentId,
    ref.revisionId,
    ownership.scope === 'personal',
    sceneId ?? null,
  ]);

type RegistryAclRow = {
  knowledge_revision_id: string;
  principal_type: string;
  principal_id: string;
  permission: string;
};
async function readRegistryAcl(
  sql: ContentSql,
  revisionIds: string[],
  lock: boolean,
): Promise<RegistryAclRow[]> {
  if (!revisionIds.length) return [];
  return sql<RegistryAclRow[]>`
    select knowledge_revision_id,principal_type,principal_id,permission from allrice_knowledge_acl_entries
    where knowledge_revision_id=any(${revisionIds}::uuid[]) order by id ${lock ? sql`for share` : sql``}`;
}

type SelectedReferenceWithValidity =
  Awaited<ReturnType<typeof readEmployeeReferenceSelections>> extends Map<
    string,
    infer T
  >
    ? T
    : never;
type SelectedReference = Pick<
  SelectedReferenceWithValidity,
  'selection' | 'publication' | 'canMaintain'
>;
function projectReferenceSource(
  ref: EmployeeContentReference,
  ownership: ContentScope,
  { selection, publication, canMaintain }: SelectedReference,
  frozenPublication?: boolean,
): ResolvedContentSource {
  if (selection.sourceId !== ref.contentId) return unavailable(ref);
  if (selection.digest !== ref.digest)
    return unavailable(ref, 'source_changed');
  if (
    !(publication
      ? canReferencePublicationScope(ownership, publication)
      : canReferenceScope(ownership, selection.ownership))
  ) {
    if (publication && frozenPublication)
      throw new ReferencePublicationRuntimeError();
    return unavailable(ref, 'source_scope_mismatch');
  }
  return {
    dto: {
      reference: ref,
      available: true,
      ownership: selection.ownership,
      canMaintain,
      title: selection.fileName,
      body: selection.purpose,
      referenceFile: selection,
    },
    dependency: { ref, selection },
  };
}

type DetailSourceSnapshot = Awaited<
  ReturnType<typeof readDetailSourceSnapshot>
>;
export async function readDetailSourceSnapshot(
  sql: ContentTx,
  context: ContentIdentity,
  principal: ContentPrincipal,
  target: {
    employeeId: string;
    instanceId: string;
    assignmentId: string;
    custom: boolean;
  },
  requests: readonly ReferenceRequest[],
  layers: Pick<EmployeeRuntimeContent, 'layers'>,
) {
  const unique = [
    ...new Map(
      requests.map((request) => [registryKey(request), request]),
    ).values(),
  ];
  const base = { context, sql, ...target };
  const knowledge = unique.filter(({ ref }) => ref.sourceKind === 'knowledge');
  const workflows = unique.filter(({ ref }) => ref.sourceKind === 'workflow');
  const [knowledgeRows, workflowRows, references, memoryRows] =
    await Promise.all([
      readRegistrySources(base, true, knowledge.map(registryRequest), false),
      readRegistrySources(base, false, workflows.map(registryRequest), false),
      readEmployeeReferenceSelections(sql, context, principal, [
        ...new Set(knowledge.map(({ ref }) => ref.revisionId)),
      ]),
      readMemorySources(
        base,
        target.instanceId,
        context.workspaceId!,
        unique.flatMap(({ ref, ownership }) =>
          ref.sourceKind === 'experience' && ownership.scope === 'personal'
            ? [ref]
            : [],
        ),
        false,
      ),
    ]);
  const registry = new Map<string, (typeof knowledgeRows)[number]>();
  for (const [rows, refs] of [
    [knowledgeRows, knowledge],
    [workflowRows, workflows],
  ] as const) {
    for (const row of rows) {
      const key = registryKey(refs[row.ordinal]!);
      if (!registry.has(key)) registry.set(key, row);
    }
  }
  const acl = new Map<string, Awaited<ReturnType<typeof readRegistryAcl>>>();
  for (const row of await readRegistryAcl(
    sql,
    [
      ...new Set(
        knowledgeRows.map(({ ordinal }) => knowledge[ordinal]!.ref.revisionId),
      ),
    ],
    false,
  )) {
    let entries = acl.get(row.knowledge_revision_id);
    if (!entries) acl.set(row.knowledge_revision_id, (entries = []));
    entries.push(row);
  }

  const workflowIds = [
    ...new Set(
      workflowRows.flatMap((row) =>
        row.binding_instance_id ? [workflows[row.ordinal]!.ref.revisionId] : [],
      ),
    ),
  ];
  const packages = workflowIds.length
    ? await (
        await import('../capabilities/workflow-packages.ts')
      ).readEmployeeDetailWorkflowPackages(
        sql,
        context,
        target,
        workflowIds,
        layers,
      )
    : undefined;
  const assetRows = await readAssetSources(
    sql,
    context,
    [
      ...unique.flatMap(({ ref }) =>
        ['requirement', 'procedure', 'company_rule'].includes(ref.sourceKind)
          ? [ref]
          : [],
      ),
      ...(packages?.methods ?? []),
    ],
    false,
  );
  const ownerships = assetRows.map(assetOwnership);
  const access = await readContentOwnershipAccess(sql, principal, ownerships);
  const assets = new Map<string, AssetRow>();
  const assetAccess = new Map<string, ContentAccessDecision>();
  for (const [index, row] of assetRows.entries()) {
    const key = sourceRevisionKey({
      contentId: row.id,
      revisionId: row.source_revision_id,
    });
    assets.set(key, row);
    assetAccess.set(key, access.get(ownerships[index]!)!);
  }
  const snapshot = {
    validBefore: Math.min(
      packages?.validBefore ?? Infinity,
      ...[...references.values()].map(({ validBefore }) => validBefore),
      ...memoryRows.map(({ expires_at }) => expires_at?.getTime() ?? Infinity),
    ),
    assets,
    assetAccess,
    references,
    registry,
    acl,
    memories: new Map(
      memoryRows.map((row) => [
        sourceRevisionKey({ contentId: row.id, revisionId: row.revision_id }),
        row,
      ]),
    ),
    workflow(sceneId: string | null, revisionId: string) {
      if (!packages) throw new Error('Employee detail package was not loaded');
      return packages.resolve(sceneId, revisionId, (method) => {
        const key = sourceRevisionKey(method);
        return projectAssetSource(
          method,
          {
            scope: 'personal',
            ownerId: principal.userId,
            organizationId: principal.organizationId,
          },
          assets.get(key),
          assetAccess.get(key),
          false,
          false,
        ).dto.available;
      });
    },
  };
  return snapshot;
}

/** Exact source revisions are reused; neither a scene nor a content set grants
 * tools, file access, capability bindings, or memory approval. */
export async function resolveEmployeeContentSource(
  input: ResolveInput,
): Promise<ResolvedContentSource> {
  const { context, ownership, ref, sql, lock, allowDraft } = input;
  if (
    input.sharedReader &&
    (lock || allowDraft || ownership.scope === 'personal')
  )
    return unavailable(ref);
  if (['requirement', 'procedure', 'company_rule'].includes(ref.sourceKind)) {
    const row = input.snapshot
      ? input.snapshot.assets.get(sourceRevisionKey(ref))
      : (await readAssetSources(sql, context, [ref], lock))[0];
    const sourceOwnership = row && assetOwnership(row);
    const access = !sourceOwnership
      ? undefined
      : input.snapshot
        ? input.snapshot.assetAccess.get(sourceRevisionKey(ref))
        : input.sharedReader
          ? input.sharedReader.access(sourceOwnership)
          : await getContentAccess(context, sourceOwnership, sql, lock);
    return projectAssetSource(
      ref,
      ownership,
      row,
      access,
      allowDraft,
      input.frozenPublication,
    );
  }
  if (ref.sourceKind === 'knowledge' && input.snapshot) {
    const selected = input.snapshot.references.get(ref.revisionId);
    if (selected) return projectReferenceSource(ref, ownership, selected);
  }
  if (ref.sourceKind === 'knowledge' && !input.snapshot) {
    const [managed] = await sql`select id from allrice_knowledge_sources
      where id=${ref.contentId} and ownership is not null`;
    if (managed) {
      try {
        const {
          selection,
          publication,
          access: referenceAccess,
        } = await readReferenceSelection(
          context,
          ref.revisionId,
          sql,
          lock,
          input.sharedReader,
        );
        const access = publication
          ? referenceAccess
          : input.sharedReader
            ? input.sharedReader.access(selection.ownership)
            : await getContentAccess(context, selection.ownership, sql, lock);
        return projectReferenceSource(
          ref,
          ownership,
          { selection, publication, canMaintain: access.canMaintain },
          input.frozenPublication,
        );
      } catch (error) {
        if (
          input.frozenPublication &&
          error instanceof ReferencePublicationRuntimeError
        )
          throw error;
        if (error instanceof ReferenceRuntimeError) return unavailable(ref);
        throw error;
      }
    }
  }
  if (ref.sourceKind === 'knowledge' || ref.sourceKind === 'workflow') {
    const knowledge = ref.sourceKind === 'knowledge';
    const row = input.snapshot
      ? input.snapshot.registry.get(registryKey(input))
      : (
          await readRegistrySources(
            input,
            knowledge,
            [registryRequest(input, 0)],
            input.lock,
          )
        )[0];
    if (!row) return unavailable(ref);
    if (row.checksum !== ref.digest) return unavailable(ref, 'source_changed');
    let aclDependency: unknown = null;
    let body = row.description;
    if (!knowledge && row.binding_instance_id && input.instanceId) {
      const state = input.snapshot
        ? input.snapshot.workflow(input.sceneId ?? null, ref.revisionId)
        : await (
            await import('../capabilities/workflow-packages.ts')
          ).resolveWorkflowPackageForInstance(
            context,
            {
              workspaceId: context.workspaceId!,
              instanceId: input.instanceId,
              sceneId: input.sceneId ?? null,
              workflowRevisionId: ref.revisionId,
            },
            sql,
            lock,
          );
      if (state.syncStatus === 'source_unavailable') return unavailable(ref);
      body = `${row.description}\n执行版本：v${row.revision}。${state.syncStatus === 'method_changed' ? '文字流程已更新，当前 Workflow 仍采用原方法，待同步。' : '与关联的文字流程版本一致。'}`;
      aclDependency = {
        packageChecksum: state.package.checksum,
        method: state.package.manifest.method,
      };
    }
    if (knowledge) {
      const entries = input.snapshot
        ? (input.snapshot.acl.get(ref.revisionId) ?? [])
        : await readRegistryAcl(sql, [ref.revisionId], lock);
      const effective = resolveEffectiveKnowledgeAcl(
        entries.map((a) =>
          KnowledgeAclEntrySchema.parse({
            principalType: a.principal_type,
            principalId: a.principal_id,
            permission: a.permission,
          }),
        ),
        {
          organizationId: context.organizationId,
          workspaceId: context.workspaceId!,
          employeeId: input.employeeId,
          actorId: context.actor.id,
        },
      );
      if (!effective.length) return unavailable(ref);
      if (
        ownership.scope !== 'personal' &&
        !effective.some(
          (a) =>
            a.principalType === 'organization' ||
            a.principalType === 'workspace',
        )
      )
        return unavailable(ref, 'source_scope_mismatch');
      const definition = KnowledgeDefinitionSchema.parse(row.definition);
      // Existing registry ACL applies to metadata. File/connector retrieval
      // must still pass its own reader; no original file bytes are exposed here.
      // User-bound sources cannot become shared by saving a reference.
      if (
        ownership.scope !== 'personal' &&
        (definition.connectorBindingId ||
          definition.resourceRef.startsWith('file:'))
      )
        return unavailable(ref, 'source_scope_mismatch');
      aclDependency = effective;
    }
    return {
      dto: {
        reference: ref,
        available: true,
        title: row.name,
        body,
        ownership: null,
        canMaintain: false,
      },
      dependency: { ref, binding: row.binding_id, acl: aclDependency },
    };
  }
  // A shared administration read never fetches personal memory, even if a
  // malformed shared manifest contains its reference.
  const instanceId = input.instanceId;
  const workspaceId = context.workspaceId;
  if (input.sharedReader || !instanceId || !workspaceId)
    return unavailable(ref, 'source_scope_mismatch');
  const readMemory = () =>
    readMemorySources(input, instanceId, workspaceId, [ref], input.lock);
  const memory = input.snapshot
    ? input.snapshot.memories.get(sourceRevisionKey(ref))
    : (input.callerSources
        ? await input.callerSources.personalMemorySource(readMemory)
        : await readMemory())[0];
  if (!memory) return unavailable(ref);
  // A confirmed personal memory is not a company/department publication.
  if (ownership.scope !== 'personal')
    return unavailable(ref, 'source_scope_mismatch');
  const digest = runtimePolicyDigest({
    memoryId: ref.contentId,
    revisionId: ref.revisionId,
    revision: memory.revision,
    content: memory.content,
  });
  if (digest !== ref.digest) return unavailable(ref, 'source_changed');
  const sourceOwnership: ContentOwnership | null =
    memory.visibility === 'private'
      ? {
          scope: 'personal',
          organizationId: context.organizationId,
          ownerId: memory.owner_id,
        }
      : null;
  return {
    dto: {
      reference: ref,
      available: true,
      title: '已确认经验',
      body: memory.content,
      ownership: sourceOwnership,
      canMaintain: false,
    },
    dependency: {
      ref,
      revision: memory.revision,
      visibility: memory.visibility,
      expiresAt: memory.expires_at?.toISOString() ?? null,
    },
  };
}

export function parseContentText(input: unknown) {
  return EmployeeContentTextSchema.parse(input);
}
