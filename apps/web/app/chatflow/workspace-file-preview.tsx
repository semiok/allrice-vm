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
import type { EmployeePanelDataClient } from '../../lib/chatflow/employee-panel-data';
import {
  useEmployeePanelData,
  useEmployeePanelDownload,
} from './use-employee-panel-data';
import type {
  WorkbenchDeliverable,
  EmployeeAccentColor,
  NativeDeliveryResolutionSchema,
} from '@allrice/contracts';
import type { z } from 'zod';
import {
  Button,
  StatusNotice,
  useWorkbenchQuery,
  type WorkbenchQueryScope,
} from '@allrice/ui/workbench';
import {
  IconPlusOutlineRegular,
  IconDownloadOutlineRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  NativeDocumentPreview,
  hasSourcePreview,
  hasNativeViewport,
  preloadNativePdfPreview,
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
import { WorkbenchFileToolbarActions } from './workbench-file-toolbar-actions';
import type { WorkbenchFileReferenceProps } from './use-workbench-file-reference';
import { useWorkbenchFileReference } from './use-workbench-file-reference';
import { WorkbenchPanelAlert } from './workbench-panel-alert';
import detail from './workbench-files-panel.module.css';
import { employeeAccentStyle } from './employee-navigation';
import { formatWorkbenchFileSize } from '../../lib/chatflow/file-size';
import { useWorkbenchFileFavorite } from './use-workbench-file-favorite';
import { WorkbenchIcon } from './workbench-modules';
import { useReferencePublicationOptions } from './use-reference-publication-options';
import {
  clearDeliverablesScopeOnDenial,
  getWorkbenchErrorStatus,
  isWorkbenchReadDeniedStatus,
  previewLruForScope,
  useWorkbenchPanelQueryScope,
  WORKBENCH_FILE_DETAIL_RESOURCE,
  WORKBENCH_FILE_PREVIEW_RESOURCE,
  WORKBENCH_LIST_GC_MS,
  WORKBENCH_LIST_STALE_MS,
  WORKBENCH_PREVIEW_GC_MS,
  WORKBENCH_PREVIEW_STALE_MS,
  type DeliverableDetailCacheEntry,
} from './use-workbench-panel-query-scope';

const accessDenied = (error: unknown) =>
  isWorkbenchReadDeniedStatus(error) ||
  (error instanceof Error &&
    'status' in error &&
    error.status === 409 &&
    'code' in error &&
    error.code === 'EMPLOYEE_INSTANCE_ARCHIVED');

class DeliverableDeniedError extends Error {
  status = 403;
  constructor() {
    super('无权访问');
    this.name = 'DeliverableDeniedError';
  }
}

/** An exact native delivery already passed the download authority gate. Its
 * preview can start while the directory supplies quoting and publication data. */
export function WorkbenchDeliverablePreview(props: {
  scope: string;
  viewerId?: string;
  objectId: string;
  workspaceId: string;
  tenantHeaders: Record<string, string>;
  active: boolean;
  dataClient?: EmployeePanelDataClient;
  queryScope?: WorkbenchQueryScope;
  initialDeliverable?: WorkbenchDeliverable;
  initialDeliverableDenialRevision?: number;
  resolvedPreviewFile?: z.infer<
    typeof NativeDeliveryResolutionSchema
  >['previewFile'];
  resolvedPreviewRevision?: number;
  employeeColors?: Record<string, EmployeeAccentColor | undefined>;
  onBack: () => void;
  headerAction?: ReactNode;
  renderFileHeaderAction?: (file: WorkbenchDeliverable) => ReactNode;
  onSource?: (sessionId: string) => void;
  onPublish?: (file: WorkbenchDeliverable) => void;
  onOpenPublication?: (publication: {
    sourceId: string;
    revisionId: string;
  }) => void;
  onAuthStatus?: (status: number) => void;
  onAccessDenied?: () => void;
  fileActions?: Pick<
    WorkbenchFileReferenceProps,
    'sessionId' | 'readOnly' | 'onUse' | 'onTemplate'
  >;
}) {
  const data = useEmployeePanelData({ ...props, headers: props.tenantHeaders });
  const queryScope = useWorkbenchPanelQueryScope({
    queryScope: props.queryScope,
    ownerKey: props.scope,
    workspaceId: props.workspaceId,
    viewerId: props.viewerId,
    moduleId: 'workbench-files',
    headers: props.tenantHeaders,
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
  const denialRevision = useSyncExternalStore(
    subscribeScope,
    () => queryScope.denialRevision,
    () => queryScope.denialRevision,
  );
  const onAuthStatusRef = useRef(props.onAuthStatus);
  onAuthStatusRef.current = props.onAuthStatus;
  const onAccessDeniedRef = useRef(props.onAccessDenied);
  onAccessDeniedRef.current = props.onAccessDenied;
  const key = `${props.scope}/${props.objectId}`;
  const [deniedKey, setDeniedKey] = useState<string | null>(null);
  const denied = deniedKey === key;
  const resolved =
    props.resolvedPreviewRevision === denialRevision
      ? props.resolvedPreviewFile
      : undefined;

  const forgetPreview = useCallback(
    (cause?: unknown) => {
      setDeniedKey(key);
      onAccessDeniedRef.current?.();
      clearDeliverablesScopeOnDenial(queryScope, {
        cause,
        onAuthStatus: onAuthStatusRef.current,
        objectId: props.objectId,
      });
    },
    [key, props.objectId, queryScope],
  );

  // Bind initialDeliverable validity to the denialRevision at open time so
  // evicted/denied previews never re-seed stale rows onto a rotated query key.
  const seedGuardRef = useRef<{
    scope: WorkbenchQueryScope;
    key: string;
    initialDeliverable: WorkbenchDeliverable | undefined;
    denialRevision: number;
  } | null>(null);
  if (
    !seedGuardRef.current ||
    seedGuardRef.current.scope !== queryScope ||
    seedGuardRef.current.key !== key ||
    seedGuardRef.current.initialDeliverable !== props.initialDeliverable
  ) {
    seedGuardRef.current = {
      scope: queryScope,
      key,
      initialDeliverable: props.initialDeliverable,
      denialRevision: props.initialDeliverableDenialRevision ?? denialRevision,
    };
  }
  const expectedSeedRevision =
    props.initialDeliverableDenialRevision ??
    seedGuardRef.current.denialRevision;

  const initialSeed = useMemo<DeliverableDetailCacheEntry | undefined>(() => {
    if (scopeAborted || denied) return undefined;
    if (!props.initialDeliverable) return undefined;
    if (props.initialDeliverable.objectId !== props.objectId) return undefined;
    if (denialRevision !== expectedSeedRevision) return undefined;
    return {
      file: props.initialDeliverable,
      quotable: false,
      publicationViewerId: props.viewerId,
    };
  }, [
    scopeAborted,
    denied,
    props.initialDeliverable,
    props.objectId,
    props.viewerId,
    denialRevision,
    expectedSeedRevision,
  ]);

  const detailRead = useMemo(
    () => ({
      resource: WORKBENCH_FILE_DETAIL_RESOURCE,
      params: [props.objectId],
      staleTime: WORKBENCH_LIST_STALE_MS,
      gcTime: WORKBENCH_LIST_GC_MS,
      async read(signal: AbortSignal): Promise<DeliverableDetailCacheEntry> {
        try {
          const catalog = await data.listDeliverables(
            { workspaceId: props.workspaceId, objectId: props.objectId },
            signal,
          );
          if (
            catalog.viewerId &&
            props.viewerId &&
            catalog.viewerId !== props.viewerId
          ) {
            throw Error('文件加载失败，请重新加载。');
          }
          const file = catalog.files.find(
            (entry) => entry.objectId === props.objectId,
          );
          if (!file) throw new DeliverableDeniedError();
          return {
            file,
            quotable: catalog.quotableFileIds.includes(file.objectId),
            publicationViewerId: catalog.viewerId,
          };
        } catch (cause) {
          if (!signal.aborted && getWorkbenchErrorStatus(cause) === 401) {
            clearDeliverablesScopeOnDenial(queryScope, {
              cause,
              onAuthStatus: onAuthStatusRef.current,
            });
          }
          throw cause;
        }
      },
    }),
    [data, props.objectId, props.viewerId, props.workspaceId, queryScope],
  );
  const [retry, setRetry] = useState(0);
  const visit = useMemo(
    () => ({ key, revision: denialRevision }),
    [key, denialRevision, detailRead, props.active, retry],
  );
  const [admission, setAdmission] = useState<{
    visit: typeof visit;
    accepted: boolean;
  }>();
  const currentAdmission = admission?.visit === visit ? admission : undefined;
  const canPreview =
    props.active && (!!resolved || currentAdmission?.accepted === true);
  const detailQuery = useWorkbenchQuery<DeliverableDetailCacheEntry>(
    {
      ...detailRead,
      initialData: initialSeed,
      initialDataUpdatedAt: initialSeed ? 0 : undefined,
      enabled: canPreview && !denied,
    },
    undefined,
    queryScope,
  );

  useEffect(() => {
    if (!denied && detailQuery.error && accessDenied(detailQuery.error)) {
      forgetPreview(detailQuery.error);
    }
  }, [denied, detailQuery.error, forgetPreview]);

  const wasActive = useRef(props.active);
  useEffect(() => {
    const reopened = props.active && !wasActive.current;
    wasActive.current = props.active;
    if (reopened && resolved && !denied && !detailQuery.error) {
      void detailQuery.refetch().catch(() => {});
    }
  }, [props.active, resolved, denied, detailQuery.error, detailQuery.refetch]);

  useEffect(() => {
    if (!props.active || resolved || denied || scopeAborted) return;
    const pending = new AbortController();
    const signal = AbortSignal.any([pending.signal, queryScope.signal]);
    const current = () =>
      !signal.aborted && queryScope.denialRevision === visit.revision;
    async function readProof() {
      const proof: {
        detail?: DeliverableDetailCacheEntry;
        signal?: AbortSignal;
      } = {};
      const detail = await queryScope.fetch({
        ...detailRead,
        staleTime: 0,
        async read(readSignal) {
          const fresh = await detailRead.read(readSignal);
          proof.detail = fresh;
          proof.signal = readSignal;
          return fresh;
        },
      });
      return proof.detail === detail && proof.signal?.aborted === false;
    }
    async function authorize() {
      // Keep the query scope's write ordering. Its result can be restored
      // from cache on cancellation, so admission needs this read's proof.
      if (!current()) return;
      let accepted = await readProof();
      if (!accepted && current()) accepted = await readProof();
      if (current()) setAdmission({ visit, accepted });
    }
    // React can dispose and restart mount effects in the same commit.
    queueMicrotask(() => {
      void authorize().catch((cause: unknown) => {
        if (!current()) return;
        if (accessDenied(cause)) forgetPreview(cause);
        else setAdmission({ visit, accepted: false });
      });
    });
    return () => pending.abort();
  }, [
    props.active,
    resolved,
    denied,
    scopeAborted,
    queryScope,
    detailRead,
    visit,
    forgetPreview,
  ]);

  useEffect(() => {
    if (!props.active) return;
    return () => {
      if (!queryScope.signal.aborted) {
        void queryScope
          .cancel(WORKBENCH_FILE_DETAIL_RESOURCE, props.objectId)
          .catch(() => {});
      }
    };
  }, [props.active, queryScope, props.objectId]);

  useEffect(() => {
    const changed = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          kind?: string;
          sourceScope?: unknown;
          objectId?: string;
        }>
      ).detail;
      // The writer already reconciles its own list and detail.
      if (
        detail?.kind === 'favorite' &&
        (detail.sourceScope === queryScope ||
          detail.objectId !== props.objectId)
      )
        return;
      if (!queryScope.signal.aborted) {
        void queryScope
          .revalidate(WORKBENCH_FILE_DETAIL_RESOURCE, props.objectId)
          .catch(() => {});
      }
    };
    window.addEventListener('allrice:workbench-files-changed', changed);
    return () =>
      window.removeEventListener('allrice:workbench-files-changed', changed);
  }, [queryScope, props.objectId]);

  const reloadMetadata = useCallback(() => {
    setDeniedKey(null);
    if (resolved) void detailQuery.refetch().catch(() => {});
    else setRetry((value) => value + 1);
  }, [resolved, detailQuery.refetch]);

  const metadataError =
    currentAdmission?.accepted === false ||
    (!!detailQuery.error && !accessDenied(detailQuery.error));
  const snapshot =
    canPreview && !scopeAborted && !denied ? detailQuery.data : undefined;
  const fileName = resolved?.fileName ?? snapshot?.file.fileName;

  if (!props.active) return null;
  if (
    scopeAborted ||
    denied ||
    (detailQuery.error && accessDenied(detailQuery.error))
  ) {
    return <StatusNotice className={detail.empty}>无权访问</StatusNotice>;
  }
  if (metadataError && !fileName) {
    return (
      <WorkbenchPanelAlert>
        预览加载失败{' '}
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={reloadMetadata}
        >
          重新加载
        </Button>
      </WorkbenchPanelAlert>
    );
  }
  if (!fileName) return <DocumentPreviewLoading />;
  return (
    <div
      className={reader.reader}
      data-document-id={snapshot?.file.artifact?.id ?? props.objectId}
    >
      <WorkspaceFilePreview
        key={key}
        {...props}
        headerAction={
          props.headerAction ??
          (snapshot && props.renderFileHeaderAction?.(snapshot.file))
        }
        queryScope={queryScope}
        ownerKey={props.scope}
        title={fileName}
        mediaType={resolved?.mediaType ?? snapshot?.file.mediaType}
        sizeBytes={resolved?.sizeBytes ?? snapshot?.file.sizeBytes}
        unified
        resolvedDelivery={!!resolved}
        deliverable={snapshot?.file}
        onPublish={
          snapshot && snapshot.publicationViewerId === props.viewerId
            ? props.onPublish
            : undefined
        }
        quotable={snapshot?.quotable}
        metadataError={metadataError}
        onReloadMetadata={reloadMetadata}
        onAccessDenied={forgetPreview}
        onAuthStatus={props.onAuthStatus}
      />
    </div>
  );
}

