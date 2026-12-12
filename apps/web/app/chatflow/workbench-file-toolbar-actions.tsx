'use client';

import {
  useWorkbenchPanelQueryScope,
  clearDeliverablesScopeOnDenial,
  isWorkbenchReadDeniedStatus,
} from './use-workbench-panel-query-scope';
import { useEffect, useRef, useState } from 'react';
import {
  IconContextInjectionOutlineRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { workbenchJson } from '../../lib/chatflow/workbench-model';
import { useEmployeePanelData } from './use-employee-panel-data';
import {
  WorkbenchFileActionsCatalogSchema,
  type WorkbenchFileActionsCatalog,
} from '../../lib/chatflow/workbench-file-actions';
import {
  useWorkbenchFileReference,
  type WorkbenchFileReferenceProps,
} from './use-workbench-file-reference';
import { ReferencePrepareStatus } from './reference-prepare-status';
import { DocumentToolbarButton } from './document-preview-controls';
import reader from './document-reader.module.css';

export function WorkbenchFileToolbarActions(
  props: WorkbenchFileReferenceProps & {
    objectId: string;
    fileName: string;
  },
) {
  const data = useEmployeePanelData(props);
  const [catalog, setCatalog] = useState<Pick<
    WorkbenchFileActionsCatalog,
    'files' | 'quotableFileIds'
  > | null>(null);
  const [revision, setRevision] = useState(0);
  const queryScope = useWorkbenchPanelQueryScope({
    ...props,
    ownerKey: props.workspaceId,
    moduleId: 'workbench-files',
    dataClient: data,
  });
  const onAuthStatus = useRef(props.onAuthStatus);
  onAuthStatus.current = props.onAuthStatus;
  const reference = useWorkbenchFileReference({ ...props, queryScope });
  const file = catalog?.files.find((f) => f.objectId === props.objectId);
  const legacyHeaders = props.dataClient
    ? undefined
    : JSON.stringify(props.headers);
  useEffect(() => {
    if (!props.active || queryScope.signal.aborted) return;
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, queryScope.signal]);
    const revision = queryScope.denialRevision;
    setCatalog(null);
    const query = new URLSearchParams({
      workspaceId: props.workspaceId,
      scope: 'all',
      query: props.fileName.slice(0, 200),
    });
    void (
      legacyHeaders === undefined
        ? data.listDeliverables(
            { workspaceId: props.workspaceId, objectId: props.objectId },
            signal,
          )
        : workbenchJson(
            '/api/v1/workbench/files?' + query,
            JSON.parse(legacyHeaders),
            {
              signal,
            },
          ).then(WorkbenchFileActionsCatalogSchema.parse)
    )
      .then((data) => {
        if (!signal.aborted && revision === queryScope.denialRevision)
          setCatalog(data);
      })
      .catch((cause) => {
        if (signal.aborted) return;
        if (isWorkbenchReadDeniedStatus(cause))
          clearDeliverablesScopeOnDenial(queryScope, {
            cause,
            objectId: props.objectId,
            onAuthStatus: onAuthStatus.current,
          });
        setCatalog(null);
      });
    return () => abort.abort();
  }, [
    props.objectId,
    props.fileName,
    props.workspaceId,
    queryScope,
    props.active,
    revision,
    data,
    legacyHeaders,
  ]);
  useEffect(() => {
    const changed = () => setRevision((n) => n + 1);
    window.addEventListener('allrice:workbench-files-changed', changed);
    return () =>
      window.removeEventListener('allrice:workbench-files-changed', changed);
  }, []);
  if (!props.active || queryScope.signal.aborted) return null;
  if (!file || !catalog) return null;
  return (
    <>
      {catalog.quotableFileIds.includes(file.objectId) && (
        <Tooltip label="引用文件" side="bottom" portal>
          <span className={reader.actionAnchor}>
            <DocumentToolbarButton
              aria-label="引用文件"
              onClick={() => void reference.useFile(file)}
              disabled={!!props.readOnly || reference.using !== null}
            >
              <IconContextInjectionOutlineRegular size={16} />
            </DocumentToolbarButton>
          </span>
        </Tooltip>
      )}
      {(reference.error || reference.notice) && (
        <span
          className={reader.actionNotice}
          role={reference.error ? 'alert' : 'status'}
        >
          {reference.error || reference.notice}
        </span>
      )}
      {reference.pending && (
        <ReferencePrepareStatus
          className={reader.actionNotice}
          fileName={reference.pending.reference.fileName}
          onCancel={reference.cancel}
        />
      )}
    </>
  );
}
