import { randomUUID } from 'node:crypto';
import {
  PersonalScenePreviewRequestSchema,
  PersonalScenePreviewResponseSchema,
  PersonalSceneConfirmRequestSchema,
  PersonalSceneConfirmResponseSchema,
  UuidSchema,
  personalSkillLimits,
  isNativeWorkflowMetadataSupported,
  type RequestContext,
} from '@allrice/contracts';
import {
  getEmployeeInstance,
  canUsePersonalEmployeeScenes,
  DataAccessError,
  previewPersonalSceneFile,
  savePersonalSceneSkill,
  EmployeeContentError,
  skillBytesChecksum,
} from '@allrice/database';
import { readFileArchive } from '@allrice/file-archives';
import {
  inspectWorkflowSkillPackage,
  ScenePreviewTokens,
  SkillPreviewError,
} from '@allrice/skill-import';
import {
  skillPreviewLifetimeSeconds,
  skillPreviewSigningSecret,
} from './personal-skill-preview';
import { readSkillPreviewSource } from './preview-source';
import { SceneNameMismatchError } from './scene-name-mismatch';

async function authorize(context: RequestContext, instanceId: string) {
  if (!context.sessionId || context.actor.type !== 'user')
    throw new DataAccessError('authorization_denied');
  const instance = await getEmployeeInstance(context, instanceId);
  if (!(await canUsePersonalEmployeeScenes(instance)))
    throw new DataAccessError('not_found');
}

export async function previewPersonalSceneSource(
  contextInput: RequestContext,
  instanceIdInput: string,
  raw: unknown,
  archive?: Uint8Array,
  signal?: AbortSignal,
  instructionOnly = false,
) {
  const input = PersonalScenePreviewRequestSchema.parse(raw);
  const instanceId = UuidSchema.parse(instanceIdInput);
  const context = { ...contextInput, workspaceId: input.workspaceId };
  await authorize(context, instanceId);
  const { bytes, files, source } = await readSkillPreviewSource(
    input.source,
    archive,
    signal,
  );
  if (instructionOnly) requireInstructionOnlyWorkflow(files);
  const sceneId =
    input.target.operation === 'install' ? randomUUID() : input.target.sceneId;
  const inspected = await inspectWorkflowSkillPackage(
    files,
    source,
    sceneId,
    signal,
  );
  if (
    instructionOnly &&
    !isNativeWorkflowMetadataSupported(inspected.frontmatter)
  )
    throw new UnsupportedNativeWorkflowResources(
      '场景名称、描述和适用条件合计不能超过 4 KB。',
    );
  const view = await previewPersonalSceneFile(context, instanceId, {
    workspaceId: input.workspaceId,
    file: inspected.file,
  });
  if (
    input.target.operation === 'update' &&
    (view.expectedRevision !== input.target.expectedRevision ||
      view.expectedContentRef !== input.target.expectedContentRef)
  )
    throw new EmployeeContentError('version_conflict');
  if (
    input.target.operation === 'update' &&
    view.current &&
    view.current.nativeName !== inspected.frontmatter.name
  )
    throw new SceneNameMismatchError(
      inspected.frontmatter.name,
      view.current.name,
    );
  if (input.target.operation === 'install' && view.currentScene)
    throw new EmployeeContentError('version_conflict');
  await authorize(context, instanceId);
  signal?.throwIfAborted();
  const target = {
    operation: input.target.operation,
    sceneId,
    expectedRevision: view.expectedRevision,
    expectedContentRef: view.expectedContentRef,
  };
  const digest = skillBytesChecksum(bytes);
  const expiresAt = new Date(
    Date.now() + skillPreviewLifetimeSeconds * 1000,
  ).toISOString();
  const previewId = new ScenePreviewTokens(skillPreviewSigningSecret()).issue(
    {
      schemaVersion: 1,
      organizationId: context.organizationId,
      workspaceId: input.workspaceId,
      ownerId: context.actor.id,
      instanceId,
      source,
      sourcePath: 'SKILL.md',
      digest,
      target,
      expiresAt,
    },
    bytes,
  );
  return PersonalScenePreviewResponseSchema.parse({
    instanceId,
    instanceName: view.instanceName,
    operation: target.operation,
    previewId,
    digest,
    expiresAt,
    target,
    source,
    item: {
      frontmatter: inspected.frontmatter,
      content: inspected.content,
      stepsMarkdown: inspected.stepsMarkdown,
      deliverablesMarkdown: inspected.deliverablesMarkdown,
    },
    current: view.current,
    files: files.map((file) => ({
      path: file.path,
      byteLength: file.bytes.byteLength,
      checksum: skillBytesChecksum(file.bytes),
    })),
    effectiveFrom: 'next_load',
    installed: false,
    scriptsExecuted: false,
  });
}

