'use client';

import { useEffect, useRef, useState } from 'react';
import type { WorkbenchDeliverable } from '@allrice/contracts';
import type { WorkbenchQueryScope } from '@allrice/ui/workbench';
import type { EmployeePanelDataClient } from '../../lib/chatflow/employee-panel-data';
import { useEmployeePanelData } from './use-employee-panel-data';
import {
  applyDeliverableFavoriteToScope,
  beginDeliverableFavoriteWrite,
  clearDeliverablesScopeOnDenial,
  clearPendingDeliverableFavorite,
  getPendingDeliverableFavorites,
  getWorkbenchErrorStatus,
  isLatestDeliverableFavoriteWrite,
  isWorkbenchReadDeniedStatus,
  WORKBENCH_FILE_DETAIL_RESOURCE,
  WORKBENCH_FILES_RESOURCE,
} from './use-workbench-panel-query-scope';

interface PendingOptimisticFavorite {
  generation: number;
  scopeWriteSeq: number;
  objectId: string;
  scope: WorkbenchQueryScope;
  rollback: () => Promise<void>;
}

function revalidateFavoriteScope(scope: WorkbenchQueryScope, objectId: string) {
  if (scope.signal.aborted) return;
  const lists = scope
    .revalidateResource(WORKBENCH_FILES_RESOURCE, {
      refetchType: 'active',
    })
    .catch(() => {});
  if (scope.getData(WORKBENCH_FILE_DETAIL_RESOURCE, objectId) !== undefined) {
    void scope
      .revalidate(WORKBENCH_FILE_DETAIL_RESOURCE, objectId)
      .catch(() => {});
  }
  return lists;
}

function releasePendingOptimisticFavorite(
  pendingRef: { current: PendingOptimisticFavorite | null },
  reconcile: boolean,
) {
  const pending = pendingRef.current;
  if (!pending) return;
  pendingRef.current = null;
  const { scope, objectId, rollback } = pending;
  if (!isLatestDeliverableFavoriteWrite(scope, objectId, pending.scopeWriteSeq))
    return;
  void rollback()
    .then(() => {
      if (!reconcile) return;
      revalidateFavoriteScope(scope, objectId);
    })
    .catch(() => {});
}

