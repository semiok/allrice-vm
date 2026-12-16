import { createHash } from 'node:crypto';

import {
  rememberRunMemory,
  runtimePolicyDigest,
  EmployeeAccessBusyError,
  EmployeeMemoryConflict,
  DataAccessError,
  getToolBrokerFile,
  listToolBrokerFiles,
  readRunMemoryOrdinal,
  MemoryContextError,
  searchToolBrokerSessions,
  markCompanyMaterialRead,
} from '@allrice/database';
import {
  MemoryOrdinalInputSchema,
  MemoryTargetInvalidatedError,
  MemoryOrdinalOutsideIndexError,
  WorkspaceDocumentReadArgsSchema,
  RememberPersonalMemoryInputSchema,
  type ExecutionContext,
  type RequestContext,
  type StorageObject,
} from '@allrice/contracts';
import { LocalStorageAdapter } from '@allrice/storage';

import { inspectOffice } from '../../office/inspect.js';
import { officeMediaTypes, type OfficeFormat } from '../../office/package.js';
import {
  maximumDocumentBytes,
  parseDocument,
  type ParsedDocument,
} from '../../document-reader.js';
import { readPdfLocally } from '../../document-read-local.js';
import { managedFileDownloadUrl } from '../../config.js';
import { confirmToolFailure, HandlerError } from '../../errors.js';
import {
  documentPagesUnsupported,
  maximumVocationalDocumentCharacters,
} from '../definitions.js';
import { limitValue, stringValue } from '../input-values.js';
import type { RiceToolExecutionInput, RiceToolHandler } from '../types.js';

const maximumReadableBytes = 2_000_000;
const readableMediaTypes = new Set([
  'text/plain',
  'text/markdown',
  'application/json',
]);

function requestContextFromExecution(
  context: ExecutionContext,
): RequestContext {
  return {
    requestId: context.executionId,
    sessionId: context.runId,
    actor: context.delegatedBy,
    organizationId: context.organizationId,
    workspaceId: context.workspaceId,
    memberships: context.policySnapshot.memberships,
    authenticatedAt: context.startedAt,
  };
}

// Confirm only refusals produced here, never a matching code thrown by storage
// or another dependency. Reuse the existing per-invocation failure receipt.
function fileReadRefusal(
  input: RiceToolExecutionInput,
  code: string,
  message: string,
) {
  input.signal?.throwIfAborted();
  const error = new HandlerError(code, message, false);
  if (input.call.nativeSessionId)
    confirmToolFailure(error, {
      runId: input.context.runId,
      callId: input.call.id,
      toolName: input.call.name,
    });
  return error;
}

async function streamText(
  stream: ReadableStream<Uint8Array>,
  input: RiceToolExecutionInput,
) {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maximumReadableBytes) {
        throw fileReadRefusal(
          input,
          'TOOL_FILE_TOO_LARGE',
          '文件超过 2 MB 的分页读取上限',
        );
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    const content = new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: true,
    }).decode(Buffer.concat(chunks));
    if (content.includes('\u0000')) throw new Error('binary content');
    return content;
  } catch {
    throw fileReadRefusal(
      input,
      'TOOL_FILE_TYPE_UNSUPPORTED',
      '文件不是有效的 UTF-8 文本，请使用对应的文档或文件工具。',
    );
  }
}

export const listWorkspaceFiles: RiceToolHandler = async ({
  input,
  arguments: args,
}) => {
  const files = await listToolBrokerFiles(
    input.context,
    limitValue(args.limit, 20, 50),
  );
  return {
    modelContent: JSON.stringify(
      files.map((file) => ({
        ...file,
        downloadUrl: managedFileDownloadUrl(file.id, {
          fileName: file.fileName,
        }),
      })),
    ),
    summary: `找到 ${files.length} 个可访问文件`,
    itemCount: files.length,
  };
};

