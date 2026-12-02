import {
  createDEntryBrowserRun,
  createDEntryBrowserAction,
  createDEntryCloudOperation,
  createDEntryReconciliationExport,
  controlDEntryProjectService,
  executeDEntryProjectWorkspace,
  getDatabase,
  listDEntryBrowserProfiles,
  readArtifactBytes,
  readDEntryOperationInputFile,
  readOfficialResource,
  readActiveOfficialSkills,
  withDEntryDataAction,
} from '@allrice/database';
import {
  ProjectWorkspaceCommandSchema,
  ProjectServiceControlInputSchema,
  UuidSchema,
} from '@allrice/contracts';
import { LocalStorageAdapter } from '@allrice/storage';
import { runDEntryBrowserOperation } from '../browser-control/d-entry-run.js';
import { verifyDEntryStaticBrowser } from '../browser-control/d-entry-static.js';
import {
  actDEntryBrowserWorkspace,
  closeDEntryBrowserWorkspace,
  openDEntryBrowserWorkspace,
} from '../browser-control/d-entry-workspace.js';
import type { startBrowserControlDriver } from '../browser-control/driver.js';
import { BrowserWorkspaceToolInputSchema } from '../browser-control/tool-input.js';
import {
  runCloudCommandOperation,
  startCloudProjectService,
} from '../cloud-runner/executor.js';
import type { CloudRunnerBackend } from '../cloud-runner/backend.js';
import { HandlerError } from '../errors.js';
import { exportDEntryWorkspaceData } from './handlers/delivery.js';
import { exportDEntryReconciliation } from './handlers/reconciliation.js';
import { managedBrowserUntrustedContent } from './managed-browser-input.js';
import { executeResearchTool } from './handlers/research.js';
import { maximumDocumentBytes, parseDocument } from '../document-reader.js';
import { z } from 'zod';

type Dispatch = () => Promise<unknown>;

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
    browser?: typeof startBrowserControlDriver;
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
    const args = z.record(z.string(), z.unknown()).parse(input.arguments);
    const authorize = () =>
      db.begin((tx) => withDEntryDataAction(tx, input, tool, async () => {}));
    return async () => {
      await authorize();
      const result = await executeResearchTool({
        name: tool,
        arguments: args,
        signal,
      });
      await authorize();
      return result.modelContent;
    };
  }
  if (claim.tool === 'workspace.document.read') {
    const args = z
      .strictObject({
        objectId: UuidSchema,
        maxCharacters: z.int().min(1_000).max(300_000).optional(),
        pages: z.array(z.int().min(1)).min(1).max(10).optional(),
        includeStructure: z.boolean().optional(),
        location: z.enum(['auto', 'cloud']).optional(),
      })
      .parse(input.arguments);
    const authorize = () =>
      db.begin((tx) =>
        withDEntryDataAction(tx, input, 'workspace.document.read', () =>
          readDEntryOperationInputFile(tx, claim.session, args),
        ),
      );
    return async () => {
      const file = await authorize();
      if (args.pages && file.mediaType !== 'application/pdf')
        throw new HandlerError(
          'TOOL_INPUT_INVALID',
          'pages 仅适用于 PDF 文档',
          false,
        );
      const bytes = await readArtifactBytes(
        storage,
        file,
        maximumDocumentBytes,
      );
      signal.throwIfAborted();
      const parsed = await parseDocument({
        bytes,
        mediaType: file.mediaType,
        fileName: file.id,
        maximumCharacters: Math.min(args.maxCharacters ?? 24_000, 24_000),
        pages: args.pages,
        includeStructure: args.includeStructure,
      });
      const current = await authorize();
      if (current.checksum !== file.checksum)
        throw new HandlerError('TOOL_SOURCE_CHANGED', '文档版本已变更', false);
      return {
        source: { objectId: file.id, checksum: file.checksum },
        ...parsed,
      };
    };
  }
  if (claim.tool === 'workspace.skill.read') {
    const args = z
      .strictObject({
        skill: z.string().min(1).max(128),
        path: z.string().min(1).max(512),
      })
      .parse(input.arguments);
    return () =>
      db.begin((tx) =>
        withDEntryDataAction(
          tx,
          input,
          'workspace.skill.read',
          async (_task, skills) => {
            const skill = skills.find(
              ({ source }) => source.name === args.skill,
            );
            const resource = skill?.source.resources.find(
              ({ path }) => path === args.path,
            );
            if (!skill || !resource || resource.bytes > 64_000)
              throw new HandlerError(
                'TOOL_SOURCE_CHANGED',
                '技能资源不可用',
                false,
              );
            const { read } = await readActiveOfficialSkills(
              {
                actor: { type: 'user', id: claim.session.personId },
                requestId: input.requestId,
                sessionId: claim.loginSessionId,
                organizationId: claim.session.organizationId,
                workspaceId: claim.session.workspaceId,
                authenticatedAt: '',
                memberships: [],
              },
              claim.session.employeeInstanceId,
              signal,
              tx,
            );
            const bytes = await readOfficialResource(
              skill.source,
              resource,
              read,
            );
            return {
              skill: args.skill,
              path: args.path,
              checksum: resource.checksum,
              content: new TextDecoder('utf8', { fatal: true }).decode(bytes),
            };
          },
        ),
      );
  }
  if (claim.tool === 'workspace.export.create')
    return () => exportDEntryWorkspaceData(input, storageRoot, db);
  if (claim.tool === 'workspace.reconciliation.export') {
    const created = await createDEntryReconciliationExport(input, db);
    return () => exportDEntryReconciliation(created, storageRoot, db);
  }
  if (claim.tool === 'browser.run') {
    const created = await createDEntryBrowserRun(input, db);
    return async () => {
      const result = await runDEntryBrowserOperation(created, signal, db);
      if (
        result.status !== 'succeeded' ||
        !('result' in result) ||
        !result.result
      )
        throw new HandlerError(
          result.physicallyStopped
            ? 'BROWSER_TASK_STOPPED'
            : 'BROWSER_CLOSE_UNCONFIRMED',
          '本次浏览操作没有可交付结果。请核对原操作状态。',
          false,
        );
      const { finalUrl, title, text, actions } = result.result;
      return {
        operationId: result.operationId,
        content: managedBrowserUntrustedContent({
          url: finalUrl,
          title,
          text,
          actions,
        }),
      };
    };
  }
  if (claim.tool === 'browser.workspace') {
    const args = BrowserWorkspaceToolInputSchema.parse(input.arguments);
    if (args.command === 'verify') {
      const created = await createDEntryBrowserRun(input, db);
      return () =>
        verifyDEntryStaticBrowser(created, storage, signal, db, options.cloud);
    }
    if (args.command === 'open') {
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
    return () => executeDEntryProjectWorkspace(input, storage, db);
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
    const created = await createDEntryCloudOperation({ ...input, storage }, db);
    if (
      'kind' in created.payload &&
      created.payload.arguments.background?.projectService
    )
      return () =>
        startCloudProjectService(created, {
          storage,
          database: db,
          signal,
          ...(options.cloud ? { backend: options.cloud } : {}),
        });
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
        throw new HandlerError(
          'CLOUD_RESULT_UNAVAILABLE',
          '本次执行没有可交付结果。请核对原操作回执。',
          false,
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
