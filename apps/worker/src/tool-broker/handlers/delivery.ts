import { createHash } from 'node:crypto';

import {
  createToolBrokerExportObject,
  assertLegacyToolBrokerExportAvailable,
  registerToolBrokerExport,
  publishWorkbenchArtifact,
  publishWorkbenchChangesetProposal,
  workbenchEnabled,
  ArtifactPublicationRollbackError,
  ArtifactPublicationParentError,
  getDatabase,
  publishDEntryNativeData,
  readDEntryWorkspaceExportReceipt,
  readDEntryWorkspaceExportRecovery,
  withDEntryDataAction,
  stageDEntryNativeData,
  withRetryableTransaction,
  type DEntryDataAction,
  type DEntryWorkspaceExportCall,
  type DEntryWorkspaceExportWitness,
} from '@allrice/database';
import {
  ChangesetProposalSchema,
  DeliveryFormatSchema,
  NativeOfficeExportSchema,
  NewExportParentSchema,
  nilObjectId,
  ToolObjectIdSchema,
  assessOfficeFormulaCaches,
} from '@allrice/contracts';
import { LocalStorageAdapter } from '@allrice/storage';
import { officeFormat } from '@allrice/office-runtime';

import { generateNativeOfficeExport } from '../../office/native.js';
import { generateOfficePdfExport } from '../../office/pdf.js';
import { checkOfficeExport } from '../../office/quality.js';
import { warmPublishedOfficePreview } from '../../office/published-preview.js';
import {
  officeDeliveryReceipt as projectOfficeDeliveryReceipt,
  officeDeliveryResultFields,
} from '../../office/delivery-receipt.js';
import { generateDeliverable } from '../../deliverable-generator.js';
import { managedFileDownloadUrl } from '../../config.js';
import { confirmToolFailure, HandlerError } from '../../errors.js';
import { stringValue, textValue } from '../input-values.js';
import type { RiceToolHandler, RiceToolHandlerContext } from '../types.js';
import { z } from 'zod';

export const dEntryWorkspaceExportArguments = z.strictObject({
  content: z.string().min(1).max(200_000),
  fileName: z.string().trim().min(1).max(120),
  format: z.enum([
    'text',
    'markdown',
    'html',
    'json',
    'docx',
    'xlsx',
    'pptx',
    'pdf',
  ]),
  parentObjectId: NewExportParentSchema.describe(
    '新建成果时省略。修订已有成果时，填写当前会话中同格式成果最新版本的真实 objectId。',
  ),
  changeSummary: z
    .string()
    .max(2_000)
    .optional()
    .describe('新建或修订成果的简短说明。'),
});

export class ExportResultUnconfirmed extends HandlerError {
  constructor(cause?: unknown) {
    super(
      'EXPORT_RESULT_UNCONFIRMED',
      '暂时无法确认原导出的结果。请在原会话的成果和任务记录中核对，确认前请勿重新发布。',
      false,
      { cause },
    );
  }
}