export class UnsupportedNativeWorkflowResources extends Error {
  constructor(
    message = '此工作场景包含附加文件。4.0 目前只支持仅含 SKILL.md 的工作场景。',
  ) {
    super(message);
  }
}

function requireInstructionOnlyWorkflow(files: readonly { path: string }[]) {
  if (files.some(({ path }) => path !== 'SKILL.md'))
    throw new UnsupportedNativeWorkflowResources();
}

export async function confirmPersonalSceneSource(
  contextInput: RequestContext,
  instanceIdInput: string,
  raw: unknown,
  signal?: AbortSignal,
  requireCurrent?: Parameters<typeof savePersonalSceneSkill>[4],
  instructionOnly = false,
  beforeCommit?: Parameters<typeof savePersonalSceneSkill>[6],
) {
  const input = PersonalSceneConfirmRequestSchema.parse(raw);
  const instanceId = UuidSchema.parse(instanceIdInput);
  const context = { ...contextInput, workspaceId: input.workspaceId };
  await authorize(context, instanceId);
  const tokens = new ScenePreviewTokens(skillPreviewSigningSecret());
  const { preview, bytes } = tokens.verify(
    input.previewId,
    {
      organizationId: context.organizationId,
      workspaceId: input.workspaceId,
      ownerId: context.actor.id,
      instanceId,
      digest: input.digest,
    },
    instructionOnly ? 0 : undefined,
  );
  const timeout = AbortSignal.timeout(15_000);
  const files = await readFileArchive(bytes, {
    maximumFiles: personalSkillLimits.packageResources + 1,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (instructionOnly) requireInstructionOnlyWorkflow(files);
  const { file, frontmatter } = await inspectWorkflowSkillPackage(
    files,
    preview.source,
    preview.target.sceneId,
    signal,
  );
  if (instructionOnly && !isNativeWorkflowMetadataSupported(frontmatter))
    throw new UnsupportedNativeWorkflowResources(
      '场景名称、描述和适用条件合计不能超过 4 KB。',
    );
  signal?.throwIfAborted();
  const result = await savePersonalSceneSkill(
    context,
    instanceId,
    {
      workspaceId: input.workspaceId,
      requestId: input.requestId,
      expectedRevision: preview.target.expectedRevision,
      expectedContentRef: preview.target.expectedContentRef,
      scene: {
        id: file.scene.id,
        name: file.scene.name,
        appliesWhen: file.scene.appliesWhen,
      },
      procedure: file.procedure,
      references: file.references,
      changeSummary:
        preview.target.operation === 'install'
          ? '本人确认导入工作场景'
          : '本人确认更新工作场景',
    },
    undefined,
    requireCurrent,
    instructionOnly ? Date.parse(preview.expiresAt) : undefined,
    beforeCommit,
  ).catch((error: unknown) => {
    if (
      error instanceof EmployeeContentError &&
      error.code === 'workflow_preview_expired'
    )
      throw new SkillPreviewError('preview_expired');
    throw error;
  });
  return PersonalSceneConfirmResponseSchema.parse({
    receipt: {
      ...result,
      operation: preview.target.operation,
      requestId: input.requestId,
      source: preview.source,
      effectiveFrom: 'next_load',
    },
  });
}
