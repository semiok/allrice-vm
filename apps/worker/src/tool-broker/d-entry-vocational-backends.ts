import {
  createDEntryBrowserRun,
  createDEntryBrowserAction,
  createDEntryCloudOperation,
  createDEntryReconciliationExport,
  controlDEntryProjectService,
  executeDEntryProjectWorkspace,
  getDatabase,
  listDEntryBrowserProfiles,
} from '@allrice/database';
import {
  ProjectWorkspaceCommandSchema,
  ProjectServiceControlInputSchema,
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
