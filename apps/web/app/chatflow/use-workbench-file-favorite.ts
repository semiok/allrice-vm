'use client';

import { useEffect, useRef, useState } from 'react';
import type { WorkbenchDeliverable } from '@allrice/contracts';
import type { WorkbenchQueryScope } from '@allrice/ui/workbench';
import type { EmployeePanelDataClient } from '../../lib/chatflow/employee-panel-data';
import { useEmployeePanelData } from './use-employee-panel-data';
import {
  applyDeliverableFavoriteToScope,
  clearPendingDeliverableFavorite,
  previewLruForScope,
  WORKBENCH_FILE_DETAIL_RESOURCE,
  WORKBENCH_FILE_PREVIEW_RESOURCE,
  WORKBENCH_FILES_RESOURCE,
} from './use-workbench-panel-query-scope';

function isAccessDeniedError(cause: unknown): boolean {
  const status = (cause as { status?: number } | null | undefined)?.status;
  return status === 401 || status === 403 || status === 404;
}

/** A personal preference; the server independently checks the current actor and file. */
export function useWorkbenchFileFavorite(props: {
  ownerKey: string;
  viewerId?: string;
  workspaceId: string;
  headers: Record<string, string>;
  active: boolean;
  dataClient?: EmployeePanelDataClient;
  queryScope?: WorkbenchQueryScope;
}) {
  const data = useEmployeePanelData(props);
  const key = `${props.ownerKey}/${props.workspaceId}/${props.viewerId ?? ''}`;
  const current = useRef({ key, data, queryScope: props.queryScope });
  current.current = { key, data, queryScope: props.queryScope };
  const request = useRef<{
    key: string;
    data: EmployeePanelDataClient;
    controller: AbortController;
  } | null>(null);
  const writeEpoch = useRef(0);
  const activeEpoch = useRef(0);
  const pendingOptimistic = useRef<{
    generation: number;
    objectId: string;
    rollback: () => Promise<void>;
  } | null>(null);
  const [state, setState] = useState({ key, data, using: '', error: '' });
  useEffect(() => {
    const controller =
      request.current?.key === key &&
      request.current.data === data &&
      !request.current.controller.signal.aborted
        ? request.current.controller
        : new AbortController();
    request.current = { key, data, controller };
    ++writeEpoch.current;
    ++activeEpoch.current;
    pendingOptimistic.current = null;
    setState({ key, data, using: '', error: '' });
    return () => {
      ++writeEpoch.current;
      ++activeEpoch.current;
      pendingOptimistic.current = null;
      controller.abort();
    };
  }, [key, data]);
  useEffect(() => {
    if (!props.active) {
      ++activeEpoch.current;
      const pending = pendingOptimistic.current;
      if (pending) {
        pendingOptimistic.current = null;
        const scope = current.current.queryScope;
        if (scope && !scope.signal.aborted) {
          clearPendingDeliverableFavorite(scope, pending.objectId);
        }
        void pending.rollback().catch(() => {});
      }
      setState((prior) =>
        prior.key === key && prior.using ? { ...prior, using: '' } : prior,
      );
    }
  }, [key, props.active]);
  async function setFavorite(
    objectId: string,
    favorite: boolean,
    file?: WorkbenchDeliverable,
    quotable?: boolean,
    options?: { optimistic?: boolean },
  ) {
    if (!props.active || !props.viewerId) return;
    const controller =
        request.current?.key === key &&
        request.current.data === data &&
        !request.current.controller.signal.aborted
          ? request.current.controller
          : new AbortController(),
      generation = ++writeEpoch.current,
      startedActiveEpoch = activeEpoch.current;
    request.current = { key, data, controller };
    setState({ key, data, using: objectId, error: '' });

    const scope = current.current.queryScope;
    const useOptimistic = options?.optimistic !== false;
    let optimistic: { rollback(): Promise<void> } | undefined;
    if (useOptimistic && scope && !scope.signal.aborted) {
      try {
        optimistic = await applyDeliverableFavoriteToScope(scope, {
          objectId,
          favorite,
          file,
          quotable,
        });
        if (
          generation !== writeEpoch.current ||
          startedActiveEpoch !== activeEpoch.current
        ) {
          clearPendingDeliverableFavorite(scope, objectId);
          await optimistic.rollback().catch(() => {});
          optimistic = undefined;
        } else {
          pendingOptimistic.current = {
            generation,
            objectId,
            rollback: optimistic.rollback,
          };
        }
      } catch {
        optimistic = undefined;
      }
    }

    try {
      const result = await data.favorite(
        {
          workspaceId: props.workspaceId,
          objectId,
          body: { favorite },
        },
        controller.signal,
      );
      if (pendingOptimistic.current?.generation === generation) {
        pendingOptimistic.current = null;
      }
      if (
        controller.signal.aborted ||
        current.current.key !== key ||
        current.current.data !== data ||
        generation !== writeEpoch.current
      )
        return;
      if (
        result.viewerId !== props.viewerId ||
        result.objectId !== objectId ||
        result.favorite !== favorite
      )
        throw Error('操作未完成，请重试。');
      if (scope && !scope.signal.aborted) {
        clearPendingDeliverableFavorite(scope, objectId);
        void scope
          .revalidateResource(WORKBENCH_FILES_RESOURCE, {
            refetchType: 'active',
          })
          .catch(() => {});
      }
      setState({ key, data, using: '', error: '' });
      window.dispatchEvent(
        new CustomEvent('allrice:workbench-files-changed', {
          detail: { kind: 'favorite', objectId, favorite, sourceScope: scope },
        }),
      );
    } catch (cause) {
      const stillOwned = pendingOptimistic.current?.generation === generation;
      if (stillOwned) {
        pendingOptimistic.current = null;
      }
      if (optimistic && stillOwned) {
        await optimistic.rollback().catch(() => {});
      } else if (
        scope &&
        !scope.signal.aborted &&
        generation === writeEpoch.current
      ) {
        clearPendingDeliverableFavorite(scope, objectId);
      }
      if (
        !controller.signal.aborted &&
        scope &&
        !scope.signal.aborted &&
        isAccessDeniedError(cause)
      ) {
        scope.clearResourceData(WORKBENCH_FILES_RESOURCE);
        void scope
          .revalidateResource(WORKBENCH_FILES_RESOURCE, {
            refetchType: 'active',
          })
          .catch(() => {});
        void scope
          .evict(WORKBENCH_FILE_DETAIL_RESOURCE, objectId)
          .catch(() => {});
        scope.evictResource(WORKBENCH_FILE_PREVIEW_RESOURCE, {
          predicate: (params) => params[0] === objectId,
        });
        previewLruForScope(scope).deleteMatching(
          WORKBENCH_FILE_PREVIEW_RESOURCE,
          (params) => params[0] === objectId,
        );
      }
      if (
        !controller.signal.aborted &&
        current.current.key === key &&
        current.current.data === data &&
        generation === writeEpoch.current
      )
        setState({
          key,
          data,
          using: '',
          error:
            cause instanceof Error ? cause.message : '操作未完成，请重试。',
        });
    }
  }
  return {
    using: state.key === key && state.data === data ? state.using : '',
    error: state.key === key && state.data === data ? state.error : '',
    disabled: !props.viewerId || !props.active,
    setFavorite,
  };
}
