'use client';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { SelectField } from '../../components/select-field';
import { SearchField } from '../../components/search-field';
import { WorkbenchStrokeIcon } from '../../components/workbench-inline-icon';
import {
  UuidSchema,
  type ReferenceRevision,
  type WorkbenchFile,
  type WorkbenchDeliverable,
} from '@allrice/contracts';
import {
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
  type WorkbenchKeyPart,
  type WorkbenchQueryScope,
} from '@allrice/ui/workbench';
import {
  IconEllipsisOutlineRegular,
  IconPlusOutlineRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type { WorkbenchDeliverablesActionsCatalog } from '../../lib/chatflow/workbench-file-actions';
import type { EmployeePanelDataClient } from '../../lib/chatflow/employee-panel-data';
import {
  useEmployeePanelData,
  useEmployeePanelDownload,
} from './use-employee-panel-data';
import { WorkbenchIcon } from './workbench-modules';
import { ReferencePrepareStatus } from './reference-prepare-status';
import { useWorkbenchFileReference } from './use-workbench-file-reference';
import { useWorkbenchFileFavorite } from './use-workbench-file-favorite';
import { WorkbenchPanelAlert } from './workbench-panel-alert';
import { WorkbenchListLoading } from './workbench-list-loading';
import css from './workbench-files-panel.module.css';
import nativeFiles from './dsh-upstream/files/FilesBody.module.css';
import { FileRow } from './dsh-upstream/files/FileRow';
import { formatFileListDate } from '../../lib/chatflow/file-list-date';
import { formatWorkbenchFileSize } from '../../lib/chatflow/file-size';
import { useReferencePublicationOptions } from './use-reference-publication-options';
import {
  clearDeliverablesScopeOnDenial,
  deliverablesQueryParams,
  getPendingDeliverableFavorites,
  isWorkbenchReadDeniedStatus,
  usePendingDeliverableFavoritesVersion,
  useWorkbenchPanelQueryScope,
  WORKBENCH_FILE_DETAIL_RESOURCE,
  WORKBENCH_FILES_RESOURCE,
  WORKBENCH_LIST_GC_MS,
  WORKBENCH_LIST_STALE_MS,
  type DeliverableDetailCacheEntry,
} from './use-workbench-panel-query-scope';

type FileCategory = 'all' | 'artifact' | 'upload' | 'favorite';

const fileCategories = [
  ['all', '全部'],
  ['artifact', '员工交付'],
  ['upload', '我的上传'],
  ['favorite', '我的收藏'],
] as const;

function message(error: unknown) {
  return error instanceof Error ? error.message : '操作未完成，请重试。';
}

export function prefetchEmployeeFiles(
  files: Pick<
    Parameters<typeof WorkbenchFilesPanel>[0],
    | 'queryScope'
    | 'dataClient'
    | 'workspaceId'
    | 'currentEmployee'
    | 'viewerId'
    | 'onAuthStatus'
  >,
) {
  const { queryScope, dataClient, workspaceId, currentEmployee, viewerId } =
    files;
  if (!queryScope || queryScope.signal.aborted || !dataClient || !viewerId)
    return;
  const employeeId = currentEmployee?.id ?? '';
  const params = deliverablesQueryParams('all', employeeId, '');
  void queryScope
    .prefetchInfinite<
      Awaited<ReturnType<typeof dataClient.listDeliverables>>,
      string | null
    >({
      resource: WORKBENCH_FILES_RESOURCE,
      params,
      initialPageParam: null,
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
      staleTime: WORKBENCH_LIST_STALE_MS,
      gcTime: WORKBENCH_LIST_GC_MS,
      async read(pageParam, signal) {
        try {
          const value = await dataClient.listDeliverables(
            {
              workspaceId,
              category: 'all',
              ...(employeeId ? { employeeInstanceId: employeeId } : {}),
              query: '',
              ...(pageParam ? { cursor: pageParam } : {}),
            },
            signal,
          );
          if (value.viewerId && viewerId && value.viewerId !== viewerId) {
            throw Error('文件加载失败，请重新加载。');
          }
          return value;
        } catch (cause) {
          if (!signal.aborted && isWorkbenchReadDeniedStatus(cause)) {
            clearDeliverablesScopeOnDenial(queryScope, {
              cause,
              onAuthStatus: files.onAuthStatus,
              excludeListParams: params,
            });
          }
          throw cause;
        }
      },
    })
    .catch(() => {});
}
export function WorkbenchFilesPanel(props: {
  workspaceId: string;
  ownerKey: string;
  viewerId?: string;
  refreshKey: string;
  currentEmployee?: { id: string; name: string };
  employees?: Array<{ id: string; name: string }>;
  sessionId: string | null;
  headers: Record<string, string>;
  active: boolean;
  dataClient?: EmployeePanelDataClient;
  queryScope?: WorkbenchQueryScope;
  initialCategory?: 'all' | 'artifact' | 'reference';
  readOnly?: boolean;
  onOpen: (file: WorkbenchFile) => void;
  onUse: (reference: ReferenceRevision) => void;
  onTemplate?: (reference: ReferenceRevision) => void;
  onRead?: () => void;
  onPublish?: (file: WorkbenchDeliverable) => void;
  onAuthStatus?: (status: number) => void;
}) {
  const data = useEmployeePanelData(props);
  const queryScope = useWorkbenchPanelQueryScope({
    queryScope: props.queryScope,
    ownerKey: props.ownerKey,
    workspaceId: props.workspaceId,
    viewerId: props.viewerId,
    moduleId: 'workbench-files',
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
  const onOpenRef = useRef(props.onOpen);
  onOpenRef.current = props.onOpen;
  const onAuthStatusRef = useRef(props.onAuthStatus);
  onAuthStatusRef.current = props.onAuthStatus;
  const download = useEmployeePanelDownload(
    data,
    props.ownerKey,
    props.active,
    { queryScope },
  );
  const publicationOptions = useReferencePublicationOptions({
    ...props,
    queryScope,
    onAuthStatus: props.onAuthStatus,
    active: props.active && !!props.onPublish,
  }).options;
  const employeeScope = `${props.ownerKey}/${props.currentEmployee?.id ?? ''}`;
  const [employeeChoice, setEmployeeChoice] = useState({
    scope: employeeScope,
    id: props.currentEmployee?.id ?? '',
  });
  const selectedEmployeeId =
    employeeChoice.scope === employeeScope
      ? employeeChoice.id
      : (props.currentEmployee?.id ?? '');
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [category, setCategory] = useState<FileCategory>(
    props.initialCategory === 'artifact' ? 'artifact' : 'all',
  );
  const [linkRevision, setLinkRevision] = useState(0);
  const [linkStatus, setLinkStatus] = useState<{
    scope: string;
    denied: boolean;
    error: string;
  } | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const savedScrollTop = useRef(0);
  const wasActive = useRef(props.active);
  const needsRead = useRef(true);
  const prevRefreshKey = useRef(props.refreshKey);
  const prevOwnerKey = useRef(props.ownerKey);

  // Only debounce user search typing; mount, tab switches, and employee filters fire at 0ms.
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setDebouncedQuery('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedQuery(trimmed), 180);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    if (props.initialCategory)
      setCategory(props.initialCategory === 'artifact' ? 'artifact' : 'all');
  }, [props.initialCategory]);

  const employeeId = category === 'favorite' ? '' : selectedEmployeeId;
  const queryParams = useMemo(
    () => deliverablesQueryParams(category, employeeId, debouncedQuery),
    [category, employeeId, debouncedQuery],
  );

  // Reset saved scroll position and multi-page pagination when filter/owner changes, not when tab hides/shows.
  const filterIdentity = `${props.ownerKey}/${category}/${employeeId}/${debouncedQuery}`;
  const prevFilterRef = useRef<{
    identity: string;
    params: readonly WorkbenchKeyPart[];
    multiPage: boolean;
  }>({ identity: filterIdentity, params: queryParams, multiPage: false });
  useLayoutEffect(() => {
    const prev = prevFilterRef.current;
    if (prev.identity !== filterIdentity) {
      if (
        prev.multiPage &&
        !queryScope.signal.aborted &&
        getPendingDeliverableFavorites(queryScope).size === 0
      ) {
        void queryScope
          .evict(WORKBENCH_FILES_RESOURCE, ...prev.params)
          .catch(() => {});
      }
      prevFilterRef.current = {
        identity: filterIdentity,
        params: queryParams,
        multiPage: false,
      };
      savedScrollTop.current = 0;
      if (list.current) list.current.scrollTop = 0;
    }
  }, [filterIdentity, queryParams, queryScope]);

  // Chromium resets scrollTop to 0 when an ancestor toggles display:none (`hidden`).
  useLayoutEffect(() => {
    if (props.active && !wasActive.current && list.current) {
      list.current.scrollTop = savedScrollTop.current;
    }
    wasActive.current = props.active;
  }, [props.active]);

  const deliverablesQuery = useWorkbenchInfiniteQuery<
    WorkbenchDeliverablesActionsCatalog,
    string | null
  >(
    {
      resource: WORKBENCH_FILES_RESOURCE,
      params: queryParams,
      initialPageParam: null,
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
      staleTime: WORKBENCH_LIST_STALE_MS,
      gcTime: WORKBENCH_LIST_GC_MS,
      keepPreviousData: true,
      enabled: props.active,
      async read(pageParam, signal) {
        try {
          const value = await data.listDeliverables(
            {
              workspaceId: props.workspaceId,
              category,
              ...(employeeId ? { employeeInstanceId: employeeId } : {}),
              query: debouncedQuery,
              ...(pageParam ? { cursor: pageParam } : {}),
            },
            signal,
          );
          if (
            value.viewerId &&
            props.viewerId &&
            value.viewerId !== props.viewerId
          ) {
            throw Error('文件加载失败，请重新加载。');
          }
          return value;
        } catch (cause) {
          if (!signal.aborted && isWorkbenchReadDeniedStatus(cause)) {
            clearDeliverablesScopeOnDenial(queryScope, {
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

  const pageCount = deliverablesQuery.data?.pages.length ?? 0;
  useEffect(() => {
    if (
      prevFilterRef.current.identity === filterIdentity &&
      !deliverablesQuery.isFetching &&
      pageCount > 1
    ) {
      prevFilterRef.current.multiPage = true;
    }
  }, [filterIdentity, deliverablesQuery.isFetching, pageCount]);

  const pendingFavoritesVersion =
    usePendingDeliverableFavoritesVersion(queryScope);

  const catalog = useMemo<WorkbenchDeliverablesActionsCatalog | null>(() => {
    void pendingFavoritesVersion;
    const pages = deliverablesQuery.data?.pages;
    if (!pages?.length) return null;
    if (
      deliverablesQuery.error &&
      (props.dataClient || isWorkbenchReadDeniedStatus(deliverablesQuery.error))
    ) {
      return null;
    }
    const latest = pages[pages.length - 1]!;
    const mergedFiles = [
      ...new Map(
        pages.flatMap((p) => p.files).map((file) => [file.objectId, file]),
      ).values(),
    ];
    const quotableSet = new Set(pages.flatMap((p) => p.quotableFileIds));
    const pendingFavorites = getPendingDeliverableFavorites(queryScope);
    let files = mergedFiles;
    if (pendingFavorites.size > 0) {
      if (category === 'favorite') {
        files = mergedFiles.filter((file) => {
          const pending = pendingFavorites.get(file.objectId);
          return pending ? pending.favorite : true;
        });
        if (!debouncedQuery) {
          for (const [objectId, pending] of pendingFavorites) {
            if (
              pending.favorite &&
              pending.file &&
              !files.some((f) => f.objectId === objectId)
            ) {
              files = [{ ...pending.file, favorite: true }, ...files];
              if (pending.quotable) quotableSet.add(objectId);
            }
          }
        }
      } else {
        files = mergedFiles.map((file) => {
          const pending = pendingFavorites.get(file.objectId);
          return pending ? { ...file, favorite: pending.favorite } : file;
        });
      }
    }
    return {
      ...latest,
      files,
      quotableFileIds: [...quotableSet],
    };
  }, [
    deliverablesQuery.data,
    deliverablesQuery.error,
    props.dataClient,
    queryScope,
    pendingFavoritesVersion,
    category,
    debouncedQuery,
  ]);

  const error = deliverablesQuery.error ? message(deliverablesQuery.error) : '';
  const loading =
    props.active &&
    !error &&
    (deliverablesQuery.isFetching ||
      deliverablesQuery.isFetchingNextPage ||
      (!catalog && deliverablesQuery.isPending));

  const referenceActions = useWorkbenchFileReference({ ...props, queryScope });
  const favorite = useWorkbenchFileFavorite({
    ...props,
    retainOnHide: !!props.queryScope,
    queryScope,
    onAuthStatus: props.onAuthStatus,
  });

  const reload = useCallback(() => {
    setLinkRevision((n) => n + 1);
    if (queryScope.signal.aborted) return;
    void queryScope
      .revalidateResource(WORKBENCH_FILES_RESOURCE, { refetchType: 'active' })
      .catch(() => {});
    if (props.active) {
      void deliverablesQuery.refetch().catch(() => {});
    }
  }, [queryScope, props.active, deliverablesQuery.refetch]);

  // Acknowledge unread deliverables strictly when visible (`props.active === true`).
  const onReadRef = useRef(props.onRead);
  onReadRef.current = props.onRead;
  useEffect(() => {
    if (prevOwnerKey.current !== props.ownerKey) {
      prevOwnerKey.current = props.ownerKey;
      needsRead.current = true;
    }
  }, [props.ownerKey]);
  useEffect(() => {
    if (prevRefreshKey.current !== props.refreshKey) {
      prevRefreshKey.current = props.refreshKey;
      needsRead.current = true;
      if (!queryScope.signal.aborted) {
        void queryScope
          .revalidateResource(WORKBENCH_FILES_RESOURCE, {
            refetchType: 'active',
          })
          .catch(() => {});
      }
    }
  }, [props.refreshKey, queryScope]);
  useEffect(() => {
    if (!props.active) return;
    if (catalog && !deliverablesQuery.isFetching && needsRead.current) {
      needsRead.current = false;
      onReadRef.current?.();
    }
  }, [props.active, catalog, deliverablesQuery.isFetching]);

  // Bridge external deliverable updates without fetching or acknowledging while hidden.
  useEffect(() => {
    const changed = (event: Event) => {
      const detail = (
        event as CustomEvent<{ kind?: string; sourceScope?: unknown }>
      ).detail;
      if (detail?.kind !== 'favorite') {
        needsRead.current = true;
      } else if (detail.sourceScope === queryScope) {
        return;
      }
      if (!queryScope.signal.aborted) {
        void queryScope
          .revalidateResource(WORKBENCH_FILES_RESOURCE, {
            refetchType: 'active',
          })
          .catch(() => {});
      }
    };
    window.addEventListener('allrice:workbench-files-changed', changed);
    return () =>
      window.removeEventListener('allrice:workbench-files-changed', changed);
  }, [queryScope]);

  // DeepLink `?file=` strictly guarded by `props.active` (zero hidden execution).
  useEffect(() => {
    if (!props.active || queryScope.signal.aborted) return;
    const url = new URL(window.location.href),
      id = UuidSchema.safeParse(url.searchParams.get('file'));
    if (!id.success) return;
    const controller = new AbortController();
    const requestSignal = AbortSignal.any([
      controller.signal,
      queryScope.signal,
    ]);
    const revision = queryScope.denialRevision;
    const current = () =>
      !requestSignal.aborted && queryScope.denialRevision === revision;
    setLinkStatus(null);
    if (url.searchParams.get('workspaceId') !== props.workspaceId) {
      setLinkStatus({ scope: props.ownerKey, denied: true, error: '' });
      return;
    }
    void data
      .listDeliverables(
        { workspaceId: props.workspaceId, objectId: id.data },
        requestSignal,
      )
      .then(async (value) => {
        if (!current()) return;
        if (
          value.viewerId &&
          props.viewerId &&
          value.viewerId !== props.viewerId
        )
          throw Error('文件加载失败，请重新加载。');
        const file = value.files.find((file) => file.objectId === id.data);
        if (!file) {
          clearDeliverablesScopeOnDenial(queryScope, {
            objectId: id.data,
          });
          setLinkStatus({ scope: props.ownerKey, denied: true, error: '' });
          return;
        }
        await queryScope
          .setData<DeliverableDetailCacheEntry>(
            WORKBENCH_FILE_DETAIL_RESOURCE,
            {
              file,
              quotable: value.quotableFileIds.includes(file.objectId),
              publicationViewerId: value.viewerId,
            },
            file.objectId,
          )
          .catch(() => {});
        if (current()) onOpenRef.current(file);
      })
      .catch((cause) => {
        if (controller.signal.aborted || queryScope.signal.aborted) return;
        const denied = isWorkbenchReadDeniedStatus(cause);
        if (denied) {
          clearDeliverablesScopeOnDenial(queryScope, {
            cause,
            onAuthStatus: onAuthStatusRef.current,
            objectId: id.data,
          });
        }
        setLinkStatus({
          scope: props.ownerKey,
          denied,
          error: denied ? '' : message(cause),
        });
      });
    return () => controller.abort();
  }, [
    props.active,
    props.ownerKey,
    props.workspaceId,
    props.viewerId,
    linkRevision,
    data,
    queryScope,
  ]);

  const handleOpen = useCallback(
    (file: WorkbenchDeliverable) => {
      if (!queryScope.signal.aborted) {
        void queryScope
          .setData<DeliverableDetailCacheEntry>(
            WORKBENCH_FILE_DETAIL_RESOURCE,
            {
              file,
              quotable:
                catalog?.quotableFileIds.includes(file.objectId) ?? false,
              publicationViewerId: catalog?.viewerId,
            },
            file.objectId,
          )
          .catch(() => {});
      }
      if (!queryScope.signal.aborted) props.onOpen(file);
    },
    [queryScope, catalog, props.onOpen],
  );

  if (
    scopeAborted ||
    (linkStatus?.scope === props.ownerKey && linkStatus.denied)
  )
    return (
      <section
        className={css.empty}
        aria-label="交付成果"
        hidden={!props.active || undefined}
      >
        <StatusNotice>无权访问</StatusNotice>
      </section>
    );

  const employees = [
    ...new Map(
      [...(catalog?.employees ?? []), ...(props.employees ?? [])].map(
        (employee) => [employee.id, employee],
      ),
    ).values(),
  ];
  if (
    props.currentEmployee &&
    !employees.some((employee) => employee.id === props.currentEmployee!.id)
  )
    employees.unshift(props.currentEmployee);
  const files = catalog?.files ?? [];

  return (
    <section
      className={css.panel}
      aria-label="交付成果"
      hidden={!props.active || undefined}
    >
      <div className={css.toolbar}>
        <SelectField
          className={css.scopePicker}
          aria-label="按员工筛选"
          data-center-option
          disabled={category === 'favorite'}
          value={employeeId}
          onChange={(event) =>
            setEmployeeChoice({
              scope: employeeScope,
              id: event.target.value,
            })
          }
        >
          <option value="">全部员工</option>
          {employees.map((employee) => (
            <option value={employee.id} key={employee.id}>
              {employee.name}
            </option>
          ))}
        </SelectField>
        <SearchField
          className={css.search}
          aria-label="查找文件"
          placeholder="查找文件"
          value={query}
          maxLength={200}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <Tabs
        className={css.tabsRoot}
        value={category}
        onValueChange={(value) => {
          if (
            value === 'all' ||
            value === 'artifact' ||
            value === 'upload' ||
            value === 'favorite'
          ) {
            setCategory(value);
          }
        }}
      >
        <TabsList
          variant="underline"
          className={css.tabsList}
          aria-label="文件类型"
        >
          {fileCategories.map(([id, label]) => (
            <TabsTrigger key={id} value={id}>
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
        {fileCategories.map(([id]) => (
          <TabsContent key={id} value={id} keepMounted className={css.tabPanel}>
            {category === id && (
              <>
                {(error ||
                  download.error ||
                  referenceActions.error ||
                  favorite.error ||
                  (linkStatus?.scope === props.ownerKey &&
                    linkStatus.error)) && (
                  <WorkbenchPanelAlert>
                    {error ||
                      download.error ||
                      referenceActions.error ||
                      favorite.error ||
                      linkStatus?.error}
                    {(error || linkStatus?.error) && (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={reload}
                      >
                        重新加载
                      </Button>
                    )}
                  </WorkbenchPanelAlert>
                )}
                {referenceActions.notice && (
                  <StatusNotice className={css.notice}>
                    {referenceActions.notice}
                  </StatusNotice>
                )}
                <div
                  className={nativeFiles.body}
                  data-file-list-scroll=""
                  ref={list}
                  aria-busy={loading}
                  onScroll={() => {
                    const node = list.current;
                    if (!node || !props.active) return;
                    savedScrollTop.current = node.scrollTop;
                    if (
                      props.active &&
                      node.scrollHeight - node.scrollTop - node.clientHeight <
                        80 &&
                      deliverablesQuery.hasNextPage &&
                      !deliverablesQuery.isFetchingNextPage &&
                      !loading &&
                      !error
                    ) {
                      void deliverablesQuery.fetchNextPage();
                    }
                  }}
                >
                  {files.map((file) => {
                    const created = formatFileListDate(file.createdAt);
                    const scope = file.publication
                      ? file.publication.audience.scope === 'company'
                        ? '全公司'
                        : file.publication.audience.scope === 'personal'
                          ? '仅自己'
                          : publicationOptions?.departments
                              ?.filter((department) =>
                                file.publication!.audience.departmentIds.includes(
                                  department.id,
                                ),
                              )
                              .map((department) => department.name)
                              .join('、')
                      : '';
                    const isQuotable = !!catalog?.quotableFileIds.includes(
                      file.objectId,
                    );
                    return (
                      <FileRow
                        key={file.objectId}
                        fileId={file.objectId}
                        fileName={file.fileName}
                        onOpen={() => handleOpen(file)}
                        titleLeading={
                          file.favorite ? (
                            <span className={css.favorite} aria-label="已收藏">
                              <WorkbenchIcon kind="star" filled size={13} />
                            </span>
                          ) : undefined
                        }
                        subtitle={
                          <>
                            {[formatWorkbenchFileSize(file.sizeBytes), created]
                              .filter(Boolean)
                              .join(' · ')}
                            {file.publication && (
                              <>
                                {' '}
                                · <WorkbenchIcon
                                  kind="materials"
                                  size={13}
                                />{' '}
                                {scope}
                              </>
                            )}
                          </>
                        }
                        subtitleTitle={[created, scope]
                          .filter(Boolean)
                          .join(' · ')}
                        actions={
                          <>
                            {referenceActions.pending?.fileId ===
                              file.objectId && (
                              <ReferencePrepareStatus
                                inline
                                fileName={
                                  referenceActions.pending.reference.fileName
                                }
                                onCancel={referenceActions.cancel}
                              />
                            )}
                            <FileMenu
                              active={props.active}
                              file={file}
                              disabled={
                                !referenceActions.canUse ||
                                referenceActions.using !== null ||
                                !isQuotable
                              }
                              onUse={() => void referenceActions.useFile(file)}
                              onDownload={
                                props.dataClient
                                  ? () =>
                                      void download.download(
                                        (signal) =>
                                          data.downloadDeliverable(
                                            {
                                              workspaceId: props.workspaceId,
                                              objectId: file.objectId,
                                            },
                                            signal,
                                          ),
                                        file.fileName,
                                        {
                                          onDenied: (cause) =>
                                            clearDeliverablesScopeOnDenial(
                                              queryScope,
                                              {
                                                cause,
                                                onAuthStatus:
                                                  onAuthStatusRef.current,
                                                objectId: file.objectId,
                                              },
                                            ),
                                        },
                                      )
                                  : undefined
                              }
                              favoriteDisabled={
                                favorite.disabled || !!favorite.using
                              }
                              onFavorite={() =>
                                void favorite.setFavorite(
                                  file.objectId,
                                  !file.favorite,
                                  file,
                                  isQuotable,
                                )
                              }
                              onPublish={
                                props.onPublish &&
                                catalog?.viewerId === props.viewerId
                                  ? () => props.onPublish?.(file)
                                  : undefined
                              }
                            />
                          </>
                        }
                      />
                    );
                  })}
                  {!files.length && !loading && !error && !favorite.error && (
                    <div className={css.empty}>
                      <WorkbenchIcon kind="files" size={36} />
                      <h3>
                        {query
                          ? '未找到相关文件'
                          : category === 'favorite'
                            ? '还没有收藏'
                            : '还没有交付成果'}
                      </h3>
                      <p>
                        {query
                          ? '换个关键词试试。'
                          : '员工交付的文件和你在对话中上传的文件会显示在这里。'}
                      </p>
                    </div>
                  )}
                  {loading && <WorkbenchListLoading label="正在读取交付成果" />}
                </div>
              </>
            )}
          </TabsContent>
        ))}
      </Tabs>
    </section>
  );
}

function FileMenu({
  active,
  file,
  disabled,
  onUse,
  favoriteDisabled,
  onFavorite,
  onPublish,
  onDownload,
}: {
  active: boolean;
  file: WorkbenchDeliverable;
  disabled: boolean;
  onUse: () => void;
  favoriteDisabled: boolean;
  onFavorite: () => void;
  onPublish?: () => void;
  onDownload?: () => void;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!active && open) setOpen(false);
  }, [active, open]);
  return (
    <>
      <Tooltip label="引用到对话" side="bottom" portal>
        <span data-reference-quote>
          <IconButton
            size="xs"
            variant="ghost"
            type="button"
            className={`${nativeFiles.tool} ${css.iconAction} ${css.rowIconButton}`}
            aria-label={`引用到对话 ${file.fileName}`}
            disabled={disabled}
            onClick={onUse}
          >
            <WorkbenchStrokeIcon icon={IconPlusOutlineRegular} size={15} />
          </IconButton>
        </span>
      </Tooltip>
      <DropdownMenu open={active && open} onOpenChange={setOpen}>
        <Tooltip label="更多操作" side="bottom" disabled={open} portal>
          <span>
            <DropdownMenuTrigger
              render={
                <IconButton
                  variant="ghost"
                  size="xs"
                  className={`${nativeFiles.tool} ${css.rowIconButton}`}
                  aria-label={`文件选项 ${file.fileName}`}
                >
                  <IconEllipsisOutlineRegular size={15} />
                </IconButton>
              }
            />
          </span>
        </Tooltip>
        <DropdownMenuContent align="end">
          <DropdownMenuItem
            onClick={() => {
              setOpen(false);
              if (onDownload) {
                onDownload();
                return;
              }
              const a = document.createElement('a');
              a.href = `/api/v1/workbench/files/${file.objectId}/download?workspaceId=${file.workspaceId}`;
              a.download = file.fileName;
              document.body.append(a);
              a.click();
              a.remove();
            }}
          >
            下载
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={favoriteDisabled}
            onClick={() => {
              setOpen(false);
              onFavorite();
            }}
          >
            {file.favorite ? '取消收藏' : '收藏'}
          </DropdownMenuItem>
          {onPublish && (
            <DropdownMenuItem
              disabled={!!file.publication || file.canPublishReference !== true}
              onClick={() => {
                setOpen(false);
                onPublish();
              }}
            >
              {file.publication ? '已添加为企业资料' : '添加为企业资料'}
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}
