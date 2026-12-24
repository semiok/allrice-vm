import { Button, StatusNotice } from '@allrice/ui/workbench';
import type { McpServiceEmployeesResponse } from '@allrice/contracts/mcp-services';
import { VocationalBindingSwitch } from '../employee-vocational-controls';
import css from '../employee-vocational-catalog.module.css';
import type { McpService } from './presentation';
import type { useVocationalMcpServices } from './use-mcp-services';

export function mcpEmployeeRows(
  mcp: ReturnType<typeof useVocationalMcpServices>,
  employeeId: string,
) {
  return mcp.activeServices.flatMap((service) => {
    const matrix = mcp.matrix(service);
    const binding = matrix?.employees.find(
      ({ employeeInstanceId }) => employeeInstanceId === employeeId,
    );
    return matrix?.status === 'active' && binding ? [{ service, binding }] : [];
  });
}

export function McpEmployeeBindings({
  mcp,
  employee,
  rows,
  disabled,
}: {
  mcp: ReturnType<typeof useVocationalMcpServices>;
  employee: { id: string; name: string };
  rows: readonly {
    service: McpService;
    binding: McpServiceEmployeesResponse['employees'][number];
  }[];
  disabled: boolean;
}) {
  const failed = mcp.activeServices.filter(mcp.matrixFailed);
  const reading = mcp.activeServices.some(
    (service) => !mcp.matrixFailed(service) && !mcp.matrix(service),
  );
  return (
    <>
      {rows.length > 0 && (
        <ul className={css.employeeBindings} data-vocational-employee-bindings>
          {rows.map(({ service, binding }) => (
            <li key={service.appKey}>
              <Button
                variant="ghost"
                className={css.bindingTitle}
                title={service.name}
                onClick={(event) =>
                  mcp.openDetails(service, event.currentTarget)
                }
              >
                <span className={css.bindingTitleText}>{service.name}</span>
              </Button>
              <VocationalBindingSwitch
                label={`${employee.name} · ${service.name}`}
                checked={binding.enabled}
                disabled={
                  disabled || !mcp.canManage || mcp.pending !== undefined
                }
                onChange={(enabled) =>
                  mcp.setEmployees(service, {
                    scope: 'selected',
                    employeeInstanceIds: [employee.id],
                    enabled,
                  })
                }
              />
            </li>
          ))}
        </ul>
      )}
      {reading && (
        <p className={css.muted} role="status">
          正在读取 MCP 员工配置…
        </p>
      )}
      {failed.length > 0 && (
        <StatusNotice tone="danger">
          部分 MCP 员工配置读取失败。{' '}
          <Button
            variant="outline"
            onClick={() => failed.forEach(mcp.refreshEmployees)}
          >
            重试
          </Button>
        </StatusNotice>
      )}
      {!rows.length && !reading && !failed.length && (
        <p className={css.muted}>当前员工暂无可分配的 MCP 服务。</p>
      )}
    </>
  );
}
