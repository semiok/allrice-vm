import type { OfficialSkillSource } from '@allrice/contracts';
import {
  createDEntryBrowserRun,
  databaseErrorCode,
  DataAccessError,
  DEntryAccountHostFenceError,
  ProjectWorkspaceError,
  RuntimePolicyError,
  createDEntryBrowserAction,
  readDEntryBrowserHandoff,
  readDEntryContinuingBrowserWorkspace,
  withRetryableTransaction,
  createDEntryCloudOperation,
  DEntryCloudOperationUnsettled,
  createDEntryReconciliationExport,
  controlDEntryProjectService,
  executeDEntryProjectWorkspace,
  getDatabase,
  listDEntryBrowserProfiles,
  publishDEntryNativeData,
  stageDEntryNativeData,
  type RenderedDEntryData,
  type DEntryWorkspaceExportWitness,
  readArtifactBytes,
  readDEntryVocationalDocumentFile,
  readOfficialResource,
  withDEntryDataAction,
} from '@allrice/database';
import {
  BrowserActionSchema,
  BrowserUrlSchema,
  CloudCommandInputSchema,
  ProjectWorkspaceCommandSchema,
  ProjectExecuteInputSchema,
  ProjectServiceStartInputSchema,
  ProjectServiceControlInputSchema,
  ToolObjectIdSchema,
  NewExportParentSchema,
  WorkspaceDocumentReadArgsSchema,
} from '@allrice/contracts';
import { LocalStorageAdapter } from '@allrice/storage';
import { runManagedBrowserTask } from '../managed-browser.js';
import { runDEntryBrowserOperation } from '../browser-control/d-entry-run.js';
import { verifyDEntryStaticBrowser } from '../browser-control/d-entry-static.js';
import {
  actDEntryBrowserWorkspace,
  assertSidebarBrowserHandoff,
  closeDEntryBrowserWorkspace,
  openDEntryBrowserWorkspace,
} from '../browser-control/d-entry-workspace.js';
import type { BrowserDriverFactory } from '../browser-control/driver.js';
import { BrowserWorkspaceToolInputSchema } from '../browser-control/tool-input.js';
import {
  runCloudCommandOperation,
  startCloudProjectService,
  CloudProjectServiceStartError,
} from '../cloud-runner/executor.js';
import type { CloudRunnerBackend } from '../cloud-runner/backend.js';
import { HandlerError } from '../errors.js';
import {
  managedFileDownloadUrl,
  qualifyArtifactDownloadUrls,
} from '../config.js';
import {
  exportDEntryWorkspaceData,
  ExportResultUnconfirmed,
} from './handlers/delivery.js';
import { exportDEntryReconciliation } from './handlers/reconciliation.js';
import { managedBrowserUntrustedContent } from './managed-browser-input.js';
import {
  documentPagesDescription,
  documentPagesUnsupported,
  maximumVocationalDocumentCharacters,
  maximumVocationalResultBytes,
  researchToolArgumentSchemas,
} from './definitions.js';
import { executeResearchTool } from './handlers/research.js';
import {
  limitOfficeDocumentView,
  officeDocumentFormat,
  officePagesIgnoredWarning,
  parseWorkspaceDocument,
} from './handlers/workspace.js';
import { stringValue } from './input-values.js';
import {
  maximumDocumentBytes,
  type ParsedDocument,
} from '../document-reader.js';
import { validateWechatArticleUrl } from '../wechat-articles.js';
import { z } from 'zod';

// Root acquisition is NOWAIT while admission holds Host and Run. Leave time
// between retries for the holder's short transaction to finish.
export const dEntryBrowserAdmissionRetry = {
  retryLockTimeout: true,
  baseDelayMs: 175,
} as const;

