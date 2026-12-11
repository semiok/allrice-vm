import { isDeepStrictEqual } from 'node:util';
import {
  DEntryIdentitySchema,
  EmployeeSceneSkillPinSchema,
  ExecutionGenerationSchema,
  PersonalSceneActivationRequestSchema,
  PersonalSceneConfirmRequestSchema,
  PersonalScenePreviewRequestSchema,
  UuidSchema,
  sameDEntryIdentity,
  selectDEntryGeneration,
  skillSourceErrorHeader,
  type EmployeeContentReference,
  type EmployeePublishedSceneSkill,
  type PersonalSceneSkill,
  type RequestContext,
} from '@allrice/contracts';
import {
  DataAccessError,
  ReferenceLibraryError,
  ReferenceRuntimeError,
  authorizeSessionOwner,
  canUsePersonalEmployeeScenes,
  getDatabase,
  getEmployeeDetails,
  getEmployeeInstance,
  getEmployeeSceneSkill,
  getEffectiveEmployeeContent,
  getPersonalScenePanelDetail,
  listEmployeeSceneSkills,
  listPersonalSceneSkills,
  parseWorkflowSkillSections,
  readContentPrincipal,
  readDEntryReleasePolicy,
  readPersonalEmployeeSceneLayer,
  readPublishedEmployeeSceneLayers,
  requireEmployeePanelsAccess,
  setPersonalSceneActivation,
} from '@allrice/database';
import { apiProblem } from '../api-problem';
import {
  confirmPersonalSceneSource,
  previewPersonalSceneSource,
  UnsupportedNativeWorkflowResources,
} from '../skills/personal-scene-confirm';
import {
  readSkillConfirmationRequest,
  readSkillPreviewRequest,
} from '../skills/preview-request';
import {
  sceneSourceErrorResponse,
  sceneSourceHeaders,
} from '../skills/scene-source-response';
import {
  authenticateEmployeePanelRequest,
  EmployeePanelAccessLost,
  employeePanelsDependencies,
  qualifyEmployeePanel,
  requireEmployeePanelsContext,
  withEmployeePanelAccessLoss,
} from './employee-panels-context';
import type { PanelRoute } from './employee-panels-http';
import { projectSceneCatalog } from './employee-capability-reads';
import { brandMediaPortalDeadline } from './brand-media-portal';

function workflowError(error: unknown, operation: 'preview' | 'confirm') {
  if (
    error instanceof ReferenceLibraryError &&
    error.code === 'request_conflict'
  ) {
    const conflict = apiProblem({
      status: 409,
      code: 'CONFLICT',
      retryable: false,
      message: '当前登录身份已变化，请刷新后重试。',
    });
    for (const [name, value] of Object.entries(sceneSourceHeaders))
      conflict.headers.set(name, value);
    return conflict;
  }
  if (!(error instanceof UnsupportedNativeWorkflowResources))
    return sceneSourceErrorResponse(error, operation);
  const response = apiProblem({
    status: 422,
    code: 'VALIDATION_FAILED',
    retryable: false,
    message: error.message,
  });
  for (const [name, value] of Object.entries(sceneSourceHeaders))
    response.headers.set(name, value);
  response.headers.set(
    skillSourceErrorHeader,
    'workflow_resources_unsupported',
  );
  return response;
}

const authorizeActiveThread: typeof requireEmployeePanelsAccess = (
  context,
  input,
  tx,
) => requireEmployeePanelsAccess(context, input, tx, { activeThread: true });

