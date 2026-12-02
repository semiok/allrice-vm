import {
  createDEntryBrowserRun,
  createDEntryCloudOperation,
  createDEntryReconciliationExport,
  executeDEntryProjectWorkspace,
  getDatabase,
} from '@allrice/database';
import { ProjectWorkspaceCommandSchema } from '@allrice/contracts';
import { LocalStorageAdapter } from '@allrice/storage';
import { runDEntryBrowserOperation } from '../browser-control/d-entry-run.js';
import { runCloudCommandOperation } from '../cloud-runner/executor.js';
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
  if (
    claim.tool === 'workspace.project' &&
    ProjectWorkspaceCommandSchema.safeParse(input.arguments).success
  )
    return () => executeDEntryProjectWorkspace(input, storage, db);
  if (
    ['cloud.process.execute', 'python.execute', 'workspace.project'].includes(
      claim.tool,
    )
  ) {
    const created = await createDEntryCloudOperation({ ...input, storage }, db);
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
