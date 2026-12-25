import { randomUUID } from 'node:crypto';
import {
  EmployeeAuthoredSkillConfirmSchema,
  EmployeeAuthoredSkillConfirmResultSchema,
  PersonalSkillConfirmRequestSchema,
  PersonalSkillRemoveRequestSchema,
  PersonalSkillRemoveResponseSchema,
  UuidSchema,
  OfficialSkillWriteSchema,
  sameDEntryIdentity,
  vocationalManagedTools,
  localFileMediaType,
  personalSkillLimits,
  type PersonalSkillItem,
} from '@allrice/contracts';
import {
  DataAccessError,
  assertEmployeeAuthoredSkillReceiptCurrent,
  EmployeeSkillDraftError,
  PersonalSkillError,
  ReferenceLibraryError,
  getVocationalSkillPanelCatalog,
  getDraftInvocableSkillCatalog,
  manageOfficialVocationalSkill,
  managePersonalSkill,
  manageVocationalSkill,
  readContentPrincipal,
  requireEmployeePanelsAccess,
  readEmployeeAuthoredSkillDraft,
  replayEmployeeAuthoredSkillConfirmation,
  runtimePolicyDigest,
  skillBytesChecksum,
} from '@allrice/database';
import { FileArchiveError, readFileArchive } from '@allrice/file-archives';
import {
  inspectPersonalSkillPackage,
  SkillPreviewError,
} from '@allrice/skill-import';
import { apiProblem } from '../api-problem';
import { employeeHubErrorResponse } from '../employeehub/responses';
import {
  confirmPersonalSkillSource,
  publishPersonalSkillArchive,
} from '../skills/personal-skill-confirm';
import { previewPersonalSkillSource } from '../skills/personal-skill-preview';
import {
  readSkillConfirmationRequest,
  readSkillPreviewRequest,
} from '../skills/preview-request';
import { addSkillSourceErrorReason } from '../skills/source-error-reason';
import { workbenchFileHeaders } from '../workbench-files';
import { bindRequestContext } from '../identity/session';
import {
  employeePanelsDependencies,
  requireEmployeePanelsContext,
  withEmployeePanelAccessLoss,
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
  { vocational = false, write = true, originalCookie = false } = {},
) {
  const dependencies = vocational
    ? vocationalSkillDependencies
    : employeePanelsDependencies;
  const authenticate = originalCookie
    ? bindRequestContext(request, true)
    : null;
  const scope = await requireEmployeePanelsContext(
    request,
    instanceId,
    write,
    authenticate
      ? { ...dependencies, context: () => authenticate() }
      : dependencies,
    { recheck: 'caller' },
  );
  if (
    !scope.selection.threadId ||
    !request.headers.get('x-allrice-expected-viewer-id')
  )
    throw new DataAccessError('authorization_denied');
  const { context, identity } = scope;
  if (!context.sessionId) throw new DataAccessError('authentication_required');
  const requireCurrentAccess: NonNullable<
    Parameters<typeof managePersonalSkill>[2]
  > = async (candidate, target, tx) => {
    scope.assertPortalCredential();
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
    scope.assertPortalCredential();
  };
  return {
    context,
    identity,
    threadId: scope.selection.threadId,
    assertCurrent: scope.current,
    assertWriteCurrent: scope.assertWriteCurrent,
    assertPortalCredential: scope.assertPortalCredential,
    requireCurrentAccess,
  };
}

