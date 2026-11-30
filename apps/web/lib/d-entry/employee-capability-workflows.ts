import { isDeepStrictEqual } from 'node:util';
import {
  EmployeeSceneSkillPinSchema,
  PersonalSceneActivationRequestSchema,
  PersonalSceneConfirmRequestSchema,
  PersonalScenePreviewRequestSchema,
  PersonalSceneRemoveRequestSchema,
  UuidSchema,
  sameDEntryIdentity,
  skillSourceErrorHeader,
} from '@allrice/contracts';
import {
  DataAccessError,
  canUsePersonalEmployeeScenes,
  getEmployeeDetails,
  getEmployeeInstance,
  getEmployeeSceneSkill,
  getPersonalSceneSkill,
  listEmployeeSceneSkills,
  listPersonalSceneSkills,
  parseWorkflowSkillSections,
  removePersonalSceneSkill,
  requireEmployeePanelsAccess,
  setPersonalSceneActivation,
} from '@allrice/database';
import { apiProblem } from '../api-problem';
import { employeeHubErrorResponse } from '../employeehub/responses';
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

async function workflowScope(
  request: Request,
  instanceId: string,
  write: boolean,
) {
  const authorizeActiveThread: typeof requireEmployeePanelsAccess = (
    context,
    input,
    tx,
  ) => requireEmployeePanelsAccess(context, input, tx, { activeThread: true });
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
    Parameters<typeof removePersonalSceneSkill>[5]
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

type WorkflowScope = Awaited<ReturnType<typeof workflowScope>>;
const result = (data: unknown) =>
  Response.json(data, { headers: sceneSourceHeaders });

async function readWorkflow(scope: WorkflowScope, query: URLSearchParams) {
  const { context, identity } = scope;
  const instanceId = identity.employeeInstanceId;
  const instance = await getEmployeeInstance(context, instanceId);
  const personal = await canUsePersonalEmployeeScenes(instance);
  const scene = query.get('sceneId');
  if (scene) {
    if (personal)
      return getPersonalSceneSkill(
        context,
        instanceId,
        UuidSchema.parse(scene),
      );
    const pin = EmployeeSceneSkillPinSchema.parse({
      setId: query.get('setId'),
      revisionId: query.get('revisionId'),
      sceneId: scene,
      sourceRevisionId: query.get('sourceRevisionId'),
    });
    const directory = await listEmployeeSceneSkills(context, instanceId);
    if (!directory.skills.some((entry) => isDeepStrictEqual(entry.pin, pin)))
      throw new DataAccessError('not_found');
    const published = await getEmployeeSceneSkill(context, instanceId, pin);
    return published.skillPackage.frontmatter
      ? { ...published, ...parseWorkflowSkillSections(published.content) }
      : published;
  }
  const [details, catalog] = await Promise.all([
    getEmployeeDetails(context, instanceId),
    personal
      ? listPersonalSceneSkills(context, instanceId)
      : listEmployeeSceneSkills(context, instanceId),
  ]);
  if (
    details.profile.revision !== instance.revision ||
    instance.revision !== identity.employeeRevision
  )
    throw new DataAccessError('authorization_denied');
  return { instance, details, catalog };
}

export async function readEmployeePanelWorkflows(
  request: Request,
  { params }: PanelRoute,
) {
  try {
    const { panelEmployeeInstanceId } = await params;
    const scope = await workflowScope(request, panelEmployeeInstanceId, false);
    const query = new URL(request.url).searchParams;
    const read = await readWorkflow(scope, query);
    await scope.current();
    if (!isDeepStrictEqual(read, await readWorkflow(scope, query)))
      throw new DataAccessError('authorization_denied');
    await scope.current();
    return result(read);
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

export async function removeEmployeePanelWorkflow(
  request: Request,
  {
    params,
  }: {
    params: Promise<{ panelEmployeeInstanceId: string; sceneId: string }>;
  },
) {
  try {
    const { panelEmployeeInstanceId, sceneId } = await params;
    const scope = await workflowScope(request, panelEmployeeInstanceId, true);
    const input = PersonalSceneRemoveRequestSchema.parse(
      await readSkillConfirmationRequest(request),
    );
    if (input.workspaceId !== scope.context.workspaceId)
      throw new DataAccessError('authorization_denied');
    const receipt = await removePersonalSceneSkill(
      scope.context,
      panelEmployeeInstanceId,
      sceneId,
      input,
      undefined,
      scope.requireCurrent,
    );
    return result({ receipt });
  } catch (error) {
    const response = employeeHubErrorResponse(error);
    for (const [name, value] of Object.entries(sceneSourceHeaders))
      response.headers.set(name, value);
    return response;
  }
}