export async function exportDEntryWorkspaceData(
  authority: DEntryDataAction,
  storageRoot: string,
  db = getDatabase(),
  options: {
    recovery?: DEntryWorkspaceExportWitness;
    confirmedCallKeys?: readonly string[];
    priorUnconfirmed?: readonly DEntryWorkspaceExportCall[];
    onRecovery?(original: DEntryWorkspaceExportWitness): void;
  } = {},
) {
  const args = dEntryWorkspaceExportArguments.parse(authority.arguments);
  authority.signal.throwIfAborted();
  let recovered = options.recovery;
  if (authority.claim.teamReturn && !recovered) {
    // Resolve the old operation before validation or storage for the new call.
    // The publication transaction still checks for a concurrent publication.
    recovered = await withRetryableTransaction(
      db,
      (tx) =>
        withDEntryDataAction(
          tx,
          authority,
          'workspace.export.create',
          () =>
            readDEntryWorkspaceExportRecovery(
              tx,
              authority,
              options.confirmedCallKeys ?? [],
              options.priorUnconfirmed,
            ),
          true,
        ),
      { site: 'd_entry_export_recovery', signal: authority.signal },
    );
  }
  if (recovered) {
    const result = await readDEntryWorkspaceExportReceipt(
      authority,
      db,
      recovered,
    ).catch((cause: unknown) => {
      throw new ExportResultUnconfirmed(cause);
    });
    authority.signal.throwIfAborted();
    if (!result) throw new ExportResultUnconfirmed();
    options.onRecovery?.(recovered);
    return result;
  }
  let rendered;
  try {
    rendered = await generateDeliverable(args);
  } catch (cause) {
    throw new HandlerError(
      'OFFICE_EXPORT_RENDER_FAILED',
      '生成文件失败，尚未发布。请检查内容或缩小文档后重试。',
      false,
      { cause },
    );
  }
  const fileName = Array.from(args.fileName, (c) =>
    c.charCodeAt(0) < 32 || '\\/:*?"<>|'.includes(c) ? '-' : c,
  ).join('');
  const content = {
    ...rendered,
    ...args,
    fileName: fileName.toLowerCase().endsWith(rendered.extension)
      ? fileName
      : fileName + rendered.extension,
  };
  const storage = new LocalStorageAdapter(storageRoot);
  const previous = await stageDEntryNativeData(
    authority,
    'workspace.export.create',
    storage,
    [{ content }],
    db,
  );
  if (previous) return previous;
  let readyToCommit = false;
  const artifact = await withRetryableTransaction(
    db,
    async (tx) => {
      await tx`set local lock_timeout = '2000ms'`;
      const published = await publishDEntryNativeData(
        tx,
        authority,
        'workspace.export.create',
        storage,
        async () => content,
        undefined,
        undefined,
        true,
        {
          confirmedCallKeys: options.confirmedCallKeys ?? [],
          priorUnconfirmed: options.priorUnconfirmed,
          recovered(original) {
            recovered = original;
          },
        },
      );
      authority.signal.throwIfAborted();
      readyToCommit = true;
      return published;
    },
    {
      site: 'd_entry_export_publish',
      signal: authority.signal,
      beforeAttempt: async () => {
        readyToCommit = false;
        recovered = undefined;
      },
    },
  ).catch(async (cause: unknown) => {
    const code =
      cause && typeof cause === 'object' && 'code' in cause
        ? cause.code
        : undefined;
    if (code === 'd_entry_export_result_unconfirmed')
      throw new ExportResultUnconfirmed(cause);
    // A serialization failure during COMMIT still proves a rollback.
    if (!readyToCommit || code === '40001' || code === '40P01') throw cause;
    // The transaction callback completed. A failed COMMIT response alone
    // cannot prove that a version is missing. Resolve the same witness first.
    try {
      const result = await readDEntryWorkspaceExportReceipt(
        {
          ...authority,
          signal: AbortSignal.any([
            authority.signal,
            AbortSignal.timeout(2_000),
          ]),
        },
        db,
        recovered,
      );
      if (result) return result;
    } catch (readFailure) {
      throw new ExportResultUnconfirmed(
        new AggregateError([cause, readFailure], 'Export receipt read failed'),
      );
    }
    throw new ExportResultUnconfirmed(cause);
  });
  if (recovered) options.onRecovery?.(recovered);
  else
    warmPublishedOfficePreview(
      artifact.version.fileName,
      artifact.object,
      storage,
    );
  return artifact;
}