/** A personal preference; the server independently checks the current actor and file. */
export function useWorkbenchFileFavorite(props: {
  ownerKey: string;
  viewerId?: string;
  workspaceId: string;
  headers: Record<string, string>;
  active: boolean;
  retainOnHide?: boolean;
  dataClient?: EmployeePanelDataClient;
  queryScope?: WorkbenchQueryScope;
  onAuthStatus?: (status: number) => void;
}) {
  const data = useEmployeePanelData(props);
  const key = `${props.ownerKey}/${props.workspaceId}/${props.viewerId ?? ''}`;
  const current = useRef({
    key,
    data,
    queryScope: props.queryScope,
    onAuthStatus: props.onAuthStatus,
  });
  current.current = {
    key,
    data,
    queryScope: props.queryScope,
    onAuthStatus: props.onAuthStatus,
  };
  const mounted = useRef(true);
  const request = useRef<{
    key: string;
    data: EmployeePanelDataClient;
    controller: AbortController;
  } | null>(null);
  const writeEpoch = useRef(0);
  const activeEpoch = useRef(0);
  const pendingOptimistic = useRef<PendingOptimisticFavorite | null>(null);
  const [state, setState] = useState({ key, data, using: '', error: '' });

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // When a workspace queryScope owns the PUT lifetime (Option 1), keep
      // in-flight favorite writes running across navigation into file detail
      // so the write settles cleanly against `scope.signal` and revalidates.
      if (!current.current.queryScope) {
        ++writeEpoch.current;
        ++activeEpoch.current;
        request.current?.controller.abort();
      }
    };
  }, []);

  useEffect(() => {
    const prev = request.current;
    const identityChanged =
      prev !== null && (prev.key !== key || prev.data !== data);
    if (identityChanged) {
      ++writeEpoch.current;
      ++activeEpoch.current;
      releasePendingOptimisticFavorite(pendingOptimistic, true);
      prev.controller.abort();
    }
    const controller =
      prev && !identityChanged && !prev.controller.signal.aborted
        ? prev.controller
        : new AbortController();
    request.current = { key, data, controller };
    setState({ key, data, using: '', error: '' });
  }, [key, data]);

  useEffect(() => {
    // Native KeepAlive keeps the write and optimistic projection together.
    // A standalone MET247 directory still releases its action on close.
    if (!props.active && !props.retainOnHide) {
      ++activeEpoch.current;
      releasePendingOptimisticFavorite(pendingOptimistic, false);
      setState((prior) =>
        prior.key === key && prior.using ? { ...prior, using: '' } : prior,
      );
    }
  }, [key, props.active, props.retainOnHide]);

  async function setFavorite(
    objectId: string,
    favorite: boolean,
    file?: WorkbenchDeliverable,
    quotable?: boolean,
    options?: { optimistic?: boolean },
  ) {
    if (!props.active || !props.viewerId) return;
    const scope = current.current.queryScope;
    if (scope?.signal.aborted) return;
    const controller =
        request.current?.key === key &&
        request.current.data === data &&
        !request.current.controller.signal.aborted
          ? request.current.controller
          : new AbortController(),
      generation = ++writeEpoch.current,
      startedActiveEpoch = activeEpoch.current,
      scopeWriteSeq = scope
        ? beginDeliverableFavoriteWrite(scope, objectId)
        : 0;
    request.current = { key, data, controller };
    const putSignal = scope
      ? AbortSignal.any([scope.signal, controller.signal])
      : controller.signal;
    setState({ key, data, using: objectId, error: '' });

    const useOptimistic = options?.optimistic !== false;
    let optimistic: { rollback(): Promise<void> } | undefined;
    if (useOptimistic && scope && !scope.signal.aborted) {
      try {
        optimistic = await applyDeliverableFavoriteToScope(scope, {
          objectId,
          favorite,
          file,
          quotable,
          writeSeq: scopeWriteSeq,
        });
        if (
          putSignal.aborted ||
          generation !== writeEpoch.current ||
          startedActiveEpoch !== activeEpoch.current ||
          !isLatestDeliverableFavoriteWrite(scope, objectId, scopeWriteSeq)
        ) {
          if (
            isLatestDeliverableFavoriteWrite(scope, objectId, scopeWriteSeq)
          ) {
            await optimistic.rollback().catch(() => {});
          }
          optimistic = undefined;
        } else {
          pendingOptimistic.current = {
            generation,
            scopeWriteSeq,
            objectId,
            scope,
            rollback: optimistic.rollback,
          };
        }
      } catch {
        optimistic = undefined;
      }
    }

    if (
      putSignal.aborted ||
      generation !== writeEpoch.current ||
      startedActiveEpoch !== activeEpoch.current ||
      (scope &&
        !isLatestDeliverableFavoriteWrite(scope, objectId, scopeWriteSeq))
    )
      return;

    const isStillActiveInstance = () =>
      mounted.current &&
      current.current.key === key &&
      current.current.data === data &&
      generation === writeEpoch.current;

    try {
      const result = await data.favorite(
        {
          workspaceId: props.workspaceId,
          objectId,
          body: { favorite },
        },
        putSignal,
      );
      if (pendingOptimistic.current?.generation === generation) {
        pendingOptimistic.current = null;
      }
      if (putSignal.aborted) return;
      const confirmed =
        result.viewerId === props.viewerId &&
        result.objectId === objectId &&
        result.favorite === favorite;
      if (scope) {
        if (!isLatestDeliverableFavoriteWrite(scope, objectId, scopeWriteSeq)) {
          // An earlier PUT may have committed last. Only reread the server,
          // never publish its value or disturb a newer optimistic write.
          if (confirmed && !getPendingDeliverableFavorites(scope).has(objectId))
            revalidateFavoriteScope(scope, objectId);
          if (isStillActiveInstance())
            setState({ key, data, using: '', error: '' });
          return;
        }
      } else if (!isStillActiveInstance()) {
        return;
      }
      if (!confirmed) throw Error('操作未完成，请重试。');
      if (scope && !scope.signal.aborted) {
        // A tab first loaded during the PUT still has its pre-commit list.
        // Keep its projection until the active list has reconciled.
        const lists = revalidateFavoriteScope(scope, objectId);
        if (optimistic) {
          void lists?.then(() => {
            if (
              isLatestDeliverableFavoriteWrite(scope, objectId, scopeWriteSeq)
            )
              clearPendingDeliverableFavorite(scope, objectId);
          });
        } else clearPendingDeliverableFavorite(scope, objectId);
      }
      if (isStillActiveInstance()) {
        setState({ key, data, using: '', error: '' });
      }
      if (scope ? !scope.signal.aborted : isStillActiveInstance()) {
        window.dispatchEvent(
          new CustomEvent('allrice:workbench-files-changed', {
            detail: {
              kind: 'favorite',
              objectId,
              favorite,
              sourceScope: scope,
            },
          }),
        );
      }
    } catch (cause) {
      const stillPending = pendingOptimistic.current?.generation === generation;
      if (stillPending) {
        pendingOptimistic.current = null;
      }
      const isLatestForScope = scope
        ? isLatestDeliverableFavoriteWrite(scope, objectId, scopeWriteSeq)
        : generation === writeEpoch.current;
      const denied = !putSignal.aborted && isWorkbenchReadDeniedStatus(cause);
      if (denied) {
        if (scope) {
          clearDeliverablesScopeOnDenial(scope, {
            cause,
            onAuthStatus: current.current.onAuthStatus,
            objectId,
          });
        } else if (getWorkbenchErrorStatus(cause) === 401) {
          current.current.onAuthStatus?.(401);
        }
      } else if (!putSignal.aborted) {
        if (optimistic && isLatestForScope) {
          await optimistic.rollback().catch(() => {});
        } else if (scope && !scope.signal.aborted && isLatestForScope) {
          clearPendingDeliverableFavorite(scope, objectId);
        }
        if (scope && !scope.signal.aborted && isLatestForScope) {
          revalidateFavoriteScope(scope, objectId);
        }
      }
      if (!putSignal.aborted && isStillActiveInstance())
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
    disabled:
      !props.viewerId || !props.active || !!props.queryScope?.signal.aborted,
    setFavorite,
  };
}