async function workflowScope(request: Request, instanceId: string) {
  const scope = await requireEmployeePanelsContext(
    request,
    instanceId,
    true,
    { ...employeePanelsDependencies, authorize: authorizeActiveThread },
    { recheck: 'caller' },
  );
  if (
    !scope.selection.threadId ||
    !request.headers.has('x-allrice-expected-viewer-id')
  )
    throw new DataAccessError('authorization_denied');
  const { context, identity } = scope;
  const requireCurrent: NonNullable<
    Parameters<typeof setPersonalSceneActivation>[4]
  > = async (candidate, tx) => {
    scope.assertPortalCredential();
    if (
      candidate.sessionId !== context.sessionId ||
      !sameDEntryIdentity(
        identity,
        await authorizeActiveThread(candidate, scope.selection, tx),
      )
    )
      throw new DataAccessError('authorization_denied');
    scope.assertPortalCredential();
  };
  return {
    context,
    identity,
    requireCurrent,
    current: scope.current,
    assertWriteCurrent: scope.assertWriteCurrent,
  };
}

const result = (data: unknown) =>
  Response.json(data, { headers: sceneSourceHeaders });

type PanelRequest = Awaited<
  ReturnType<typeof authenticateEmployeePanelRequest>
>;
type Database = ReturnType<typeof getDatabase>;
type Transaction = Parameters<Parameters<Database['begin']>[1]>[0];

/** These domain readers normally open their own read-only transaction.
 * Reuse their public begin seam so they read from this exact snapshot. */
function workflowSnapshot(database: Database, tx: Transaction): Database {
  return new Proxy(database, {
    get(_database, property) {
      if (property === 'begin')
        return (_mode: string, read: (tx: Transaction) => Promise<unknown>) =>
          read(tx);
      return Reflect.get(tx, property);
    },
    apply(_database, _receiver, args) {
      return Reflect.apply(tx, tx, args);
    },
  });
}

type WorkflowRead = {
  data: unknown;
  references: readonly EmployeeContentReference[];
  nativeNames?: readonly string[];
  includesDraft?: true;
  sourceProof?: WorkflowSourceProof;
};

type PersonalCatalog = Awaited<ReturnType<typeof listPersonalSceneSkills>>;
type PublishedCatalog = Awaited<ReturnType<typeof listEmployeeSceneSkills>>;
type WorkflowSourceProof =
  | { kind: 'personal-list'; catalog: PersonalCatalog }
  | { kind: 'published-list'; catalog: PublishedCatalog }
  | { kind: 'personal-detail'; workflow: PersonalSceneSkill }
  | { kind: 'published-detail'; workflow: EmployeePublishedSceneSkill }
  | {
      kind: 'directory';
      catalog: PersonalCatalog | PublishedCatalog;
      content: Awaited<ReturnType<typeof getEmployeeDetails>>['content'];
    };

function requireSameWorkflowEvidence(before: unknown, current: unknown) {
  if (!isDeepStrictEqual(before, current))
    throw new DataAccessError('authorization_denied');
}

async function requireCurrentWorkflowSources(
  proof: WorkflowSourceProof,
  fresh: RequestContext,
  instanceId: string,
  snapshot: Database,
) {
  switch (proof.kind) {
    case 'personal-list':
      requireSameWorkflowEvidence(
        proof.catalog,
        await listPersonalSceneSkills(fresh, instanceId, snapshot),
      );
      return;
    case 'published-list':
      requireSameWorkflowEvidence(
        proof.catalog,
        await listEmployeeSceneSkills(fresh, instanceId, snapshot),
      );
      return;
    case 'personal-detail':
      requireSameWorkflowEvidence(
        proof.workflow,
        await getPersonalScenePanelDetail(
          fresh,
          instanceId,
          proof.workflow.sceneId,
          snapshot,
        ),
      );
      return;
    case 'published-detail':
      requireSameWorkflowEvidence(
        proof.workflow,
        await getEmployeeSceneSkill(
          fresh,
          instanceId,
          proof.workflow.pin,
          snapshot,
        ),
      );
      return;
    case 'directory': {
      const [content, catalog] = await Promise.all([
        getEffectiveEmployeeContent(fresh, instanceId, snapshot),
        'employeeId' in proof.catalog
          ? listEmployeeSceneSkills(fresh, instanceId, snapshot)
          : listPersonalSceneSkills(fresh, instanceId, snapshot),
      ]);
      requireSameWorkflowEvidence(proof.content, content);
      requireSameWorkflowEvidence(proof.catalog, catalog);
    }
  }
}

