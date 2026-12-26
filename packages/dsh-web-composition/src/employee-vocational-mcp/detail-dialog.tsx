import type { McpServiceEmployeesResponse } from '@allrice/contracts/mcp-services';
import { Button, StatusNotice } from '@allrice/ui/workbench';
import { IconChevronRightOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives';
import { useState } from 'react';
import { VocationalEmployeePicker } from '../employee-vocational-controls';
import { EmployeeVocationalDialog } from '../employee-vocational-dialog';
import css from '../employee-vocational-catalog.module.css';
import {
  mcpServiceIcon,
  mcpServiceSubtitle,
  type McpService,
} from './presentation';

export function McpServiceDetailDialog({
  service,
  employees,
  canManage = true,
  busy,
  loadingEmployees,
  retryEmployees,
  notice,
  onRefresh,
  onClose,
  returnFocus,
  onConnect,
  onDisconnect,
  onExampleTask,
  onEmployeeChange,
}: {
  service: McpService;
  employees?: McpServiceEmployeesResponse['employees'];
  canManage?: boolean;
  busy?: boolean;
  loadingEmployees?: boolean;
  retryEmployees?(): void;
  notice?: string;
  onRefresh?(): void;
  onClose(): void;
  returnFocus(): HTMLElement | null;
  onConnect(): void;
  onDisconnect(): Promise<boolean>;
  onExampleTask?(task: string): boolean;
  onEmployeeChange(
    ids: readonly string[],
    enabled: boolean,
    target: 'all' | 'selected',
  ): Promise<boolean>;
}) {
  const [confirmGeneration, setConfirmGeneration] = useState<number>();
  const [draftBlocked, setDraftBlocked] = useState(false);
  const active = service.status === 'active';
  const expired = service.status === 'expired';
  const bound = active || expired;
  const cleanupPending = service.remoteCleanupPending;

  if (confirmGeneration === service.connectionGeneration && bound) {
    return (
      <EmployeeVocationalDialog
        title={`断开${service.name}连接？`}
        icon={mcpServiceIcon(service)}
        size="confirm"
        blocked={busy}
        onClose={onClose}
        returnFocus={returnFocus}
        footer={
          <>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => setConfirmGeneration(undefined)}
            >
              取消
            </Button>
            <Button
              tone="danger"
              loading={busy}
              disabled={!canManage}
              onClick={async () => {
                const disconnected = await onDisconnect();
                if (disconnected) setConfirmGeneration(undefined);
              }}
            >
              确认断开
            </Button>
          </>
        }
      >
        <p>断开连接后，所有员工将暂停使用此服务。</p>
        {notice && <StatusNotice>{notice}</StatusNotice>}
      </EmployeeVocationalDialog>
    );
  }

  return (
    <EmployeeVocationalDialog
      title={service.name}
      description={mcpServiceSubtitle(service)}
      icon={mcpServiceIcon(service)}
      pluginDetail
      onClose={onClose}
      returnFocus={returnFocus}
      footer={
        <>
          {bound && (
            <Button
              variant="outline"
              disabled={!canManage || busy}
              onClick={() => setConfirmGeneration(service.connectionGeneration)}
            >
              断开连接
            </Button>
          )}
          <Button disabled={!canManage || busy} onClick={onConnect}>
            {bound || cleanupPending ? '重新授权' : '连接'}
          </Button>
        </>
      }
    >
      <p>{service.description}</p>
      {(expired || cleanupPending) && (
        <StatusNotice tone="warning">
          {expired
            ? service.appKey === 'feishu'
              ? '请重新授权飞书业务权限，员工才能使用飞书工具。'
              : '授权已过期，重新授权后员工可继续使用。'
            : '旧授权仍在清理中，你可以重新授权。'}
          {expired && cleanupPending && '旧授权仍在清理中。'}
        </StatusNotice>
      )}
      <h3>示例任务</h3>
      <div className={css.workflowExamples}>
        {service.exampleTasks.map((task) => (
          <Button
            key={task}
            variant="outline"
            className={css.workflowExample}
            disabled={!onExampleTask || busy}
            onClick={() => {
              if (onExampleTask?.(task)) onClose();
              else setDraftBlocked(true);
            }}
          >
            <span>{task}</span>
            <IconChevronRightOutlineRegular size={14} />
          </Button>
        ))}
      </div>
      {active && employees && (
        <>
          <VocationalEmployeePicker
            choices={employees.map(
              ({ employeeInstanceId, displayName, enabled }) => ({
                id: employeeInstanceId,
                label: displayName,
                checked: enabled,
              }),
            )}
            disabled={!canManage}
            busy={busy}
            commit={(ids, enabled, _receipt, target) =>
              onEmployeeChange(ids, enabled, target)
            }
          />
          <p className={css.pluginDetailGuide}>
            连接后默认全员启用，可按需关闭。
          </p>
        </>
      )}
      {active && loadingEmployees && <p role="status">正在读取员工配置…</p>}
      {active && retryEmployees && (
        <StatusNotice tone="danger">
          员工配置读取失败。{' '}
          <Button variant="outline" onClick={retryEmployees}>
            重试
          </Button>
        </StatusNotice>
      )}
      {notice && (
        <StatusNotice>
          {notice}{' '}
          {onRefresh && (
            <Button variant="outline" onClick={onRefresh}>
              刷新连接状态
            </Button>
          )}
        </StatusNotice>
      )}
      {draftBlocked && (
        <StatusNotice tone="danger">
          当前对话有草稿或正在提交，原输入已保留。
        </StatusNotice>
      )}
    </EmployeeVocationalDialog>
  );
}
