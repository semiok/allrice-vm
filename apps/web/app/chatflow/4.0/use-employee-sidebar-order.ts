'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import {
  EmployeeSidebarOrderSchema,
  type EmployeeSidebarOrder,
} from '@allrice/contracts';
import { beginEmployeePageWrite } from '../../../lib/d-entry/page-write-safety';
import { readJson } from '../chatflow-utils';
import type { Workspace } from '../chatflow-types';
import type { EmployeeSidebarManagement } from './employee-sidebar-management';

export function useEmployeeSidebarOrder(
  workspace: Workspace | null,
  management?: EmployeeSidebarManagement,
) {
  const revision = workspace?.employeeOrderRevision;
  const scope =
    workspace?.writable === true && management && revision !== undefined
      ? [
          management.scopeId,
          workspace.organizationId,
          workspace.workspaceId,
          workspace.viewerId,
        ].join('/')
      : '';
  const [receipt, setReceipt] = useState<{
    scope: string;
    order: EmployeeSidebarOrder;
  }>();
  const [notice, setNotice] = useState<{ scope: string; message: string }>();
  const [optimistic, setOptimistic] = useState<{
    scope: string;
    baseRevision: number;
    ids: string[];
  }>();
  const request = useRef<{ scope: string; controller: AbortController }>(null);
  useLayoutEffect(() => {
    setOptimistic((pending) =>
      pending?.scope === scope ? pending : undefined,
    );
    return () => {
      const pending = request.current;
      if (pending?.scope !== scope) return;
      request.current = null;
      pending.controller.abort();
    };
  }, [scope]);
  if (workspace?.writable !== true || !management || revision === undefined)
    return;
  const authoritative =
    receipt?.scope === scope && receipt.order.revision > revision
      ? receipt.order
      : {
          revision,
          employeeInstanceIds: workspace.employees.flatMap(({ instanceId }) =>
            instanceId ? [instanceId] : [],
          ),
        };

  const pending = optimistic?.scope === scope ? optimistic : undefined;
  return {
    ids:
      pending?.baseRevision === authoritative.revision
        ? pending.ids
        : authoritative.employeeInstanceIds,
    busy: pending !== undefined,
    notice: notice?.scope === scope ? notice.message : undefined,
    async move(id: string, target: string, position: 'before' | 'after') {
      if (request.current || id === target || management.lifetime?.aborted)
        return;
      const ids = authoritative.employeeInstanceIds.filter(
        (item) => item !== id,
      );
      const index = ids.indexOf(target);
      if (index < 0 || !authoritative.employeeInstanceIds.includes(id)) return;
      ids.splice(index + (position === 'after' ? 1 : 0), 0, id);
      const requestId = crypto.randomUUID();
      const controller = new AbortController();
      const current = { scope, controller };
      const move = { scope, baseRevision: authoritative.revision, ids };
      request.current = current;
      const signal = management.lifetime
        ? AbortSignal.any([management.lifetime, controller.signal])
        : controller.signal;
      setOptimistic(move);
      setNotice(undefined);
      let finish: ReturnType<typeof beginEmployeePageWrite>;
      try {
        signal.throwIfAborted();
        finish = beginEmployeePageWrite(document, requestId);
        const response = await fetch(
          '/api/v1/employee-instances/sidebar-order',
          {
            method: 'PATCH',
            headers: {
              ...management.headers,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              workspaceId: workspace.workspaceId,
              expectedRevision: authoritative.revision,
              employeeInstanceIds: ids,
            }),
            signal,
          },
        );
        finish?.(response.ok ? 'recorded' : response.status < 500);
        const order = EmployeeSidebarOrderSchema.parse(
          response.status === 409
            ? await response.json()
            : await readJson(response, {
                onAuthenticationRequired: management.onAuthenticationRequired,
              }),
        );
        if (signal.aborted) return;
        setReceipt({ scope, order });
        if (response.status === 409)
          setNotice({
            scope,
            message: '员工顺序已更新，请按当前顺序重新拖动。',
          });
        management.onDirectoryChanged?.();
      } catch (cause) {
        finish?.(false);
        if (signal.aborted) return;
        setNotice({
          scope,
          message:
            cause instanceof Error && cause.name !== 'ZodError'
              ? cause.message
              : '暂时无法确认员工顺序。',
        });
        management.onDirectoryChanged?.();
      } finally {
        if (request.current === current) request.current = null;
        setOptimistic((pending) => (pending === move ? undefined : pending));
      }
    },
  };
}

export type EmployeeSidebarOrderActions = NonNullable<
  ReturnType<typeof useEmployeeSidebarOrder>
>;