function moreThanAssetMetadata(reference: EmployeeContentReference) {
  return ['knowledge', 'workflow', 'experience'].includes(reference.sourceKind);
}

/** Compare only mutable authority and version rows for ordinary workflows.
 * Their immutable body, manifest and package are parsed by the domain reader
 * once. Compound legacy sources still use their existing ACL readers because
 * their permissions can depend on file grants, bindings or expiring memory. */
async function workflowReadEvidence(
  context: RequestContext,
  instance: Awaited<ReturnType<typeof getEmployeeInstance>>,
  view: WorkflowRead,
  tx: Transaction,
) {
  const principal = await readContentPrincipal(context, tx);
  if (!principal) throw new DataAccessError('authorization_denied');
  const assets = view.references.filter((ref) => !moreThanAssetMetadata(ref));
  const contentIds = [...new Set(assets.map(({ contentId }) => contentId))];
  const revisionIds = [...new Set(assets.map(({ revisionId }) => revisionId))];
  const nativeNames = [...new Set(view.nativeNames ?? [])];
  const [current] = await tx<{ proof: unknown }[]>`
    with layers as (
      select s.id, s.active_revision_id, s.scope, s.department_id,
        case when ${Boolean(view.includesDraft)} then s.candidate_revision_id end as candidate_revision_id
      from allrice_employee_content_sets s
      join allrice_employee_assignments a on a.employee_id=s.employee_id
        and a.organization_id=s.organization_id and a.workspace_id=s.workspace_id
      where a.id=${instance.assignmentId} and a.user_id=${context.actor.id}
        and s.organization_id=${context.organizationId} and s.workspace_id=${instance.workspaceId}
        and (s.active_revision_id is not null or ${Boolean(view.includesDraft)})
        and (s.scope='company'
          or (s.scope='department' and s.department_id=${principal.departmentId})
          or (s.scope='personal' and s.instance_id=${instance.id} and s.owner_id=${context.actor.id}))
    ), assets as (
      select id, department_id, xmin::text as version from allrice_company_assets
      where organization_id=${context.organizationId} and id=any(${contentIds}::uuid[])
    ), layer_revisions as (
      select active_revision_id as id from layers
      union select candidate_revision_id from layers
    ), versions as (
      select v.id, v.employee_id, v.xmin::text as version from allrice_employee_versions v
      where v.id=${instance.source.employeeVersionId} and v.organization_id=${context.organizationId}
    ), platform as (
      select s.platform_revision_id, s.xmin::text as version from allrice_employee_version_sources s
      join versions v on v.id=s.employee_version_id
    ), catalog_names as (
      select entry
      from allrice_runtime_metadata m
      cross join lateral jsonb_array_elements(case when jsonb_typeof(m.value->'skills')='array'
        then m.value->'skills' else '[]'::jsonb end) entry
      where m.key='platform-content-catalog' and entry->>'name'=any(${nativeNames}::text[])
    )
    select coalesce(jsonb_agg(facts.value order by facts.value::text), '[]'::jsonb) as proof
    from (
      select jsonb_build_array('layer', id, scope, department_id, active_revision_id, candidate_revision_id) as value from layers
      union all select jsonb_build_array('revision', r.id, r.xmin::text)
        from allrice_employee_content_revisions r join layer_revisions l on r.id=l.id
      union all select jsonb_build_array('publication', p.set_id, p.revision_id, p.xmin::text)
        from allrice_employee_content_publications p
        join layers l on l.id=p.set_id and p.revision_id=l.active_revision_id
      union all select jsonb_build_array('asset', id, version) from assets
      union all select jsonb_build_array('asset-revision', r.id, r.xmin::text)
        from allrice_company_asset_revisions r join assets a on a.id=r.asset_id
        where r.id=any(${revisionIds}::uuid[])
      union all select jsonb_build_array('asset-publication', p.asset_id, p.revision_id, p.xmin::text)
        from allrice_company_asset_publications p join assets a on a.id=p.asset_id
        where p.revision_id=any(${revisionIds}::uuid[])
      union all select jsonb_build_array('department', d.id, d.xmin::text)
        from allrice_departments d where d.organization_id=${context.organizationId}
        and d.id in (select department_id from layers union select department_id from assets)
      union all select jsonb_build_array('employee-version', id, version) from versions
      union all select jsonb_build_array('platform-source', platform_revision_id, version) from platform
      union all select jsonb_build_array('platform-revision', r.id, r.xmin::text)
        from allrice_platform_employee_revisions r join platform p on p.platform_revision_id=r.id
      union all select jsonb_build_array('platform-skill', n.entry, s.xmin::text)
        from catalog_names n left join allrice_platform_dsh_skills s on s.name=n.entry->>'name'
      union all select jsonb_build_array('employee-skill', s.id, s.xmin::text, b.xmin::text)
        from allrice_employee_dsh_skill_bindings b join versions v on b.employee_id=v.employee_id
        join allrice_dsh_skills s on s.id=b.skill_id and s.organization_id=b.organization_id and s.workspace_id=b.workspace_id
        where b.organization_id=${context.organizationId} and b.workspace_id=${instance.workspaceId}
          and s.name=any(${nativeNames}::text[]) and b.enabled and s.enabled
      union all select jsonb_build_array('personal-skill-name', i.name)
        from allrice_personal_skill_bindings b join allrice_personal_skill_installations i
          on i.id=b.installation_id and i.organization_id=b.organization_id and i.owner_id=b.owner_id
        join allrice_personal_skill_versions v on v.id=i.current_version_id and v.installation_id=i.id
          and v.organization_id=i.organization_id and v.owner_id=i.owner_id
        where b.organization_id=${context.organizationId} and b.workspace_id=${instance.workspaceId}
          and b.owner_id=${context.actor.id} and b.instance_id=${instance.id}
          and b.enabled and i.state='installed' and i.name=any(${nativeNames}::text[])
    ) facts`;
  return { principal, proof: current!.proof };
}

