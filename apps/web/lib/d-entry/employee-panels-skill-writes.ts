import {
  PersonalSkillConfirmRequestSchema,
  PersonalSkillRemoveRequestSchema,
  PersonalSkillRemoveResponseSchema,
  UuidSchema,
  OfficialSkillWriteSchema,
  sameDEntryIdentity,
  vocationalManagedTools,
} from '@allrice/contracts';
import {
  DataAccessError,
  PersonalSkillError,
  ReferenceLibraryError,
  getEmployeeSkillCatalog,
  getOfficialVocationalSkills,
  manageOfficialVocationalSkill,
  listPersonalSkills,
  managePersonalSkill,
  manageVocationalSkill,
  requireEmployeePanelsAccess,
} from '@allrice/database';
import { FileArchiveError } from '@allrice/file-archives';
import { SkillPreviewError } from '@allrice/skill-import';
import { apiProblem } from '../api-problem';
import { employeeHubErrorResponse } from '../employeehub/responses';
import { confirmPersonalSkillSource } from '../skills/personal-skill-confirm';
import { previewPersonalSkillSource } from '../skills/personal-skill-preview';
import {
  readSkillConfirmationRequest,
  readSkillPreviewRequest,
} from '../skills/preview-request';
import { addSkillSourceErrorReason } from '../skills/source-error-reason';
import { workbenchFileHeaders } from '../workbench-files';
import {
  employeePanelsDependencies,
  requireEmployeePanelsContext,
} from './employee-panels-context';
import type { PanelRoute } from './employee-panels-http';

const authorizeVocationalSkillPanel: typeof requireEmployeePanelsAccess = (
  context,
  selection,
  tx,
) =>
  requireEmployeePanelsAccess(context, selection, tx, { activeThread: true });

const vocationalSkillDependencies = {
  ...employeePanelsDependencies,
  authorize: authorizeVocationalSkillPanel,
};

async function requireSkillWrite(
  request: Request,
  instanceId: string,
  { vocational = false } = {},
) {
  const dependencies = vocational
    ? vocationalSkillDependencies
    : employeePanelsDependencies;
  const scope = await requireEmployeePanelsContext(
    request,
    instanceId,
    true,
    dependencies,
  );
  if (
    !scope.selection.threadId ||
    !request.headers.get('x-allrice-expected-viewer-id')
  )
    throw new DataAccessError('authorization_denied');
  const { context, identity } = await scope.current();
  if (!context.sessionId) throw new DataAccessError('authentication_required');
  const requireCurrentAccess: NonNullable<
    Parameters<typeof managePersonalSkill>[2]
  > = async (candidate, target, tx) => {
    request.signal.throwIfAborted();
    if (
      target !== identity.employeeInstanceId ||
      candidate.sessionId !== context.sessionId
    )
      throw new DataAccessError('authorization_denied');
    const authorize = vocational
      ? authorizeVocationalSkillPanel
      : requireEmployeePanelsAccess;
    const current = await authorize(candidate, scope.selection, tx);
    if (!sameDEntryIdentity(current, identity))
      throw new DataAccessError('authorization_denied');
    request.signal.throwIfAborted();
  };
  return { context, requireCurrentAccess };
}

function skillWriteError(
  error: unknown,
  operation: 'confirm' | 'disable' | 'preview' | 'manage' | 'read',
) {
  let response: Response;
  if (error instanceof SkillPreviewError || error instanceof FileArchiveError)
    response = apiProblem({
      status: 422,
      code: 'VALIDATION_FAILED',
      retryable: false,
      message: '技能预览已失效或内容不完整，请重新读取后确认。',
    });
  else if (error instanceof PersonalSkillError) {
    const unavailable = error.code === 'unavailable';
    response = apiProblem({
      status: unavailable ? 404 : 409,
      code: unavailable ? 'RESOURCE_NOT_FOUND' : 'VERSION_CONFLICT',
      retryable: false,
      message:
        error.code === 'name_conflict'
          ? '技能 name 已存在或与原技能不同，请检查后重新读取。'
          : error.code === 'limit'
            ? '技能数量或版本已达到上限，请先检查当前安装。'
            : '技能状态或权限已变化，请刷新后重试。',
    });
  } else if (
    error instanceof ReferenceLibraryError &&
    error.code === 'request_conflict'
  ) {
    response = apiProblem({
      status: 409,
      code: 'CONFLICT',
      message: '当前登录身份已变化，请刷新后重试。',
      retryable: false,
    });
  } else response = employeeHubErrorResponse(error);
  for (const [header, value] of Object.entries(workbenchFileHeaders))
    response.headers.set(header, value);
  return operation === 'confirm' || operation === 'preview'
    ? addSkillSourceErrorReason(response, error, operation)
    : response;
}

