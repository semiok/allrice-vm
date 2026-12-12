'use client';
import { useRef } from 'react';
import type { z } from 'zod';
import type { ReferenceLibraryOptionsSchema } from '@allrice/contracts';
import {
  useWorkbenchQuery,
  type WorkbenchQueryScope,
} from '@allrice/ui/workbench';
import type { EmployeePanelDataClient } from '../../lib/chatflow/employee-panel-data';
import { useEmployeePanelData } from './use-employee-panel-data';
import {
  getWorkbenchErrorStatus,
  PUBLICATION_OPTIONS_RESOURCE,
  useWorkbenchPanelQueryScope,
  WORKBENCH_OPTIONS_STALE_MS,
  WORKBENCH_PREVIEW_GC_MS,
} from './use-workbench-panel-query-scope';

export type ReferencePublicationOptions = z.infer<
  typeof ReferenceLibraryOptionsSchema
>;
type ReferencePublicationOptionsResult = {
  options?: ReferencePublicationOptions;
  error?: string;
};

/** Only the existing publication options are needed by a deliverable form.
 * The current viewer is a response identity check, never write ownership. */
export function useReferencePublicationOptions(props: {
  workspaceId: string;
  viewerId?: string;
  headers: Record<string, string>;
  active: boolean;
  dataClient?: EmployeePanelDataClient;
  supplied?: ReferencePublicationOptions;
  queryScope?: WorkbenchQueryScope;
  onAuthStatus?: (status: number) => void;
}): ReferencePublicationOptionsResult {
  const data = useEmployeePanelData(props);
  const scope = useWorkbenchPanelQueryScope({
    queryScope: props.queryScope,
    ownerKey: props.workspaceId,
    workspaceId: props.workspaceId,
    viewerId: props.viewerId,
    moduleId: 'workbench-files',
    headers: props.headers,
    dataClient: data,
  });
  const onAuthStatus = useRef(props.onAuthStatus);
  onAuthStatus.current = props.onAuthStatus;
  const enabled =
    props.active &&
    !!props.viewerId &&
    !(props.supplied?.workspaceId === props.workspaceId);
  const query = useWorkbenchQuery<ReferencePublicationOptions>(
    {
      resource: PUBLICATION_OPTIONS_RESOURCE,
      params: [props.workspaceId, props.viewerId ?? ''],
      staleTime: WORKBENCH_OPTIONS_STALE_MS,
      gcTime: WORKBENCH_PREVIEW_GC_MS,
      enabled,
      async read(signal) {
        try {
          const value = await data.publicationOptions(
            { workspaceId: props.workspaceId },
            signal,
          );
          if (
            value.viewerId !== props.viewerId ||
            value.options.workspaceId !== props.workspaceId
          ) {
            throw Error('Publication viewer changed');
          }
          return value.options;
        } catch (cause) {
          const status = getWorkbenchErrorStatus(cause);
          if (!signal.aborted && status === 401) {
            scope.denyLogin();
            onAuthStatus.current?.(401);
          } else if (!signal.aborted && (status === 403 || status === 404)) {
            // The BFF forwards wider access losses to the document owner.
            // A denial of just the options must not cancel the concurrent
            // deliverables catalog read (including its own denial response).
            scope.clearKeyData(
              PUBLICATION_OPTIONS_RESOURCE,
              props.workspaceId,
              props.viewerId ?? '',
            );
          }
          throw cause;
        }
      },
    },
    undefined,
    scope,
  );
  if (scope.signal.aborted) return { error: '无权访问' };
  if (props.supplied?.workspaceId === props.workspaceId) {
    return { options: props.supplied };
  }
  if (query.error) {
    return { error: '发布未完成，请重试。' };
  }
  return query.data ? { options: query.data } : {};
}