function sceneReferences(
  catalog: Awaited<ReturnType<typeof listEmployeeSceneSkills>>,
) {
  return catalog.skills.flatMap(({ common, scene }) => [
    ...common,
    ...scene.references,
  ]);
}

async function readWorkflow(
  { context, selection }: PanelRequest,
  instance: Awaited<ReturnType<typeof getEmployeeInstance>>,
  query: URLSearchParams,
  tx: Transaction,
  snapshot: Database,
  summary: boolean,
): Promise<WorkflowRead> {
  const instanceId = selection.employeeInstanceId;
  const personal = await canUsePersonalEmployeeScenes(instance, tx);
  if (summary) {
    const picked = personal
      ? {
          source: 'personal' as const,
          catalog: await listPersonalSceneSkills(context, instanceId, snapshot),
        }
      : {
          source: 'published' as const,
          catalog: await listEmployeeSceneSkills(context, instanceId, snapshot),
        };
    const data = projectSceneCatalog(picked);
    const references =
      picked.source === 'published'
        ? sceneReferences(picked.catalog)
        : ((
            await readPersonalEmployeeSceneLayer(context, instanceId, tx)
          ).layer?.revision.manifest.scenes.flatMap(
            ({ references }) => references,
          ) ?? []);
    return {
      data,
      references,
      ...(picked.source === 'personal' && {
        nativeNames: picked.catalog.skills.map(({ nativeName }) => nativeName),
      }),
      ...(references.some(moreThanAssetMetadata) && {
        sourceProof:
          picked.source === 'personal'
            ? { kind: 'personal-list', catalog: picked.catalog }
            : { kind: 'published-list', catalog: picked.catalog },
      }),
    };
  }
  const scene = query.get('sceneId');
  if (scene) {
    if (personal) {
      const workflow = await getPersonalScenePanelDetail(
        context,
        instanceId,
        UuidSchema.parse(scene),
        snapshot,
      );
      const references = workflow.sources.map(({ reference }) => reference);
      return {
        data: workflow,
        references,
        nativeNames: workflow.nativeName ? [workflow.nativeName] : [],
        ...(references.some(moreThanAssetMetadata) && {
          sourceProof: { kind: 'personal-detail', workflow },
        }),
      };
    }
    const pin = EmployeeSceneSkillPinSchema.parse({
      setId: query.get('setId'),
      revisionId: query.get('revisionId'),
      sceneId: scene,
      sourceRevisionId: query.get('sourceRevisionId'),
    });
    // Historical pins are valid storage addresses. The panel admits only the
    // active layer, then lets the exact reader authorize and verify its package.
    const current = await readPublishedEmployeeSceneLayers(
      context,
      instanceId,
      tx,
    );
    if (
      !current.layers.some(
        (layer) =>
          layer.setId === pin.setId && layer.revision.id === pin.revisionId,
      )
    )
      throw new DataAccessError('not_found');
    const published = await getEmployeeSceneSkill(
      context,
      instanceId,
      pin,
      snapshot,
    );
    const references = [...published.common, ...published.scene.references];
    return {
      data: published.skillPackage.frontmatter
        ? { ...published, ...parseWorkflowSkillSections(published.content) }
        : published,
      references,
      ...(references.some(moreThanAssetMetadata) && {
        sourceProof: { kind: 'published-detail', workflow: published },
      }),
    };
  }
  const readCatalog = personal
    ? listPersonalSceneSkills
    : listEmployeeSceneSkills;
  const [details, catalog] = await Promise.all([
    getEmployeeDetails(context, instanceId, snapshot),
    readCatalog(context, instanceId, snapshot),
  ]);
  if (details.profile.revision !== instance.revision)
    throw new DataAccessError('authorization_denied');
  const references = [
    ...details.content.sources.map(({ reference }) => reference),
    ...('employeeId' in catalog ? sceneReferences(catalog) : []),
  ];
  return {
    data: { instance, details, catalog },
    references,
    includesDraft: true,
    ...(!('employeeId' in catalog) && {
      nativeNames: catalog.skills.map(({ nativeName }) => nativeName),
    }),
    ...(references.some(moreThanAssetMetadata) && {
      sourceProof: { kind: 'directory', catalog, content: details.content },
    }),
  };
}