export async function readVocationalSkills(
  request: Request,
  { params }: PanelRoute,
) {
  try {
    const { panelEmployeeInstanceId } = await params;
    const scope = await requireEmployeePanelsContext(
      request,
      panelEmployeeInstanceId,
      false,
      vocationalSkillDependencies,
    );
    if (!request.headers.get('x-allrice-expected-viewer-id'))
      throw new DataAccessError('authorization_denied');
    const [employee, library, official] = await Promise.all([
      getEmployeeSkillCatalog(
        scope.context,
        scope.selection.employeeInstanceId,
      ),
      listPersonalSkills(scope.context),
      getOfficialVocationalSkills(scope.context, vocationalManagedTools),
    ]);
    await scope.current();
    return Response.json(
      { employee, library, official },
      { headers: workbenchFileHeaders },
    );
  } catch (error) {
    return skillWriteError(error, 'read');
  }
}

export async function manageVocationalSkills(
  request: Request,
  { params }: PanelRoute,
) {
  try {
    const { panelEmployeeInstanceId } = await params;
    const scope = await requireSkillWrite(request, panelEmployeeInstanceId, {
      vocational: true,
    });
    const input: unknown = await request.json();
    const verify: Parameters<typeof manageVocationalSkill>[2] = (
      candidate,
      tx,
    ) => scope.requireCurrentAccess(candidate, panelEmployeeInstanceId, tx);
    const official = OfficialSkillWriteSchema.safeParse(input);
    if (official.success) {
      const skill = await manageOfficialVocationalSkill(
        scope.context,
        official.data,
        verify,
        vocationalManagedTools,
      );
      return Response.json(
        { official: skill },
        { headers: workbenchFileHeaders },
      );
    }
    const skill = await manageVocationalSkill(scope.context, input, verify);
    return Response.json({ skill }, { headers: workbenchFileHeaders });
  } catch (error) {
    return skillWriteError(error, 'manage');
  }
}

export async function previewEmployeePanelSkill(
  request: Request,
  { params }: PanelRoute,
) {
  try {
    const { panelEmployeeInstanceId } = await params;
    const scope = await requireEmployeePanelsContext(
      request,
      panelEmployeeInstanceId,
      true,
      vocationalSkillDependencies,
    );
    if (
      !scope.selection.threadId ||
      !request.headers.get('x-allrice-expected-viewer-id')
    )
      throw new DataAccessError('authorization_denied');
    const { input, archive } = await readSkillPreviewRequest(request);
    if (input.workspaceId !== scope.selection.workspaceId)
      throw new DataAccessError('authorization_denied');
    const { context } = await scope.current();
    const preview = await previewPersonalSkillSource(
      context,
      panelEmployeeInstanceId,
      input,
      archive,
      request.signal,
    );
    if (preview.files.length > 1) throw new SkillPreviewError('source_invalid');
    await scope.current();
    return Response.json(preview, { headers: workbenchFileHeaders });
  } catch (error) {
    return skillWriteError(error, 'preview');
  }
}

export async function confirmEmployeePanelSkill(
  request: Request,
  { params }: PanelRoute,
) {
  try {
    const { panelEmployeeInstanceId } = await params;
    const vocational = new URL(request.url).searchParams.has('vocational');
    const scope = await requireSkillWrite(request, panelEmployeeInstanceId, {
      vocational,
    });
    const input = PersonalSkillConfirmRequestSchema.parse(
      await readSkillConfirmationRequest(request),
    );
    if (input.workspaceId !== scope.context.workspaceId)
      throw new DataAccessError('authorization_denied');
    const result = await confirmPersonalSkillSource(
      scope.context,
      panelEmployeeInstanceId,
      input,
      request.signal,
      scope.requireCurrentAccess,
      { vocational },
    );
    return Response.json(result, { headers: workbenchFileHeaders });
  } catch (error) {
    return skillWriteError(error, 'confirm');
  }
}

export async function disableEmployeePanelSkill(
  request: Request,
  {
    params,
  }: {
    params: Promise<{
      panelEmployeeInstanceId: string;
      installationId: string;
    }>;
  },
) {
  try {
    const target = await params;
    const instanceId = target.panelEmployeeInstanceId;
    const scope = await requireSkillWrite(request, instanceId);
    const installationId = UuidSchema.parse(target.installationId);
    const input = PersonalSkillRemoveRequestSchema.parse(await request.json());
    if (input.workspaceId !== scope.context.workspaceId)
      throw new DataAccessError('authorization_denied');
    const skill = await managePersonalSkill(
      scope.context,
      { ...input, instanceId, installationId, operation: 'disable' },
      scope.requireCurrentAccess,
    );
    const binding = skill.bindings.find(
      (item) => item.instanceId === instanceId,
    );
    if (!binding || binding.enabled) throw new PersonalSkillError('conflict');
    return Response.json(
      PersonalSkillRemoveResponseSchema.parse({
        receipt: {
          operation: 'disable',
          scope: 'instance',
          requestId: input.requestId,
          workspaceId: input.workspaceId,
          instanceId,
          installationId,
          revision: skill.revision,
          versionId: skill.versionId,
          binding,
        },
      }),
      { headers: workbenchFileHeaders },
    );
  } catch (error) {
    return skillWriteError(error, 'disable');
  }
}
