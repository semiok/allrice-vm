'use client';
import { documentPreviewPresentation } from './document-preview-presentation';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import {
  Button,
  useWorkbenchQuery,
  type WorkbenchQueryScope,
} from '@allrice/ui/workbench';
import type { EmployeePanelDataClient } from '../../lib/chatflow/employee-panel-data';
import {
  useEmployeePanelData,
  useEmployeePanelDownload,
} from './use-employee-panel-data';
import {
  parseArtifactPreview,
  workbenchJson,
  type ArtifactPreview,
} from '../../lib/chatflow/workbench-model';
import {
  NativeDocumentPreview,
  hasNativeViewport,
  hasSourcePreview,
} from './native-document-preview';
import { DocumentToolbar } from './document-reader';
import { DocumentPreviewLoading } from './document-preview-controls';
import css from './document-reader.module.css';
import { WorkbenchPanelAlert } from './workbench-panel-alert';
import detail from './workbench-files-panel.module.css';
import {
  clearMaterialsScopeOnDenial,
  isWorkbenchReadDeniedStatus,
  MATERIAL_PREVIEW_RESOURCE,
  previewLruForScope,
  useWorkbenchPanelQueryScope,
  WORKBENCH_PREVIEW_GC_MS,
  WORKBENCH_PREVIEW_STALE_MS,
} from './use-workbench-panel-query-scope';