async function readWorkflowAddress(
  { context, selection }: PanelRequest,
  threadId: string,
  tx: Transaction,
  deferDenialAudit: (record: () => Promise<void>) => void,
) {
  const proof = { tx, deferDenialAudit };
  const instance = await getEmployeeInstance(
    context,
    selection.employeeInstanceId,
    tx,
  );
  const thread = await authorizeSessionOwner(
    context,
    selection.workspaceId,
    threadId,
    proof,
  );
  // Check the active pin again when earlier address reads use READ COMMITTED.
  const [pin] = await tx<{ execution_generation: unknown }[]>`
    select execution_generation from allrice_chat_sessions s
    join allrice_organizations o
      on o.id=s.organization_id and o.archived_at is null and o.slug<>'allrice-platform'
    where s.id=${thread.id} and s.owner_id=${context.actor.id}
      and s.workspace_id=${selection.workspaceId} and s.organization_id=${context.organizationId}
      and coalesce(s.employee_instance_id,s.employee_assignment_id)=${instance.id}
      and s.archived_at is null`;
  if (!pin) throw new DataAccessError('not_found');
  const identity = DEntryIdentitySchema.parse({
    organizationId: context.organizationId,
    workspaceId: selection.workspaceId,
    personId: context.actor.id,
    employeeInstanceId: instance.id,
    employeeRevision: instance.revision,
    employeeVersionId: instance.source.employeeVersionId,
    threadId,
  });
  if (
    instance.ownerId !== context.actor.id ||
    instance.organizationId !== context.organizationId ||
    instance.workspaceId !== selection.workspaceId ||
    (thread.employeeInstanceId ?? thread.employeeAssignmentId) !==
      instance.id ||
    selectDEntryGeneration(await readDEntryReleasePolicy(tx), identity) !==
      '4.0' ||
    ExecutionGenerationSchema.parse(pin.execution_generation) !== '4.0'
  )
    throw new DataAccessError('authorization_denied');
  return { identity, instance };
}