export const readWorkspaceFile: RiceToolHandler = async ({
  input,
  arguments: args,
}) => {
  const offset = args.offset ?? 0,
    limit = args.limit ?? 4_000;
  if (
    typeof offset !== 'number' ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > 2_000_000 ||
    typeof limit !== 'number' ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 4_000
  ) {
    throw fileReadRefusal(
      input,
      'TOOL_INPUT_INVALID',
      '分页 offset/limit 必须是有效整数，limit 最大 4000',
    );
  }
  const file = await getToolBrokerFile(
    input.context,
    stringValue(args.objectId, 'objectId'),
  ).catch((cause: unknown) => {
    input.signal?.throwIfAborted();
    // Only a native invocation's actual database file ACL rejection is known
    // to have read no bytes. Legacy/scheduled transport and unknown failures
    // retain their prior behavior; a code supplied by a model is not a receipt.
    if (
      !input.call.nativeSessionId ||
      !(cause instanceof DataAccessError) ||
      cause.code !== 'authorization_denied'
    )
      throw cause;
    throw fileReadRefusal(
      input,
      'TOOL_FILE_ACCESS_DENIED',
      '没有权限读取该文件；未读取内容。',
    );
  });
  // Extracted private attachments may have a generic MIME. Select only the
  // same supported text extensions, then validate the actual bytes below.
  const genericText =
    file.object.mediaType === 'application/octet-stream' &&
    /\.(txt|md|json)$/i.test(file.fileName);
  if (!readableMediaTypes.has(file.object.mediaType) && !genericText) {
    throw fileReadRefusal(
      input,
      'TOOL_FILE_TYPE_UNSUPPORTED',
      '当前只支持读取 txt、md 和 json 文本文件',
    );
  }
  if (file.object.sizeBytes > maximumReadableBytes)
    throw fileReadRefusal(
      input,
      'TOOL_FILE_TOO_LARGE',
      '文件超过 2 MB 的分页读取上限',
    );
  const content = await streamText(
    await new LocalStorageAdapter(input.storageRoot).get(file.object),
    input,
  );
  if ('companyReference' in file) {
    if (
      `sha256:${createHash('sha256').update(content).digest('hex')}` !==
      file.object.checksum
    )
      throw new HandlerError(
        'TOOL_FILE_CHECKSUM_MISMATCH',
        '范本内容校验失败，请重新选用。',
        false,
      );
    await markCompanyMaterialRead(input.context, file.object.id);
  }
  return {
    modelContent: JSON.stringify({
      id: file.object.id,
      downloadUrl: managedFileDownloadUrl(file.object.id, {
        fileName: file.fileName,
      }),
      fileName: file.fileName,
      mediaType: file.object.mediaType,
      content: content.slice(offset, offset + limit),
      offset,
      totalCharacters: content.length,
      truncated: offset > 0 || offset + limit < content.length,
      nextOffset: offset + limit < content.length ? offset + limit : null,
    }),
    summary: `已读取 ${file.fileName}`,
    itemCount: 1,
  };
};

export function officeDocumentFormat(mediaType: string) {
  return (Object.keys(officeMediaTypes) as OfficeFormat[]).find(
    (format) => officeMediaTypes[format] === mediaType,
  );
}

export const officePagesIgnoredWarning =
  '当前文件为 Office 文档，已忽略仅适用于 PDF 的 pages 参数，并按字符上限读取正文。检查结构请使用 includeStructure=true。本次未执行分页渲染检查。';

export function limitOfficeDocumentView<T extends ParsedDocument>(
  parsed: T,
  maximumCharacters: number,
): T {
  // Keep the unit view inside the same text window as the bounded body.
  const end = Math.min(parsed.text.length, maximumCharacters);
  const last = parsed.text.charCodeAt(end - 1);
  const text = parsed.text.slice(
    0,
    last >= 0xd800 && last <= 0xdbff ? end - 1 : end,
  );
  const units: typeof parsed.units = [];
  let remaining = text.length;
  for (const unit of parsed.units) {
    const separator = units.length ? '\n\n' : '';
    remaining -= `${separator}## ${unit.label}\n\n`.length;
    if (remaining < 0) break;
    const unitText = unit.text.slice(0, remaining);
    units.push({ ...unit, text: unitText });
    remaining -= unitText.length;
  }
  return {
    ...parsed,
    text,
    truncated: parsed.truncated || text.length < parsed.text.length,
    units,
  };
}

