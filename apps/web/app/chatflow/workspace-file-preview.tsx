'use client';
import { documentPreviewPresentation } from './document-preview-presentation';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { EmployeePanelDataClient } from '../../lib/chatflow/employee-panel-data';
import {
  useEmployeePanelData,
  useEmployeePanelDownload,
} from './use-employee-panel-data';
import type {
  WorkbenchDeliverable,
  EmployeeAccentColor,
} from '@allrice/contracts';
import {
  Button,
  IconPlusOutlineRegular,
  IconDownloadOutlineRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  NativeDocumentPreview,
  hasSourcePreview,
  hasNativeViewport,
} from './native-document-preview';
import {
  parseArtifactPreview,
  workbenchJson,
  type ArtifactPreview,
} from '../../lib/chatflow/workbench-model';
import { isToolResultFile } from '../../lib/chatflow/document-reader-model';
import { DocumentToolbar } from './document-reader';
import {
  DocumentBackButton,
  DocumentPreviewLoading,
  DocumentToolbarButton,
} from './document-preview-controls';
import { ReferencePrepareStatus } from './reference-prepare-status';
import reader from './document-reader.module.css';
import styles from './workbench.module.css';
import { WorkbenchFileToolbarActions } from './workbench-file-toolbar-actions';
import type { WorkbenchFileReferenceProps } from './use-workbench-file-reference';
import { useWorkbenchFileReference } from './use-workbench-file-reference';
import detail from './workbench-files-panel.module.css';
import { employeeAccentStyle } from './employee-navigation';
import { useWorkbenchFileFavorite } from './use-workbench-file-favorite';
import { WorkbenchIcon } from './workbench-modules';
import { useReferencePublicationOptions } from './use-reference-publication-options';

const accessDenied = (error: unknown) =>
  error instanceof Error &&
  'status' in error &&
  ([401, 403, 404].some((status) => status === error.status) ||
    (error.status === 409 &&
      'code' in error &&
      error.code === 'EMPLOYEE_INSTANCE_ARCHIVED'));

/** Used by business file cards as well as the owner directory. Resolve metadata
 * before the toolbar mounts, including when an old card points at a denied file. */
export function WorkbenchDeliverablePreview(props: {
  scope: string;
  viewerId?: string;
  objectId: string;
  workspaceId: string;
  tenantHeaders: Record<string, string>;
  active: boolean;
  dataClient?: EmployeePanelDataClient;
  employeeColors?: Record<string, EmployeeAccentColor | undefined>;
  onBack: () => void;
  onSource?: (sessionId: string) => void;
  onPublish?: (file: WorkbenchDeliverable) => void;
  onOpenPublication?: (publication: {
    sourceId: string;
    revisionId: string;
  }) => void;
  fileActions?: Pick<
    WorkbenchFileReferenceProps,
    'sessionId' | 'readOnly' | 'onUse' | 'onTemplate'
  >;
}) {
  const data = useEmployeePanelData({ ...props, headers: props.tenantHeaders });
  const key = `${props.scope}/${props.objectId}`;
  const [snapshot, setSnapshot] = useState<{
    key: string;
    client: EmployeePanelDataClient;
    file: WorkbenchDeliverable;
    quotable: boolean;
    publicationViewerId?: string;
  } | null>(null);
  const [failure, setFailure] = useState<{
    key: string;
    denied: boolean;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const loaded = useRef<{
    key: string;
    attempt: number;
    client: EmployeePanelDataClient;
  } | null>(null);
  const forgetPreview = useCallback(() => {
    loaded.current = null;
    setSnapshot(null);
    setFailure({ key, denied: true });
  }, [key]);
  useEffect(() => {
    const changed = () => setAttempt((n) => n + 1);
    window.addEventListener('allrice:workbench-files-changed', changed);
    return () =>
      window.removeEventListener('allrice:workbench-files-changed', changed);
  }, []);
  useEffect(() => {
    if (!props.active) {
      loaded.current = null;
      return;
    }
    if (
      loaded.current?.key === key &&
      loaded.current.attempt === attempt &&
      loaded.current.client === data
    )
      return;
    const abort = new AbortController();
    setSnapshot((prior) => (prior?.key === key ? prior : null));
    setFailure(null);
    void data
      .listDeliverables(
        { workspaceId: props.workspaceId, objectId: props.objectId },
        abort.signal,
      )
      .then((catalog) => {
        if (abort.signal.aborted) return;
        if (
          catalog.viewerId &&
          props.viewerId &&
          catalog.viewerId !== props.viewerId
        )
          throw Error('文件加载失败，请重新加载。');
        const file = catalog.files.find(
          (file) => file.objectId === props.objectId,
        );
        if (file) {
          loaded.current = { key, attempt, client: data };
          setSnapshot({
            key,
            client: data,
            file,
            quotable: catalog.quotableFileIds.includes(file.objectId),
            publicationViewerId: catalog.viewerId,
          });
        } else forgetPreview();
      })
      .catch((error) => {
        if (abort.signal.aborted) return;
        if (accessDenied(error)) forgetPreview();
        else setFailure({ key, denied: false });
      });
    return () => abort.abort();
  }, [
    key,
    props.workspaceId,
    props.objectId,
    props.tenantHeaders,
    props.active,
    attempt,
    data,
    forgetPreview,
  ]);
  if (
    failure?.key === key &&
    (failure.denied || snapshot?.key !== key || snapshot.client !== data)
  )
    return failure.denied ? (
      <p className={detail.empty}>无权访问</p>
    ) : (
      <p className={detail.error} role="alert">
        预览加载失败{' '}
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setAttempt((n) => n + 1)}
        >
          重新加载
        </Button>
      </p>
    );
  if (snapshot?.key !== key || snapshot.client !== data)
    return <DocumentPreviewLoading />;
  return (
    <div
      className={reader.reader}
      data-document-id={snapshot.file.artifact?.id ?? snapshot.file.objectId}
    >
      <WorkspaceFilePreview
        key={key}
        {...props}
        ownerKey={props.scope}
        title={snapshot.file.fileName}
        unified
        deliverable={snapshot.file}
        onPublish={
          snapshot.publicationViewerId === props.viewerId
            ? props.onPublish
            : undefined
        }
        quotable={snapshot.quotable}
        metadataError={failure?.key === key}
        onReloadMetadata={() => setAttempt((n) => n + 1)}
        onAccessDenied={forgetPreview}
      />
    </div>
  );
}