function requireSamePanelLogin(
  before: RequestContext,
  current: RequestContext,
) {
  if (
    current.sessionId !== before.sessionId ||
    current.actor.id !== before.actor.id
  )
    throw new EmployeePanelAccessLost('login');
  if (
    current.workspaceId !== before.workspaceId ||
    current.organizationId !== before.organizationId
  )
    throw new EmployeePanelAccessLost('workspace');
}

export async function readEmployeePanelWorkflows(
  request: Request,
  { params }: PanelRoute,
  summary = false,
) {
  try {
    const { panelEmployeeInstanceId } = await params;
    const scope = await authenticateEmployeePanelRequest(
      request,
      panelEmployeeInstanceId,
    );
    const { context, selection } = scope;
    const expectedViewer = request.headers.get('x-allrice-expected-viewer-id');
    const threadId = selection.threadId;
    if (
      !threadId ||
      !expectedViewer ||
      context.actor.type !== 'user' ||
      context.workspaceId !== selection.workspaceId
    )
      throw new DataAccessError('authorization_denied');
    if (expectedViewer !== context.actor.id)
      throw new ReferenceLibraryError('request_conflict');
    const query = new URL(request.url).searchParams;
    const db = getDatabase();
    const audits: (() => Promise<void>)[] = [];
    const deferDenialAudit = (record: () => Promise<void>) =>
      void audits.push(record);
    const read = <T>(
      run: (tx: Transaction) => Promise<T>,
      isolation: 'repeatable read' | 'read committed' = 'repeatable read',
    ) =>
      db
        .begin(`isolation level ${isolation} read only`, async (tx) => {
          request.signal.throwIfAborted();
          return run(tx);
        })
        .finally(async () => {
          for (const record of audits.splice(0)) await record();
        });
    const { identity, instance, view, evidence } = await read(async (tx) => {
      const { identity, instance } = await qualifyEmployeePanel(
        () => readWorkflowAddress(scope, threadId, tx, deferDenialAudit),
        context,
        tx,
      );
      const view = await readWorkflow(
        scope,
        instance,
        query,
        tx,
        workflowSnapshot(db, tx),
        summary,
      );
      const evidence = await workflowReadEvidence(context, instance, view, tx);
      return { identity, instance, view, evidence };
    });
    request.signal.throwIfAborted();
    const { context: fresh } = await authenticateEmployeePanelRequest(
      request,
      panelEmployeeInstanceId,
    );
    requireSamePanelLogin(context, fresh);
    async function qualifyFailedProof() {
      request.signal.throwIfAborted();
      const { context: finalLogin } = await authenticateEmployeePanelRequest(
        request,
        panelEmployeeInstanceId,
      );
      requireSamePanelLogin(context, finalLogin);
      const current = await qualifyEmployeePanel(
        () => authorizeActiveThread(finalLogin, selection),
        finalLogin,
      );
      if (!sameDEntryIdentity(identity, current))
        throw new EmployeePanelAccessLost('employee');
      const finalPrincipal = await readContentPrincipal(finalLogin);
      if (!finalPrincipal) throw new EmployeePanelAccessLost('workspace');
      if (!isDeepStrictEqual(evidence.principal, finalPrincipal))
        throw new EmployeePanelAccessLost('employee');
      brandMediaPortalDeadline(request, finalLogin, selection.workspaceId);
    }
    // Use current authority for publication. A repeatable-read verifier
    // would miss revocations committed between the verification statements.
    try {
      await read(async (tx) => {
        if (view.sourceProof)
          await requireCurrentWorkflowSources(
            view.sourceProof,
            fresh,
            instance.id,
            workflowSnapshot(db, tx),
          );
        requireSameWorkflowEvidence(
          evidence,
          await workflowReadEvidence(fresh, instance, view, tx),
        );
        const current = await qualifyEmployeePanel(
          () =>
            readWorkflowAddress(
              { context: fresh, selection },
              threadId,
              tx,
              deferDenialAudit,
            ),
          fresh,
          tx,
        );
        if (!sameDEntryIdentity(identity, current.identity))
          throw new EmployeePanelAccessLost('employee');
        const livePrincipal = await readContentPrincipal(fresh, tx);
        if (!livePrincipal)
          throw new DataAccessError('authentication_required');
        requireSameWorkflowEvidence(evidence.principal, livePrincipal);
      }, 'read committed');
    } catch (error) {
      // Surface a current scope loss even when the source proof denied first.
      await qualifyFailedProof();
      throw error;
    }
    // The final database proof follows the Cookie lookup. Check the signed
    // portal deadline immediately before handing out the qualified snapshot.
    brandMediaPortalDeadline(request, fresh, selection.workspaceId);
    request.signal.throwIfAborted();
    return result(view.data);
  } catch (error) {
    return withEmployeePanelAccessLoss(
      workflowError(
        error instanceof ReferenceRuntimeError
          ? new DataAccessError('authorization_denied')
          : error,
        'confirm',
      ),
      error,
    );
  }
}

