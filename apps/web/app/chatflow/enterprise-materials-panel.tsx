'use client';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { SearchField } from '../../components/search-field';
import { WorkbenchStrokeIcon } from '../../components/workbench-inline-icon';
import type { z } from 'zod';
import {
  ReferencePublicationQuerySchema,
  referenceImageMediaTypes,
  referenceImagePolicy,
  type ReferenceSearchCursorSchema,
  referenceSearchPolicy,
  supportsEmployeeMaterialVisual,
  type ReferenceLibraryOptionsSchema,
  type ReferenceRevision,
} from '@allrice/contracts';
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconButton,
  StatusNotice,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  useWorkbenchInfiniteQuery,
  type WorkbenchQueryScope,
} from '@allrice/ui/workbench';
import {
  IconLinkOutlineRegular,
  IconEllipsisOutlineRegular,
  IconEditOutlineRegular,
  IconTrashOutlineRegular,
  IconDownloadOutlineRegular,
  IconPlusOutlineRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  type MaterialsCatalogSchema,
  type EmployeePanelDataClient,
} from '../../lib/chatflow/employee-panel-data';
import {
  useEmployeePanelData,
  useEmployeePanelDownload,
} from './use-employee-panel-data';
import {
  ReferenceSelectionUnavailableError,
  referenceReadDenied,
} from '../../lib/chatflow/reference-selection';
import type { ReferenceDraft } from './reference-chips';
import { ReferenceSnapshotPreview } from './workbench-reference-preview';
import { WorkbenchIcon } from './workbench-modules';
import { WorkbenchFileIcon } from './workbench-file-icon';
import { WorkbenchPanelAlert } from './workbench-panel-alert';
import { WorkbenchListLoading } from './workbench-list-loading';
import {
  referencePublicationLink,
  clearReferencePublicationLocation,
} from './reference-publication-link';
import { ReferencePrepareStatus } from './reference-prepare-status';
import {
  DocumentBackButton,
  DocumentToolbarButton,
} from './document-preview-controls';
import files from './workbench-files-panel.module.css';
import css from './enterprise-materials-panel.module.css';
import nativeFiles from './dsh-upstream/files/FilesBody.module.css';
import { FileRow } from './dsh-upstream/files/FileRow';
import { formatFileListDate } from '../../lib/chatflow/file-list-date';
import { formatWorkbenchFileSize } from '../../lib/chatflow/file-size';
import {
  clearMaterialsScopeOnDenial,
  ENTERPRISE_MATERIALS_RESOURCE,
  getWorkbenchErrorStatus,
  isWorkbenchReadDeniedStatus,
  materialsQueryParams,
  useWorkbenchPanelQueryScope,
  WORKBENCH_LIST_GC_MS,
  WORKBENCH_LIST_STALE_MS,
} from './use-workbench-panel-query-scope';

export type ReferencePublicationOptions = z.infer<
  typeof ReferenceLibraryOptionsSchema
>;
export type ReferencePublicationManagementAction =
  'audience' | 'revoke' | 'delete';
type ReferenceLocation = { sourceId: string; revisionId: string };
type MaterialCursor = z.infer<typeof ReferenceSearchCursorSchema>;
type MaterialsCatalog = z.infer<typeof MaterialsCatalogSchema>;

const categories = {
  all: '全部',
  company: '全公司',
  departments: '部门',
  mine: '我的',
} as const;
type MaterialCategory = keyof typeof categories;

// A directory response can still list an unavailable immutable revision.
// Keep the refusal with the admitted workspace across filters and remounts.
const unavailableRevisions = new WeakMap<
  WorkbenchQueryScope,
  ReadonlySet<string>
>();