export const dEntryPythonArguments = z.strictObject({
  script: CloudCommandInputSchema.shape.script,
  inputs: CloudCommandInputSchema.shape.inputs,
  outputs: CloudCommandInputSchema.shape.outputs,
  limits: CloudCommandInputSchema.shape.limits,
  language: z.literal('python').optional(),
  location: z.enum(['auto', 'cloud']).optional(),
});
const [
  profilesWorkspace,
  verifyWorkspace,
  openWorkspace,
  closeWorkspace,
  actWorkspace,
] = BrowserWorkspaceToolInputSchema.options;
export const dEntryBrowserWorkspaceArguments = z.discriminatedUnion('command', [
  profilesWorkspace,
  verifyWorkspace.extend({ location: z.enum(['auto', 'cloud']).optional() }),
  openWorkspace.extend({
    location: z.enum(['auto', 'cloud']).optional(),
    requireLocalInputs: z.literal(false).optional(),
  }),
  closeWorkspace,
  actWorkspace.extend({
    action: z.union([
      BrowserActionSchema.options[0],
      BrowserActionSchema.options[1],
      BrowserActionSchema.options[2],
    ]),
  }),
]);
export const dEntryProjectArguments = z.union([
  ProjectWorkspaceCommandSchema,
  ProjectServiceControlInputSchema,
  z
    .strictObject(ProjectExecuteInputSchema.shape)
    .omit({ network: true, execution: true })
    .extend({ location: z.enum(['auto', 'cloud']).optional() }),
  ProjectServiceStartInputSchema.safeExtend({
    location: z.enum(['auto', 'cloud']).optional(),
  }),
]);

export const dEntryDocumentReadArguments = z.strictObject({
  objectId: ToolObjectIdSchema,
  maxCharacters: z
    .int()
    .min(1_000)
    .max(maximumVocationalDocumentCharacters)
    .optional(),
  pages: WorkspaceDocumentReadArgsSchema.shape.pages.describe(
    documentPagesDescription,
  ),
  includeStructure: z.boolean().optional(),
  location: z.enum(['auto', 'cloud']).optional(),
});

export const dEntrySkillReadArguments = z.strictObject({
  skill: z.string().min(1).max(128),
  path: z.string().min(1).max(512),
});

// Match the input parse in createDEntryReconciliationExport. Its transaction
// remains the authority for the selected artifact and optional parent.
export const dEntryReconciliationExportArguments = z.strictObject({
  artifactId: ToolObjectIdSchema,
  fileName: z.string().trim().min(1).max(120),
  parentObjectId: NewExportParentSchema,
});

// Match the private input parse in createDEntryBrowserRun. The native Run
// and browser ledger still authorize the request.
export const dEntryBrowserRunArguments = z.strictObject({
  url: BrowserUrlSchema,
  steps: z
    .array(
      z.discriminatedUnion('type', [
        z.strictObject({
          type: z.literal('waitFor'),
          selector: z.string().trim().min(1).max(512),
          timeoutMs: z.int().positive().max(30_000).optional(),
        }),
        z.strictObject({
          type: z.literal('followLink'),
          selector: z.string().trim().min(1).max(512),
        }),
        z.strictObject({
          type: z.literal('scroll'),
          direction: z.enum(['up', 'down']).optional(),
          pixels: z.int().positive().max(5_000).optional(),
        }),
      ]),
    )
    .max(12)
    .optional(),
  captureScreenshot: z.boolean().optional(),
  maxCharacters: z.int().positive().max(100_000).optional(),
});

type Dispatch = () => Promise<unknown>;

/** Known input errors with no backend side effects. */
export class DEntryVocationalInputError extends HandlerError {
  constructor(
    message: string,
    code = 'TOOL_INPUT_INVALID',
    readonly skill?: string,
    readonly fields?: readonly string[],
  ) {
    super(code, message, false);
  }
}