export async function parseWorkspaceDocument({
  officeFormat,
  ...args
}: Parameters<typeof parseDocument>[0] & {
  officeFormat?: OfficeFormat;
  maximumCharacters: number;
}) {
  const ignorePages = officeFormat !== undefined && args.pages !== undefined;
  const maximumCharacters = ignorePages
    ? Math.min(args.maximumCharacters, maximumVocationalDocumentCharacters)
    : args.maximumCharacters;
  const parsed =
    officeFormat && args.includeStructure
      ? await inspectOffice(args.bytes, officeFormat, maximumCharacters)
      : await parseDocument(
          ignorePages
            ? {
                ...args,
                fileName: `document.${officeFormat}`,
                maximumCharacters,
                pages: undefined,
              }
            : args,
        );
  if (!ignorePages) return parsed;
  return {
    ...limitOfficeDocumentView(parsed, maximumCharacters),
    warnings: [...parsed.warnings, officePagesIgnoredWarning],
  };
}

function assertOfficeSourceAvailable(object: StorageObject) {
  if (
    object.deletedAt ||
    (object.retentionUntil && Date.parse(object.retentionUntil) <= Date.now())
  )
    throw new DataAccessError('not_found');
}

export const readWorkspaceDocument: RiceToolHandler = async ({
  input,
  arguments: args,
}) => {
  const objectId = stringValue(args.objectId, 'objectId');
  const authorize = () => getToolBrokerFile(input.context, objectId);
  const file = await authorize();
  const officeFormat = officeDocumentFormat(file.object.mediaType);
  const ignoreOfficePages =
    officeFormat !== undefined && args.pages !== undefined;
  if (ignoreOfficePages) {
    assertOfficeSourceAvailable(file.object);
    input.signal?.throwIfAborted();
  }
  const isPdf =
    !ignoreOfficePages &&
    (file.object.mediaType === 'application/pdf' ||
      file.fileName.toLowerCase().endsWith('.pdf'));
  const location = WorkspaceDocumentReadArgsSchema.shape.location.safeParse(
    args.location,
  );
  if (!location.success)
    throw new HandlerError(
      'TOOL_INPUT_INVALID',
      'location 必须是 auto、local 或 cloud',
      false,
    );
  if (!isPdf && location.data === 'local')
    throw new HandlerError(
      'TOOL_LOCATION_UNSUPPORTED',
      '本地文档阅读目前仅支持 PDF；Office 和文本继续使用云端读取。',
      false,
    );
  const pages = WorkspaceDocumentReadArgsSchema.shape.pages.safeParse(
    args.pages,
  );
  if (!pages.success || (pages.data && !isPdf && !ignoreOfficePages)) {
    throw Object.assign(
      new HandlerError(
        'TOOL_INPUT_INVALID',
        pages.success
          ? documentPagesUnsupported
          : 'pages 必须包含 1 到 10 个从 1 开始的正整数页码',
        false,
      ),
      { fields: ['pages'] },
    );
  }
  if (file.object.sizeBytes > maximumDocumentBytes) {
    throw new HandlerError(
      'TOOL_FILE_TOO_LARGE',
      '文档超过 20 MB 的安全解析上限',
      false,
    );
  }
  const local = isPdf
    ? await readPdfLocally(
        input,
        file,
        WorkspaceDocumentReadArgsSchema.parse(args),
      )
    : null;
  if (local) {
    if ('companyReference' in file)
      await markCompanyMaterialRead(input.context, file.object.id);
    return workspaceDocumentResult(file, local.document, local.execution);
  }
  const stream = await new LocalStorageAdapter(input.storageRoot).get(
    file.object,
  );
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maximumDocumentBytes) {
        throw new HandlerError(
          'TOOL_FILE_TOO_LARGE',
          '文档超过 20 MB 的安全解析上限',
          false,
        );
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = Buffer.concat(chunks);
  if (
    (isPdf || ignoreOfficePages || 'companyReference' in file) &&
    (bytes.length !== file.object.sizeBytes ||
      `sha256:${createHash('sha256').update(bytes).digest('hex')}` !==
        file.object.checksum)
  ) {
    throw new HandlerError(
      'TOOL_SOURCE_CHANGED',
      '文档与记录的版本或校验值不一致，请重新选择文件',
      false,
    );
  }
  const parsed = await parseWorkspaceDocument({
    bytes,
    mediaType: file.object.mediaType,
    fileName: file.fileName,
    maximumCharacters: limitValue(args.maxCharacters, 120_000, 300_000),
    pages: pages.data,
    includeStructure: args.includeStructure === true,
    officeFormat: isPdf ? undefined : officeFormat,
  });
  if ('companyReference' in file)
    await markCompanyMaterialRead(input.context, file.object.id);
  if (ignoreOfficePages) {
    const current = await authorize();
    assertOfficeSourceAvailable(current.object);
    if (current.object.checksum !== file.object.checksum)
      throw new HandlerError('TOOL_SOURCE_CHANGED', '文档版本已变更', false);
    input.signal?.throwIfAborted();
  }
  return workspaceDocumentResult(
    file,
    parsed,
    isPdf ? { location: 'cloud', backend: 'worker' } : undefined,
  );
};

