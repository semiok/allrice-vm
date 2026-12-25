import { Button, StatusNotice } from '@allrice/ui/workbench';
import { VocationalCatalogSkeleton } from '../employee-vocational-industry';
import css from '../employee-vocational-catalog.module.css';
import { McpServiceDetailDialog } from './detail-dialog';
import { EmployeeVocationalMcpPanel } from './panel';
import type { useVocationalMcpServices } from './use-mcp-services';

type McpPanel = ReturnType<typeof useVocationalMcpServices>;

export function McpServiceFeedback({ mcp }: { mcp: McpPanel }) {
  if (mcp.selected || (!mcp.notice && !mcp.directoryError)) return null;
  return (
    <div className={css.peopleNotice}>
      <StatusNotice tone={mcp.directoryError ? 'danger' : 'neutral'}>
        {mcp.notice ?? mcp.unavailable}{' '}
        {mcp.refresh && (
          <Button variant="outline" onClick={mcp.refresh}>
            {mcp.directoryError ? '重试' : '刷新连接状态'}
          </Button>
        )}
      </StatusNotice>
    </div>
  );
}

export function McpServiceDirectory({ mcp }: { mcp: McpPanel }) {
  if (!mcp.directory)
    return mcp.directoryError ? null : (
      <VocationalCatalogSkeleton label="正在读取 MCP 服务" />
    );
  return (
    <EmployeeVocationalMcpPanel
      directory={mcp.directory}
      filter={mcp.filter}
      onFilter={mcp.setFilter}
      pending={mcp.pending}
      canManage={mcp.canManage}
      onConnect={mcp.connect}
      onDetails={mcp.openDetails}
    />
  );
}

export function McpServiceDialog({
  mcp,
  stageDraft,
}: {
  mcp: McpPanel;
  stageDraft?: (task: string) => boolean;
}) {
  const service = mcp.selected;
  if (!service) return null;
  const matrix = mcp.matrix(service);
  const failed = mcp.matrixFailed(service);
  return (
    <McpServiceDetailDialog
      key={service.appKey}
      service={service}
      employees={matrix?.status === 'active' ? matrix.employees : undefined}
      canManage={mcp.canManage}
      busy={mcp.pending !== undefined}
      loadingEmployees={!matrix && !failed}
      retryEmployees={failed ? () => mcp.refreshEmployees(service) : undefined}
      notice={mcp.notice ?? (mcp.directoryError ? mcp.unavailable : undefined)}
      onRefresh={mcp.refresh}
      onClose={mcp.closeDetails}
      returnFocus={mcp.returnFocus}
      onConnect={() => void mcp.connect(service)}
      onDisconnect={() => mcp.disconnect(service)}
      onExampleTask={stageDraft}
      onEmployeeChange={(ids, enabled, target) =>
        mcp.setEmployees(
          service,
          target === 'all'
            ? { scope: 'all', enabled }
            : { scope: 'selected', employeeInstanceIds: [...ids], enabled },
        )
      }
    />
  );
}