function requiresOfficeQuality(request: string | undefined, format: string) {
  return (request ?? '')
    .slice(0, 12000)
    .split(/[。！？\n；;，,]/)
    .some((clause) => {
      if (/无需|不需要|不用|不要|不必|no need|do not|don['’]t/i.test(clause))
        return false;
      if (!/必须|务必|强制|一定要|\bmust\b|\brequired?\b/i.test(clause))
        return false;
      return (
        /渲染|页面预览|排版预览|\brender(?:ing)?\b|\bpreview\b/i.test(clause) ||
        (format === 'xlsx' &&
          /重算|重新计算|公式计算|recalculat(?:e|ion)/i.test(clause))
      );
    });
}

export const createWorkspaceExport: RiceToolHandler = (context) =>
  createControlledWorkspaceExport(context);

/** Server-only transaction composition; the generic tool never accepts these
 * callbacks or authority from its JSON arguments. */
export async function createControlledWorkspaceExport(
  { input, arguments: args }: RiceToolHandlerContext,
  composition?: Parameters<typeof publishWorkbenchArtifact>[3],
) {
  if (!input.sessionId && !input.platformTestRunId) {
    throw new HandlerError(
      'TOOL_SESSION_REQUIRED',
      '创建交付文件需要当前对话',
      false,
    );
  }
  if (Object.hasOwn(args, 'receipt'))
    throw new HandlerError(
      'EXPORT_RECEIPT_NOT_ACCEPTED',
      '请移除 receipt 字段。原导出回执由系统核对。',
      false,
    );
  const format = DeliveryFormatSchema.parse(stringValue(args.format, 'format'));
  const canPublishWorkbench = Boolean(input.sessionId && workbenchEnabled());
  const hasPython = args.python !== undefined;
  const hasOfficePdf = args.officePdf !== undefined;
  if (args.location !== undefined && !hasPython && !hasOfficePdf)
    throw new HandlerError(
      'TOOL_INPUT_INVALID',
      '执行位置仅适用于 python 原生 Office 或原文件转 PDF 工作流。',
      false,
    );
  if (
    [hasPython, hasOfficePdf, args.content !== undefined].filter(Boolean)
      .length !== 1
  )
    throw new HandlerError(
      'TOOL_INPUT_INVALID',
      'content、python 与 officePdf 必须且只能提供一个',
      false,
    );
  if (
    (hasPython || hasOfficePdf) &&
    args.artifactKind !== undefined &&
    args.artifactKind !== 'document'
  )
    throw new HandlerError(
      'TOOL_INPUT_INVALID',
      'Office 输入仅用于文档交付',
      false,
    );
  const content =
    hasPython || hasOfficePdf ? '' : textValue(args.content, 'content');
  if (hasOfficePdf && format !== 'pdf')
    throw new HandlerError(
      'TOOL_INPUT_INVALID',
      'officePdf 原文件转换只能交付 PDF 格式。',
      false,
    );
  if (hasOfficePdf && (!canPublishWorkbench || !input.call.id))
    throw new HandlerError(
      'OFFICE_PDF_PUBLICATION_UNAVAILABLE',
      '原文件转 PDF 需要当前对话的正式成果发布通道，未读取或转换原文件。',
      false,
    );
  const python = hasPython
    ? NativeOfficeExportSchema.parse(args.python)
    : undefined;
  if (
    typeof args.changeSummary === 'string' &&
    python?.changeSummary != null &&
    args.changeSummary !== python.changeSummary
  )
    throw new HandlerError(
      'TOOL_INPUT_INVALID',
      '外层 changeSummary 与 python.changeSummary 不一致，请只保留一个修改说明。',
      false,
    );
  const changeSummary =
    typeof args.changeSummary === 'string'
      ? args.changeSummary
      : python?.changeSummary;
  const requestedParent =
    args.parentObjectId === nilObjectId &&
    changeSummary == null &&
    !python?.sourceObjectId
      ? undefined
      : args.parentObjectId;
  const parent = ToolObjectIdSchema.optional().safeParse(requestedParent);
  if (!parent.success)
    throw new HandlerError(
      'EXPORT_PARENT_INVALID',
      '请填写已有交付文件的真实 parentObjectId，创建新文件时可省略。',
      false,
    );
  const parentObjectId = parent.data;
  if (content.length > 200_000) {
    throw new HandlerError(
      'TOOL_INPUT_INVALID',
      '交付文件内容不能超过 200000 个字符',
      false,
    );
  }
  input.signal?.throwIfAborted();
  const requestedFileName = stringValue(args.fileName, 'fileName');
  if (!canPublishWorkbench) {
    await assertLegacyToolBrokerExportAvailable(input.context);
    input.signal?.throwIfAborted();
  }
  const generated = hasOfficePdf
    ? await generateOfficePdfExport(
        input,
        args.officePdf,
        args.location as 'auto' | 'local' | 'cloud' | undefined,
      )
    : hasPython
      ? await generateNativeOfficeExport(
          input,
          format,
          python,
          args.location as 'auto' | 'local' | 'cloud' | undefined,
        ).catch((error: unknown) => {
          // The native sandbox has stopped and rejected the document. No managed
          // file publication has started. DSH may correct the script in a new call.
          // Transport/cleanup errors remain unknown; never infer from retryability.
          if (
            error instanceof HandlerError &&
            ['OFFICE_DOCUMENT_INVALID', 'OFFICE_RUNTIME_UNAVAILABLE'].includes(
              error.code,
            )
          )
            confirmToolFailure(error, {
              runId: input.context.runId,
              callId: input.call.id,
              toolName: input.call.name,
            });
          throw error;
        })
      : {
          ...(await generateDeliverable({
            format,
            content,
            ...(format === 'text' ? { fileName: requestedFileName } : {}),
          })),
          sourceFile: undefined,
          warnings: undefined,
          changes: undefined,
        };
  if (generated.bytes.byteLength > 8_000_000)
    throw new HandlerError(
      'TOOL_FILE_TOO_LARGE',
      '交付文件超过 8 MB，请拆分内容',
      false,
    );
  const officeType = officeFormat(generated.mediaType);
  const localQualityOnly =
    'cloudQualityAllowed' in generated &&
    generated.cloudQualityAllowed === false;
  const checked = officeType
    ? await checkOfficeExport(generated.bytes, officeType, {
        cloudQualityAllowed: !localQualityOnly,
      })
    : undefined;
  const bytes = checked?.bytes ?? generated.bytes;
  const officeReceipt = checked
    ? (() => {
        try {
          return projectOfficeDeliveryReceipt(bytes, {
            ...checked,
            warnings: [
              ...(checked.quality.status === 'checked'
                ? []
                : (generated.warnings ?? [])),
              ...checked.warnings,
            ],
          });
        } catch (error) {
          if (error instanceof HandlerError)
            confirmToolFailure(error, {
              runId: input.context.runId,
              callId: input.call.id,
              toolName: input.call.name,
            });
          throw error;
        }
      })()
    : undefined;
  if (
    hasPython &&
    checked?.quality.status === 'unavailable' &&
    requiresOfficeQuality(input.userRequest, format)
  ) {
    const error = new HandlerError(
      'OFFICE_QUALITY_UNAVAILABLE',
      '生成已经停止并通过文件校验，但任务明确要求的公式重算或页面渲染尚不可用；未发布正式成果。' +
        (officeReceipt?.diagnostic
          ? `（${officeReceipt.diagnostic.stage}/${officeReceipt.diagnostic.code}）`
          : ''),
      false,
    );
    confirmToolFailure(error, {
      runId: input.context.runId,
      callId: input.call.id,
      toolName: input.call.name,
    });
    throw error;
  }
  if (checked && checked.bytes.length > 8_000_000)
    throw new HandlerError(
      'TOOL_FILE_TOO_LARGE',
      '交付文件超过 8 MB，请拆分内容',
      false,
    );
  const officeResult = officeType
    ? {
        sourceFile: generated.sourceFile,
        changes: generated.changes,
        ...officeDeliveryResultFields(officeReceipt ?? null),
        // Keep the existing bounded formula excerpts on a new publication.
        // They are not part of the persisted receipt and cannot be re-created
        // as if they had been recorded on a historical publication.
        quality: checked?.quality,
        ...('nativeExecution' in generated
          ? { nativeExecution: generated.nativeExecution }
          : {}),
      }
    : 'nativeConversion' in generated
      ? {
          sourceFile: generated.sourceFile,
          warnings: generated.warnings,
          nativeConversion: generated.nativeConversion,
        }
      : {};
  let fileName = [...requestedFileName]
    .map((character) =>
      '\\/:*?"<>|'.includes(character) || character.charCodeAt(0) < 32
        ? '-'
        : character,
    )
    .join('')
    .slice(0, 120);
  if (!fileName.toLowerCase().endsWith(generated.extension)) {
    fileName = `${fileName}${generated.extension}`;
  }
  const storage = new LocalStorageAdapter(input.storageRoot);
  const kind = args.artifactKind ?? 'document';
  if (
    composition &&
    (!workbenchEnabled() || !input.sessionId || kind !== 'document')
  )
    throw new HandlerError(
      'TOOL_PUBLICATION_UNAVAILABLE',
      '本次业务稿件需要已启用的原生文档交付。',
      false,
    );
  if (
    kind === 'changeset' &&
    (!workbenchEnabled() || !input.sessionId || format !== 'json')
  )
    throw new HandlerError(
      'TOOL_INPUT_INVALID',
      'Changeset 提案需要启用工作台、当前会话和 JSON 格式；不会直接修改文件。',
      false,
    );
  if (input.sessionId && workbenchEnabled()) {
    if (kind !== 'document' && kind !== 'plan' && kind !== 'changeset')
      throw new HandlerError(
        'TOOL_INPUT_INVALID',
        '此工具只创建文档、计划或 Changeset 提案，不能冒充命令回执。',
        false,
      );
    const publication = {
      context: input.context,
      sessionId: input.sessionId,
      callId: input.call.id,
      fileName,
      ...(generated.sourceFile ? { sourceFile: generated.sourceFile } : {}),
      ...(officeReceipt ? { officeReceipt } : {}),
      ...(officeType && kind === 'document'
        ? { trustedOfficeExport: true as const }
        : {}),
      ...(parentObjectId && { parentObjectId }),
      ...(typeof changeSummary === 'string' ? { changeSummary } : {}),
      ...(hasOfficePdf
        ? {
            trustedOfficePdfLease: {
              jobAttempt: input.managedBrowserJobAttempt!,
              jobLeaseToken: input.managedBrowserJobLeaseToken!,
            },
          }
        : {}),
    };
    const artifact = await (async () => {
      input.signal?.throwIfAborted();
      try {
        if (kind === 'changeset')
          return await publishWorkbenchChangesetProposal(
            {
              ...publication,
              proposal: ChangesetProposalSchema.parse(JSON.parse(content)),
            },
            storage,
          );
        const artifactInput: Parameters<typeof publishWorkbenchArtifact>[0] = {
          ...publication,
          kind,
          format,
          bytes,
          mediaType: generated.mediaType,
        };
        return composition
          ? await publishWorkbenchArtifact(
              artifactInput,
              storage,
              undefined,
              composition,
            )
          : await publishWorkbenchArtifact(artifactInput, storage);
      } catch (error) {
        if (
          error instanceof ArtifactPublicationParentError &&
          error.runId === input.context.runId &&
          error.callId === input.call.id
        ) {
          const failure = new HandlerError(
            'TOOL_PUBLICATION_PARENT_INVALID',
            error.code === 'artifact_not_found'
              ? '未找到当前会话中可访问的上一版文件，本次未发布；请读取真实文件对象 ID 后再续版。'
              : '上一版已更新或格式/成果类型不兼容，本次未发布；请读取最新版本，同格式续版或明确交付新的系列。',
            false,
          );
          confirmToolFailure(failure, {
            runId: input.context.runId,
            callId: input.call.id,
            toolName: input.call.name,
          });
          throw failure;
        }
        if (
          error instanceof ArtifactPublicationRollbackError &&
          error.runId === input.context.runId &&
          error.callId === input.call.id
        ) {
          const failure = new HandlerError(
            'TOOL_PUBLICATION_ROLLED_BACK',
            '文件登记发生临时冲突，本次已回滚且未发布文件；请重试相同文件。',
            true,
          );
          confirmToolFailure(failure, {
            runId: input.context.runId,
            callId: input.call.id,
            toolName: input.call.name,
          });
          throw failure;
        }
        throw error;
      }
    })();
    if (
      !localQualityOnly &&
      !('officeReceiptReplayed' in artifact && artifact.officeReceiptReplayed)
    )
      warmPublishedOfficePreview(
        artifact.version.fileName,
        artifact.object,
        storage,
      );
    // Replay quality is the original exact-object receipt, never fresh checks.
    const resultFields = {
      ...officeResult,
      ...(officeType &&
      'officeReceiptReplayed' in artifact &&
      artifact.officeReceiptReplayed === true &&
      'officeReceipt' in artifact
        ? officeDeliveryResultFields(artifact.officeReceipt ?? null)
        : {}),
    };
    const officeCache =
      officeType === 'xlsx'
        ? assessOfficeFormulaCaches(resultFields)
        : undefined;
    return {
      modelContent: JSON.stringify({
        ...resultFields,
        ...(officeCache ? { officeCache } : {}),
        artifactId: artifact.id,
        // This is the checksum of the persisted, server-normalized object,
        // not a model-computed hash of its input proposal.
        digest: artifact.object.checksum,
        artifactKind: artifact.kind,
        ...(kind === 'changeset'
          ? {
              executionStarted: false,
              approvalRequired: true,
              notice:
                '文件修改提案已发布；请在右侧审查并请求应用，再批准精确动作。尚未修改本地文件。',
            }
          : {}),
        objectId: artifact.object.id,
        fileName: artifact.version.fileName,
        mediaType: artifact.object.mediaType,
        sizeBytes: artifact.object.sizeBytes,
        seriesId: artifact.version.seriesId,
        version: artifact.version.version,
        parentObjectId: artifact.version.parentObjectId,
        changeSummary: artifact.version.changeSummary,
        downloadUrl: managedFileDownloadUrl(artifact.object.id, {
          fileName: artifact.version.fileName,
        }),
        versionsUrl: `/api/v1/files/${artifact.object.id}/versions?workspaceId=${encodeURIComponent(input.context.workspaceId!)}`,
      }),
      summary:
        officeCache?.status === 'incomplete'
          ? `已保留文件 ${artifact.version.fileName} · v${artifact.version.version}；公式缓存检查未完成`
          : `已生成${kind === 'plan' ? '待审查计划' : kind === 'changeset' ? '待审查文件修改提案' : '交付文件'} ${artifact.version.fileName} · v${artifact.version.version}`,
      itemCount: 1,
    };
  }
  if (hasOfficePdf)
    throw new HandlerError(
      'OFFICE_PDF_PUBLICATION_UNAVAILABLE',
      '当前对话的正式成果发布通道已不可用，转换结果未发布。',
      false,
    );
  if (canPublishWorkbench)
    await assertLegacyToolBrokerExportAvailable(input.context);
  const object = createToolBrokerExportObject({
    context: input.context,
    mediaType: generated.mediaType,
    sizeBytes: bytes.byteLength,
    checksum: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
  });
  input.signal?.throwIfAborted();
  await storage.put(object, new Blob([Uint8Array.from(bytes)]).stream());
  try {
    input.signal?.throwIfAborted();
    const registered = await registerToolBrokerExport({
      context: input.context,
      ...(input.sessionId
        ? { sessionId: input.sessionId, namePolicy: 'personal-deliverable' }
        : {}),
      ...(input.platformTestRunId
        ? { platformTestRunId: input.platformTestRunId }
        : {}),
      fileName,
      format,
      ...(generated.sourceFile ? { sourceFile: generated.sourceFile } : {}),
      ...(officeReceipt ? { officeReceipt } : {}),
      ...(parentObjectId && { parentObjectId }),
      ...(typeof changeSummary === 'string' ? { changeSummary } : {}),
      object,
    });
    if (!localQualityOnly)
      warmPublishedOfficePreview(registered.fileName, object, storage);
    return {
      modelContent: JSON.stringify({
        ...officeResult,
        ...(officeType === 'xlsx'
          ? { officeCache: assessOfficeFormulaCaches(officeResult) }
          : {}),
        objectId: object.id,
        fileName: registered.fileName,
        mediaType: object.mediaType,
        sizeBytes: object.sizeBytes,
        seriesId: registered.seriesId,
        version: registered.version,
        parentObjectId: registered.parentObjectId,
        changeSummary: typeof changeSummary === 'string' ? changeSummary : null,
        downloadUrl: managedFileDownloadUrl(object.id, {
          fileName: registered.fileName,
        }),
        versionsUrl: `/api/v1/files/${object.id}/versions?workspaceId=${encodeURIComponent(input.context.workspaceId!)}`,
      }),
      summary:
        officeType === 'xlsx' &&
        assessOfficeFormulaCaches(officeResult).status === 'incomplete'
          ? `已保留文件 ${registered.fileName} · v${registered.version}；公式缓存检查未完成`
          : `已生成交付文件 ${registered.fileName} · v${registered.version}`,
      itemCount: 1,
    };
  } catch (error) {
    await storage.delete(object).catch(() => undefined);
    throw error;
  }
}