export function ReferenceSnapshotPreview(props: {
  revisionId: string;
  title: string;
  workspaceId: string;
  headers: Record<string, string>;
  active: boolean;
  dataClient?: EmployeePanelDataClient;
  queryScope?: WorkbenchQueryScope;
  scopedDownload?: boolean;
  onReadFailure?: (cause: unknown) => void;
  onAuthStatus?: (status: number) => void;
  material?: {
    purpose: string;
    beforePreview?: ReactNode;
    footer: ReactNode;
    quickActions?: ReactNode;
    trailingActions?: ReactNode;
  };
}) {
  const data = useEmployeePanelData(props);
  const scope = `${props.workspaceId}/${props.revisionId}`;
  const queryScope = useWorkbenchPanelQueryScope({
    queryScope: props.queryScope,
    ownerKey: props.workspaceId,
    workspaceId: props.workspaceId,
    moduleId: 'enterprise-materials',
    headers: props.headers,
    dataClient: data,
  });
  const subscribeScope = useCallback(
    (listener: () => void) => queryScope.subscribe(listener),
    [queryScope],
  );
  const scopeAborted = useSyncExternalStore(
    subscribeScope,
    () => queryScope.signal.aborted,
    () => queryScope.signal.aborted,
  );
  const onAuthStatusRef = useRef(props.onAuthStatus);
  onAuthStatusRef.current = props.onAuthStatus;
  const previewLru = useMemo(
    () => previewLruForScope(queryScope),
    [queryScope],
  );
  const previewParams = useMemo(
    () => [props.revisionId, props.workspaceId] as const,
    [props.revisionId, props.workspaceId],
  );
  const download = useEmployeePanelDownload(data, scope, props.active, {
    queryScope,
  });
  const useScopedDownload = !!props.dataClient || !!props.scopedDownload;
  const [denial, setDenial] = useState<{
    owner: WorkbenchQueryScope;
    key: string;
  }>();
  const denied = denial?.owner === queryScope && denial.key === scope;
  useEffect(() => {
    setDenial((previous) =>
      previous?.owner === queryScope && previous.key === scope
        ? previous
        : undefined,
    );
  }, [queryScope, scope]);
  const onReadFailure = useCallback(
    (cause: unknown, signal: AbortSignal) => {
      if (signal.aborted) return;
      if (!isWorkbenchReadDeniedStatus(cause)) {
        props.onReadFailure?.(cause);
        return;
      }
      setDenial({ owner: queryScope, key: scope });
      if (props.onReadFailure) props.onReadFailure(cause);
      else
        clearMaterialsScopeOnDenial(queryScope, {
          cause,
          onAuthStatus: onAuthStatusRef.current,
          revisionId: props.revisionId,
        });
    },
    [props.onReadFailure, props.revisionId, scope, queryScope],
  );
  const readPage = useCallback(
    (page: { source: true; offset?: number }, signal: AbortSignal) =>
      data
        .previewMaterial(
          {
            workspaceId: props.workspaceId,
            revisionId: props.revisionId,
            ...page,
          },
          signal,
        )
        .catch((cause) => {
          onReadFailure(cause, signal);
          throw cause;
        }),
    [data, props.workspaceId, props.revisionId, onReadFailure],
  );
  const [source, setSource] = useState(false);
  useEffect(() => {
    setSource(false);
  }, [props.revisionId, props.workspaceId]);

  const base = `/api/v1/references/revisions/${encodeURIComponent(props.revisionId)}`,
    query = '?workspaceId=' + encodeURIComponent(props.workspaceId);

  const previewQuery = useWorkbenchQuery<ArtifactPreview>(
    {
      resource: MATERIAL_PREVIEW_RESOURCE,
      params: previewParams,
      staleTime: WORKBENCH_PREVIEW_STALE_MS,
      gcTime: WORKBENCH_PREVIEW_GC_MS,
      enabled: props.active && !denied,
      async read(signal) {
        try {
          const raw = props.dataClient
            ? await data.previewMaterial(
                {
                  workspaceId: props.workspaceId,
                  revisionId: props.revisionId,
                },
                signal,
              )
            : await workbenchJson(base + '/preview' + query, props.headers, {
                signal,
              });
          return parseArtifactPreview(raw);
        } catch (cause) {
          onReadFailure(cause, signal);
          throw cause;
        }
      },
    },
    undefined,
    queryScope,
  );

  useEffect(() => {
    if (previewQuery.data && !queryScope.signal.aborted) {
      previewLru.touch(MATERIAL_PREVIEW_RESOURCE, ...previewParams);
    }
  }, [previewQuery.data, queryScope, previewLru, previewParams]);

  const reloadPreview = useCallback(() => {
    void previewQuery.refetch().catch(() => {});
  }, [previewQuery.refetch]);

  const preview = previewQuery.data ?? null;
  const error = previewQuery.error
    ? previewQuery.error instanceof Error
      ? previewQuery.error.message
      : '此资料版本暂不可用。'
    : '';

  if (scopeAborted || denied) return <p className={detail.empty}>无权访问</p>;

  const nativeViewport = hasNativeViewport(preview) && !source;
  const pdfFooter = !!props.material && preview?.kind === 'pdf' && !source;
  const heading = (
    <>
      <DocumentToolbar
        key={base}
        delivery={!!props.material}
        description={props.material?.purpose}
        title={props.title}
        downloadUrl={useScopedDownload ? undefined : base + '/download' + query}
        onDownload={
          useScopedDownload
            ? () =>
                void download.download(
                  (signal) =>
                    data
                      .downloadMaterial(
                        {
                          workspaceId: props.workspaceId,
                          revisionId: props.revisionId,
                        },
                        signal,
                      )
                      .catch((cause) => {
                        onReadFailure(cause, signal);
                        throw cause;
                      }),
                  props.title,
                )
            : undefined
        }
        missingFonts={
          preview?.kind === 'pdf' ? preview.missingFonts : undefined
        }
        quickActions={props.material?.quickActions}
        trailingActions={props.material?.trailingActions}
        actions={[
          ...(!props.material ? [{ id: 'refresh', label: '刷新资料' }] : []),
          ...(hasSourcePreview(preview)
            ? [{ id: 'source', label: source ? '查看预览' : '查看源文本' }]
            : []),
        ]}
        onAction={(id) => {
          if (id === 'refresh') reloadPreview();
          if (id === 'source') setSource((v) => !v);
        }}
      />
      {download.error && (
        <WorkbenchPanelAlert>{download.error}</WorkbenchPanelAlert>
      )}
      {error && (
        <WorkbenchPanelAlert>
          {props.material ? '预览加载失败' : error}
          {props.material && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={reloadPreview}
            >
              重新加载
            </Button>
          )}
        </WorkbenchPanelAlert>
      )}
      {props.material?.beforePreview}
    </>
  );
  const content = (
    <div
      className={`${css.content} ${nativeViewport ? css.officeContent : ''} ${props.material ? detail.deliveryPreview : ''} ${props.material && nativeViewport ? detail.deliveryViewport : ''} ${props.material ? documentPreviewPresentation(preview, source) : ''}`}
    >
      {preview ? (
        <NativeDocumentPreview
          active={props.active}
          preview={preview}
          fileName={props.title}
          pageUrl={props.dataClient ? undefined : base + '/preview' + query}
          readPage={props.dataClient ? readPage : undefined}
          headers={props.headers}
          source={source}
          heading={pdfFooter ? heading : undefined}
          footer={pdfFooter ? props.material?.footer : undefined}
        />
      ) : !error ? (
        <DocumentPreviewLoading
          label={props.material ? undefined : '正在读取资料版本…'}
        />
      ) : null}
    </div>
  );
  return (
    <div
      className={`${css.reader} ${props.material ? detail.deliveryDetail : ''}`}
      data-delivery-layout={!!props.material || undefined}
    >
      {props.material ? (
        <div className={detail.deliveryReadingArea}>
          {!pdfFooter && (
            <div className={detail.deliveryHeading}>{heading}</div>
          )}
          {content}
          {!pdfFooter && props.material.footer}
        </div>
      ) : (
        <>
          {heading}
          {content}
        </>
      )}
    </div>
  );
}
