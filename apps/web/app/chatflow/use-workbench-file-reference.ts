'use client';

import { useEffect, useRef, useState } from 'react';
import {
  ReferenceRevisionSchema,
  type ReferenceRevision,
  type WorkbenchFile,
} from '@allrice/contracts';
import type { EmployeePanelDataClient } from '../../lib/chatflow/employee-panel-data';
import type { WorkbenchQueryScope } from '@allrice/ui/workbench';
import {
  useWorkbenchPanelQueryScope,
  clearDeliverablesScopeOnDenial,
  isWorkbenchReadDeniedStatus,
} from './use-workbench-panel-query-scope';
import { useEmployeePanelData } from './use-employee-panel-data';

export type WorkbenchFileReferenceProps = {
  workspaceId: string;
  sessionId: string | null;
  headers: Record<string, string>;
  active: boolean;
  dataClient?: EmployeePanelDataClient;
  queryScope?: WorkbenchQueryScope;
  onAuthStatus?: (status: number) => void;
  readOnly?: boolean;
  onUse?: (reference: ReferenceRevision) => void;
  onTemplate?: (reference: ReferenceRevision) => void;
};

/** The existing fixed-snapshot preparation, shared by the list and preview. */
export function useWorkbenchFileReference(props: WorkbenchFileReferenceProps) {
  const data = useEmployeePanelData(props);
  const queryScope = useWorkbenchPanelQueryScope({
    ...props,
    ownerKey: props.workspaceId,
    moduleId: 'workbench-files',
    dataClient: data,
  });
  const callbacks = useRef({ ...props, data, queryScope });
  callbacks.current = { ...props, data, queryScope };
  const current = () =>
    callbacks.current.data === data &&
    callbacks.current.queryScope === queryScope &&
    callbacks.current.workspaceId === props.workspaceId &&
    callbacks.current.sessionId === props.sessionId &&
    callbacks.current.active &&
    !callbacks.current.readOnly;
  const canUse =
    !queryScope.signal.aborted &&
    props.active &&
    !props.readOnly &&
    !!props.onUse;
  const [using, setUsing] = useState<string | null>(null);
  const [pending, setPending] = useState<{
    fileId: string;
    revision: number;
    scope: WorkbenchQueryScope;
    reference: ReferenceRevision;
  } | null>(null);
  const [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const requests = useRef(new Map<string, string>()),
    lifetime = useRef(0);
  const operation = useRef<AbortController | null>(null);
  useEffect(() => {
    lifetime.current++;
    setUsing(null);
    setPending(null);
    return () => {
      lifetime.current++;
      operation.current?.abort();
    };
  }, [props.workspaceId, props.sessionId, canUse, data, queryScope]);
  useEffect(() => {
    if (!canUse || !pending || pending.scope !== queryScope) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, queryScope.signal]);
    const stale = () =>
      signal.aborted ||
      !current() ||
      pending.revision !== queryScope.denialRevision;
    const finish = () => {
      setPending(null);
      setUsing(null);
    };
    const timer = setTimeout(() => {
      if (stale()) return finish();
      void data
        .readPreparedReference(
          {
            workspaceId: props.workspaceId,
            sourceId: pending.reference.sourceId,
            revisionId: pending.reference.revisionId,
          },
          signal,
        )
        .then((current) => {
          if (controller.signal.aborted) return;
          if (stale()) return finish();
          if (
            current.sourceId !== pending.reference.sourceId ||
            current.revisionId !== pending.reference.revisionId ||
            current.status !== 'active'
          )
            throw Error('所选文件的访问权限已变化，请重新选择。');
          if (current.processing === 'ready') {
            callbacks.current.onUse?.(current);
            setPending(null);
            setUsing(null);
            setNotice('');
          } else if (
            ['failed', 'unsupported', 'uploading'].includes(current.processing)
          ) {
            setPending(null);
            setUsing(null);
            setError(
              current.processing === 'unsupported'
                ? '这个文件暂不支持引用，请下载查看。'
                : '资料处理尚未完成，请稍后重试。',
            );
          } else setPending({ ...pending, reference: current });
        })
        .catch((error) => {
          if (!controller.signal.aborted) {
            if (isWorkbenchReadDeniedStatus(error))
              clearDeliverablesScopeOnDenial(queryScope, {
                cause: error,
                objectId: pending.fileId,
                onAuthStatus: callbacks.current.onAuthStatus,
              });
            setPending(null);
            setUsing(null);
            setError(
              error instanceof Error ? error.message : '操作未完成，请重试。',
            );
          }
        });
    }, 1500);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [pending, data, canUse, props.workspaceId, queryScope]);
  async function useFile(file: WorkbenchFile) {
    if (using || !canUse || !current() || queryScope.signal.aborted) return;
    if (file.reference?.companyTemplate) {
      props.onTemplate?.(file.reference);
      return;
    }
    setUsing(file.objectId);
    setError('');
    setNotice('');
    const generation = lifetime.current;
    const controller = new AbortController();
    operation.current = controller;
    const revision = queryScope.denialRevision;
    const signal = AbortSignal.any([controller.signal, queryScope.signal]);
    try {
      const requestId =
        requests.current.get(file.objectId) ?? crypto.randomUUID();
      requests.current.set(file.objectId, requestId);
      const raw = await data.captureReference(
        {
          workspaceId: props.workspaceId,
          objectId: file.objectId,
          requestId,
        },
        signal,
      );
      if (controller.signal.aborted || generation !== lifetime.current) return;
      if (
        !current() ||
        signal.aborted ||
        revision !== queryScope.denialRevision
      ) {
        setUsing(null);
        return;
      }
      const reference = ReferenceRevisionSchema.parse(
        (raw as { reference: unknown }).reference,
      );
      if (reference.processing === 'ready') {
        callbacks.current.onUse?.(reference);
        setUsing(null);
      } else if (['saved', 'processing'].includes(reference.processing))
        setPending({
          fileId: file.objectId,
          reference,
          revision,
          scope: queryScope,
        });
      else {
        setUsing(null);
        setError('这个文件暂不支持引用，请下载查看。');
      }
    } catch (error) {
      if (generation === lifetime.current) {
        if (isWorkbenchReadDeniedStatus(error))
          clearDeliverablesScopeOnDenial(queryScope, {
            cause: error,
            objectId: file.objectId,
            onAuthStatus: callbacks.current.onAuthStatus,
          });
        setUsing(null);
        setError(
          error instanceof Error ? error.message : '操作未完成，请重试。',
        );
      }
    }
  }
  return {
    canUse,
    using,
    pending,
    error,
    notice,
    useFile,
    cancel: () => {
      lifetime.current++;
      operation.current?.abort();
      setPending(null);
      setUsing(null);
    },
  };
}