export function EnterpriseMaterialsPanel(props: {
  ownerKey: string;
  viewerId?: string;
  workspaceId: string;
  sessionId: string | null;
  headers: Record<string, string>;
  active: boolean;
  dataClient?: EmployeePanelDataClient;
  queryScope?: WorkbenchQueryScope;
  readOnly?: boolean;
  initialReference?: ReferenceLocation;
  onUse: (reference: ReferenceDraft) => void;
  onNotice?: (message: string) => void;
  onUpload?: (options: ReferencePublicationOptions) => void;
  onManage?: (
    reference: ReferenceRevision,
    action: ReferencePublicationManagementAction,
    options: ReferencePublicationOptions,
  ) => void;
  onAuthStatus?: (status: number) => void;
}) {
  const data = useEmployeePanelData(props);
  const identity = `${props.ownerKey}/${props.workspaceId}/${props.viewerId}/${props.sessionId ?? 'draft'}`;
  const queryScope = useWorkbenchPanelQueryScope({
    queryScope: props.queryScope,
    ownerKey: props.ownerKey,
    workspaceId: props.workspaceId,
    viewerId: props.viewerId,
    moduleId: 'enterprise-materials',
    headers: props.headers,
    dataClient: data,
  });
  const subscribeScope = useCallback(
    (listener: () => void) => queryScope.subscribe(listener),
    [queryScope],
  );
  const getDeniedRevisions = () =>
    queryScope.signal.aborted ? null : unavailableRevisions.get(queryScope);
  const deniedRevisions = useSyncExternalStore(
    subscribeScope,
    getDeniedRevisions,
    getDeniedRevisions,
  );
  const onAuthStatusRef = useRef(props.onAuthStatus);
  onAuthStatusRef.current = props.onAuthStatus;
  const download = useEmployeePanelDownload(data, identity, props.active, {
    queryScope,
  });
  const scopedDownload = !!props.dataClient || !!props.initialReference;
  const current = useRef(identity);
  current.current = identity;
  const currentClient = useRef(data);
  currentClient.current = data;
  const active = useRef(props.active);
  active.current = props.active;
  const onUse = useRef(props.onUse);
  onUse.current = props.onUse;
  const currentScope = useRef(queryScope);
  currentScope.current = queryScope;
  const inputAllowed = useRef(false);
  inputAllowed.current = props.active && !props.readOnly;
  const [category, setCategory] = useState<MaterialCategory>('all');
  const [query, setQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [selected, setSelected] = useState<ReferenceLocation | null>(
    props.initialReference ?? null,
  );
  const [action, setAction] = useState<{
    key: string;
    busy: string;
    quoting?: boolean;
    error: string;
    notice: string;
  }>({
    key: '',
    busy: '',
    error: '',
    notice: '',
  });
  const operation = useRef<AbortController | null>(null);
  const quoteOperation = useRef<AbortController | null>(null);
  const retryRequests = useRef(new Map<string, string>());
  const list = useRef<HTMLDivElement>(null);
  const savedScrollTop = useRef(0);
  const wasActive = useRef(props.active);
  const sourceId = props.initialReference?.sourceId;
  const revisionId = props.initialReference?.revisionId;
  const locatedSourceId =
    selected?.sourceId === sourceId && selected?.revisionId === revisionId
      ? sourceId
      : undefined;

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setDebouncedSearch('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedSearch(trimmed), 180);
    return () => window.clearTimeout(timer);
  }, [query]);

  const effectiveCategory: MaterialCategory = locatedSourceId
    ? 'all'
    : category;
  const effectiveSearch = locatedSourceId ? '' : debouncedSearch;
  const queryParams = useMemo(
    () =>
      materialsQueryParams(effectiveCategory, effectiveSearch, locatedSourceId),
    [effectiveCategory, effectiveSearch, locatedSourceId],
  );

  const filterIdentity = `${identity}/${effectiveCategory}/${effectiveSearch}/${locatedSourceId ?? ''}`;
  const prevFilterIdentity = useRef(filterIdentity);
  useLayoutEffect(() => {
    if (prevFilterIdentity.current !== filterIdentity) {
      prevFilterIdentity.current = filterIdentity;
      savedScrollTop.current = 0;
      if (list.current) list.current.scrollTop = 0;
    }
  }, [filterIdentity]);

  useLayoutEffect(() => {
    if (props.active && !wasActive.current && list.current) {
      list.current.scrollTop = savedScrollTop.current;
    }
    wasActive.current = props.active;
  }, [props.active]);

  const cancelQuote = useCallback(() => {
    const controller = quoteOperation.current;
    if (!controller) return;
    quoteOperation.current = null;
    controller.abort();
    if (operation.current === controller)
      setAction((prior) => ({ ...prior, busy: '', quoting: false }));
  }, []);

  const materialsQuery = useWorkbenchInfiniteQuery<
    MaterialsCatalog,
    MaterialCursor | null
  >(
    {
      resource: ENTERPRISE_MATERIALS_RESOURCE,
      params: queryParams,
      initialPageParam: null,
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
      staleTime: WORKBENCH_LIST_STALE_MS,
      gcTime: WORKBENCH_LIST_GC_MS,
      enabled: props.active && !!props.viewerId,
      async read(pageParam, signal) {
        const input = ReferencePublicationQuerySchema.parse({
          query: effectiveSearch,
          category: effectiveCategory,
          limit: 20,
          ...(locatedSourceId ? { sourceId: locatedSourceId } : {}),
          ...(pageParam ? { cursor: pageParam } : {}),
        });
        try {
          const value = await data.queryMaterials(
            { workspaceId: props.workspaceId, query: input },
            signal,
          );
          if (
            value.viewerId !== props.viewerId ||
            value.options.workspaceId !== props.workspaceId
          ) {
            throw Error('资料加载失败');
          }
          return value;
        } catch (cause) {
          if (!signal.aborted && isWorkbenchReadDeniedStatus(cause)) {
            cancelQuote();
            clearMaterialsScopeOnDenial(queryScope, {
              cause,
              onAuthStatus: onAuthStatusRef.current,
              excludeListParams: queryParams,
            });
          }
          throw cause;
        }
      },
    },
    queryScope,
  );

  const reload = useCallback(() => {
    if (queryScope.signal.aborted) return;
    void queryScope
      .revalidateResource(ENTERPRISE_MATERIALS_RESOURCE, {
        refetchType: 'active',
      })
      .catch(() => {});
    if (props.active && props.viewerId) {
      void materialsQuery.refetch().catch(() => {});
    }
  }, [queryScope, props.active, props.viewerId, materialsQuery.refetch]);

  const onResourceFailure = useCallback(
    (cause: unknown, failedRevisionId?: string) => {
      if (!referenceReadDenied(cause)) return;
      if (current.current === identity && currentClient.current === data)
        cancelQuote();
      if (getWorkbenchErrorStatus(cause) === 401) {
        clearMaterialsScopeOnDenial(queryScope, {
          cause,
          onAuthStatus: onAuthStatusRef.current,
        });
        setSelected(null);
        return;
      }
      if (current.current !== identity || currentClient.current !== data)
        return;
      // Always evict revoked cache and clear selection even when hidden via keep-alive.
      clearMaterialsScopeOnDenial(queryScope, {
        cause,
        onAuthStatus: onAuthStatusRef.current,
        revisionId: failedRevisionId,
      });
      setSelected(null);
      if (!active.current || queryScope.signal.aborted) return;
      setAction((prior) => ({
        ...prior,
        error: cause instanceof Error ? cause.message : '此资料版本暂不可用。',
      }));
      if (getWorkbenchErrorStatus(cause) === 404) reload();
    },
    [identity, data, queryScope, reload, cancelQuote],
  );

  const downloadFile = (r: ReferenceRevision) =>
    void download.download(async (signal) => {
      try {
        return await data.downloadMaterial(
          { workspaceId: props.workspaceId, revisionId: r.revisionId },
          signal,
        );
      } catch (cause) {
        if (!signal.aborted) onResourceFailure(cause, r.revisionId);
        throw cause;
      }
    }, r.fileName);

  useEffect(() => {
    setSelected(sourceId && revisionId ? { sourceId, revisionId } : null);
  }, [identity, sourceId, revisionId]);

  useEffect(() => {
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ kind?: string }>).detail;
      if (detail?.kind === 'favorite') return;
      if (!queryScope.signal.aborted) {
        void queryScope
          .revalidateResource(ENTERPRISE_MATERIALS_RESOURCE, {
            refetchType: 'active',
          })
          .catch(() => {});
      }
    };
    window.addEventListener('allrice:workbench-files-changed', onChanged);
    return () =>
      window.removeEventListener('allrice:workbench-files-changed', onChanged);
  }, [queryScope]);

  useEffect(() => {
    setAction((prior) =>
      prior.key === identity
        ? {
            ...prior,
            busy: '',
            quoting: false,
            notice: props.active ? prior.notice : '',
          }
        : { key: identity, busy: '', error: '', notice: '' },
    );
    return () => operation.current?.abort();
  }, [identity, props.active, data, queryScope]);

  useEffect(() => {
    if (props.readOnly) cancelQuote();
  }, [props.readOnly, cancelQuote]);

  const catalog = useMemo<MaterialsCatalog | null>(() => {
    if (materialsQuery.error) return null;
    const pages = materialsQuery.data?.pages;
    if (!pages?.length) return null;
    const latest = pages[pages.length - 1]!;
    return {
      ...latest,
      references: [
        ...new Map(
          pages.flatMap((p) => p.references).map((r) => [r.revisionId, r]),
        ).values(),
      ],
      matches: [
        ...new Map(
          pages
            .flatMap((p) => p.matches)
            .map((match) => [match.revisionId, match]),
        ).values(),
      ],
    };
  }, [materialsQuery.data, materialsQuery.error]);

  const queryDenied = useMemo(() => {
    if (!locatedSourceId) return false;
    if (revisionId && deniedRevisions?.has(revisionId)) return true;
    if (materialsQuery.error) {
      return isWorkbenchReadDeniedStatus(materialsQuery.error);
    }
    if (catalog) {
      return !catalog.references.some(
        (r) => r.sourceId === locatedSourceId && r.revisionId === revisionId,
      );
    }
    return false;
  }, [
    locatedSourceId,
    revisionId,
    deniedRevisions,
    materialsQuery.error,
    catalog,
  ]);

  const queryError = materialsQuery.error && !queryDenied ? '资料加载失败' : '';
  const loading =
    props.active &&
    ((!catalog && !queryError && !queryDenied && materialsQuery.isFetching) ||
      materialsQuery.isFetchingNextPage);

  const activeAction = action.key === identity ? action : null;
  const reference = selected
    ? catalog?.references.find(
        (r) =>
          r.sourceId === selected.sourceId &&
          r.revisionId === selected.revisionId &&
          !deniedRevisions?.has(r.revisionId) &&
          r.publication,
      )
    : undefined;
  const preparingReference = activeAction?.quoting ? activeAction.busy : null;
  const canManage = (r: ReferenceRevision) =>
    r.canMaintain &&
    r.publication?.publisherId === props.viewerId &&
    catalog?.viewerId === props.viewerId;
  const audienceLabel = (r: ReferenceRevision) => {
    const audience = r.publication!.audience;
    return audience.scope === 'personal'
      ? '仅自己'
      : audience.scope === 'company'
        ? '全公司'
        : audience.departmentIds
            .map(
              (id) =>
                catalog?.options.departments.find((d) => d.id === id)?.name,
            )
            .filter(Boolean)
            .join('、') || '指定部门';
  };
  const downloadUrl = (r: ReferenceRevision) =>
    `/api/v1/references/revisions/${r.revisionId}/download?workspaceId=${encodeURIComponent(props.workspaceId)}`;
  function quoteUnavailable(r: ReferenceRevision) {
    if (props.readOnly) return '当前会话为只读，暂不可引用到对话。';
    if (getDeniedRevisions()?.has(r.revisionId) || r.status !== 'active')
      return '当前资料已不可用，暂不可引用到对话。';
    if (
      r.publication &&
      r.processing !== 'uploading' &&
      r.canReference === true &&
      supportsEmployeeMaterialVisual(r)
    )
      return activeAction?.busy ? '当前操作完成后可引用。' : undefined;
    if (
      r.processing !== 'uploading' &&
      r.sizeBytes > referenceImagePolicy.maximumBytes &&
      (r.mediaType === 'application/pdf' ||
        referenceImageMediaTypes.some((type) => type === r.mediaType))
    )
      return '原件超过 20 MiB。请缩小图片或拆分 PDF 后重新发布。';
    switch (r.processing) {
      case 'unsupported':
        return '当前格式暂不支持全文检索，暂不可引用到对话。';
      case 'failed':
        return '资料处理失败，重新处理成功后可引用。';
      case 'uploading':
        return '资料正在上传，处理完成后可引用。';
      case 'saved':
      case 'processing':
        return '资料正在处理中，完成后可引用。';
      case 'ready':
        return activeAction?.busy ? '当前操作完成后可引用。' : undefined;
    }
  }

  async function quote(r: ReferenceRevision) {
    if (
      queryScope.signal.aborted ||
      quoteUnavailable(r) ||
      !props.active ||
      !props.viewerId
    )
      return;
    operation.current?.abort();
    const controller = new AbortController();
    operation.current = controller;
    quoteOperation.current = controller;
    const revision = queryScope.denialRevision;
    const signal = AbortSignal.any([controller.signal, queryScope.signal]);
    setAction({
      key: identity,
      busy: r.revisionId,
      quoting: true,
      error: '',
      notice: '',
    });
    try {
      const value = await data.selectMaterial(
        { workspaceId: props.workspaceId, revisionId: r.revisionId },
        signal,
      );
      if (
        signal.aborted ||
        currentClient.current !== data ||
        queryScope.denialRevision !== revision ||
        current.current !== identity ||
        !inputAllowed.current
      )
        return;
      if (
        value.canReference === false ||
        value.viewerId !== props.viewerId ||
        value.workspaceId !== props.workspaceId ||
        value.selection.sourceId !== r.sourceId ||
        value.selection.revisionId !== r.revisionId ||
        value.selection.revision !== r.revision ||
        value.selection.checksum !== r.checksum ||
        (r.manifestDigest !== undefined &&
          value.selection.digest !== r.manifestDigest)
      )
        throw Error('操作未完成，请重试。');
      if (
        signal.aborted ||
        currentScope.current !== queryScope ||
        queryScope.denialRevision !== revision
      )
        return;
      onUse.current({ ...value.selection, publication: r.publication });
      setAction({ key: identity, busy: '', error: '', notice: '' });
    } catch (cause) {
      if (
        signal.aborted ||
        currentScope.current !== queryScope ||
        currentClient.current !== data ||
        current.current !== identity ||
        !inputAllowed.current
      )
        return;
      if (cause instanceof ReferenceSelectionUnavailableError) {
        if (cause.referenceRevisionIds.includes(r.revisionId)) {
          unavailableRevisions.set(
            queryScope,
            new Set(unavailableRevisions.get(queryScope)).add(r.revisionId),
          );
          clearMaterialsScopeOnDenial(queryScope, {
            cause,
            revisionId: r.revisionId,
          });
          setSelected(null);
        }
      } else onResourceFailure(cause, r.revisionId);
      setAction({
        key: identity,
        busy: '',
        error: cause instanceof Error ? cause.message : '操作未完成，请重试。',
        notice: '',
      });
    } finally {
      if (quoteOperation.current === controller) {
        quoteOperation.current = null;
        if (
          !controller.signal.aborted &&
          revision !== queryScope.denialRevision
        )
          setAction((prior) => ({ ...prior, busy: '', quoting: false }));
      }
    }
  }

  async function copy(r: ReferenceRevision) {
    try {
      await navigator.clipboard.writeText(
        referencePublicationLink(r.revisionId),
      );
      if (current.current === identity && active.current) {
        const notice = '链接已复制，查看仍需资料访问权限';
        props.onNotice?.(notice);
        setAction((prior) => ({
          busy: '',
          ...(prior.key === identity && prior),
          key: identity,
          error: '',
          notice: props.onNotice ? '' : notice,
        }));
      }
    } catch {
      if (current.current === identity && active.current)
        setAction((prior) => ({
          busy: '',
          ...(prior.key === identity && prior),
          key: identity,
          error: '操作未完成，请重试。',
          notice: '',
        }));
    }
  }

  async function retry(r: ReferenceRevision) {
    if (props.readOnly || queryScope.signal.aborted) return;
    if (
      r.canRetryProcessing !== true ||
      r.processing !== 'failed' ||
      activeAction?.busy ||
      !props.viewerId
    )
      return;
    operation.current?.abort();
    const controller = new AbortController();
    operation.current = controller;
    const retrySignal = AbortSignal.any([controller.signal, queryScope.signal]);
    const retryKey = `${identity}/${r.sourceId}/${r.revision}`;
    const requestId =
      retryRequests.current.get(retryKey) ?? crypto.randomUUID();
    retryRequests.current.set(retryKey, requestId);
    setAction({ key: identity, busy: r.revisionId, error: '', notice: '' });
    try {
      await data.changeSource(
        {
          sourceId: r.sourceId,
          body: {
            workspaceId: props.workspaceId,
            requestId,
            expectedRevision: r.revision,
            action: 'retry',
          },
        },
        retrySignal,
      );
      if (
        retrySignal.aborted ||
        current.current !== identity ||
        currentScope.current !== queryScope
      )
        return;
      // A later processing failure is a new user retry, while an unconfirmed
      // transport keeps the same key above until its receipt is received.
      retryRequests.current.delete(retryKey);
      setAction({ key: identity, busy: '', error: '', notice: '' });
      reload();
    } catch (cause) {
      if (
        !retrySignal.aborted &&
        current.current === identity &&
        currentScope.current === queryScope
      ) {
        onResourceFailure(cause, r.revisionId);
        setAction({
          key: identity,
          busy: '',
          error:
            cause instanceof Error ? cause.message : '操作未完成，请重试。',
          notice: '',
        });
      }
    }
  }

  const manage = (
    r: ReferenceRevision,
    kind: ReferencePublicationManagementAction,
  ) => {
    if (catalog && canManage(r)) props.onManage?.(r, kind, catalog.options);
  };

  const iconAction = (
    label: string,
    icon: ReactNode,
    onClick: () => void,
    disabled = false,
    className?: string,
    quoteControl = false,
    disabledReason?: string,
  ) => {
    return (
      <Tooltip label={disabledReason ?? label} side="bottom" portal>
        <span data-reference-quote={quoteControl || undefined}>
          {className ? (
            <IconButton
              aria-label={label}
              aria-description={disabledReason}
              onClick={onClick}
              disabled={disabled}
              focusableWhenDisabled={Boolean(disabledReason)}
              size="xs"
              variant="ghost"
              type="button"
              className={`${className} ${files.iconAction} ${files.rowIconButton}`}
            >
              {icon}
            </IconButton>
          ) : (
            <DocumentToolbarButton
              aria-label={label}
              aria-description={disabledReason}
              onClick={onClick}
              disabled={disabled}
              focusableWhenDisabled={Boolean(disabledReason)}
            >
              {icon}
            </DocumentToolbarButton>
          )}
        </span>
      </Tooltip>
    );
  };

  const quoteIcon = (r: ReferenceRevision, inList = false) => {
    const reason = quoteUnavailable(r);
    return iconAction(
      '引用到对话',
      inList ? (
        <WorkbenchStrokeIcon icon={IconPlusOutlineRegular} size={15} />
      ) : (
        <IconPlusOutlineRegular size={16} />
      ),
      () => void quote(r),
      Boolean(reason),
      inList ? nativeFiles.tool : undefined,
      true,
      reason,
    );
  };

  const management = (r: ReferenceRevision) =>
    canManage(r) && props.onManage ? (
      <section className={css.management}>
        <p>管理（只有你能看到）</p>
        <div className={files.detailActions}>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={files.detailActionButton}
            onClick={() => manage(r, 'audience')}
          >
            编辑资料
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            tone="danger"
            className={files.detailActionButton}
            onClick={() =>
              manage(r, r.publication!.origin === 'file' ? 'revoke' : 'delete')
            }
          >
            {r.publication!.origin === 'file' ? '撤销资料' : '删除资料'}
          </Button>
        </div>
      </section>
    ) : null;

  if (deniedRevisions === null || queryDenied)
    return (
      <section
        className={files.empty}
        aria-label="企业资料"
        hidden={!props.active || undefined}
      >
        <StatusNotice>无权访问</StatusNotice>
      </section>
    );

  const actionError = activeAction?.error || download.error;
  const detailQuoteUnavailable = reference && quoteUnavailable(reference);
  return (
    <section
      className={`${files.panel} ${css.panel} ${reference ? css.detail : ''}`}
      aria-label="企业资料"
      hidden={!props.active || undefined}
    >
      {!reference && actionError && (
        <WorkbenchPanelAlert>{actionError}</WorkbenchPanelAlert>
      )}
      {activeAction?.notice && (
        <StatusNotice className={css.noticeBar}>
          {activeAction.notice}
        </StatusNotice>
      )}
      {reference ? (
        <>
          <DocumentBackButton
            label="企业资料"
            onClick={() => {
              clearReferencePublicationLocation();
              setSelected(null);
            }}
          />
          <ReferenceSnapshotPreview
            key={`${identity}/${reference.revisionId}`}
            revisionId={reference.revisionId}
            title={reference.fileName}
            workspaceId={props.workspaceId}
            headers={props.headers}
            active={props.active}
            dataClient={props.dataClient}
            queryScope={queryScope}
            onAuthStatus={props.onAuthStatus}
            scopedDownload={scopedDownload}
            onReadFailure={(cause) =>
              onResourceFailure(cause, reference.revisionId)
            }
            material={{
              purpose: reference.purpose,
              quickActions: (
                <>
                  {!props.readOnly &&
                    preparingReference === reference.revisionId && (
                      <ReferencePrepareStatus
                        inline
                        fileName={reference.fileName}
                        onCancel={cancelQuote}
                      />
                    )}
                  {quoteIcon(reference)}
                </>
              ),
              trailingActions: (
                <>
                  {iconAction(
                    '复制链接',
                    <IconLinkOutlineRegular size={16} />,
                    () => void copy(reference),
                  )}
                  {canManage(reference) && props.onManage && (
                    <>
                      {iconAction(
                        '编辑资料',
                        <IconEditOutlineRegular size={16} />,
                        () => manage(reference, 'audience'),
                      )}
                      {iconAction(
                        reference.publication!.origin === 'file'
                          ? '撤销资料'
                          : '删除资料',
                        <IconTrashOutlineRegular size={16} />,
                        () =>
                          manage(
                            reference,
                            reference.publication!.origin === 'file'
                              ? 'revoke'
                              : 'delete',
                          ),
                      )}
                    </>
                  )}
                </>
              ),
              beforePreview: (
                <>
                  {actionError && (
                    <WorkbenchPanelAlert>{actionError}</WorkbenchPanelAlert>
                  )}
                  {reference.processing === 'failed' && (
                    <WorkbenchPanelAlert className={css.failure}>
                      <span>读取失败：Rice 暂时无法读取这份资料的内容</span>
                      {!props.readOnly &&
                        reference.canRetryProcessing === true && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className={css.failureAction}
                            disabled={!!activeAction?.busy}
                            onClick={() => void retry(reference)}
                          >
                            重新处理
                          </Button>
                        )}
                    </WorkbenchPanelAlert>
                  )}
                </>
              ),
              footer: (
                <footer className={files.detailFooter}>
                  <dl className={files.metadata}>
                    <dt>文件大小</dt>
                    <dd>{formatWorkbenchFileSize(reference.sizeBytes)}</dd>
                    <dt>范围</dt>
                    <dd>{audienceLabel(reference)}</dd>
                    <dt>发布人</dt>
                    <dd>
                      {reference.publication!.publisherId === props.viewerId
                        ? '我'
                        : reference.publication!.publisherName}{' '}
                      · {new Date(reference.createdAt).toLocaleString('zh-CN')}
                    </dd>
                  </dl>
                  <div className={files.detailActions}>
                    <Tooltip
                      label={detailQuoteUnavailable ?? '引用到对话'}
                      side="bottom"
                      portal
                    >
                      <span>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className={files.detailActionButton}
                          startIcon={<IconPlusOutlineRegular size={16} />}
                          aria-description={detailQuoteUnavailable}
                          disabled={Boolean(detailQuoteUnavailable)}
                          focusableWhenDisabled={Boolean(
                            detailQuoteUnavailable,
                          )}
                          onClick={() => void quote(reference)}
                        >
                          引用到对话
                        </Button>
                      </span>
                    </Tooltip>
                    {scopedDownload ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={files.detailActionButton}
                        startIcon={<IconDownloadOutlineRegular size={16} />}
                        onClick={() => downloadFile(reference)}
                      >
                        下载
                      </Button>
                    ) : (
                      <a href={downloadUrl(reference)} download>
                        <IconDownloadOutlineRegular size={18} />
                        下载
                      </a>
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={files.detailActionButton}
                      startIcon={<IconLinkOutlineRegular size={16} />}
                      onClick={() => void copy(reference)}
                    >
                      复制链接
                    </Button>
                  </div>
                  {management(reference)}
                </footer>
              ),
            }}
          />
        </>
      ) : (
        <>
          <div className={css.tools}>
            <SearchField
              className={css.search}
              aria-label="查找资料（文件名、用途、正文）"
              placeholder="查找资料（文件名、用途、正文）"
              maxLength={referenceSearchPolicy.maximumQueryCharacters}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            {props.onUpload && catalog?.options.writable && (
              <Button
                type="button"
                variant="outline"
                className={css.uploadButton}
                startIcon={<WorkbenchFileIcon kind="upload" />}
                onClick={() => props.onUpload?.(catalog.options)}
              >
                上传
              </Button>
            )}
          </div>
          <Tabs
            className={files.tabsRoot}
            value={category}
            onValueChange={(value) => {
              if (
                value === 'all' ||
                value === 'company' ||
                value === 'departments' ||
                value === 'mine'
              ) {
                setCategory(value);
              }
            }}
          >
            <TabsList
              variant="underline"
              className={files.tabsList}
              aria-label="资料范围"
            >
              {Object.entries(categories).map(([value, label]) => (
                <TabsTrigger key={value} value={value}>
                  {label}
                </TabsTrigger>
              ))}
            </TabsList>
            {Object.keys(categories).map((value) => (
              <TabsContent
                key={value}
                value={value}
                keepMounted
                className={files.tabPanel}
              >
                {category === value &&
                  (queryError ? (
                    <WorkbenchPanelAlert>
                      资料加载失败{' '}
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={reload}
                      >
                        重新加载
                      </Button>
                    </WorkbenchPanelAlert>
                  ) : !catalog ? (
                    <WorkbenchListLoading label="正在读取企业资料" />
                  ) : (
                    <div
                      className={nativeFiles.body}
                      ref={list}
                      aria-busy={loading}
                      onScroll={() => {
                        const node = list.current;
                        if (!node) return;
                        savedScrollTop.current = node.scrollTop;
                        if (
                          props.active &&
                          node.scrollHeight -
                            node.scrollTop -
                            node.clientHeight <
                            80 &&
                          materialsQuery.hasNextPage &&
                          !materialsQuery.isFetchingNextPage &&
                          !loading &&
                          !queryError
                        ) {
                          void materialsQuery.fetchNextPage();
                        }
                      }}
                    >
                      {catalog.references
                        .filter((r) => r.publication)
                        .map((r) => {
                          const subtitle = [
                            formatWorkbenchFileSize(r.sizeBytes),
                            r.purpose?.trim(),
                            r.publication!.publisherId === props.viewerId
                              ? '我'
                              : r.publication!.publisherName,
                            formatFileListDate(r.createdAt),
                          ]
                            .filter(Boolean)
                            .join(' · ');
                          const searchMatches = query.trim()
                            ? catalog.matches.filter(
                                (match) => match.revisionId === r.revisionId,
                              )
                            : [];
                          const preparing = preparingReference === r.revisionId;
                          const reservePreparation = searchMatches.length > 0;
                          return (
                            <FileRow
                              key={r.revisionId}
                              fileId={r.revisionId}
                              fileName={r.fileName}
                              disabled={deniedRevisions?.has(r.revisionId)}
                              onOpen={() =>
                                setSelected({
                                  sourceId: r.sourceId,
                                  revisionId: r.revisionId,
                                })
                              }
                              titleTrailing={
                                <Badge
                                  variant="outline"
                                  className={css.scope}
                                  title={audienceLabel(r)}
                                  data-file-row-scope
                                >
                                  {audienceLabel(r)}
                                </Badge>
                              }
                              subtitle={subtitle}
                              subtitleTitle={subtitle}
                              supplement={searchMatches.map((match) => (
                                <span
                                  className={css.excerpt}
                                  key={match.revisionId}
                                >
                                  <MarkedExcerpt
                                    content={match.content}
                                    query={query.trim()}
                                  />
                                </span>
                              ))}
                              actions={
                                <>
                                  {!props.readOnly &&
                                    (preparing || reservePreparation) && (
                                      <ReferencePrepareStatus
                                        inline
                                        reserved={!preparing}
                                        fileName={r.fileName}
                                        onCancel={cancelQuote}
                                      />
                                    )}
                                  {quoteIcon(r, true)}
                                  <MaterialMenu
                                    active={props.active}
                                    disabled={deniedRevisions?.has(
                                      r.revisionId,
                                    )}
                                    reference={r}
                                    downloadUrl={downloadUrl(r)}
                                    onDownload={
                                      scopedDownload
                                        ? () => downloadFile(r)
                                        : undefined
                                    }
                                    onCopy={() => void copy(r)}
                                    onManage={
                                      canManage(r) && props.onManage
                                        ? (kind) => manage(r, kind)
                                        : undefined
                                    }
                                    className={`${nativeFiles.tool} ${files.rowIconButton}`}
                                    iconSize={15}
                                  />
                                </>
                              }
                            />
                          );
                        })}
                      {!catalog.references.length && (
                        <div className={files.empty}>
                          <WorkbenchIcon kind="materials" size={36} />
                          <h3>
                            {query.trim() ? '未找到相关资料' : '还没有企业资料'}
                          </h3>
                          <p>
                            {query.trim()
                              ? '换个关键词试试。'
                              : '你可以上传文件，也可以从交付成果添加。'}
                          </p>
                        </div>
                      )}
                      {loading && (
                        <WorkbenchListLoading label="正在读取企业资料" />
                      )}
                    </div>
                  ))}
              </TabsContent>
            ))}
          </Tabs>
        </>
      )}
    </section>
  );
}