function boundVocationalOfficeDocument<T extends ParsedDocument>(document: T) {
  const fits = (value: T) =>
    Buffer.byteLength(JSON.stringify(value)) <= maximumVocationalResultBytes;
  if (fits(document)) return document;
  const warning = '文档结果达到传输字节上限，已截断。';
  const bounded = {
    ...document,
    truncated: true,
    warnings: [...document.warnings, warning],
  };
  let result = limitOfficeDocumentView(bounded, 0);
  if (!fits(result)) {
    bounded.warnings = [
      officePagesIgnoredWarning,
      warning,
      '解析告警本身超过传输上限，本次省略解析告警。',
    ];
    result = limitOfficeDocumentView(bounded, 0);
  }
  // Fit both views and their JSON overhead without running the parser again.
  let low = 1;
  let high = document.text.length;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = limitOfficeDocumentView(bounded, middle);
    if (fits(candidate)) {
      result = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return result;
}

/** Only known validation failures or confirmed SQL rollbacks reach this
 * mapping. A dropped connection during publication still needs its receipt. */
export function workspaceExportRejection(error: unknown) {
  if (
    error instanceof HandlerError &&
    (error.code === 'OFFICE_EXPORT_RENDER_FAILED' ||
      error.code === 'EXPORT_PARENT_INVALID')
  )
    return new DEntryVocationalInputError(error.message, error.code);
  const code =
    error instanceof RuntimePolicyError ||
    error instanceof ProjectWorkspaceError ||
    error instanceof DataAccessError
      ? error.code
      : databaseErrorCode(error);
  switch (code) {
    case 'output_parent_unavailable':
    case 'd_entry_export_parent_invalid':
      return new DEntryVocationalInputError(
        '当前会话中无法使用该父成果。请选择同格式的可用成果，或移除 parentObjectId 以发布新文件。',
        'EXPORT_PARENT_UNAVAILABLE',
      );
    case 'output_parent_stale':
      return new DEntryVocationalInputError(
        '父成果已经更新。请读取最新版本并使用其 objectId。',
        'EXPORT_PARENT_STALE',
      );
    case 'd_entry_export_size_invalid':
      return new DEntryVocationalInputError(
        '生成的文件为空或超过 8 MB。请补充内容或拆分文件后重试。',
        'EXPORT_SIZE_INVALID',
      );
    case 'quota_exceeded':
      return new DEntryVocationalInputError(
        '工作区存储空间不足。请释放空间或减小文件后重试。',
        'EXPORT_QUOTA_EXCEEDED',
      );
    case 'd_entry_export_stage_failed':
      return new DEntryVocationalInputError(
        '文件写入暂未完成，本次没有发布成果。可稍后重试。',
        'EXPORT_STORAGE_UNAVAILABLE',
      );
    case 'authorization_denied':
    case 'd_entry_tool_authority_unavailable':
      return new DEntryVocationalInputError(
        '当前会话的导出授权已失效，请确认权限后重新提交。',
        'EXPORT_AUTHORITY_UNAVAILABLE',
      );
    case '55P03':
    case '57014':
    case '40001':
    case '40P01':
      return new DEntryVocationalInputError(
        '文件发布遇到暂时的并发冲突，本次没有发布成果。可稍后重试。',
        'EXPORT_TEMPORARILY_BUSY',
      );
  }
  if (
    error instanceof DEntryAccountHostFenceError ||
    (error instanceof DOMException && error.name === 'TimeoutError')
  )
    return new DEntryVocationalInputError(
      '本次文件发布的授权检查未完成。请确认当前会话可用后重试。',
      'EXPORT_TEMPORARILY_BUSY',
    );
  return null;
}

type SkillHintSource = {
  source: Pick<OfficialSkillSource, 'name' | 'tier' | 'resources'>;
  revision: string;
};

/** Build the correction from the pins that survived the final SQL read. */
export function skillResourceRejection(
  error: DEntryVocationalInputError,
  pinned: readonly SkillHintSource[],
  office: SkillHintSource | undefined,
) {
  const rejection = {
    outcome: 'rejected' as const,
    code: error.code,
    text: error.message,
    ...(error.fields?.length && { fields: error.fields }),
  };
  if (
    error.code !== 'TOOL_SKILL_NOT_AVAILABLE' &&
    error.code !== 'TOOL_SKILL_RESOURCE_NOT_FOUND'
  )
    return rejection;
  if (!pinned.length) return rejection;
  const skillSource = ({ source, revision }: SkillHintSource) => ({
    name: source.name,
    revision,
  });
  const exact = pinned.find(({ source }) => source.name === error.skill);
  const officeGuide = exact ?? office;
  if (
    ['office', 'word', 'docx', 'excel', 'xlsx', 'powerpoint', 'pptx'].includes(
      error.skill?.toLowerCase() ?? '',
    ) &&
    officeGuide?.source.name === 'office' &&
    officeGuide.source.tier === 'builtin' &&
    ['docx', 'xlsx', 'pptx'].every((format) =>
      officeGuide.source.resources.some(
        ({ path }) => path === `references/${format}.md`,
      ),
    )
  ) {
    return {
      ...rejection,
      text:
        rejection.text +
        ' 请使用原生 skill 加载 office，正文包含 Word、Excel 和 PowerPoint 对应的 docx、xlsx、pptx 指南。',
      skillSource: skillSource(officeGuide),
    };
  }
  const hint =
    exact ??
    (error.code === 'TOOL_SKILL_NOT_AVAILABLE' ? pinned[0] : undefined);
  const paths = hint?.source.resources
    .filter(({ bytes }) => bytes <= 64_000)
    .map(({ path }) => path);
  if (!hint || !paths?.length) return rejection;
  return {
    ...rejection,
    text:
      rejection.text +
      ' 可用的技能 ID 是 ' +
      hint.source.name +
      '，资源路径为 ' +
      paths.join('、') +
      '。',
    skillSource: skillSource(hint),
  };
}

const researchInputMessages = new Set([
  'query 不能为空',
  'url 不能为空',
  'symbol 不能为空',
  '公众号搜索词必须为 1 到 200 个字符',
  'symbol 只能包含市场代码常用的字母、数字、^、.、= 和 -',
]);

export class VocationalOperationStatus {
  readonly message = '请核对这次操作的回执；结果未确认时请勿重发。';
  constructor(
    readonly operationId: string,
    readonly status: string,
  ) {}
}

export function vocationalOperationStatus(operationId: string, status: string) {
  return new VocationalOperationStatus(operationId, status);
}

/** The Worker authenticates the native occurrence before entering this seam.
 * The native transaction registers the exact attempt. Its returned closure
 * may run only after commit and rechecks current authority on the backend. */
export async function prepareDEntryVocationalBackend(
  input: Parameters<typeof createDEntryCloudOperation>[0] & {
    storageRoot: string;
  },
  options: {
    db?: ReturnType<typeof getDatabase>;
    cloud?: CloudRunnerBackend;
    browser?: BrowserDriverFactory;
    workspaceExport?: Parameters<typeof exportDEntryWorkspaceData>[3];
  } = {},
): Promise<Dispatch> {
  const { claim, signal, storageRoot } = input;
  signal.throwIfAborted();
  const db = options.db ?? getDatabase();
  const storage = new LocalStorageAdapter(storageRoot);
  if (
    claim.tool === 'wechat.article.search' ||
    claim.tool === 'wechat.article.read' ||
    claim.tool === 'market.quote' ||
    claim.tool === 'market.history'
  ) {
    const tool = claim.tool;
    const args = researchToolArgumentSchemas[tool].parse(input.arguments);
    const authorize = () =>
      db.begin((tx) =>
        withDEntryDataAction(tx, input, tool, async () => {}, 'read'),
      );
    const record = (
      outcome: 'succeeded' | 'failed' | 'canceled',
      itemCount?: number,
    ) =>
      db.begin(async (tx) => {
        const { organizationId, workspaceId, personId } = claim.session;
        const [run] =
          await tx`select id from allrice_runs where id=${input.runId}
          and organization_id=${organizationId} and workspace_id=${workspaceId} and owner_id=${personId}
          for no key update`;
        if (!run) throw Error('D_ENTRY_VOCATIONAL_TOOL_UNAVAILABLE');
        const [saved] =
          await tx`insert into allrice_run_events(organization_id,workspace_id,run_id,sequence,event_type,payload)
          select ${organizationId},${workspaceId},${input.runId},
            (select coalesce(max(e.sequence)+1,0) from allrice_run_events e where e.run_id=w.run_id),
            'harness.native', ${tx.json({
              source: claim.source,
              kind: 'research-result',
              witnessId: claim.witnessId,
              tool,
              outcome,
              itemCount: itemCount ?? null,
            })}
          from allrice_run_events w where w.id=${claim.witnessId} and w.run_id=${input.runId}
            and w.organization_id=${organizationId} and w.workspace_id=${workspaceId}
            and w.event_type='harness.native' and w.payload @> ${tx.json({ source: claim.source, kind: 'witness', tool })}
          returning id`;
        if (!saved) throw Error('D_ENTRY_VOCATIONAL_TOOL_UNAVAILABLE');
      });
    function search() {
      if (tool === 'wechat.article.read') {
        try {
          validateWechatArticleUrl(
            stringValue('url' in args ? args.url : undefined, 'url'),
          );
        } catch (error) {
          if (error instanceof HandlerError)
            throw new DEntryVocationalInputError(error.message, error.code);
          throw error;
        }
      }
      return executeResearchTool({ name: tool, arguments: args, signal });
    }
    return async () => {
      await authorize();
      let result: Awaited<ReturnType<typeof search>>;
      try {
        result = await search();
      } catch (error) {
        await record(signal.aborted ? 'canceled' : 'failed');
        // r1-exempt(own-text): Matches fixed messages from AllRice's local preflight validators.
        if (
          !signal.aborted &&
          error instanceof HandlerError &&
          error.code === 'TOOL_INPUT_INVALID' &&
          researchInputMessages.has(error.message)
        )
          throw new DEntryVocationalInputError(error.message);
        throw error;
      }
      await record('succeeded', result.itemCount);
      await authorize();
      return result.modelContent;
    };
  }
  if (claim.tool === 'workspace.document.read') {
    const args = dEntryDocumentReadArguments.parse(input.arguments);
    const authorize = () =>
      db.begin((tx) =>
        withDEntryDataAction(
          tx,
          input,
          'workspace.document.read',
          () => readDEntryVocationalDocumentFile(tx, input.runId, claim, args),
          'read',
        ),
      );
    return async () => {
      const { object: file, delegated } = await authorize();
      const officeFormat = officeDocumentFormat(file.mediaType);
      if (args.pages && !officeFormat && file.mediaType !== 'application/pdf')
        throw new DEntryVocationalInputError(
          documentPagesUnsupported,
          'TOOL_INPUT_INVALID',
          undefined,
          ['pages'],
        );
      const bytes = await readArtifactBytes(
        storage,
        file,
        maximumDocumentBytes,
      );
      signal.throwIfAborted();
      const parsed = await parseWorkspaceDocument({
        bytes,
        mediaType: file.mediaType,
        fileName: delegated?.reference.fileName ?? file.id,
        maximumCharacters:
          args.maxCharacters ?? maximumVocationalDocumentCharacters,
        pages: args.pages,
        includeStructure: args.includeStructure,
        officeFormat,
      }).catch((error: unknown) => {
        if (
          file.mediaType === 'application/pdf' &&
          error instanceof HandlerError &&
          error.code === 'PDF_PAGE_OUT_OF_RANGE'
        )
          return new DEntryVocationalInputError(
            error.message,
            error.code,
            undefined,
            ['pages'],
          );
        throw error;
      });
      const current = await authorize();
      if (
        current.object.checksum !== file.checksum ||
        current.delegated?.reference.id !== delegated?.reference.id
      )
        throw new HandlerError('TOOL_SOURCE_CHANGED', '文档版本已变更', false);
      if (parsed instanceof DEntryVocationalInputError) throw parsed;
      const document = {
        source: delegated?.reference ?? {
          objectId: file.id,
          checksum: file.checksum,
        },
        ...parsed,
      };
      return officeFormat && args.pages
        ? boundVocationalOfficeDocument(document)
        : document;
    };
  }
  if (claim.tool === 'workspace.skill.read') {
    const args = dEntrySkillReadArguments.parse(input.arguments);
    const authorize = () =>
      db.begin((tx) =>
        withDEntryDataAction(
          tx,
          input,
          'workspace.skill.read',
          async (_task, { skills, readSkillAsset }) => {
            const skill = skills.find(
              ({ source }) => source.name === args.skill,
            );
            if (!skill)
              throw new DEntryVocationalInputError(
                '当前无法读取该技能。',
                'TOOL_SKILL_NOT_AVAILABLE',
                args.skill,
              );
            const resource = skill.source.resources.find(
              ({ path }) => path === args.path,
            );
            if (!resource)
              throw new DEntryVocationalInputError(
                '当前技能没有该资源路径。',
                'TOOL_SKILL_RESOURCE_NOT_FOUND',
                skill.source.name,
              );
            if (resource.bytes > 64_000)
              throw new DEntryVocationalInputError(
                '此资源超过 64,000 字节的读取上限，请选择较小的资源。',
                'TOOL_SKILL_RESOURCE_TOO_LARGE',
                skill.source.name,
              );
            return { skill, resource, readSkillAsset };
          },
          'read',
        ),
      );
    return async () => {
      const { skill, resource, readSkillAsset } = await authorize();
      const bytes = await readOfficialResource(
        skill.source,
        resource,
        readSkillAsset,
      );
      signal.throwIfAborted();
      const current = await authorize();
      if (
        current.skill.revision !== skill.revision ||
        current.resource.checksum !== resource.checksum
      )
        throw new HandlerError(
          'TOOL_SOURCE_CHANGED',
          '技能资源版本已变更',
          false,
        );
      return {
        skill: args.skill,
        path: args.path,
        checksum: resource.checksum,
        content: new TextDecoder('utf8', { fatal: true }).decode(bytes),
      };
    };
  }
  if (claim.tool === 'workspace.export.create')
    return async () => {
      let recovered: DEntryWorkspaceExportWitness | undefined;
      const { version, object } = await exportDEntryWorkspaceData(
        input,
        storageRoot,
        db,
        {
          ...options.workspaceExport,
          onRecovery(original) {
            recovered = original;
          },
        },
      ).catch((error: unknown) => {
        if (error instanceof ExportResultUnconfirmed) throw error;
        throw workspaceExportRejection(error) ?? error;
      });
      const result = {
        versionId: version.id,
        objectId: object.id,
        checksum: object.checksum,
        fileName: version.fileName,
        version: version.version,
        downloadUrl: managedFileDownloadUrl(object.id, {
          fileName: version.fileName,
        }),
      };
      return recovered &&
        (recovered.runId !== input.runId ||
          recovered.argumentsDigest !== claim.argumentsDigest)
        ? {
            kind: 'workspace-export-reconciled',
            message:
              recovered.argumentsDigest === claim.argumentsDigest
                ? '已核对原导出，原成果可在当前会话查看。'
                : '已核对原导出，成果可在原会话查看。本次新参数尚未执行。',
            original: result,
          }
        : result;
    };
  if (claim.tool === 'workspace.reconciliation.export') {
    const created = await createDEntryReconciliationExport(input, db);
    return () => exportDEntryReconciliation(created, storageRoot, db);
  }
  if (claim.tool === 'browser.run') {
    const created = await createDEntryBrowserRun(input, db);
    return async () => {
      const artifacts: {
        objectId: string;
        checksum: string | null;
        versionId: string;
      }[] = [];
      type CaptureFile = {
        part: 'snapshot' | 'screenshot';
        content: RenderedDEntryData;
      };
      let captures: CaptureFile[] = [];
      const result = await runDEntryBrowserOperation(
        created,
        signal,
        db,
        runManagedBrowserTask,
        {
          async preparePublication(capture, active) {
            captures = [
              {
                part: 'snapshot',
                content: {
                  bytes: capture.contentSnapshot.bytes,
                  mediaType: 'application/json',
                  format: 'json',
                  fileName: 'browser-snapshot.json',
                },
              },
            ];
            if (capture.screenshot)
              captures.push({
                part: 'screenshot',
                content: {
                  bytes: capture.screenshot.bytes,
                  mediaType: 'image/png',
                  format: 'png',
                  fileName: 'browser-screenshot.png',
                },
              });
            await stageDEntryNativeData(
              { ...input, signal: active },
              'browser.run',
              storage,
              captures,
              db,
            );
          },
          async publish(_result, tx) {
            for (const { part, content } of captures) {
              const artifact = await publishDEntryNativeData(
                tx,
                input,
                'browser.run',
                storage,
                async () => content,
                undefined,
                part,
                true,
              );
              artifacts.push({
                objectId: artifact.object.id,
                checksum: artifact.object.checksum,
                versionId: artifact.version.id,
              });
            }
          },
        },
      );
      if (
        result.status !== 'succeeded' ||
        !('result' in result) ||
        !result.result
      )
        return vocationalOperationStatus(result.operationId, result.status);
      const { finalUrl, title, text, actions, capturedAt } = result.result;
      const excerpt = text.slice(0, 12_000);
      const receipt = {
        operationId: result.operationId,
        status: 'succeeded',
        capturedAt,
        artifacts,
      };
      const content = managedBrowserUntrustedContent({
        url: finalUrl,
        title,
        text: excerpt,
        actions,
      });
      return Buffer.byteLength(JSON.stringify(content)) <= 100_000
        ? {
            ...receipt,
            content,
            contentTruncated: excerpt.length !== text.length,
          }
        : { ...receipt, contentTruncated: true };
    };
  }
  if (claim.tool === 'browser.workspace') {
    const args = dEntryBrowserWorkspaceArguments.parse(input.arguments);
    if (args.command === 'verify') {
      const created = await createDEntryBrowserRun(input, db);
      return () =>
        verifyDEntryStaticBrowser(created, storage, signal, db, options.cloud);
    }
    if (args.command === 'open') {
      const existing = await readDEntryContinuingBrowserWorkspace(input);
      if (existing) {
        return async () => {
          const workspace = await db.begin((transaction) =>
            readDEntryContinuingBrowserWorkspace({ ...input, transaction }),
          );
          if (!workspace) throw Error('BROWSER_CONTROL_CHANGED');
          return {
            workspace,
            executionLocation: 'cloud' as const,
            message:
              '当前会话已有云端浏览器。使用该工作区及当前 fence 继续观察或导航。用户接管时请等待交还。',
          };
        };
      }
      const created = await createDEntryBrowserRun(input, db);
      return () =>
        openDEntryBrowserWorkspace(
          created,
          storage,
          signal,
          db,
          options.browser,
        );
    }
    if (args.command === 'act') {
      const handoff = await readDEntryBrowserHandoff(input, db);
      if (handoff)
        return async () => {
          const current = await withRetryableTransaction(
            db,
            (transaction) =>
              readDEntryBrowserHandoff({ ...input, transaction }, db),
            {
              site: 'd_entry_sidebar_browser_handoff',
              signal,
              ...dEntryBrowserAdmissionRetry,
            },
          );
          if (!current) throw Error('BROWSER_CONTROL_CHANGED');
          if (await assertSidebarBrowserHandoff(current, input.workerId))
            return current;
          return {
            ...current,
            observation: null,
            message: '浏览器画面尺寸已更新，请使用当前 fence 重新观察页面。',
          };
        };
      const created = await createDEntryBrowserAction(input, db);
      return () => actDEntryBrowserWorkspace(created, input, storage, db);
    }
    if (args.command === 'close')
      return () => closeDEntryBrowserWorkspace(input, db);
    return () => listDEntryBrowserProfiles(input, db);
  }
  if (
    claim.tool === 'workspace.project' &&
    ProjectWorkspaceCommandSchema.safeParse(input.arguments).success
  )
    return async () =>
      qualifyArtifactDownloadUrls(
        await executeDEntryProjectWorkspace(input, storage, db),
      );
  if (
    claim.tool === 'workspace.project' &&
    ProjectServiceControlInputSchema.safeParse(input.arguments).success
  )
    return () => controlDEntryProjectService(input, storage, db);
  if (
    ['cloud.process.execute', 'python.execute', 'workspace.project'].includes(
      claim.tool,
    )
  ) {
    const created = await createDEntryCloudOperation(
      { ...input, storage },
      db,
    ).catch((error: unknown) => {
      if (error instanceof DEntryCloudOperationUnsettled) return error;
      throw error;
    });
    if (created instanceof DEntryCloudOperationUnsettled)
      return () =>
        Promise.resolve(
          vocationalOperationStatus(created.operationId, created.status),
        );
    if (
      'kind' in created.payload &&
      created.payload.arguments.background?.projectService
    )
      return async () => {
        try {
          return await startCloudProjectService(created, {
            storage,
            database: db,
            signal,
            ...(options.cloud ? { backend: options.cloud } : {}),
          });
        } catch (error) {
          if (error instanceof CloudProjectServiceStartError)
            return vocationalOperationStatus(
              error.operationId,
              error.result.status,
            );
          throw error;
        }
      };
    return async () => {
      const result = await runCloudCommandOperation(created, {
        storage,
        signal,
        database: db,
        ...(options.cloud ? { backend: options.cloud } : {}),
      });
      signal.throwIfAborted();
      if (
        result.status !== 'succeeded' ||
        !('cleanupConfirmed' in result) ||
        !result.cleanupConfirmed
      )
        return vocationalOperationStatus(
          result.operationId,
          result.status === 'succeeded' ? 'unknown' : result.status,
        );
      return {
        operationId: result.operationId,
        output: result.output,
        artifacts: result.artifacts,
      };
    };
  }
  throw new HandlerError(
    'TOOL_NOT_AVAILABLE',
    '此技能的受管工具暂不可用。',
    false,
  );
}