function workspaceDocumentResult(
  file: Awaited<ReturnType<typeof getToolBrokerFile>>,
  parsed: Awaited<ReturnType<typeof parseDocument>>,
  execution?: {
    location: 'local' | 'cloud';
    backend: string;
    operationId?: string;
  },
) {
  const isPdf = parsed.kind === 'pdf';
  const modelContent = JSON.stringify({
    id: file.object.id,
    fileName: file.fileName,
    mediaType: file.object.mediaType,
    checksum: file.object.checksum,
    ...('companyReference' in file
      ? {
          companyTemplate: {
            assetId: file.companyReference.assetId,
            revisionId: file.companyReference.revision.id,
            digest: file.companyReference.revision.digest,
            title: file.companyReference.revision.content.title,
          },
        }
      : {}),
    ...parsed,
    ...(isPdf
      ? {
          source: {
            objectId: file.object.id,
            checksum: file.object.checksum,
            sizeBytes: file.object.sizeBytes,
            ...(file.artifactVersionId
              ? {
                  artifactVersionId: file.artifactVersionId,
                  artifactVersion: file.artifactVersion,
                }
              : {}),
          },
          execution,
        }
      : {}),
  });
  if (isPdf && Buffer.byteLength(modelContent) > 512_000) {
    throw new HandlerError(
      'TOOL_RESULT_TOO_LARGE',
      'PDF 结果超过读取上限，请减少页数或字符数后继续',
      false,
    );
  }
  return {
    modelContent,
    summary:
      isPdf &&
      (parsed.quality === 'no_extractable_text' ||
        !parsed.units.some((unit) => unit.text.trim()))
        ? `${file.fileName} 未提取到文本，请查看文件及提取说明`
        : `已解析 ${file.fileName} · ${parsed.units.length} 个内容单元${parsed.truncated ? ' · 结果已截断' : ''}`,
    itemCount: parsed.units.length,
  };
}

function memoryAuthority(input: Parameters<RiceToolHandler>[0]['input']) {
  const auth = input.memoryReadAuthority;
  if (
    !auth ||
    input.platformTestRunId ||
    auth.scope.runId !== input.context.runId ||
    auth.scope.organizationId !== input.context.organizationId ||
    auth.scope.workspaceId !== input.context.workspaceId ||
    auth.scope.ownerId !== input.context.policySnapshot.subjectId ||
    auth.scope.sessionId !== input.sessionId
  )
    throw new HandlerError(
      'MEMORY_CONTEXT_UNAVAILABLE',
      '当前任务的记忆加载上限不可用，请说明资料不足。',
      false,
    );
  return auth;
}
export const readMemoryOrdinal: RiceToolHandler = async ({
  input,
  arguments: args,
}) => {
  const auth = memoryAuthority(input);
  const parsed = MemoryOrdinalInputSchema.safeParse(args);
  if (!parsed.success)
    throw new HandlerError(
      'TOOL_INPUT_INVALID',
      'number 必须为当前索引中的整数编号，不能附带其他参数。',
      false,
    );
  try {
    return {
      modelContent: await readRunMemoryOrdinal(auth, parsed.data),
      summary: '读取 1 条完整记忆说明',
      itemCount: 1,
    };
  } catch (error) {
    if (
      error instanceof MemoryOrdinalOutsideIndexError ||
      error instanceof MemoryTargetInvalidatedError
    )
      throw new HandlerError(error.code, '请使用当前目录仍有效的编号。', false);
    if (error instanceof MemoryContextError)
      throw new HandlerError(
        error.code,
        '记忆不可用或无法在本次剩余预算中完整读取；请说明资料不足，不要循环重试。',
        false,
      );
    throw error;
  }
};