function MarkedExcerpt({ content, query }: { content: string; query: string }) {
  return (
    <>
      {content.split(query).map((part, index) => (
        <span key={index}>
          {index > 0 && <mark>{query}</mark>}
          {part}
        </span>
      ))}
    </>
  );
}

function MaterialMenu(props: {
  active: boolean;
  disabled?: boolean;
  reference: ReferenceRevision;
  downloadUrl: string;
  onDownload?: () => void;
  onCopy: () => void;
  className?: string;
  iconSize?: number;
  onManage?: (action: ReferencePublicationManagementAction) => void;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!props.active && open) setOpen(false);
  }, [props.active, open]);
  const withdrawal =
    props.reference.publication!.origin === 'file' ? 'revoke' : 'delete';
  return (
    <DropdownMenu
      open={props.active && !props.disabled && open}
      onOpenChange={setOpen}
    >
      <Tooltip label="更多操作" side="bottom" disabled={open} portal>
        <span>
          <DropdownMenuTrigger
            disabled={props.disabled}
            render={
              <IconButton
                variant="ghost"
                size={props.iconSize && props.iconSize <= 16 ? 'xs' : 'sm'}
                className={props.className ?? css.menuButton}
                aria-label={`资料选项 ${props.reference.fileName}`}
              >
                <IconEllipsisOutlineRegular size={props.iconSize ?? 20} />
              </IconButton>
            }
          />
        </span>
      </Tooltip>
      <DropdownMenuContent align="end">
        <DropdownMenuItem
          onClick={() => {
            setOpen(false);
            if (props.onDownload) {
              props.onDownload();
              return;
            }
            const link = document.createElement('a');
            link.href = props.downloadUrl;
            link.download = props.reference.fileName;
            link.click();
          }}
        >
          下载
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() => {
            setOpen(false);
            props.onCopy();
          }}
        >
          复制链接
        </DropdownMenuItem>
        {props.onManage && (
          <>
            <DropdownMenuItem
              onClick={() => {
                setOpen(false);
                props.onManage?.('audience');
              }}
            >
              编辑资料
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => {
                setOpen(false);
                props.onManage?.(withdrawal);
              }}
            >
              {withdrawal === 'revoke' ? '撤销资料' : '删除资料'}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
