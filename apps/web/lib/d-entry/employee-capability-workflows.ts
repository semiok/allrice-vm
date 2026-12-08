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

function workflowError(error: unknown, operation: 'preview' | 'confirm') {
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
    request.signal.throwIfAborted();
    if (
      candidate.sessionId !== context.sessionId ||
      !sameDEntryIdentity(
        identity,
        await authorizeActiveThread(candidate, scope.selection, tx),
      )
    )
      throw new DataAccessError('authorization_denied');
    request.signal.throwIfAborted();
  };
  return { context, identity, requireCurrent, current: scope.current };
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
  requireCurrentSources?(
    context: RequestContext,
    snapshot: Database,
  ): Promise<void>;
};

function requireSameWorkflowEvidence(before: unknown, current: unknown) {
  if (!isDeepStrictEqual(before, current))
    throw new DataAccessError('authorization_denied');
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
  references: readonly EmployeeContentReference[],
  tx: Transaction,
) {
  const principal = await readContentPrincipal(context, tx);
  if (!principal) throw new DataAccessError('authorization_denied');
  const assets = references.filter((ref) => !moreThanAssetMetadata(ref));
  const contentIds = [...new Set(assets.map(({ contentId }) => contentId))];
  const revisionIds = [...new Set(assets.map(({ revisionId }) => revisionId))];
  const [current] = await tx<{ proof: unknown }[]>`
    with layers as (
      select s.id, s.active_revision_id, s.candidate_revision_id,
        s.department_id, s.xmin::text as version
      from allrice_employee_content_sets s
      join allrice_employee_assignments a on a.employee_id=s.employee_id
        and a.organization_id=s.organization_id and a.workspace_id=s.workspace_id
      where a.id=${instance.assignmentId} and a.user_id=${context.actor.id}
        and s.organization_id=${context.organizationId} and s.workspace_id=${instance.workspaceId}
        and (s.instance_id is null or (s.instance_id=${instance.id} and s.owner_id=${context.actor.id}))
    ), assets as (
      select id, department_id, xmin::text as version from allrice_company_assets
      where organization_id=${context.organizationId} and id=any(${contentIds}::uuid[])
    ), layer_revisions as (
      select active_revision_id as id from layers
      union select candidate_revision_id from layers
    ), versions as (
      select v.id, v.xmin::text as version from allrice_employee_versions v
      where v.id=${instance.source.employeeVersionId} and v.organization_id=${context.organizationId}
    ), platform as (
      select s.platform_revision_id, s.xmin::text as version from allrice_employee_version_sources s
      join versions v on v.id=s.employee_version_id
    )
    select coalesce(jsonb_agg(facts.value order by facts.value::text), '[]'::jsonb) as proof
    from (
      select jsonb_build_array('layer', id, version) as value from layers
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
      ...(references.some(moreThanAssetMetadata) && {
        async requireCurrentSources(fresh: RequestContext, proof: Database) {
          const next =
            picked.source === 'personal'
              ? await listPersonalSceneSkills(fresh, instanceId, proof)
              : await listEmployeeSceneSkills(fresh, instanceId, proof);
          requireSameWorkflowEvidence(picked.catalog, next);
        },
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
        ...(references.some(moreThanAssetMetadata) && {
          async requireCurrentSources(fresh, proof) {
            requireSameWorkflowEvidence(
              workflow,
              await getPersonalScenePanelDetail(
                fresh,
                instanceId,
                workflow.sceneId,
                proof,
              ),
            );
          },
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
        async requireCurrentSources(fresh, proof) {
          requireSameWorkflowEvidence(
            published,
            await getEmployeeSceneSkill(fresh, instanceId, pin, proof),
          );
        },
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
    ...(references.some(moreThanAssetMetadata) && {
      async requireCurrentSources(fresh, proof) {
        const [content, currentCatalog] = await Promise.all([
          getEffectiveEmployeeContent(fresh, instanceId, proof),
          readCatalog(fresh, instanceId, proof),
        ]);
        requireSameWorkflowEvidence(details.content, content);
        requireSameWorkflowEvidence(catalog, currentCatalog);
      },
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
  // The owner and archive checks above already admitted this row in this
  // snapshot. Only the immutable generation pin remains to be read.
  const [pin] = await tx<{ execution_generation: unknown }[]>`
    select execution_generation from allrice_chat_sessions
    where id=${thread.id} and owner_id=${context.actor.id}
      and workspace_id=${selection.workspaceId} and organization_id=${context.organizationId}`;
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
    const read = <T>(run: (tx: Transaction) => Promise<T>) =>
      db
        .begin('isolation level repeatable read read only', async (tx) => {
          request.signal.throwIfAborted();
          return run(tx);
        })
        .finally(async () => {
          for (const record of audits.splice(0)) await record();
        });
    const { identity, view, evidence } = await read(async (tx) => {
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
      const evidence = await workflowReadEvidence(
        context,
        instance,
        view.references,
        tx,
      );
      return { identity, view, evidence };
    });
    request.signal.throwIfAborted();
    const { context: fresh } = await authenticateEmployeePanelRequest(
      request,
      panelEmployeeInstanceId,
    );
    requireSamePanelLogin(context, fresh);
    // A current membership alone cannot publish bytes captured before a
    // procedure, layer, or delegated content grant was withdrawn.
    let sourceProofPassed = false;
    try {
      await read(async (tx) => {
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
        requireSameWorkflowEvidence(
          evidence,
          await workflowReadEvidence(
            fresh,
            current.instance,
            view.references,
            tx,
          ),
        );
        await view.requireCurrentSources?.(fresh, workflowSnapshot(db, tx));
      });
      sourceProofPassed = true;
    } finally {
      if (view.requireCurrentSources || !sourceProofPassed) {
        request.signal.throwIfAborted();
        // Complex source reads can be slow. On a denied proof also surface any
        // login or workspace revocation that would invalidate other panels.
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
      }
    }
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
      ),
    );
  } catch (error) {
    return withEmployeePanelAccessLoss(workflowError(error, 'confirm'), error);
  }
}