export const rememberWorkspaceMemory: RiceToolHandler = async ({
  input,
  arguments: args,
}) => {
  const rejected = (code: string, message: string) => {
    const error = new HandlerError(code, message, false);
    confirmToolFailure(error, {
      runId: input.context.runId,
      callId: input.call.id,
      toolName: input.call.name,
    });
    return error;
  };
  let auth;
  try {
    auth = memoryAuthority(input);
  } catch {
    throw rejected('MEMORY_CONTEXT_UNAVAILABLE', '当前任务无记忆写入权限。');
  }
  const parsed = RememberPersonalMemoryInputSchema.safeParse(args);
  if (!parsed.success)
    throw rejected(
      'TOOL_INPUT_INVALID',
      '请按 action 填写完整参数。修改须含编号和完整说明，重复删除须指定保留编号。',
    );
  if (
    !input.userMessageId ||
    !input.call.memoryAdoption ||
    !input.call.nativeSessionId ||
    !input.call.id ||
    !input.capabilities.includes('storage:write')
  )
    throw rejected(
      'MEMORY_HUMAN_SOURCE_REQUIRED',
      '只可使用本轮亲述的纯文本。',
    );
  try {
    const receipt = await rememberRunMemory(
      auth,
      requestContextFromExecution(input.context),
      input.userMessageId,
      {
        nativeSessionId: input.call.nativeSessionId,
        callId: input.call.id,
        adoption: input.call.memoryAdoption,
      },
      parsed.data,
    );
    return {
      modelContent: JSON.stringify(receipt),
      summary: receipt.status,
      itemCount: receipt.status === 'applied' ? 1 : 0,
    };
  } catch (error) {
    if (
      error instanceof MemoryOrdinalOutsideIndexError ||
      error instanceof MemoryTargetInvalidatedError
    )
      throw rejected(error.code, '请使用当前目录仍有效的编号。');
    if (error instanceof EmployeeAccessBusyError)
      throw rejected(
        'MEMORY_CONTEXT_UNAVAILABLE',
        '记忆暂时繁忙，本次未写入。请稍后再试。',
      );
    if (error instanceof EmployeeMemoryConflict)
      throw rejected(
        'MEMORY_CONFLICT',
        '条目受保护、已变化或不符合去重条件。请勿覆盖本人记录。',
      );
    if (error instanceof MemoryContextError || error instanceof DataAccessError)
      throw rejected(
        'MEMORY_CONTEXT_UNAVAILABLE',
        '来源、内容或权限不符合要求，请跳过。',
      );
    const reference =
      'run:v3:' +
      runtimePolicyDigest([
        auth.scope.runId,
        input.userMessageId,
        input.call.memoryAdoption,
        input.call.nativeSessionId,
        input.call.id,
      ]);
    throw new HandlerError(
      'MEMORY_OUTCOME_UNKNOWN',
      `写入结果未明，请勿重试。可在员工记忆核对原操作 ${reference}`,
      false,
    );
  }
};

export const searchWorkspaceSessions: RiceToolHandler = async ({
  input,
  arguments: args,
}) => {
  const sessions = await searchToolBrokerSessions(
    input.context,
    stringValue(args.query, 'query'),
    limitValue(args.limit, 10, 20),
  );
  return {
    modelContent: JSON.stringify(sessions),
    summary: `找到 ${sessions.length} 个相关对话`,
    itemCount: sessions.length,
  };
};