export function WorkspaceFilePreview(props: {
  sizeBytes?: number;
  objectId: string;
  ownerKey?: string;
  viewerId?: string;
  title: string;
  mediaType?: string;
  workspaceId: string;
  tenantHeaders: Record<string, string>;
  active?: boolean;
  dataClient?: EmployeePanelDataClient;
  queryScope?: WorkbenchQueryScope;
  unified?: boolean;
  resolvedDelivery?: boolean;
  deliverable?: WorkbenchDeliverable;
  employeeColors?: Record<string, EmployeeAccentColor | undefined>;
  quotable?: boolean;
  metadataError?: boolean;
  onReloadMetadata?: () => void;
  onAccessDenied?: (cause?: unknown) => void;
  onAuthStatus?: (status: number) => void;
  onBack?: () => void;
  headerAction?: ReactNode;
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
  const queryScope = useWorkbenchPanelQueryScope({
    queryScope: props.queryScope,
    ownerKey: props.ownerKey ?? props.workspaceId,
    workspaceId: props.workspaceId,
    viewerId: props.viewerId,
    moduleId: 'workbench-files',
    headers: props.tenantHeaders,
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
    () =>
      [
        props.objectId,
        props.title,
        props.unified ? 'workbench' : 'files',
      ] as const,
    [props.objectId, props.title, props.unified],
  );
  const download = useEmployeePanelDownload(
    data,
    `${props.ownerKey}/${props.workspaceId}/${props.objectId}`,
    props.active ?? true,
    { queryScope },
  );
  const [denied, setDenied] = useState(false);
  const [source, setSource] = useState(false);
  const [interactive, setInteractive] = useState(false);
  const onAccessDenied = props.onAccessDenied;
  const rejectPreview = useCallback(
    (error: unknown, signal: AbortSignal) => {
      if (!signal.aborted && accessDenied(error)) {
        if (getWorkbenchErrorStatus(error) === 401) {
          setDenied(true);
          if (onAccessDenied) {
            onAccessDenied(error);
          } else {
            clearDeliverablesScopeOnDenial(queryScope, {
              cause: error,
              onAuthStatus: onAuthStatusRef.current,
            });
          }
          return;
        }
        previewLru.delete(WORKBENCH_FILE_PREVIEW_RESOURCE, ...previewParams);
        setDenied(true);
        if (onAccessDenied) {
          onAccessDenied(error);
        } else {
          clearDeliverablesScopeOnDenial(queryScope, {
            cause: error,
            onAuthStatus: onAuthStatusRef.current,
            objectId: props.objectId,
          });
        }
      }
    },
    [onAccessDenied, previewLru, previewParams, props.objectId, queryScope],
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

  const baseUrl = props.unified ? '/api/v1/workbench/files' : '/api/v1/files';
  const base = `${baseUrl}/${encodeURIComponent(props.objectId)}`;
  const query = `?workspaceId=${encodeURIComponent(props.workspaceId)}&name=${encodeURIComponent(props.title)}`;
  const downloadUrl = `${base}/download${query}`;
  const previewActive = props.active !== false && !denied;

  useEffect(() => {
    setDenied(false);
    setSource(false);
    setInteractive(false);
  }, [props.objectId, props.title, props.workspaceId, props.unified]);

  const previewQuery = useWorkbenchQuery<ArtifactPreview>(
    {
      resource: WORKBENCH_FILE_PREVIEW_RESOURCE,
      params: previewParams,
      staleTime: WORKBENCH_PREVIEW_STALE_MS,
      gcTime: WORKBENCH_PREVIEW_GC_MS,
      enabled: previewActive,
      async read(signal) {
        try {
          if (props.resolvedDelivery)
            preloadNativePdfPreview(props.title, props.mediaType);
          const raw = props.dataClient
            ? await data.previewDeliverable(
                {
                  workspaceId: props.workspaceId,
                  objectId: props.objectId,
                  fileName: props.title,
                },
                signal,
              )
            : await workbenchJson(
                `${base}/preview${query}`,
                props.tenantHeaders,
                {
                  signal,
                },
              );
          return parseArtifactPreview(raw);
        } catch (cause) {
          rejectPreview(cause, signal);
          throw cause;
        }
      },
    },
    undefined,
    queryScope,
  );

  useEffect(() => {
    if (previewQuery.data && !queryScope.signal.aborted) {
      previewLru.touch(WORKBENCH_FILE_PREVIEW_RESOURCE, ...previewParams);
    }
  }, [previewQuery.data, queryScope, previewLru, previewParams]);

  const reloadPreview = useCallback(() => {
    setDenied(false);
    previewLru.delete(WORKBENCH_FILE_PREVIEW_RESOURCE, ...previewParams);
    void previewQuery.refetch().catch(() => {});
  }, [previewLru, previewParams, previewQuery.refetch]);

  const preview = denied ? null : (previewQuery.data ?? null);
  const error =
    !denied && previewQuery.error && !accessDenied(previewQuery.error)
      ? previewQuery.error instanceof Error
        ? previewQuery.error.message
        : '文件不可用，请刷新文件列表。'
      : '';

  const favorite = useWorkbenchFileFavorite({
    ownerKey: `${props.ownerKey ?? ''}/${props.objectId}`,
    viewerId: props.viewerId,
    workspaceId: props.workspaceId,
    headers: props.tenantHeaders,
    active: props.active ?? true,
    dataClient: props.dataClient,
    queryScope,
    onAuthStatus: props.onAuthStatus,
  });
  const reference = useWorkbenchFileReference({
    queryScope,
    onAuthStatus: props.onAuthStatus,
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
    queryScope,
    onAuthStatus: props.onAuthStatus,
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
      void favorite.setFavorite(
        props.objectId,
        !props.deliverable.favorite,
        props.deliverable,
        props.quotable,
        { optimistic: false },
      );
  };
  const toolResult = isToolResultFile(props.title, props.objectId);

  if (scopeAborted || denied)
    return <StatusNotice className={detail.empty}>无权访问</StatusNotice>;
  const deliveryLayout = !!props.deliverable || props.resolvedDelivery;
  const sizeBytes = props.sizeBytes ?? props.deliverable?.sizeBytes;
  const size =
    sizeBytes === undefined ? null : (
      <>
        <dt>文件大小</dt>
        <dd>{formatWorkbenchFileSize(sizeBytes)}</dd>
      </>
    );
  const footer = props.deliverable ? (
    <footer className={detail.detailFooter}>
      <dl className={detail.metadata}>
        {size}
        <dt>
          {props.deliverable.origin === 'business-deliverable'
            ? '员工交付'
            : '我的上传'}
        </dt>
        <dd>
          {props.deliverable.origin === 'business-deliverable' &&
          props.deliverable.sources[0] ? (
            <span className={detail.deliveryAuthor}>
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
            </span>
          ) : (
            '我'
          )}{' '}
          · {new Date(props.deliverable.createdAt).toLocaleString('zh-CN')}
        </dd>
        <dt>来自对话</dt>
        <dd>
          {props.deliverable.sources.length
            ? props.deliverable.sources.map((sourceItem) => (
                <Button
                  type="button"
                  variant="ghost"
                  size="inline"
                  className={detail.sourceLink}
                  key={sourceItem.sessionId}
                  onClick={() => props.onSource?.(sourceItem.sessionId)}
                >
                  {sourceItem.sessionTitle} ›
                </Button>
              ))
            : '—'}
        </dd>
      </dl>
      <div className={detail.detailActions}>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={detail.detailActionButton}
          startIcon={<IconPlusOutlineRegular size={16} />}
          disabled={quoteDisabled}
          onClick={quote}
        >
          引用到对话
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={detail.detailActionButton}
          startIcon={<IconDownloadOutlineRegular size={16} />}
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
          下载
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={`${detail.detailActionButton} ${detail.favoriteButton}`}
          startIcon={
            <WorkbenchIcon
              kind="star"
              filled={props.deliverable.favorite}
              size={16}
            />
          }
          aria-pressed={props.deliverable.favorite}
          disabled={favoriteDisabled}
          onClick={toggleFavorite}
        >
          {favoriteLabel}
        </Button>
        {props.onPublish && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={detail.detailActionButton}
            startIcon={<WorkbenchIcon kind="materials" size={16} />}
            disabled={publishDisabled}
            onClick={publish}
          >
            {publicationLabel}
          </Button>
        )}
      </div>
      {reference.notice && (
        <StatusNotice className={detail.notice}>
          {reference.notice}
        </StatusNotice>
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
  ) : deliveryLayout && size ? (
    <footer className={detail.detailFooter}>
      <dl className={detail.metadata}>{size}</dl>
    </footer>
  ) : undefined;
  const actionError = reference.error || download.error || favorite.error;
  const nativeViewport = hasNativeViewport(preview) && !source;
  const pdfFooter =
    deliveryLayout && !error && preview?.kind === 'pdf' && !source;
  const heading = (
    <>
      <DocumentToolbar
        key={deliveryLayout ? `${props.objectId}/${props.active}` : undefined}
        delivery={!!deliveryLayout}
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
            <StatusNotice className={detail.publicationNotice}>
              <WorkbenchIcon kind="materials" size={18} />
              <span>已添加为企业资料 · {audienceLabel}</span>
              {props.onOpenPublication && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={detail.publicationNoticeAction}
                  onClick={() => props.onOpenPublication?.(publication)}
                >
                  查看 ›
                </Button>
              )}
            </StatusNotice>
          )
        }
        downloadUrl={props.dataClient ? undefined : downloadUrl}
        onDownload={props.dataClient ? downloadFile : undefined}
        quickActions={
          deliveryLayout ? (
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
              queryScope={queryScope}
              onAuthStatus={props.onAuthStatus}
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
          ...(!deliveryLayout ? [{ id: 'refresh', label: '刷新文件' }] : []),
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
          if (id === 'refresh') reloadPreview();
          if (id === 'source') setSource((v) => !v);
          if (id === 'interactive') {
            setInteractive((value) => !value);
            setSource(false);
          }
        }}
      />
      {actionError && <WorkbenchPanelAlert>{actionError}</WorkbenchPanelAlert>}
      {(props.metadataError || error) && (
        <WorkbenchPanelAlert>
          {deliveryLayout ? '预览加载失败' : error}
          {deliveryLayout && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={
                props.metadataError ? props.onReloadMetadata : reloadPreview
              }
            >
              重新加载
            </Button>
          )}
        </WorkbenchPanelAlert>
      )}
    </>
  );
  const content = (
    <div
      className={`${reader.content} ${nativeViewport ? reader.officeContent : ''} ${deliveryLayout ? detail.deliveryPreview : ''} ${deliveryLayout && nativeViewport ? detail.deliveryViewport : ''} ${deliveryLayout ? documentPreviewPresentation(preview, source) : ''}`}
    >
      {preview ? (
        <>
          <NativeDocumentPreview
            active={props.active}
            preview={preview}
            fileName={props.title}
            pageUrl={props.dataClient ? undefined : `${base}/preview${query}`}
            readPage={props.dataClient ? readPage : undefined}
            headers={props.tenantHeaders}
            source={source}
            heading={pdfFooter ? heading : undefined}
            footer={pdfFooter ? footer : undefined}
            interactive={interactive}
            toolResult={toolResult}
            imageHorizontalInset={deliveryLayout ? 16 : undefined}
          />
          {deliveryLayout &&
            preview.kind === 'download_only' &&
            preview.retryable === true && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={reloadPreview}
              >
                重新加载
              </Button>
            )}
        </>
      ) : !error ? (
        <DocumentPreviewLoading />
      ) : null}
    </div>
  );
  return (
    <div
      className={`${reader.reader} ${deliveryLayout ? detail.deliveryDetail : ''}`}
      data-delivery-layout={deliveryLayout || undefined}
    >
      {deliveryLayout && props.onBack && (
        <DocumentBackButton
          label="交付成果"
          onClick={props.onBack}
          action={props.headerAction}
        />
      )}
      {deliveryLayout ? (
        <div className={detail.deliveryReadingArea}>
          {!pdfFooter && (
            <div className={detail.deliveryHeading}>{heading}</div>
          )}
          {content}
          {!pdfFooter && footer}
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