export async function previewEmployeePanelWorkflow(
  request: Request,
  { params }: PanelRoute,
) {
  try {
    const { panelEmployeeInstanceId } = await params;
    const scope = await workflowScope(request, panelEmployeeInstanceId);
    const { input, archive } = await readSkillPreviewRequest(request);
    const parsed = PersonalScenePreviewRequestSchema.parse(input);
    if (parsed.workspaceId !== scope.context.workspaceId)
      throw new DataAccessError('authorization_denied');
    const preview = await previewPersonalSceneSource(
      scope.context,
      panelEmployeeInstanceId,
      parsed,
      archive,
      request.signal,
      true,
    );
    await scope.current();
    return result(preview);
  } catch (error) {
    return withEmployeePanelAccessLoss(workflowError(error, 'preview'), error);
  }
}

export async function confirmEmployeePanelWorkflow(
  request: Request,
  { params }: PanelRoute,
) {
  try {
    const { panelEmployeeInstanceId } = await params;
    const scope = await workflowScope(request, panelEmployeeInstanceId);
    const input = PersonalSceneConfirmRequestSchema.parse(
      await readSkillConfirmationRequest(request),
    );
    if (input.workspaceId !== scope.context.workspaceId)
      throw new DataAccessError('authorization_denied');
    return result(
      await confirmPersonalSceneSource(
        scope.context,
        panelEmployeeInstanceId,
        input,
        request.signal,
        scope.requireCurrent,
        true,
        scope.assertWriteCurrent,
      ),
    );
  } catch (error) {
    return withEmployeePanelAccessLoss(workflowError(error, 'confirm'), error);
  }
}

export async function setEmployeePanelWorkflowActivation(
  request: Request,
  {
    params,
  }: { params: Promise<{ panelEmployeeInstanceId: string; sceneId: string }> },
) {
  try {
    const { panelEmployeeInstanceId, sceneId } = await params;
    const scope = await workflowScope(request, panelEmployeeInstanceId);
    const input = PersonalSceneActivationRequestSchema.parse(
      await readSkillConfirmationRequest(request),
    );
    return result(
      await setPersonalSceneActivation(
        scope.context,
        panelEmployeeInstanceId,
        UuidSchema.parse(sceneId),
        input,
        scope.requireCurrent,
        undefined,
        scope.assertWriteCurrent,
      ),
    );
  } catch (error) {
    return withEmployeePanelAccessLoss(workflowError(error, 'confirm'), error);
  }
}
