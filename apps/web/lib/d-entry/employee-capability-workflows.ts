import {
  DEntryIdentitySchema,
  EmployeeSceneSkillPinSchema,
  PersonalSceneActivationRequestSchema,
  PersonalSceneConfirmRequestSchema,
  PersonalScenePreviewRequestSchema,
  UuidSchema,
  sameDEntryIdentity,
  selectDEntryGeneration,
  skillSourceErrorHeader,
} from '@allrice/contracts';
import {
  DataAccessError,
  ReferenceLibraryError,
  authorizeSessionOwner,
  canUsePersonalEmployeeScenes,
  getDatabase,
  getEmployeeDetails,
  getEmployeeInstance,
  getEmployeeSceneSkill,
  getPersonalSceneSkill,
  getSessionExecutionGeneration,
  listEmployeeSceneSkills,
  listPersonalSceneSkills,
  parseWorkflowSkillSections,
  readDEntryReleasePolicy,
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
  employeePanelsDependencies,
  requireEmployeePanelsContext,
} from './employee-panels-context';
import type { PanelRoute } from './employee-panels-http';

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

async function workflowScope(
  request: Request,
  instanceId: string,
  write: boolean,
) {
  const scope = await requireEmployeePanelsContext(request, instanceId, write, {
    ...employeePanelsDependencies,
    authorize: authorizeActiveThread,
  });
  if (
    !scope.selection.threadId ||
    !request.headers.has('x-allrice-expected-viewer-id')
  )
    throw new DataAccessError('authorization_denied');
  const { context, identity } = await scope.current();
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

async function readWorkflow(
  { context, selection }: PanelRequest,
  instance: Awaited<ReturnType<typeof getEmployeeInstance>>,
  query: URLSearchParams,
  tx: Transaction,
  snapshot: Database,
) {
  const instanceId = selection.employeeInstanceId;
  const personal = await canUsePersonalEmployeeScenes(instance, tx);
  const scene = query.get('sceneId');
  if (scene) {
    if (personal)
      return getPersonalSceneSkill(
        context,
        instanceId,
        UuidSchema.parse(scene),
        snapshot,
      );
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
    return published.skillPackage.frontmatter
      ? { ...published, ...parseWorkflowSkillSections(published.content) }
      : published;
  }
  const [details, catalog] = await Promise.all([
    getEmployeeDetails(context, instanceId, snapshot),
    personal
      ? listPersonalSceneSkills(context, instanceId, snapshot)
      : listEmployeeSceneSkills(context, instanceId, snapshot),
  ]);
  if (details.profile.revision !== instance.revision)
    throw new DataAccessError('authorization_denied');
  return { instance, details, catalog };
}

export async function readEmployeePanelWorkflows(
  request: Request,
  { params }: PanelRoute,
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
    const { identity, data } = await db
      .begin('isolation level repeatable read read only', async (tx) => {
        request.signal.throwIfAborted();
        const proof = {
          tx,
          deferDenialAudit: (record: () => Promise<void>) =>
            void audits.push(record),
        };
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
          selectDEntryGeneration(
            await readDEntryReleasePolicy(tx),
            identity,
          ) !== '4.0' ||
          (await getSessionExecutionGeneration(
            context,
            selection.workspaceId,
            threadId,
            proof,
          )) !== '4.0'
        )
          throw new DataAccessError('authorization_denied');
        const data = await readWorkflow(
          scope,
          instance,
          query,
          tx,
          workflowSnapshot(db, tx),
        );
        return { identity, data };
      })
      .finally(async () => {
        for (const record of audits) await record();
      });
    request.signal.throwIfAborted();
    // The snapshot qualifies all content and exact sources. Before forming
    // the response recheck the original login, employee and thread authority.
    if (
      !sameDEntryIdentity(
        identity,
        await authorizeActiveThread(context, selection),
      )
    )
      throw new DataAccessError('authorization_denied');
    request.signal.throwIfAborted();
    return result(data);
  } catch (error) {
    return workflowError(error, 'confirm');
  }
}

export async function previewEmployeePanelWorkflow(
  request: Request,
  { params }: PanelRoute,
) {
  try {
    const { panelEmployeeInstanceId } = await params;
    const scope = await workflowScope(request, panelEmployeeInstanceId, true);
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
    return workflowError(error, 'preview');
  }
}

export async function confirmEmployeePanelWorkflow(
  request: Request,
  { params }: PanelRoute,
) {
  try {
    const { panelEmployeeInstanceId } = await params;
    const scope = await workflowScope(request, panelEmployeeInstanceId, true);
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
    return workflowError(error, 'confirm');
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
    const scope = await workflowScope(request, panelEmployeeInstanceId, true);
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
    return workflowError(error, 'confirm');
  }
}