function skillWriteError(
  error: unknown,
  operation: 'confirm' | 'disable' | 'preview' | 'manage' | 'read',
) {
  let response: Response;
  if (error instanceof EmployeeSkillDraftError && error.code === 'expired')
    response = apiProblem({
      status: 410,
      code: 'VALIDATION_FAILED',
      retryable: false,
      message: '技能预览已过期，请让员工重新提交。',
    });
  else if (
    error instanceof SkillPreviewError ||
    error instanceof FileArchiveError
  )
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
  response = withEmployeePanelAccessLoss(response, error);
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
      { recheck: 'caller' },
    );
    if (!request.headers.get('x-allrice-expected-viewer-id'))
      throw new DataAccessError('authorization_denied');
    if (request.method === 'HEAD') {
      if (!request.headers.get('x-allrice-expected-session-id'))
        throw new DataAccessError('authentication_required');
      const principal = await readContentPrincipal(scope.context);
      if (!principal) throw new DataAccessError('authorization_denied');
      scope.assertPortalCredential();
      return new Response(null, {
        status: 204,
        headers: {
          ...workbenchFileHeaders,
          ...(!principal.writable && { 'x-allrice-panel-read-only': '1' }),
        },
      });
    }
    if (new URL(request.url).searchParams.get('projection') === 'invocable') {
      const candidates = await getDraftInvocableSkillCatalog(
        scope.context,
        scope.selection.employeeInstanceId,
        request.signal,
      );
      await scope.current();
      return Response.json(candidates, { headers: workbenchFileHeaders });
    }
    const data = await getVocationalSkillPanelCatalog(
      scope.context,
      scope.selection.employeeInstanceId,
      vocationalManagedTools,
      request.signal,
    );
    const { context: current } = await scope.current();
    // Reuse membership from the delivery-time Cookie read. A role downgrade
    // cannot carry the earlier snapshot's writable projection into the UI.
    const writable = current.memberships.some(
      (membership) =>
        membership.active &&
        membership.userId === current.actor.id &&
        membership.organizationId === current.organizationId &&
        (membership.workspaceId === null ||
          membership.workspaceId === current.workspaceId) &&
        (membership.role === 'admin' || membership.role === 'member'),
    );
    if (!writable && data.employee.canInstall) {
      data.employee.canInstall = false;
      for (const skill of data.employee.personalSkills)
        skill.canUninstall = false;
    }
    return Response.json(data, { headers: workbenchFileHeaders });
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
        scope.assertWriteCurrent,
      );
      return Response.json(
        { official: skill },
        { headers: workbenchFileHeaders },
      );
    }
    const skill = await manageVocationalSkill(
      scope.context,
      input,
      verify,
      scope.assertWriteCurrent,
    );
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
      { recheck: 'caller' },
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
      scope.assertWriteCurrent,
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
    const scope = await requireSkillWrite(request, instanceId, {
      vocational: true,
    });
    const installationId = UuidSchema.parse(target.installationId);
    const input = PersonalSkillRemoveRequestSchema.parse(await request.json());
    if (input.workspaceId !== scope.context.workspaceId)
      throw new DataAccessError('authorization_denied');
    const skill = await managePersonalSkill(
      scope.context,
      { ...input, instanceId, installationId, operation: 'disable' },
      scope.requireCurrentAccess,
      scope.assertWriteCurrent,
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

type DraftRoute = {
  params: Promise<{ panelEmployeeInstanceId: string; draftId: string }>;
};

async function authoredSkillScope(request: Request, { params }: DraftRoute) {
  const { panelEmployeeInstanceId, draftId } = await params;
  const scope = await requireSkillWrite(request, panelEmployeeInstanceId, {
    vocational: true,
    write: request.method === 'POST',
    originalCookie: true,
  });
  return {
    ...scope,
    draftId,
    draftScope: {
      instanceId: scope.identity.employeeInstanceId,
      employeeVersionId: scope.identity.employeeVersionId,
      employeeRevision: scope.identity.employeeRevision,
      threadId: scope.threadId,
    },
  };
}

export async function readEmployeePanelAuthoredSkill(
  request: Request,
  route: DraftRoute,
) {
  try {
    const {
      context,
      draftScope,
      draftId,
      assertCurrent,
      assertPortalCredential,
    } = await authoredSkillScope(request, route);
    const { view, recheckImpact } = await readEmployeeAuthoredSkillDraft(
      context,
      draftScope,
      draftId,
    );
    await assertCurrent();
    if (recheckImpact) await recheckImpact();
    assertPortalCredential();
    request.signal.throwIfAborted();
    return Response.json(view, { headers: workbenchFileHeaders });
  } catch (error) {
    return skillWriteError(error, 'read');
  }
}

export async function confirmEmployeePanelAuthoredSkill(
  request: Request,
  route: DraftRoute,
) {
  try {
    const {
      context,
      draftScope,
      draftId,
      assertCurrent,
      assertPortalCredential,
      assertWriteCurrent,
      requireCurrentAccess,
    } = await authoredSkillScope(request, route);
    const input = EmployeeAuthoredSkillConfirmSchema.parse(
      await readSkillConfirmationRequest(request, 16_384),
    );
    const enabledEmployeeIds = input.enabledEmployeeIds.sort();
    const draft = await readEmployeeAuthoredSkillDraft(
      context,
      draftScope,
      draftId,
      { archive: true },
    );
    const status =
      draft.target.operation === 'install' ? 'installed' : 'upgraded';
    async function deliver(skill: PersonalSkillItem) {
      await assertCurrent();
      await assertEmployeeAuthoredSkillReceiptCurrent(
        context,
        draftScope,
        draftId,
        skill,
      );
      assertPortalCredential();
      request.signal.throwIfAborted();
      return Response.json(
        EmployeeAuthoredSkillConfirmResultSchema.parse({ status, skill }),
        { headers: workbenchFileHeaders },
      );
    }
    if (draft.receipt) {
      const skill = await replayEmployeeAuthoredSkillConfirmation(
        context,
        {
          instanceId: draftScope.instanceId,
          threadId: draftScope.threadId,
          requestId: draftId,
          enabledEmployeeIds,
        },
        requireCurrentAccess,
        assertWriteCurrent,
      );
      return await deliver(skill);
    }
    if (draft.view.status === 'expired')
      throw new EmployeeSkillDraftError('expired');
    if (
      !draft.bytes ||
      draft.view.status !== 'pending' ||
      skillBytesChecksum(draft.bytes) !== draft.digest
    )
      throw new SkillPreviewError('preview_expired');
    const signal = AbortSignal.any([
      request.signal,
      AbortSignal.timeout(15_000),
    ]);
    const [candidate] = await inspectPersonalSkillPackage(
      await readFileArchive(draft.bytes, {
        signal,
        maximumFiles: personalSkillLimits.packageResources + 1,
      }),
      signal,
      ['SKILL.md'],
      true,
    );
    if (!candidate?.parsed || candidate.issues.length)
      throw new SkillPreviewError('source_invalid');
    const definition = {
      ...candidate.parsed.definition,
      card: draft.view.card,
    };
    if (runtimePolicyDigest(definition) !== draft.definitionDigest)
      throw new SkillPreviewError('preview_invalid');
    const objectId = randomUUID();
    const manifest = {
      schemaVersion: 1 as const,
      archiveObjectId: objectId,
      sourcePath: 'SKILL.md',
      resources: candidate.resources.map(({ path, byteLength, checksum }) => ({
        path,
        byteLength,
        checksum,
        mediaType: localFileMediaType(path),
      })),
    };
    const result = await publishPersonalSkillArchive(
      context,
      {
        instanceId: draftScope.instanceId,
        requestId: draftId,
        attestationDigest: draft.digest,
        target: draft.target,
        source: {
          kind: 'employee_authored',
          draftId,
          objectId,
          fileName: 'SKILL.md',
          employeeInstanceId: draftScope.instanceId,
          employeeName: draft.view.employeeName,
          originalChecksum: draft.digest,
          byteLength: draft.bytes.byteLength,
        },
        originalText: candidate.parsed.originalText,
        resourceManifest: {
          ...manifest,
          checksum: runtimePolicyDigest(manifest),
        },
        definition,
        authored: { threadId: draftScope.threadId, enabledEmployeeIds },
      },
      draft.bytes,
      signal,
      requireCurrentAccess,
      assertWriteCurrent,
    );
    return await deliver(result.skill);
  } catch (error) {
    return skillWriteError(error, 'confirm');
  }
}