export function WorkspaceFilePreview(props: {
  objectId: string;
  ownerKey?: string;
  viewerId?: string;
  title: string;
  workspaceId: string;
  tenantHeaders: Record<string, string>;
  active?: boolean;
  dataClient?: EmployeePanelDataClient;
  unified?: boolean;
  deliverable?: WorkbenchDeliverable;
  employeeColors?: Record<string, EmployeeAccentColor | undefined>;
  quotable?: boolean;
  metadataError?: boolean;
  onReloadMetadata?: () => void;
  onAccessDenied?: () => void;
  onBack?: () => void;
  onSource?: (sessionId: string) => void;
  onPublish?: (file: WorkbenchDeliverable) => void;
  onOpenPublication?: (publication: {
    sourceId: string;
    revisionId: string;
  }) => void;
  fileActions?: Pick<
    WorkbenchFileReferenceProps,
    'sessionId' | 'readOnly' | 'onUse' | 'onTemplate'
  >;
}) {
  const data = useEmployeePanelData({ ...props, headers: props.tenantHeaders });
  const download = useEmployeePanelDownload(
    data,
    `${props.ownerKey}/${props.workspaceId}/${props.objectId}`,
    props.active ?? true,
  );
  const [denied, setDenied] = useState(false);
  const onAccessDenied = props.onAccessDenied;
  const rejectPreview = useCallback(
    (error: unknown, signal: AbortSignal) => {
      if (!signal.aborted && accessDenied(error)) {
        setPreview(null);
        setDenied(true);
        onAccessDenied?.();
      }
    },
    [onAccessDenied],
  );
  const readPage = useCallback(
    (page: { source: true; offset?: number }, signal: AbortSignal) =>
      data
        .previewDeliverable(
          {
            workspaceId: props.workspaceId,
            objectId: props.objectId,
            fileName: props.title,
            ...page,
          },
          signal,
        )
        .catch((error) => {
          rejectPreview(error, signal);
          throw error;
        }),
    [data, props.workspaceId, props.objectId, props.title, rejectPreview],
  );
  const downloadFile = () =>
    void download.download(
      (signal) =>
        data
          .downloadDeliverable(
            { workspaceId: props.workspaceId, objectId: props.objectId },
            signal,
          )
          .catch((error) => {
            rejectPreview(error, signal);
            throw error;
          }),
      props.title,
    );
  const [preview, setPreview] = useState<ArtifactPreview | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [source, setSource] = useState(false);
  const [interactive, setInteractive] = useState(false);
  const favorite = useWorkbenchFileFavorite({
    ownerKey: `${props.ownerKey ?? ''}/${props.objectId}`,
    viewerId: props.viewerId,
    workspaceId: props.workspaceId,
    headers: props.tenantHeaders,
    active: props.active ?? true,
    dataClient: props.dataClient,
  });
  const reference = useWorkbenchFileReference({
    workspaceId: props.workspaceId,
    sessionId: props.fileActions?.sessionId ?? null,
    headers: props.tenantHeaders,
    active: props.active ?? true,
    dataClient: props.dataClient,
    readOnly: props.fileActions?.readOnly,
    onUse: props.fileActions?.onUse,
    onTemplate: props.fileActions?.onTemplate,
  });
  const quote = () => {
    if (props.deliverable) void reference.useFile(props.deliverable);
  };
  const quoteDisabled =
    !props.quotable || !reference.canUse || reference.using !== null;
  const favoriteLabel = props.deliverable?.favorite ? '取消收藏' : '收藏';
  const publication = props.deliverable?.publication;
  const publicationOptions = useReferencePublicationOptions({
    workspaceId: props.workspaceId,
    viewerId: props.viewerId,
    headers: props.tenantHeaders,
    active: !!props.active && !!publication,
    dataClient: props.dataClient,
  }).options;
  const publicationLabel = publication ? '已添加为企业资料' : '添加为企业资料';
  const publishDisabled =
    !!publication || props.deliverable?.canPublishReference !== true;
  const publish = () => {
    if (props.deliverable && !publishDisabled)
      props.onPublish?.(props.deliverable);
  };
  const audienceLabel =
    publication?.audience.scope === 'company'
      ? '全公司'
      : publication?.audience.scope === 'personal'
        ? '仅自己'
        : publicationOptions?.departments
            ?.filter((department) =>
              publication?.audience.departmentIds.includes(department.id),
            )
            .map((department) => department.name)
            .join('、');
  const favoriteDisabled = favorite.disabled || !!favorite.using;
  const toggleFavorite = () => {
    if (props.deliverable)
      void favorite.setFavorite(props.objectId, !props.deliverable.favorite);
  };
  const toolResult = isToolResultFile(props.title, props.objectId);
  const baseUrl = props.unified ? '/api/v1/workbench/files' : '/api/v1/files';
  const base = `${baseUrl}/${encodeURIComponent(props.objectId)}`;
  const query = `?workspaceId=${encodeURIComponent(props.workspaceId)}&name=${encodeURIComponent(props.title)}`;
  const downloadUrl = `${base}/download${query}`;
  const previewActive = !props.dataClient || props.active !== false;
  useEffect(() => {
    if (!previewActive) return;
    const controller = new AbortController();
    setError('');
    setDenied(false);
    setPreview(null);
    setSource(false);
    setInteractive(false);
    void (
      props.dataClient
        ? data.previewDeliverable(
            {
              workspaceId: props.workspaceId,
              objectId: props.objectId,
              fileName: props.title,
            },
            controller.signal,
          )
        : workbenchJson(`${base}/preview${query}`, props.tenantHeaders, {
            signal: controller.signal,
          })
    )
      .then((value) => {
        if (!controller.signal.aborted) setPreview(parseArtifactPreview(value));
      })
      .catch((error) => {
        rejectPreview(error, controller.signal);
        if (!controller.signal.aborted)
          setError(
            error instanceof Error
              ? error.message
              : '文件不可用，请刷新文件列表。',
          );
      });
    return () => controller.abort();
  }, [
    base,
    query,
    props.tenantHeaders,
    attempt,
    data,
    props.dataClient,
    previewActive,
    props.workspaceId,
    props.objectId,
    props.title,
    rejectPreview,
  ]);
  if (denied) return <p className={detail.empty}>无权访问</p>;
  const footer = props.deliverable ? (
    <footer className={detail.detailFooter}>
      <dl className={detail.metadata}>
        <dt>
          {props.deliverable.origin === 'business-deliverable'
            ? '员工交付'
            : '我的上传'}
        </dt>
        <dd>
          {props.deliverable.origin === 'business-deliverable' &&
          props.deliverable.sources[0] ? (
            <>
              <span
                className={detail.employeeAvatar}
                style={employeeAccentStyle(
                  props.deliverable.sources[0]!.employeeName,
                  props.employeeColors?.[
                    props.deliverable.sources[0]!.employeeInstanceId
                  ],
                )}
                aria-hidden="true"
              >
                {Array.from(props.deliverable.sources[0]!.employeeName)[0]}
              </span>
              {props.deliverable.sources[0]!.employeeName}
            </>
          ) : (
            '我'
          )}{' '}
          · {new Date(props.deliverable.createdAt).toLocaleString('zh-CN')}
        </dd>
        <dt>来自对话</dt>
        <dd>
          {props.deliverable.sources.length
            ? props.deliverable.sources.map((source) => (
                <button
                  type="button"
                  className={detail.sourceLink}
                  key={source.sessionId}
                  onClick={() => props.onSource?.(source.sessionId)}
                >
                  {source.sessionTitle} ›
                </button>
              ))
            : '—'}
        </dd>
      </dl>
      <div className={detail.detailActions}>
        <button type="button" disabled={quoteDisabled} onClick={quote}>
          <IconPlusOutlineRegular size={18} />
          引用到对话
        </button>
        <button
          type="button"
          onClick={() => {
            if (props.dataClient) {
              downloadFile();
              return;
            }
            const a = document.createElement('a');
            a.href = downloadUrl;
            a.download = props.title;
            document.body.append(a);
            a.click();
            a.remove();
          }}
        >
          <IconDownloadOutlineRegular size={18} />
          下载
        </button>
        <button
          type="button"
          className={detail.favoriteButton}
          aria-pressed={props.deliverable.favorite}
          disabled={favoriteDisabled}
          onClick={toggleFavorite}
        >
          <WorkbenchIcon
            kind="star"
            filled={props.deliverable.favorite}
            size={18}
          />
          {favoriteLabel}
        </button>
        {props.onPublish && (
          <button type="button" disabled={publishDisabled} onClick={publish}>
            <WorkbenchIcon kind="materials" size={18} />
            {publicationLabel}
          </button>
        )}
      </div>
      {(reference.error ||
        download.error ||
        favorite.error ||
        props.metadataError ||
        reference.notice) && (
        <p
          role={
            reference.error ||
            download.error ||
            favorite.error ||
            props.metadataError
              ? 'alert'
              : 'status'
          }
          className={detail.notice}
        >
          {reference.error ||
            download.error ||
            favorite.error ||
            (props.metadataError ? '预览加载失败' : '') ||
            reference.notice}
          {props.metadataError && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={props.onReloadMetadata}
            >
              重新加载
            </Button>
          )}
        </p>
      )}
      {reference.pending && (
        <p>
          <ReferencePrepareStatus
            fileName={reference.pending.reference.fileName}
            onCancel={reference.cancel}
          />
        </p>
      )}
    </footer>
  ) : undefined;
  const nativeViewport = hasNativeViewport(preview) && !source;
  const pdfFooter =
    !!props.deliverable && !error && preview?.kind === 'pdf' && !source;
  const content = (
    <div
      className={`${reader.content} ${nativeViewport ? reader.officeContent : ''} ${props.deliverable ? detail.deliveryPreview : ''} ${props.deliverable && nativeViewport ? detail.deliveryViewport : ''} ${props.deliverable ? documentPreviewPresentation(preview, source) : ''}`}
    >
      {error ? (
        <p
          className={props.deliverable ? detail.previewError : styles.error}
          role="alert"
        >
          {props.deliverable ? '预览加载失败' : error}
          {props.deliverable && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setAttempt((n) => n + 1)}
            >
              重新加载
            </Button>
          )}
        </p>
      ) : preview ? (
        <>
          <NativeDocumentPreview
            active={props.active}
            preview={preview}
            fileName={props.title}
            pageUrl={props.dataClient ? undefined : `${base}/preview${query}`}
            readPage={props.dataClient ? readPage : undefined}
            headers={props.tenantHeaders}
            source={source}
            interactive={interactive}
            toolResult={toolResult}
            footer={pdfFooter ? footer : undefined}
            imageHorizontalInset={props.deliverable ? 16 : undefined}
          />
          {props.deliverable &&
            preview.kind === 'download_only' &&
            preview.retryable === true && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setAttempt((n) => n + 1)}
              >
                重新加载
              </Button>
            )}
        </>
      ) : (
        <DocumentPreviewLoading />
      )}
    </div>
  );
  return (
    <div
      className={`${reader.reader} ${props.deliverable ? detail.deliveryDetail : ''}`}
    >
      {props.deliverable && props.onBack && (
        <DocumentBackButton label="交付成果" onClick={props.onBack} />
      )}
      <DocumentToolbar
        key={
          props.deliverable ? `${props.objectId}/${props.active}` : undefined
        }
        delivery={!!props.deliverable}
        missingFonts={
          preview?.kind === 'pdf' ? preview.missingFonts : undefined
        }
        title={
          toolResult
            ? props.title.startsWith('tool-result-web-search-')
              ? '搜索资料'
              : '工具记录'
            : props.title
        }
        beforeActions={
          publication &&
          audienceLabel && (
            <div className={detail.publicationNotice}>
              <WorkbenchIcon kind="materials" size={18} />
              <span>已添加为企业资料 · {audienceLabel}</span>
              {props.onOpenPublication && (
                <button
                  type="button"
                  onClick={() => props.onOpenPublication?.(publication)}
                >
                  查看 ›
                </button>
              )}
            </div>
          )
        }
        downloadUrl={props.dataClient ? undefined : downloadUrl}
        onDownload={props.dataClient ? downloadFile : undefined}
        quickActions={
          props.deliverable ? (
            <Tooltip label="引用到对话" side="bottom" portal>
              <span>
                <DocumentToolbarButton
                  aria-label="引用到对话"
                  disabled={quoteDisabled}
                  onClick={quote}
                >
                  <IconPlusOutlineRegular size={16} />
                </DocumentToolbarButton>
              </span>
            </Tooltip>
          ) : props.fileActions ? (
            <WorkbenchFileToolbarActions
              {...props.fileActions}
              objectId={props.objectId}
              fileName={props.title}
              workspaceId={props.workspaceId}
              headers={props.tenantHeaders}
              active={props.active ?? true}
              dataClient={props.dataClient}
            />
          ) : undefined
        }
        trailingActions={
          props.deliverable ? (
            <>
              <Tooltip label={favoriteLabel} side="bottom" portal>
                <DocumentToolbarButton
                  className={detail.favoriteButton}
                  aria-label={favoriteLabel}
                  aria-pressed={props.deliverable.favorite}
                  disabled={favoriteDisabled}
                  onClick={toggleFavorite}
                >
                  <WorkbenchIcon
                    kind="star"
                    filled={props.deliverable.favorite}
                    size={16}
                    strokeWidth={1.5}
                  />
                </DocumentToolbarButton>
              </Tooltip>
              {props.onPublish && (
                <Tooltip label={publicationLabel} side="bottom" portal>
                  <span>
                    <DocumentToolbarButton
                      aria-label={publicationLabel}
                      disabled={publishDisabled}
                      onClick={publish}
                    >
                      <WorkbenchIcon
                        kind="materials"
                        size={16}
                        strokeWidth={1.5}
                      />
                    </DocumentToolbarButton>
                  </span>
                </Tooltip>
              )}
            </>
          ) : undefined
        }
        actions={[
          ...(!props.deliverable ? [{ id: 'refresh', label: '刷新文件' }] : []),
          ...(preview?.kind === 'html'
            ? [
                {
                  id: 'interactive',
                  label: interactive ? '切换静态网页' : '切换交互网页',
                },
              ]
            : []),
          ...(hasSourcePreview(preview)
            ? [{ id: 'source', label: source ? '查看预览' : '查看源文本' }]
            : []),
        ]}
        onAction={(id) => {
          if (id === 'refresh') setAttempt((n) => n + 1);
          if (id === 'source') setSource((v) => !v);
          if (id === 'interactive') {
            setInteractive((value) => !value);
            setSource(false);
          }
        }}
      />
      {props.deliverable ? (
        <div className={detail.deliveryReadingArea}>
          {content}
          {!pdfFooter && footer}
        </div>
      ) : (
        content
      )}
    </div>
  );
}
