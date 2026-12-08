'use client';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { SearchField } from '../../components/search-field';
import type { z } from 'zod';
import {
  ReferencePublicationQuerySchema,
  type ReferenceSearchCursorSchema,
  referenceSearchPolicy,
  type ReferenceLibraryOptionsSchema,
  type ReferenceRevision,
} from '@allrice/contracts';
import {
  Button,
  IconPlusOutlineRegular,
  IconLinkOutlineRegular,
  IconEllipsisOutlineRegular,
  IconEditOutlineRegular,
  IconTrashOutlineRegular,
  IconDownloadOutlineRegular,
  Menu,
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

export type ReferencePublicationOptions = z.infer<
  typeof ReferenceLibraryOptionsSchema
>;
export type ReferencePublicationManagementAction =
  'audience' | 'revoke' | 'delete';
type ReferenceLocation = { sourceId: string; revisionId: string };
const categories = {
  all: '全部',
  company: '全公司',
  departments: '部门',
  mine: '我的',
} as const;

export function EnterpriseMaterialsPanel(props: {
  ownerKey: string;
  viewerId?: string;
  workspaceId: string;
  sessionId: string | null;
  headers: Record<string, string>;
  active: boolean;
  dataClient?: EmployeePanelDataClient;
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
}) {
  const data = useEmployeePanelData(props);
  const identity = `${props.ownerKey}/${props.workspaceId}/${props.viewerId}/${props.sessionId ?? 'draft'}`;
  const download = useEmployeePanelDownload(data, identity, props.active);
  const scopedDownload = !!props.dataClient || !!props.initialReference;
  const current = useRef(identity);
  current.current = identity;
  const currentClient = useRef(data);
  currentClient.current = data;
  const active = useRef(props.active);
  active.current = props.active;
  const inputAllowed = useRef(false);
  inputAllowed.current = props.active && !props.readOnly;
  const [category, setCategory] = useState<keyof typeof categories>('all');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState<{
    key: string;
    cursor: z.infer<typeof ReferenceSearchCursorSchema>;
  } | null>(null);
  const [selected, setSelected] = useState<ReferenceLocation | null>(
    props.initialReference ?? null,
  );
  const [snapshot, setSnapshot] = useState<{
    key: string;
    client: EmployeePanelDataClient;
    value: z.infer<typeof MaterialsCatalogSchema>;
  } | null>(null);
  const [status, setStatus] = useState({
    key: '',
    loading: false,
    error: '',
    denied: false,
  });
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
  const [deniedRevisions, setDeniedRevisions] = useState<string[]>([]);
  const [attempt, setAttempt] = useState(0);
  const operation = useRef<AbortController | null>(null);
  const quoteOperation = useRef<AbortController | null>(null);
  const retryRequests = useRef(new Map<string, string>());
  const list = useRef<HTMLDivElement>(null);
  const sourceId = props.initialReference?.sourceId;
  const revisionId = props.initialReference?.revisionId;
  const locatedSourceId =
    selected?.sourceId === sourceId && selected?.revisionId === revisionId
      ? sourceId
      : undefined;
  const search = query.trim();
  const filterKey = `${identity}/${category}/${search}/${locatedSourceId ?? ''}`;
  const cursor = page?.key === filterKey ? page.cursor : undefined;
  const requestKey = `${filterKey}/${cursor ? JSON.stringify(cursor) : ''}`;
  const listRequest = useRef({ requestKey, data, attempt });
  listRequest.current = { requestKey, data, attempt };
  const reading = useRef<AbortController | null>(null);
  const reload = useCallback(() => {
    setPage(null);
    setAttempt((n) => n + 1);
  }, []);
  const onResourceFailure = useCallback(
    (cause: unknown) => {
      if (
        !referenceReadDenied(cause) ||
        !active.current ||
        current.current !== identity ||
        currentClient.current !== data
      )
        return;
      reading.current?.abort();
      setStatus((prior) => ({ ...prior, loading: false }));
      setSnapshot(null);
      setSelected(null);
      setPage(null);
      setDeniedRevisions([]);
      setAction((prior) => ({
        ...prior,
        error: cause instanceof Error ? cause.message : '此资料版本暂不可用。',
      }));
      if ((cause as { status?: number }).status === 404) reload();
    },
    [identity, data, reload],
  );
  const downloadFile = (r: ReferenceRevision) =>
    void download.download(async (signal) => {
      try {
        return await data.downloadMaterial(
          { workspaceId: props.workspaceId, revisionId: r.revisionId },
          signal,
        );
      } catch (cause) {
        if (!signal.aborted) onResourceFailure(cause);
        throw cause;
      }
    }, r.fileName);
  useEffect(() => {
    setSelected(sourceId && revisionId ? { sourceId, revisionId } : null);
  }, [identity, sourceId, revisionId]);
  useEffect(() => {
    window.addEventListener('allrice:workbench-files-changed', reload);
    return () =>
      window.removeEventListener('allrice:workbench-files-changed', reload);
  }, [reload]);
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
  }, [identity, props.active, data]);
  const cancelQuote = useCallback(() => {
    const controller = quoteOperation.current;
    if (!controller) return;
    quoteOperation.current = null;
    controller.abort();
    if (operation.current === controller)
      setAction((prior) => ({ ...prior, busy: '', quoting: false }));
  }, []);
  useEffect(() => {
    if (props.readOnly) cancelQuote();
  }, [props.readOnly, cancelQuote]);
  useEffect(() => {
    if (!props.active || !props.viewerId) return;
    const controller = new AbortController();
    reading.current = controller;
    const live = () =>
      !controller.signal.aborted &&
      active.current &&
      current.current === identity &&
      listRequest.current.data === data &&
      listRequest.current.requestKey === requestKey &&
      listRequest.current.attempt === attempt;
    setStatus({ key: requestKey, loading: true, error: '', denied: false });
    const input = ReferencePublicationQuerySchema.parse({
      query: locatedSourceId ? '' : search,
      category: locatedSourceId ? 'all' : category,
      limit: 20,
      ...(locatedSourceId ? { sourceId: locatedSourceId } : {}),
      ...(cursor ? { cursor } : {}),
    });
    const read = () =>
      void data
        .queryMaterials(
          { workspaceId: props.workspaceId, query: input },
          controller.signal,
        )
        .then((value) => {
          if (!live()) return;
          if (
            value.viewerId !== props.viewerId ||
            value.options.workspaceId !== props.workspaceId
          )
            throw Error('资料加载失败');
          const denied =
            !!locatedSourceId &&
            !value.references.some(
              (r) =>
                r.sourceId === locatedSourceId && r.revisionId === revisionId,
            );
          setSnapshot((prior) => ({
            key: filterKey,
            client: data,
            value:
              cursor && prior?.key === filterKey && prior.client === data
                ? {
                    ...value,
                    references: [
                      ...new Map(
                        [...prior.value.references, ...value.references].map(
                          (r) => [r.revisionId, r],
                        ),
                      ).values(),
                    ],
                    matches: [
                      ...new Map(
                        [...prior.value.matches, ...value.matches].map(
                          (match) => [match.revisionId, match],
                        ),
                      ).values(),
                    ],
                  }
                : value,
          }));
          setStatus({ key: requestKey, loading: false, error: '', denied });
        })
        .catch((cause) => {
          if (!live()) return;
          setSnapshot(null);
          setStatus({
            key: requestKey,
            loading: false,
            error: '资料加载失败',
            denied:
              !!locatedSourceId &&
              [401, 403, 404].includes(
                (cause as { status?: number }).status ?? 0,
              ),
          });
        });
    if (!search || cursor || locatedSourceId) {
      read();
      return () => controller.abort();
    }
    const timer = window.setTimeout(read, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    identity,
    requestKey,
    filterKey,
    search,
    category,
    cursor,
    props.active,
    props.viewerId,
    props.workspaceId,
    locatedSourceId,
    revisionId,
    attempt,
    data,
  ]);
  const catalog =
    snapshot?.key === filterKey && snapshot.client === data
      ? snapshot.value
      : null;
  const visibleStatus = status.key === requestKey ? status : null;
  const activeAction = action.key === identity ? action : null;
  const reference = selected
    ? catalog?.references.find(
        (r) =>
          r.sourceId === selected.sourceId &&
          r.revisionId === selected.revisionId &&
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
  const quoteDisabled = (r: ReferenceRevision) =>
    !!props.readOnly ||
    !!activeAction?.busy ||
    r.status !== 'active' ||
    r.processing !== 'ready';
  async function quote(r: ReferenceRevision) {
    if (quoteDisabled(r) || !props.active || !props.viewerId) return;
    operation.current?.abort();
    const controller = new AbortController();
    operation.current = controller;
    quoteOperation.current = controller;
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
        controller.signal,
      );
      if (
        controller.signal.aborted ||
        current.current !== identity ||
        !inputAllowed.current
      )
        return;
      if (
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
      props.onUse({ ...value.selection, publication: r.publication });
      setDeniedRevisions((ids) => ids.filter((id) => id !== r.revisionId));
      setAction({ key: identity, busy: '', error: '', notice: '' });
    } catch (cause) {
      if (
        controller.signal.aborted ||
        current.current !== identity ||
        !inputAllowed.current
      )
        return;
      if (cause instanceof ReferenceSelectionUnavailableError) {
        setDeniedRevisions((ids) => [...new Set([...ids, r.revisionId])]);
        setSelected(null);
      } else onResourceFailure(cause);
      setAction({
        key: identity,
        busy: '',
        error: cause instanceof Error ? cause.message : '操作未完成，请重试。',
        notice: '',
      });
    } finally {
      if (quoteOperation.current === controller) quoteOperation.current = null;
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
    if (props.readOnly) return;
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
    const requestKey = `${identity}/${r.sourceId}/${r.revision}`;
    const requestId =
      retryRequests.current.get(requestKey) ?? crypto.randomUUID();
    retryRequests.current.set(requestKey, requestId);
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
        controller.signal,
      );
      if (controller.signal.aborted || current.current !== identity) return;
      // A later processing failure is a new user retry, while an unconfirmed
      // transport keeps the same key above until its receipt is received.
      retryRequests.current.delete(requestKey);
      setAction({ key: identity, busy: '', error: '', notice: '' });
      reload();
    } catch (cause) {
      if (!controller.signal.aborted && current.current === identity)
        setAction({
          key: identity,
          busy: '',
          error:
            cause instanceof Error ? cause.message : '操作未完成，请重试。',
          notice: '',
        });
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
  ) => {
    const buttonProps = {
      'aria-label': label,
      onClick,
      disabled,
      children: icon,
    };
    return (
      <Tooltip label={label} side="bottom" portal>
        <span data-reference-quote={quoteControl || undefined}>
          {className ? (
            <Button
              {...buttonProps}
              size="sm"
              type="button"
              className={`${className} ${files.iconAction}`}
            />
          ) : (
            <DocumentToolbarButton {...buttonProps} />
          )}
        </span>
      </Tooltip>
    );
  };
  const management = (r: ReferenceRevision) =>
    canManage(r) && props.onManage ? (
      <section className={css.management}>
        <p>管理（只有你能看到）</p>
        <div className={files.detailActions}>
          <button type="button" onClick={() => manage(r, 'audience')}>
            编辑资料
          </button>
          <button
            type="button"
            className={css.destructive}
            onClick={() =>
              manage(r, r.publication!.origin === 'file' ? 'revoke' : 'delete')
            }
          >
            {r.publication!.origin === 'file' ? '撤销资料' : '删除资料'}
          </button>
        </div>
      </section>
    ) : null;
  if (!props.active) return null;
  if (visibleStatus?.denied)
    return (
      <section className={files.empty} aria-label="企业资料">
        <p>无权访问</p>
      </section>
    );
  const actionError = activeAction?.error || download.error;
  return (
    <section
      className={`${files.panel} ${css.panel} ${reference ? css.detail : ''}`}
      aria-label="企业资料"
    >
      {!reference && actionError && (
        <WorkbenchPanelAlert>{actionError}</WorkbenchPanelAlert>
      )}
      {activeAction?.notice && (
        <div className={css.toast} role="status">
          {activeAction.notice}
        </div>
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
            scopedDownload={scopedDownload}
            onReadFailure={onResourceFailure}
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
                  {iconAction(
                    '引用到对话',
                    <IconPlusOutlineRegular size={16} />,
                    () => void quote(reference),
                    quoteDisabled(reference),
                    undefined,
                    true,
                  )}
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
                    <button
                      type="button"
                      disabled={quoteDisabled(reference)}
                      onClick={() => void quote(reference)}
                    >
                      <IconPlusOutlineRegular size={18} />
                      引用到对话
                    </button>
                    {scopedDownload ? (
                      <button
                        type="button"
                        onClick={() => downloadFile(reference)}
                      >
                        <IconDownloadOutlineRegular size={18} />
                        下载
                      </button>
                    ) : (
                      <a href={downloadUrl(reference)} download>
                        <IconDownloadOutlineRegular size={18} />
                        下载
                      </a>
                    )}
                    <button type="button" onClick={() => void copy(reference)}>
                      <IconLinkOutlineRegular size={18} />
                      复制链接
                    </button>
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
              onChange={(event) => {
                setQuery(event.target.value);
                setPage(null);
              }}
            />
            {props.onUpload && catalog?.options.writable && (
              <button
                type="button"
                onClick={() => props.onUpload?.(catalog.options)}
              >
                <WorkbenchFileIcon kind="upload" />
                上传
              </button>
            )}
          </div>
          <div className={files.tabs} aria-label="资料范围">
            {Object.entries(categories).map(([value, label]) => (
              <button
                type="button"
                key={value}
                aria-pressed={category === value}
                onClick={() => {
                  setCategory(value as keyof typeof categories);
                  setPage(null);
                }}
              >
                {label}
              </button>
            ))}
          </div>
          {visibleStatus?.error ? (
            <WorkbenchPanelAlert>
              资料加载失败{' '}
              <Button
                type="button"
                variant="outline"
                size="sm"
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
              aria-busy={visibleStatus?.loading}
              onScroll={() => {
                const node = list.current;
                if (
                  node &&
                  node.scrollHeight - node.scrollTop - node.clientHeight < 80 &&
                  catalog.nextCursor &&
                  !visibleStatus?.loading &&
                  !visibleStatus?.error
                )
                  setPage({ key: filterKey, cursor: catalog.nextCursor });
              }}
            >
              {catalog.references
                .filter((r) => r.publication)
                .map((r) => {
                  const subtitle = `${r.purpose} · ${r.publication!.publisherId === props.viewerId ? '我' : r.publication!.publisherName} · ${formatFileListDate(r.createdAt)}`;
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
                      disabled={deniedRevisions.includes(r.revisionId)}
                      onOpen={() =>
                        setSelected({
                          sourceId: r.sourceId,
                          revisionId: r.revisionId,
                        })
                      }
                      titleTrailing={
                        <span
                          className={css.scope}
                          title={audienceLabel(r)}
                          data-file-row-scope
                        >
                          {audienceLabel(r)}
                        </span>
                      }
                      subtitle={subtitle}
                      subtitleTitle={subtitle}
                      supplement={searchMatches.map((match) => (
                        <span className={css.excerpt} key={match.revisionId}>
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
                          {iconAction(
                            '引用到对话',
                            <IconPlusOutlineRegular size={15} />,
                            () => void quote(r),
                            quoteDisabled(r),
                            nativeFiles.tool,
                            true,
                          )}
                          <MaterialMenu
                            reference={r}
                            downloadUrl={downloadUrl(r)}
                            onDownload={
                              scopedDownload ? () => downloadFile(r) : undefined
                            }
                            onCopy={() => void copy(r)}
                            onManage={
                              canManage(r) && props.onManage
                                ? (kind) => manage(r, kind)
                                : undefined
                            }
                            className={nativeFiles.tool}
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
                  <h3>{query.trim() ? '未找到相关资料' : '还没有企业资料'}</h3>
                  <p>
                    {query.trim()
                      ? '换个关键词试试。'
                      : '你可以上传文件，也可以从交付成果添加。'}
                  </p>
                </div>
              )}
              {visibleStatus?.loading && (
                <WorkbenchListLoading label="正在读取企业资料" />
              )}
            </div>
          )}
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
  reference: ReferenceRevision;
  downloadUrl: string;
  onDownload?: () => void;
  onCopy: () => void;
  className?: string;
  iconSize?: number;
  onManage?: (action: ReferencePublicationManagementAction) => void;
}) {
  const [open, setOpen] = useState(false);
  const withdrawal =
    props.reference.publication!.origin === 'file' ? 'revoke' : 'delete';
  return (
    <Menu
      open={open}
      anchor={
        <Tooltip label="更多操作" side="bottom" disabled={open} portal>
          <button
            type="button"
            className={props.className ?? css.menuButton}
            aria-label={`资料选项 ${props.reference.fileName}`}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <IconEllipsisOutlineRegular size={props.iconSize ?? 20} />
          </button>
        </Tooltip>
      }
      items={[
        { id: 'download', label: '下载' },
        { id: 'copy', label: '复制链接' },
        ...(props.onManage
          ? [
              { id: 'audience', label: '编辑资料' },
              {
                id: withdrawal,
                label: withdrawal === 'revoke' ? '撤销资料' : '删除资料',
              },
            ]
          : []),
      ]}
      onClose={() => setOpen(false)}
      onSelect={(id) => {
        setOpen(false);
        if (id === 'copy') props.onCopy();
        else if (id === 'download') {
          if (props.onDownload) {
            props.onDownload();
            return;
          }
          const link = document.createElement('a');
          link.href = props.downloadUrl;
          link.download = props.reference.fileName;
          link.click();
        } else if (id === 'audience' || id === 'revoke' || id === 'delete')
          props.onManage?.(id);
      }}
      align="end"
      portal
    />
  );
}
