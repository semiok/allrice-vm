'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { WorkbenchQueryScope } from '@allrice/ui/workbench';
import { isWorkbenchReadDeniedStatus } from './use-workbench-panel-query-scope';
import type { EmployeePanelDataClient } from '../../lib/chatflow/employee-panel-data';
import { savePanelDownload } from '../../lib/chatflow/employee-panel-data';
import { legacyEmployeePanelDataClient } from '../../lib/chatflow/employee-panel-data-legacy';

/** Absence keeps existing 3.x callers compatible. 4.0's data owner always
 * passes an explicit client, including its rejecting unbound client. */
export function useEmployeePanelData(props: {
  dataClient?: EmployeePanelDataClient;
  headers: Record<string, string>;
  viewerId?: string;
}) {
  const headerKey = JSON.stringify(props.headers);
  return useMemo(
    () =>
      props.dataClient ??
      legacyEmployeePanelDataClient(JSON.parse(headerKey), props.viewerId),
    [props.dataClient, headerKey, props.viewerId],
  );
}

export function useEmployeePanelDownload(
  client: EmployeePanelDataClient,
  scope: string,
  active: boolean,
  options?: {
    queryScope?: WorkbenchQueryScope;
    onDenied?: (cause: unknown) => void;
  },
) {
  const current = useRef({ client, scope, active, options });
  current.current = { client, scope, active, options };
  const operation = useRef<AbortController | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    setError('');
    return () => operation.current?.abort();
  }, [client, scope, active, options?.queryScope]);
  return {
    error,
    async download(
      read: (signal: AbortSignal) => Promise<Blob>,
      fileName: string,
      downloadOptions?: {
        onDenied?: (cause: unknown) => void;
      },
    ) {
      if (!active || options?.queryScope?.signal.aborted) return;
      operation.current?.abort();
      const controller = new AbortController();
      operation.current = controller;
      const owner = options?.queryScope;
      const revision = owner?.denialRevision;
      const scopeSignal = owner?.signal;
      const requestSignal = scopeSignal
        ? AbortSignal.any([controller.signal, scopeSignal])
        : controller.signal;
      const currentRequest = () =>
        !requestSignal.aborted &&
        current.current.options?.queryScope === owner &&
        current.current.active &&
        current.current.client === client &&
        current.current.scope === scope;
      const live = () => currentRequest() && owner?.denialRevision === revision;
      setError('');
      try {
        const bytes = await read(requestSignal);
        if (live()) savePanelDownload(bytes, fileName);
      } catch (cause) {
        // Broadcasting this rejection can itself advance the denial revision.
        const wasLive = live();
        if (!requestSignal.aborted && isWorkbenchReadDeniedStatus(cause)) {
          (downloadOptions?.onDenied ?? current.current.options?.onDenied)?.(
            cause,
          );
        }
        if (wasLive && currentRequest())
          setError(
            cause instanceof Error ? cause.message : '文件下载失败，请重试。',
          );
      }
    },
  };
}
