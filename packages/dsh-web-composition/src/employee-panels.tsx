import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from 'react';
import type { Context } from '@deepseek-ai/cordis';
import {
  Button,
  IconChecklistOutlineRegular,
  IconGlobeOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type {
  PropsRuntime,
  SessionIdOf,
} from '@deepseek-ai/dsh-client-ui-slots';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import type {} from '@deepseek-ai/dsh-client-ui-chat/client';
import type {} from '@deepseek-ai/dsh-client-ui-deliverables/client';
import type {} from '@deepseek-ai/dsh-client-locale/client';
import type {} from '@deepseek-ai/dsh-api-remotes/client';
import type {} from '@deepseek-ai/dsh-api-session-controller/client';
import { parseFileAddress } from '@deepseek-ai/dsh-util-workspace-path';
import { EnterpriseMaterialsPanel } from '../../../apps/web/app/chatflow/enterprise-materials-panel';
import {
  DeliveryFileAction,
  DocumentPreviewLoading,
} from '../../../apps/web/app/chatflow/document-preview-controls';
import { preloadNativePdfPreview } from '../../../apps/web/app/chatflow/native-document-preview';
import { savePanelDownload } from '../../../apps/web/lib/chatflow/employee-panel-data';
import { formatWorkbenchFileSize } from '../../../apps/web/lib/chatflow/file-size';
import { PresentedFileCard } from '../../../apps/web/app/chatflow/dsh-upstream/deliverables/PresentedFileCard';
import nativeDeliveryStyles from '../../../apps/web/app/chatflow/dsh-upstream/deliverables/Deliverables.module.css';
import { WorkbenchToastNotice } from '../../../apps/web/app/chatflow/workbench-panel-alert';
import {
  WorkbenchFilesPanel,
  prefetchEmployeeFiles,
} from '../../../apps/web/app/chatflow/workbench-files-panel';
import {
  WorkbenchEntries,
  WorkbenchGuideAction,
  WorkbenchStart,
  moduleLabels,
} from '../../../apps/web/app/chatflow/workbench-modules';
import {
  clearDeliverablesScopeOnDenial,
  clearMaterialsScopeOnDenial,
  ENTERPRISE_MATERIALS_RESOURCE,
  isWorkbenchReadDeniedStatus,
  getWorkbenchErrorStatus,
  materialsQueryParams,
  WORKBENCH_LIST_GC_MS,
  WORKBENCH_LIST_STALE_MS,
} from '../../../apps/web/app/chatflow/use-workbench-panel-query-scope';
import {
  ReferencePublicationQuerySchema,
  type NativeDeliveryResolutionSchema,
  type ReferenceSearchCursorSchema,
} from '@allrice/contracts';
import type { z } from 'zod';
import {
  assertEmployeePanelsCurrent,
  assertEmployeePanelSession,
  employeePanelKinds,
  employeePanelsSnapshot,
  guardEmployeePanelProps,
  subscribeEmployeePanels,
  insertEmployeePanelReference,
  type EmployeePanelKind,
} from './employee-panels-model';
import type {
  EmployeePanelsBinding,
  EmployeePanelsPort,
  EmployeePanelsSnapshot,
} from './employee-panels-port';
import { WorkbenchDeliverablePreview } from '../../../apps/web/app/chatflow/workspace-file-preview';
import {
  bindNativeChildTaskText,
  observeNativeSearchCitations,
} from './employee-chat-display';
import type { ReferencePublicationTarget } from '../../../apps/web/app/chatflow/reference-publication-dialog';
import type { ReferencePublicationOptions } from '../../../apps/web/app/chatflow/use-reference-publication-options';
import '@allrice/ui/tokens.css';
import css from './employee-panel-delivery.module.css';
import { EmployeePanelSurface } from './employee-panel-surface';
import {
  createEmployeePanelsDataPort,
  type EmployeePanelsDataResolver,
} from './employee-panels-data';
import {
  createEmployeePanelsHttpResolver,
  type EmployeePanelsHttpOptions,
} from '../../../apps/web/lib/chatflow/employee-panel-data-http';

import { sciencePackScopeKey } from './employee-science-pack-http';
import { formatScienceBundleResourceAddress } from './employee-science-review-board-client';
import {
  SidebarBrowserCard,
  SidebarBrowserPanel,
} from './sidebar-browser-panel';
import { sidebarBrowserStatus } from './sidebar-browser-connection';

const sidebarBrowserTab = 'allrice-cloud-sidebar-browser';
const sidebarBrowserTitle = '云端浏览器';
type SidebarScope = ReturnType<typeof createSidebarScope>;
const browserScopes = new WeakMap<
  EmployeePanelsBinding,
  Map<string, SidebarScope>
>();

function createSidebarScope(
  binding: EmployeePanelsBinding,
  snapshot: EmployeePanelsSnapshot,
  threadId: string,
) {
  const { organizationId, employeeInstanceId } =
    snapshot.publicationManagement!;
  const selection = {
    organizationId,
    employeeInstanceId,
    threadId,
    workspaceId: snapshot.files.workspaceId,
  };
  const owner = snapshot.dataAuthority;
  const signal = owner
    ? AbortSignal.any([binding.signal, owner])
    : binding.signal;
  return {
    owner,
    signal,
    selection,
    status: sidebarBrowserStatus(selection, signal),
    requestOpen: undefined as ((url: string) => boolean) | undefined,
  };
}

function sidebarScope(
  binding: EmployeePanelsBinding,
  snapshot: EmployeePanelsSnapshot | null,
) {
  if (
    !binding.sidebarBrowserEnabled ||
    !snapshot?.publicationManagement?.threadId ||
    binding.signal.aborted ||
    snapshot.dataAuthority?.aborted ||
    (snapshot.loginSessionId && !snapshot.dataAuthority)
  )
    return null;
  let scopes = browserScopes.get(binding);
  if (!scopes) browserScopes.set(binding, (scopes = new Map()));
  const found = scopes.get(snapshot.scopeKey);
  if (found && found.owner === snapshot.dataAuthority && !found.signal.aborted)
    return found;
  const browser = createSidebarScope(
    binding,
    snapshot,
    snapshot.publicationManagement.threadId,
  );
  scopes.set(snapshot.scopeKey, browser);
  browser.signal.addEventListener(
    'abort',
    () => {
      if (scopes.get(snapshot.scopeKey) === browser)
        scopes.delete(snapshot.scopeKey);
    },
    { once: true },
  );
  return browser;
}

const noSidebarStatus = () => undefined;
const noSidebarSubscription = () => () => undefined;

function useSidebarBrowserAvailable(browser: SidebarScope | null) {
  return (
    useSyncExternalStore(
      browser?.status.subscribe ?? noSidebarSubscription,
      browser?.status.snapshot ?? noSidebarStatus,
      browser?.status.snapshot ?? noSidebarStatus,
    )?.availability === 'available'
  );
}

function SidebarBrowserGuideEntry({
  browser,
  open,
}: {
  browser: SidebarScope;
  open(): void;
}) {
  if (!useSidebarBrowserAvailable(browser)) return null;
  return (
    <WorkbenchGuideAction
      icon={<IconGlobeOutlineRegular size={27} />}
      title="云端浏览器"
      description="查看 AI 浏览并接管网页"
      onClick={open}
    />
  );
}

function SidebarBrowserPane({
  binding,
  sessionId,
  useTabInfo,
}: PropsRuntime<'sidebar.right.pane.tab'> & {
  binding: EmployeePanelsBinding;
}) {
  const snapshot = useOwner(binding, sessionId);
  const browser = sidebarScope(binding, snapshot);
  const { tab } = useTabInfo();
  const authority = useMemo(
    () =>
      browser ? AbortSignal.any([browser.signal, tab.signal]) : tab.signal,
    [browser, tab.signal],
  );
  if (!browser || !tab.visible || authority.aborted) return null;
  return (
    <EmployeePanelSurface part="body" key={snapshot?.scopeKey}>
      <SidebarBrowserPanel
        selection={browser.selection}
        source={browser.status}
        authority={authority}
        requestOpen={(url) => browser.requestOpen?.(url) ?? false}
      />
    </EmployeePanelSurface>
  );
}

function SidebarBrowserDock({
  ctx,
  binding,
  sessionId,
  input,
  inputActions,
}: PropsRuntime<'conversation.input.dock'> & {
  ctx: Context;
  binding: EmployeePanelsBinding;
}) {
  const snapshot = useOwner(binding, sessionId);
  const browser = sidebarScope(binding, snapshot);
  useEffect(() => {
    if (!browser || !snapshot) return;
    const open = (url: string) => {
      assertEmployeePanelSession(ctx, sessionId);
      assertEmployeePanelsCurrent(binding, sessionId, snapshot, browser.signal);
      if (browser.status.snapshot().availability !== 'available') return false;
      if (input.phase !== 'plain' || input.draft || input.attachmentIds.length)
        return false;
      if (
        !inputActions.insertText(
          `请在云端浏览器中打开 ${url}，保持页面打开，交由我操作。`,
          inputActions.captureInsertion(),
        )
      )
        return false;
      inputActions.submit();
      return true;
    };
    browser.requestOpen = open;
    return () => {
      if (browser.requestOpen === open) browser.requestOpen = undefined;
    };
  }, [binding, browser, ctx, input, inputActions, sessionId, snapshot]);
  return browser ? (
    <SidebarBrowserCard
      source={browser.status}
      open={() => {
        assertEmployeePanelSession(ctx, sessionId);
        ctx.sidebarRight.openTab(sidebarBrowserTab);
      }}
    />
  ) : null;
}

const ReferencePublicationDialog = lazy(() =>
  import('../../../apps/web/app/chatflow/reference-publication-dialog').then(
    ({ ReferencePublicationDialog }) => ({
      default: ReferencePublicationDialog,
    }),
  ),
);
const ReferencePublicationPending = lazy(() =>
  import('../../../apps/web/app/chatflow/reference-publication-dialog').then(
    ({ ReferencePublicationPending }) => ({
      default: ReferencePublicationPending,
    }),
  ),
);
const publicationNotices = {
  file: '已添加为企业资料',
  upload: '已发布',
  audience: '范围已修改',
  revoke: '资料已撤销',
  delete: '资料已删除',
};

function useOwner(binding: EmployeePanelsBinding, sessionId: SessionIdOf) {
  const subscribe = useCallback(
    (listener: () => void) =>
      subscribeEmployeePanels(binding, sessionId, listener),
    [binding, sessionId],
  );
  const read = useCallback(
    () => employeePanelsSnapshot(binding, sessionId),
    [binding, sessionId],
  );
  return useSyncExternalStore(subscribe, read, read);
}

type EmployeePanelContentProps = {
  ctx: Context;
  binding: EmployeePanelsBinding;
  sessionId: SessionIdOf;
  snapshot: EmployeePanelsSnapshot;
  signal: AbortSignal;
  kind: EmployeePanelKind;
  active?: boolean;
  previewHeaderAction?: ReactNode;
};

type PublicationActions = {
  edit(
    target: ReferencePublicationTarget,
    options?: ReferencePublicationOptions,
  ): void;
  createdMaterial?: { sourceId: string; revisionId: string };
};

/** Exported render seam uses the real components. */
export function EmployeePanelContent(props: EmployeePanelContentProps) {
  const { kind, snapshot } = props;
  if (kind === 'materials' || kind === 'files') {
    const data = snapshot[kind];
    if (snapshot.publicationManagement && data.viewerId && data.dataClient)
      return (
        <EmployeePublicationPanel
          key={JSON.stringify([
            snapshot.scopeKey,
            data.viewerId,
            snapshot.publicationManagement,
          ])}
          {...props}
          kind={kind}
          viewerId={data.viewerId}
        />
      );
  }
  return employeePanelView(props);
}

function EmployeePublicationPanel({
  viewerId,
  ...props
}: Omit<EmployeePanelContentProps, 'kind'> & {
  kind: 'materials' | 'files';
  viewerId: string;
}) {
  const { binding, kind, signal, snapshot } = props;
  const isActive = props.active !== false;
  const { workspaceId, headers, dataClient, queryScope, onAuthStatus } =
    snapshot[kind];
  const authority = queryScope?.signal;
  const [publication, setPublication] = useState<{
    authority?: AbortSignal;
    target: ReferencePublicationTarget;
    options?: ReferencePublicationOptions;
  } | null>(null);
  const [notice, setNotice] = useState('');
  const [createdMaterial, setCreatedMaterial] = useState<{
    sourceId: string;
    revisionId: string;
  }>();
  const sameAuthority = publication?.authority === authority;
  useEffect(() => {
    if (!publication) return;
    const discard = () => setPublication(null);
    if (!sameAuthority || authority?.aborted) {
      discard();
      return;
    }
    authority?.addEventListener('abort', discard, { once: true });
    return () => authority?.removeEventListener('abort', discard);
  }, [authority, sameAuthority, publication]);
  return (
    <>
      {isActive && dataClient && snapshot.publicationManagement && (
        <Suspense fallback={null}>
          <ReferencePublicationPending
            queryScope={queryScope}
            onAuthStatus={onAuthStatus}
            workspaceId={workspaceId}
            viewerId={viewerId}
            receiptScope={snapshot.publicationManagement}
            dataClient={dataClient}
            panel={kind}
            dialogOpen={publication !== null}
            signal={signal}
          />
        </Suspense>
      )}
      {employeePanelView(props, {
        createdMaterial,
        edit(target, options) {
          if (!isActive || authority?.aborted) return;
          setNotice('');
          setPublication({ authority, target, options });
        },
      })}
      {publication && sameAuthority && !authority?.aborted && (
        <Suspense fallback={null}>
          <ReferencePublicationDialog
            active={isActive}
            queryScope={queryScope}
            onAuthStatus={onAuthStatus}
            workspaceId={workspaceId}
            viewerId={viewerId}
            headers={headers}
            dataClient={dataClient}
            receiptScope={snapshot.publicationManagement}
            target={publication.target}
            options={publication.options}
            onClose={() => setPublication(null)}
            onSaved={(saved) => {
              if (
                signal.aborted ||
                binding.signal.aborted ||
                queryScope?.signal.aborted
              )
                return;
              if (publication.target.kind === 'upload' && saved.revisionId)
                setCreatedMaterial({
                  sourceId: saved.sourceId,
                  revisionId: saved.revisionId,
                });
              setPublication(null);
              setNotice(publicationNotices[publication.target.kind]);
              window.dispatchEvent(
                new Event('allrice:workbench-files-changed'),
              );
            }}
          />
        </Suspense>
      )}
      {isActive && notice && (
        <WorkbenchToastNotice className={css.publicationNotice}>
          {notice}
        </WorkbenchToastNotice>
      )}
    </>
  );
}

function employeePanelView(
  {
    binding,
    ctx,
    kind,
    sessionId,
    signal,
    snapshot,
    active = true,
    previewHeaderAction,
  }: EmployeePanelContentProps,
  publication?: PublicationActions,
) {
  const isActive = active !== false;
  const current = () => {
    assertEmployeePanelSession(ctx, sessionId);
    assertEmployeePanelsCurrent(binding, sessionId, snapshot, signal);
  };
  const reference = (
    value: Parameters<typeof insertEmployeePanelReference>[4],
  ) => {
    current();
    insertEmployeePanelReference(binding, sessionId, snapshot, signal, value);
  };
  const edit = (
    target: ReferencePublicationTarget,
    options?: ReferencePublicationOptions,
  ) => {
    if (!isActive) return;
    current();
    publication?.edit(target, options);
  };
  switch (kind) {
    case 'materials': {
      const props = guardEmployeePanelProps(snapshot.materials, current);
      return (
        <EnterpriseMaterialsPanel
          {...props}
          onAuthStatus={snapshot.materials.onAuthStatus}
          active={isActive}
          readOnly={snapshot.materials.readOnly || !binding.port.useReference}
          initialReference={
            publication?.createdMaterial ?? props.initialReference
          }
          onUse={reference}
          onUpload={
            publication
              ? (options) => edit({ kind: 'upload' }, options)
              : props.onUpload
          }
          onManage={
            publication
              ? (reference, kind, options) => edit({ kind, reference }, options)
              : props.onManage
          }
        />
      );
    }
    case 'files': {
      const readOnly = snapshot.files.readOnly || !binding.port.useReference;
      const props = guardEmployeePanelProps(snapshot.files, current);
      const guardedOnRead = props.onRead
        ? () => {
            if (!isActive) return;
            props.onRead?.();
          }
        : undefined;
      const publish: typeof props.onPublish = publication
        ? (file) => edit({ kind: 'file', file })
        : props.onPublish;
      const sciencePack = ctx.get?.('allriceScienceReviewPack');
      if (snapshot.filePreview)
        return (
          <WorkbenchDeliverablePreview
            scope={snapshot.scopeKey}
            viewerId={props.viewerId}
            objectId={snapshot.filePreview.objectId}
            initialDeliverable={snapshot.filePreview.initialDeliverable}
            initialDeliverableDenialRevision={
              snapshot.filePreview.initialDeliverableDenialRevision
            }
            resolvedPreviewFile={snapshot.filePreview.resolvedPreviewFile}
            resolvedPreviewRevision={
              snapshot.filePreview.resolvedPreviewRevision
            }
            workspaceId={props.workspaceId}
            tenantHeaders={props.headers}
            dataClient={props.dataClient}
            queryScope={props.queryScope}
            employeeColors={snapshot.employeeColors}
            onAuthStatus={snapshot.files.onAuthStatus}
            onAccessDenied={snapshot.filePreview.onAccessDenied}
            headerAction={previewHeaderAction}
            renderFileHeaderAction={(file) =>
              sciencePack &&
              file.scienceBundle && (
                <EmployeeScienceReviewEntry
                  pack={sciencePack}
                  sessionId={sessionId}
                  visible={isActive}
                  destination={file.scienceBundle}
                  open={() => {
                    current();
                    ctx.sidebarRight.openResource(
                      formatScienceBundleResourceAddress({
                        sessionId,
                        ...file.scienceBundle,
                      }),
                    );
                  }}
                />
              )
            }
            active={isActive}
            onBack={() => {
              current();
              snapshot.filePreview?.close();
            }}
            onPublish={publication ? publish : undefined}
            fileActions={
              readOnly
                ? undefined
                : { sessionId: props.sessionId, onUse: reference }
            }
          />
        );
      return (
        <WorkbenchFilesPanel
          {...props}
          onAuthStatus={snapshot.files.onAuthStatus}
          active={isActive}
          onRead={guardedOnRead}
          readOnly={readOnly}
          onUse={reference}
          onPublish={publish}
        />
      );
    }
  }
}

export function EmployeePanelBody({
  ctx,
  binding,
  kind,
  sessionId,
  useTabInfo,
}: PropsRuntime<'sidebar.right.pane.tab'> & {
  ctx: Context;
  binding: EmployeePanelsBinding;
  kind: EmployeePanelKind;
}) {
  const snapshot = useOwner(binding, sessionId);
  const { tab } = useTabInfo();
  const [visitedScope, setVisitedScope] = useState<string | null>(() =>
    tab.visible ? (snapshot?.scopeKey ?? null) : null,
  );
  const latestScopeKey = useRef<string | undefined>(snapshot?.scopeKey);
  latestScopeKey.current = snapshot?.scopeKey;
  useEffect(() => {
    if (!snapshot?.scopeKey) {
      if (visitedScope !== null) setVisitedScope(null);
      return;
    }
    if (tab.visible && visitedScope !== snapshot.scopeKey) {
      setVisitedScope(snapshot.scopeKey);
    }
  }, [tab.visible, snapshot?.scopeKey, visitedScope]);
  const attached =
    tab.visible ||
    Boolean(snapshot?.scopeKey && visitedScope === snapshot.scopeKey);
  const lifetime = useMemo(
    () => new AbortController(),
    [sessionId, snapshot?.scopeKey, tab.signal, attached],
  );
  useEffect(() => () => lifetime.abort(), [lifetime]);
  const signal = useMemo(
    () => AbortSignal.any([binding.signal, tab.signal, lifetime.signal]),
    [binding.signal, tab.signal, lifetime],
  );
  if (!snapshot || !attached || signal.aborted) return null;
  return (
    <EmployeePanelSurface
      part="body"
      key={snapshot.scopeKey}
      hidden={!tab.visible}
    >
      <EmployeePanelContent
        ctx={ctx}
        binding={binding}
        sessionId={sessionId}
        snapshot={snapshot}
        signal={signal}
        kind={kind}
        active={tab.visible}
      />
    </EmployeePanelSurface>
  );
}

export function EmployeePanelsHeader({
  ctx,
  binding,
  sessionId,
}: PropsRuntime<'conversation.session.header.utilities'> & {
  ctx: Context;
  binding: EmployeePanelsBinding;
}) {
  const snapshot = useOwner(binding, sessionId);
  const filesUnread = useEmployeePanelsUnread(snapshot);
  const browser = sidebarScope(binding, snapshot);
  const browserAvailable = useSidebarBrowserAvailable(browser);
  useEffect(() => {
    // The native store is adopted during render, after the selection signal.
    const sidebar = ctx.sidebarRight;
    for (const tab of sidebar.tabsIn(sessionId))
      if (tab.kind === 'allrice-employee-panels.workflow')
        sidebar.closeIn(sessionId, tab.id);
  }, [ctx, sessionId]);
  return snapshot ? (
    <EmployeePanelSurface part="header">
      <EmployeePanelsEntries
        ctx={ctx}
        binding={binding}
        sessionId={sessionId}
        snapshot={snapshot}
        filesUnread={filesUnread}
        additionalEntry={
          browser && browserAvailable
            ? {
                label: '云端浏览器',
                icon: <IconGlobeOutlineRegular size={20} />,
                open() {
                  assertEmployeePanelSession(ctx, sessionId);
                  assertEmployeePanelsCurrent(
                    binding,
                    sessionId,
                    snapshot,
                    browser.signal,
                  );
                  ctx.sidebarRight.openTab(sidebarBrowserTab);
                },
              }
            : undefined
        }
      />
    </EmployeePanelSurface>
  ) : null;
}

const noUnreadSubscription = () => () => undefined;

export function useEmployeePanelsUnread(
  snapshot: EmployeePanelsSnapshot | null,
) {
  const source = snapshot?.filesUnreadSource;
  const read = source?.getSnapshot ?? (() => snapshot?.filesUnread ?? null);
  return useSyncExternalStore(
    source?.subscribe ?? noUnreadSubscription,
    read,
    read,
  );
}

/** Four launchers reuse the approved view; native panes own selection state. */
export function EmployeePanelsEntries({
  ctx,
  binding,
  sessionId,
  snapshot,
  filesUnread = snapshot.filesUnread,
  additionalEntry,
}: {
  ctx: Context;
  binding: EmployeePanelsBinding;
  sessionId: SessionIdOf;
  snapshot: EmployeePanelsSnapshot;
  filesUnread?: number | null;
  additionalEntry?: ComponentProps<typeof WorkbenchEntries>['additionalEntry'];
}) {
  return (
    <WorkbenchEntries
      additionalEntry={additionalEntry}
      counts={{
        files: filesUnread ?? 0,
        materials: 0,
      }}
      open={ctx.sidebarRight.isExpanded()}
      showToggle={false}
      onToggle={() => ctx.sidebarRight.toggleExpanded()}
      onOpen={(kind) => {
        assertEmployeePanelSession(ctx, sessionId);
        assertEmployeePanelsCurrent(binding, sessionId, snapshot);
        ctx.sidebarRight.openTab(employeePanelKinds[kind]);
      }}
      onPrefetch={(kind) => {
        if (binding.signal.aborted) return;
        if (kind === 'files') {
          prefetchEmployeeFiles(snapshot.files);
          return;
        }
        if (kind === 'materials') {
          const { queryScope, dataClient, workspaceId, viewerId } =
            snapshot.materials;
          if (
            !queryScope ||
            queryScope.signal.aborted ||
            !dataClient ||
            !viewerId
          )
            return;
          const params = materialsQueryParams('all', '', undefined);
          void queryScope
            .prefetchInfinite<
              Awaited<ReturnType<typeof dataClient.queryMaterials>>,
              z.infer<typeof ReferenceSearchCursorSchema> | null
            >({
              resource: ENTERPRISE_MATERIALS_RESOURCE,
              params,
              initialPageParam: null,
              getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
              staleTime: WORKBENCH_LIST_STALE_MS,
              gcTime: WORKBENCH_LIST_GC_MS,
              async read(pageParam, signal) {
                const input = ReferencePublicationQuerySchema.parse({
                  query: '',
                  category: 'all',
                  limit: 20,
                  ...(pageParam ? { cursor: pageParam } : {}),
                });
                try {
                  const value = await dataClient.queryMaterials(
                    { workspaceId, query: input },
                    signal,
                  );
                  if (
                    value.viewerId !== viewerId ||
                    value.options.workspaceId !== workspaceId
                  ) {
                    throw Error('资料加载失败');
                  }
                  return value;
                } catch (cause) {
                  if (!signal.aborted && isWorkbenchReadDeniedStatus(cause)) {
                    clearMaterialsScopeOnDenial(queryScope, {
                      cause,
                      onAuthStatus: snapshot.materials.onAuthStatus,
                      excludeListParams: params,
                    });
                  }
                  throw cause;
                }
              },
            })
            .catch(() => {});
        }
      }}
    />
  );
}

function EmployeeScienceReviewEntry({
  pack,
  sessionId,
  visible,
  destination,
  open,
}: {
  pack: Context['allriceScienceReviewPack'];
  sessionId: SessionIdOf;
  visible: boolean;
  destination?: { seriesId: string; versionId: string };
  open: () => void;
}) {
  if (!pack.useEnabled(sessionId, visible)) return null;
  return destination ? (
    <DeliveryFileAction
      label="查看评审板"
      tone="success"
      className={css.deliveryReviewAction}
      onOpen={open}
    />
  ) : (
    <WorkbenchGuideAction
      icon={<IconChecklistOutlineRegular size={27} />}
      title="科研评审板"
      description="查看、标注和对比科研图谱"
      onClick={open}
    />
  );
}

export function EmployeePanelsGuide({
  ctx,
  binding,
  sessionId,
  useTabInfo,
}: PropsRuntime<'sidebar.right.tab.guide'> & {
  ctx: Context;
  binding: EmployeePanelsBinding;
}) {
  const snapshot = useOwner(binding, sessionId);
  const { tab } = useTabInfo();
  const sciencePack = ctx.get?.('allriceScienceReviewPack');
  const browser = sidebarScope(binding, snapshot);
  if (!snapshot || !tab.visible) return null;
  return (
    <EmployeePanelSurface part="body">
      <WorkbenchStart
        additionalEntry={
          <>
            {browser && (
              <SidebarBrowserGuideEntry
                browser={browser}
                open={() => {
                  assertEmployeePanelSession(ctx, sessionId);
                  assertEmployeePanelsCurrent(
                    binding,
                    sessionId,
                    snapshot,
                    tab.signal,
                  );
                  tab.actions.openTab(sidebarBrowserTab, { replaceTab: true });
                }}
              />
            )}
            {sciencePack && (
              <EmployeeScienceReviewEntry
                pack={sciencePack}
                sessionId={sessionId}
                visible={tab.visible}
                open={() => {
                  assertEmployeePanelSession(ctx, sessionId);
                  assertEmployeePanelsCurrent(
                    binding,
                    sessionId,
                    snapshot,
                    tab.signal,
                  );
                  tab.actions.openResource(
                    formatScienceBundleResourceAddress({ sessionId }),
                    { replaceTab: true },
                  );
                }}
              />
            )}
          </>
        }
        onOpen={(kind) => {
          assertEmployeePanelSession(ctx, sessionId);
          assertEmployeePanelsCurrent(binding, sessionId, snapshot, tab.signal);
          tab.actions.openTab(employeePanelKinds[kind], { replaceTab: true });
        }}
      />
    </EmployeePanelSurface>
  );
}

const nativeDeliveryTab = 'allrice-native-delivery';
const workspaceSvgTab = 'allrice-workspace-svg';
const nativeFilePattern = 'dsh-resource://file/session/[\\s\\S]+';
const exactDeliveryResource = 'dsh-resource://allrice-delivery-version/';

function presentedCoordinates(actionUrl: string, sessionId: string) {
  const url = new URL(actionUrl, 'https://allrice.invalid/');
  const fields = url.searchParams;
  const sequence = Number(fields.get('seq'));
  const index = Number(fields.get('index'));
  if (
    url.origin !== 'https://allrice.invalid' ||
    url.pathname !== '/api/present.open' ||
    fields.get('sessionId') !== sessionId ||
    !fields.has('seq') ||
    !fields.has('index') ||
    !Number.isSafeInteger(sequence) ||
    sequence < 1 ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index >= 8
  )
    return;
  return { sequence, index };
}

function exactDeliveryAddress(address: string) {
  if (!address.startsWith(exactDeliveryResource)) return;
  const [session, sequence, index, extra] = address
    .slice(exactDeliveryResource.length)
    .split('/');
  if (!session || extra !== undefined) return;
  try {
    const sessionId = decodeURIComponent(session);
    const query = new URLSearchParams({
      sessionId,
      seq: sequence ?? '',
      index: index ?? '',
    });
    const coords = presentedCoordinates('api/present.open?' + query, sessionId);
    return coords && { sessionId, ...coords };
  } catch {
    return;
  }
}

export function NativeDeliveryVersionAction({
  actionUrl,
  sessionId,
  ctx,
  binding,
}: Pick<
  PropsRuntime<'deliverables.file.actions'>,
  'actionUrl' | 'sessionId'
> & {
  ctx: Context;
  binding: EmployeePanelsBinding;
}) {
  const snapshot = useOwner(binding, sessionId);
  const coords = presentedCoordinates(actionUrl, sessionId);
  const label = useSyncExternalStore(
    (listener) => ctx.locale.subscribe(listener),
    () => ctx.locale.resolveText({ zh: '查看详情', en: 'View details' }),
  );
  if (!coords || !snapshot?.files.dataClient) return null;
  return (
    <DeliveryFileAction
      label={label}
      onOpen={() => {
        openDeliveryOccurrence(
          ctx,
          binding,
          snapshot.scopeKey,
          sessionId,
          coords.sequence,
          coords.index,
        );
      }}
    />
  );
}

function openDeliveryOccurrence(
  ctx: Context,
  binding: EmployeePanelsBinding,
  scopeKey: string,
  sessionId: SessionIdOf,
  sequence: number,
  index: number,
) {
  assertEmployeePanelSession(ctx, sessionId);
  assertEmployeePanelsCurrent(binding, sessionId, { scopeKey }, binding.signal);
  ctx.sidebarRight.openResource(
    exactDeliveryResource +
      [encodeURIComponent(sessionId), sequence, index].join('/'),
  );
}

type PresentedFile = {
  path: string;
  seq: number;
  index: number;
  description?: string;
};
type DeliveryTurnData = {
  get(
    key: 'deliverables',
  ): { presented?: readonly PresentedFile[] } | undefined;
};

function deliveryRank(extension?: string) {
  switch (extension) {
    case 'docx':
    case 'pptx':
    case 'pdf':
      return 0;
    case 'zip':
      return 2;
    default:
      return 1;
  }
}

/** Keep DSH's latest occurrence per path before the closing reply. Only
 * reorder the business surface before applying its native four-file limit. */
export function groupedDeliveryFiles(
  data: DeliveryTurnData,
  closingSeq: number,
) {
  const byPath = new Map<string, PresentedFile>();
  for (const file of data.get('deliverables')?.presented ?? [])
    if (file.seq < closingSeq) byPath.set(file.path, file);
  return [...byPath.values()]
    .map((file) => ({
      ...file,
      rank: deliveryRank(file.path.split('.').at(-1)?.toLowerCase()),
    }))
    .sort((a, b) => a.rank - b.rank);
}

export function EmployeeDeliveryGroups({
  ctx,
  binding,
  sessionId,
  turn,
  seq,
}: Pick<
  PropsRuntime<'conversation.chat.turnTail'>,
  'sessionId' | 'turn' | 'seq'
> & {
  ctx: Context;
  binding: EmployeePanelsBinding;
}) {
  const snapshot = useOwner(binding, sessionId);
  const [expanded, setExpanded] = useState(false);
  const files = groupedDeliveryFiles(
    turn.data as unknown as DeliveryTurnData,
    seq,
  );
  const valid =
    files.length > 0 &&
    files.every(
      ({ path, seq, index }) =>
        path.startsWith('/work/') &&
        Number.isSafeInteger(seq) &&
        seq > 0 &&
        Number.isSafeInteger(index) &&
        index >= 0 &&
        index < 8,
    );
  const visible = expanded ? files : files.slice(0, 4);
  const coordinatesKey = JSON.stringify(
    visible.map(({ seq, index }) => ({ sequence: seq, index })),
  );
  const group = useRef<HTMLDivElement>(null);
  const scope = snapshot?.files.queryScope;
  const revision = useSyncExternalStore(
    scope?.subscribe ?? noUnreadSubscription,
    () => scope?.denialRevision,
    () => scope?.denialRevision,
  );
  const authority = snapshot?.dataAuthority;
  const scopeKey = snapshot?.scopeKey;
  const workspaceId = snapshot?.files.workspaceId;
  const data = snapshot?.files.dataClient;
  const [seen, setSeen] = useState(false);
  const [metadata, setMetadata] = useState<{
    key: string;
    authority: AbortSignal | undefined;
    revision: number | undefined;
    files: Map<string, z.infer<typeof NativeDeliveryResolutionSchema>>;
  }>();
  const metadataKey = JSON.stringify([scopeKey, coordinatesKey]);
  const deniedRead = useRef<
    | {
        key: string;
        authority: AbortSignal | undefined;
      }
    | undefined
  >(undefined);
  const current =
    metadata?.key === metadataKey &&
    metadata.authority === authority &&
    metadata.revision === revision &&
    !authority?.aborted &&
    !scope?.signal.aborted
      ? metadata.files
      : undefined;
  const sciencePack = ctx.get?.('allriceScienceReviewPack');

  useEffect(() => {
    const element = group.current;
    if (!element || seen || !valid || !data) return;
    if (typeof IntersectionObserver === 'undefined') {
      setSeen(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some(({ isIntersecting }) => isIntersecting)) {
        setSeen(true);
        observer.disconnect();
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [seen, valid, data]);

  useEffect(() => {
    if (
      !valid ||
      !seen ||
      !data ||
      !workspaceId ||
      !scopeKey ||
      (deniedRead.current?.key === metadataKey &&
        deniedRead.current.authority === authority)
    )
      return;
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      binding.signal,
      ...(authority ? [authority] : []),
      ...(scope ? [scope.signal] : []),
    ]);
    void (async () => {
      signal.throwIfAborted();
      const entries =
        ctx.sessions.binding(sessionId)?.eventSource.getSnapshot().entries ??
        [];
      const coords = JSON.parse(coordinatesKey) as {
        sequence: number;
        index: number;
      }[];
      const pages = new Map<
        number,
        Awaited<ReturnType<typeof readDeliveryHistory>>
      >();
      const pairs: { key: string; coordinate: string; occurrence: string }[] =
        [];
      for (const exact of coords) {
        signal.throwIfAborted();
        let file = nativeDeliveryOccurrence(entries, exact);
        if (!file) {
          if (!pages.has(exact.sequence))
            pages.set(
              exact.sequence,
              await readDeliveryHistory(ctx, sessionId, exact.sequence, signal),
            );
          file = nativeDeliveryOccurrence(
            pages.get(exact.sequence) ?? [],
            exact,
          );
        }
        if (!file?.path.startsWith('/work/')) continue;
        const [coordinate, occurrence] = await Promise.all([
          deliveryDigest([sessionId, file.path]),
          deliveryDigest(file.key),
        ]);
        pairs.push({
          key: exact.sequence + ':' + exact.index,
          coordinate,
          occurrence,
        });
      }
      signal.throwIfAborted();
      const resolved = new Map<
        string,
        z.infer<typeof NativeDeliveryResolutionSchema>
      >();
      for (let start = 0; start < pairs.length; start += 32) {
        const batch = pairs.slice(start, start + 32);
        const values = await data.resolveNativeDeliveryBatch(
          {
            workspaceId,
            coordinates: batch.map(({ coordinate, occurrence }) => ({
              coordinate,
              occurrence,
            })),
          },
          signal,
        );
        if (values.length !== batch.length)
          throw Error('Invalid delivery batch');
        for (const [index, file] of values.entries()) {
          if (file) resolved.set(batch[index]!.key, file);
        }
      }
      signal.throwIfAborted();
      if (revision === scope?.denialRevision)
        setMetadata({ key: metadataKey, authority, revision, files: resolved });
    })().catch((cause: unknown) => {
      if (signal.aborted || !isWorkbenchReadDeniedStatus(cause)) return;
      deniedRead.current = { key: metadataKey, authority };
      const status = getWorkbenchErrorStatus(cause);
      if (scope && (status === 401 || status === 403))
        clearDeliverablesScopeOnDenial(scope, { status });
    });
    return () => controller.abort();
  }, [
    authority,
    binding.signal,
    coordinatesKey,
    ctx,
    data,
    metadataKey,
    revision,
    scope,
    scopeKey,
    seen,
    sessionId,
    valid,
    workspaceId,
  ]);

  if (!snapshot || !data || !valid) return null;
  return (
    <div
      ref={group}
      className={nativeDeliveryStyles.root + ' ' + css.deliveryGroups}
      data-allrice-delivery-groups=""
    >
      <div
        className={nativeDeliveryStyles.presented}
        data-single={visible.length === 1 || undefined}
      >
        {visible.map(({ path, seq, index, description }) => {
          const key = seq + ':' + index;
          const name = path.split('/').at(-1) ?? path;
          const file = current?.get(key);
          const bytes = file?.previewFile?.sizeBytes;
          const size =
            bytes === undefined ? undefined : formatWorkbenchFileSize(bytes);
          const destination = file?.scienceBundle;
          const open = () =>
            openDeliveryOccurrence(
              ctx,
              binding,
              snapshot.scopeKey,
              sessionId,
              seq,
              index,
            );
          return (
            <PresentedFileCard
              key={key}
              file={{
                path: name,
                description: [size, description].filter(Boolean).join(' · '),
              }}
              onPreview={open}
              actions={
                <div className={css.deliveryActions}>
                  <DeliveryFileAction
                    label="查看详情"
                    ariaLabel={'查看详情 ' + name}
                    onOpen={open}
                  />
                  {sciencePack && destination && (
                    <EmployeeScienceReviewEntry
                      pack={sciencePack}
                      sessionId={sessionId}
                      visible={seen}
                      destination={destination}
                      open={() => {
                        assertEmployeePanelSession(ctx, sessionId);
                        assertEmployeePanelsCurrent(
                          binding,
                          sessionId,
                          snapshot,
                          binding.signal,
                        );
                        if (
                          scope?.signal.aborted ||
                          scope?.denialRevision !== revision
                        )
                          return;
                        ctx.sidebarRight.openResource(
                          formatScienceBundleResourceAddress({
                            sessionId,
                            ...destination,
                          }),
                        );
                      }}
                    />
                  )}
                </div>
              }
            />
          );
        })}
      </div>
      {files.length > 4 && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={nativeDeliveryStyles.toggle}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? '收起' : '查看全部 ' + files.length + ' 项'}
        </Button>
      )}
    </div>
  );
}

function nativeDeliveryAddress(ctx: Context, address: string) {
  const file = parseFileAddress(address);
  const currentSessionId = ctx.sidebarRight.mounted.getSnapshot();
  if (
    file?.scope !== 'session' ||
    !currentSessionId ||
    file.sessionId !== currentSessionId ||
    (file.path.startsWith('/') && !file.path.startsWith('/work/'))
  )
    return;
  const canonical = file.path.startsWith('/')
    ? file.path
    : [
        ctx.sessions?.list.getSnapshot().byId[currentSessionId]?.cwd,
        file.path,
      ].join('/');
  if (!canonical.startsWith('/work/')) return;
  const parts = canonical
    .slice('/work/'.length)
    .split('/')
    .filter((part) => part && part !== '.');
  if (
    !parts.length ||
    parts.some((part) => part.startsWith('.')) ||
    Array.from(file.path).some(
      (part) => part < ' ' || part === '\u007f' || part === '\\',
    )
  )
    return;
  return {
    sessionId: currentSessionId,
    path: '/work/' + parts.join('/'),
    name: parts.at(-1)!,
  };
}

/** A file address does not encode its triggering view. Only addresses
 * announced by a loaded native delivery card belong to this extension. */
function visibleNativeDelivery(ctx: Context, address: string) {
  const file = nativeDeliveryAddress(ctx, address);
  if (!file) return;
  try {
    const chat = ctx.uiConversation
      .binding(file.sessionId)
      .target('chat')
      .getSnapshot();
    const occurrences = new Map<string, { sequence: number; index: number }>();
    let found = false;
    for (const { location } of chat?.nodes.values() ?? []) {
      if (location.kind !== 'turn' && location.kind !== 'step') continue;
      const data = location.turn.data as unknown as DeliveryTurnData;
      for (const entry of data.get('deliverables')?.presented ?? []) {
        if (entry.path !== file.path) continue;
        found = true;
        if (
          Number.isSafeInteger(entry.seq) &&
          entry.seq > 0 &&
          Number.isSafeInteger(entry.index) &&
          entry.index >= 0 &&
          entry.index < 8
        ) {
          occurrences.set(`${entry.seq}:${entry.index}`, {
            sequence: entry.seq,
            index: entry.index,
          });
        }
      }
    }
    if (found)
      return {
        ...file,
        // A raw file address contains no occurrence. Resolve it only when the
        // native projection gives one unambiguous delivery for this path.
        coords:
          occurrences.size === 1
            ? occurrences.values().next().value
            : undefined,
      };
  } catch {
    // A disposed native Session does not own any deliverable addresses.
  }
}

function workspaceSvgAddress(ctx: Context, address: string) {
  const file = parseFileAddress(address);
  if (file?.scope !== 'session' || visibleNativeDelivery(ctx, address)) return;
  // Claim every session SVG even before the session list supplies its cwd.
  // The byte operation still resolves the path under the live owner scope.
  const name = file.path.split('/').at(-1);
  if (name && /\.svg$/iu.test(name)) return { ...file, name };
}

/** Raw workspace links use the same scoped byte operation as the native
 * download action. Their bytes are handed to an attachment URL only. */
function WorkspaceSvgDownload({
  ctx,
  binding,
  sessionId,
  useTabInfo,
}: PropsRuntime<'sidebar.right.pane.tab'> & {
  ctx: Context;
  binding: EmployeePanelsBinding;
}) {
  const snapshot = useOwner(binding, sessionId);
  const { tab } = useTabInfo();
  const file = workspaceSvgAddress(ctx, tab.contentId);
  const key =
    snapshot &&
    `${snapshot.scopeKey}\0${tab.contentId}\0${tab.navigation.revision}`;
  const [download, setDownload] = useState<{
    key: string;
    busy?: true;
    failed?: true;
  }>();
  if (
    !snapshot ||
    !key ||
    !file ||
    file.sessionId !== sessionId ||
    !tab.visible ||
    binding.signal.aborted ||
    tab.signal.aborted ||
    snapshot.dataAuthority?.aborted
  )
    return null;
  const state = download?.key === key ? download : undefined;
  async function save() {
    if (!file || !key || !snapshot) return;
    const active = AbortSignal.any([
      binding.signal,
      tab.signal,
      ...(snapshot.dataAuthority ? [snapshot.dataAuthority] : []),
    ]);
    const check = () => {
      assertEmployeePanelSession(ctx, sessionId);
      assertEmployeePanelsCurrent(binding, sessionId, snapshot, active);
    };
    setDownload({ key, busy: true });
    try {
      check();
      const result = await ctx.remote.workspaceFiles.readBytes(
        sessionId,
        file.path,
        {},
        active,
      );
      check();
      if (!result.ok) throw result.error;
      const { data, eof } = result.value;
      if (!eof) throw Error('Workspace attachment incomplete');
      savePanelDownload(
        new Blob([new Uint8Array(data)], { type: 'application/octet-stream' }),
        file.name,
      );
      setDownload({ key });
    } catch {
      if (!active.aborted) setDownload({ key, failed: true });
    }
  }
  return (
    <EmployeePanelSurface part="body">
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={state?.busy}
        onClick={() => void save()}
      >
        {state?.busy ? '正在下载…' : '下载 SVG'}
      </Button>
      {state?.failed && (
        <WorkbenchToastNotice>
          无法下载此文件，请检查访问权限后重试。
        </WorkbenchToastNotice>
      )}
    </EmployeePanelSurface>
  );
}

async function deliveryDigest(value: readonly (string | number)[]) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
}

function nativeDeliveryOccurrence(
  records: readonly { event: { type: string; seq: number; data: unknown } }[],
  exact: { sequence: number; index: number },
) {
  const entry = records.find(
    ({ event }) =>
      event.seq === exact.sequence && event.type === 'deliverables/presented',
  );
  const value = entry?.event.data as
    | {
        turn?: number;
        callId?: string;
        files?: { path?: string }[];
      }
    | undefined;
  if (
    !value ||
    value.turn === undefined ||
    !Number.isSafeInteger(value.turn) ||
    typeof value.callId !== 'string'
  )
    return;
  const path = value.files?.[exact.index]?.path;
  if (!path) return;
  let callSequence = -1;
  for (const { event } of records) {
    if (
      event.type !== 'tool/call' ||
      event.seq >= exact.sequence ||
      event.seq <= callSequence
    )
      continue;
    const data = event.data as {
      name?: string;
      turn?: number;
      callId?: string;
    };
    if (
      data.name === 'present' &&
      data.turn === value.turn &&
      data.callId === value.callId
    )
      callSequence = event.seq;
  }
  if (callSequence >= 0)
    return { path, key: [value.turn, callSequence, value.callId, exact.index] };
}

async function readDeliveryHistory(
  ctx: Context,
  sessionId: PropsRuntime<'conversation.chat.turnTail'>['sessionId'],
  sequence: number,
  signal: AbortSignal,
) {
  const page = await ctx.remote.session.page(
    {
      address: { kind: 'session', sessionId },
      throughSeq: sequence,
      maxMessages: 8,
    },
    signal,
  );
  if (page.ok) return page.value.records;
}

export function EmployeeNativeDelivery({
  ctx,
  binding,
  sessionId,
  useTabInfo,
}: PropsRuntime<'sidebar.right.pane.tab'> & {
  ctx: Context;
  binding: EmployeePanelsBinding;
}) {
  const snapshot = useOwner(binding, sessionId);
  const { tab } = useTabInfo();
  const visit = tab.navigation.revision;
  const [retry, setRetry] = useState(0);
  const sciencePack = ctx.get?.('allriceScienceReviewPack');
  const data = snapshot?.files.dataClient;
  const filesScope = snapshot?.files.queryScope;
  const scopeRevision = useSyncExternalStore(
    filesScope?.subscribe ?? noUnreadSubscription,
    () => filesScope?.denialRevision,
    () => filesScope?.denialRevision,
  );
  const authority = snapshot?.dataAuthority;
  const signal = useMemo(
    () =>
      AbortSignal.any([
        binding.signal,
        tab.signal,
        ...(authority ? [authority] : []),
        ...(filesScope ? [filesScope.signal] : []),
      ]),
    [
      binding.signal,
      tab.signal,
      tab.contentId,
      tab.visible,
      authority,
      filesScope,
      data,
      visit,
    ],
  );
  const { organizationId, employeeInstanceId } =
    snapshot?.publicationManagement ?? {};
  const viewerId = snapshot?.files.viewerId;
  const loginSessionId = snapshot?.loginSessionId;
  const onAuthStatus = useRef(snapshot?.files.onAuthStatus);
  onAuthStatus.current = snapshot?.files.onAuthStatus;
  const workspaceId = snapshot?.files.workspaceId;
  const scopeKey = snapshot?.scopeKey;
  const authorizationKey =
    organizationId && workspaceId && viewerId && employeeInstanceId
      ? sciencePackScopeKey({
          organizationId,
          workspaceId,
          personId: viewerId,
          loginSessionId,
          employeeInstanceId,
        })
      : scopeKey;
  const deliveryKey = JSON.stringify([
    authorizationKey,
    scopeKey,
    sessionId,
    tab.contentId,
    visit,
  ]);
  const [resolution, setResolution] = useState<{
    key: string;
    visibleScope: AbortSignal;
    objectId: string | null;
    denied?: boolean;
    chooseOccurrence?: boolean;
    failure?: 'missing' | 'history' | 'temporary';
    revision?: number;
    previewFile?: z.infer<typeof NativeDeliveryResolutionSchema>['previewFile'];
    scienceBundle?: z.infer<
      typeof NativeDeliveryResolutionSchema
    >['scienceBundle'];
  }>();
  useEffect(() => {
    const address = nativeDeliveryAddress(ctx, tab.contentId);
    const coords = address && visibleNativeDelivery(ctx, tab.contentId)?.coords;
    const exact =
      exactDeliveryAddress(tab.contentId) ??
      (address && coords && { sessionId: address.sessionId, ...coords });
    if (
      !tab.visible ||
      (!address && !exact) ||
      !data ||
      !workspaceId ||
      !scopeKey ||
      signal.aborted
    )
      return;
    const pending = new AbortController();
    const active = AbortSignal.any([signal, pending.signal]);
    const revision = filesScope?.denialRevision;
    const identity = { key: deliveryKey, visibleScope: signal, revision };
    if (active.aborted) return;
    const assertCurrent = () => {
      assertEmployeePanelSession(ctx, sessionId);
      assertEmployeePanelsCurrent(binding, sessionId, { scopeKey }, active);
      if (revision !== filesScope?.denialRevision)
        throw Error('DELIVERY_VERSION_UNAVAILABLE');
    };
    const load = async () => {
      assertCurrent();
      if (!exact && address && !loginSessionId) {
        // Older panel bindings can open an archived file by path. The
        // authenticated employee workbench always requires an occurrence.
        const coordinate = await deliveryDigest([sessionId, address.path]);
        assertCurrent();
        const delivery = await data.resolveNativeDelivery(
          { workspaceId, coordinate },
          active,
        );
        assertCurrent();
        setResolution({ ...identity, ...delivery });
        return;
      }
      if (!exact) {
        setResolution({
          ...identity,
          objectId: null,
          chooseOccurrence: true,
        });
        return;
      }
      if (exact.sessionId !== sessionId)
        throw Error('DELIVERY_VERSION_UNAVAILABLE');
      const entries = ctx.sessions
        .binding(sessionId)
        ?.eventSource.getSnapshot().entries;
      let presented = nativeDeliveryOccurrence(entries ?? [], exact);
      if (!presented) {
        // A restored tab may predate the resident event window. The endpoint
        // already qualifies the exact Session. Its event only selects bytes
        // that the business delivery gate independently verifies.
        const history = await readDeliveryHistory(
          ctx,
          sessionId,
          exact.sequence,
          active,
        );
        if (!history) throw Error('DELIVERY_HISTORY_UNAVAILABLE');
        presented = nativeDeliveryOccurrence(history, exact);
      }
      if (
        !presented?.path.startsWith('/work/') ||
        (address && address.path !== presented.path)
      )
        throw Error('DELIVERY_VERSION_UNAVAILABLE');
      assertCurrent();
      preloadNativePdfPreview(presented.path);
      const [coordinate, occurrence] = await Promise.all([
        deliveryDigest([sessionId, presented.path]),
        deliveryDigest(presented.key),
      ]);
      assertCurrent();
      const delivery = await data.resolveNativeDelivery(
        { workspaceId, coordinate, occurrence },
        active,
      );
      assertCurrent();
      setResolution({ ...identity, ...delivery });
    };
    void load().catch((cause) => {
      if (active.aborted) return;
      const status = getWorkbenchErrorStatus(cause);
      const denied = status === 401 || status === 403;
      // A missing native coordinate is an unarchived file, not a denial of
      // the workspace's unrelated deliverables.
      if (denied) {
        if (filesScope)
          clearDeliverablesScopeOnDenial(filesScope, {
            status,
            onAuthStatus: onAuthStatus.current,
          });
        else if (status === 401) onAuthStatus.current?.(401);
      }
      if (!signal.aborted && !pending.signal.aborted)
        setResolution({
          ...identity,
          revision: denied ? filesScope?.denialRevision : identity.revision,
          objectId: null,
          denied,
          failure:
            status === 404
              ? 'missing'
              : cause instanceof Error &&
                  [
                    'DELIVERY_HISTORY_UNAVAILABLE',
                    'DELIVERY_VERSION_UNAVAILABLE',
                  ].includes(cause.message)
                ? 'history'
                : 'temporary',
        });
    });
    return () => pending.abort();
  }, [
    ctx,
    binding,
    data,
    filesScope,
    workspaceId,
    loginSessionId,
    scopeKey,
    authority,
    deliveryKey,
    retry,
    sessionId,
    signal,
    tab.contentId,
    tab.visible,
  ]);
  if (
    !snapshot ||
    !tab.visible ||
    tab.signal.aborted ||
    binding.signal.aborted ||
    authority?.aborted
  )
    return null;
  const current =
    resolution?.key === deliveryKey &&
    // A collapsed tab can retain its navigation revision and cached bytes.
    // Each visible period needs its own successful occurrence resolution.
    resolution.visibleScope === signal
      ? resolution
      : undefined;
  if (filesScope?.signal.aborted || current?.denied)
    return <WorkbenchToastNotice>无权访问</WorkbenchToastNotice>;
  if (current && current.revision !== scopeRevision)
    return (
      <WorkbenchToastNotice>
        访问状态已更新，请重新打开交付成果。
      </WorkbenchToastNotice>
    );
  return (
    <EmployeePanelSurface part="body">
      {current?.objectId ? (
        <EmployeePanelContent
          ctx={ctx}
          binding={binding}
          sessionId={sessionId}
          signal={signal}
          kind="files"
          previewHeaderAction={
            sciencePack &&
            current.scienceBundle && (
              <EmployeeScienceReviewEntry
                pack={sciencePack}
                sessionId={sessionId}
                visible={tab.visible}
                destination={current.scienceBundle}
                open={() => {
                  assertEmployeePanelSession(ctx, sessionId);
                  assertEmployeePanelsCurrent(
                    binding,
                    sessionId,
                    snapshot,
                    signal,
                  );
                  tab.actions.openResource(
                    formatScienceBundleResourceAddress({
                      sessionId,
                      ...current.scienceBundle,
                    }),
                  );
                }}
              />
            )
          }
          snapshot={{
            ...snapshot,
            filePreview: {
              objectId: current.objectId,
              resolvedPreviewFile: current.previewFile,
              resolvedPreviewRevision: current.revision,
              onAccessDenied() {
                setResolution((resolution) =>
                  resolution?.key === current.key &&
                  resolution.objectId === current.objectId
                    ? { ...resolution, denied: true }
                    : resolution,
                );
              },
              close: tab.actions.close,
            },
          }}
        />
      ) : current ? (
        <WorkbenchToastNotice>
          {current.chooseOccurrence
            ? '请在对应交付行点击「查看详情」选择版本。'
            : current.failure === 'missing'
              ? '未找到这次交付对应的已归档版本。'
              : current.failure === 'history'
                ? '暂时无法恢复这次交付的版本。'
                : '暂时无法读取交付成果。'}
          {!current.chooseOccurrence && current.failure !== 'missing' && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                setResolution(undefined);
                setRetry((value) => value + 1);
              }}
            >
              重试
            </Button>
          )}
        </WorkbenchToastNotice>
      ) : (
        <DocumentPreviewLoading label="正在读取交付成果…" />
      )}
    </EmployeePanelSurface>
  );
}

/** Only public registries; no default owner, private component or Dock store. */
export function apply(ctx: Context) {
  ctx.inject(
    ['allriceEmployeePanels', 'sidebarRightTabs', 'sidebarRight', 'layout'],
    (scope) => {
      const binding = scope.allriceEmployeePanels;
      scope.inject(
        ['uiConversation', 'sessions', 'remote', 'remote.session', 'locale'],
        (deliveryScope) => {
          bindNativeChildTaskText(deliveryScope);
          deliveryScope.effect(() =>
            observeNativeSearchCitations(document.body),
          );
          deliveryScope.slots.inject('conversation.chat.turnTail', () =>
            deliveryScope.slots.register(
              {
                name: 'conversation.chat.turnTail',
                id: 'allrice-delivery-groups',
              },
              (props: PropsRuntime<'conversation.chat.turnTail'>) => (
                <EmployeeDeliveryGroups
                  turn={props.turn}
                  seq={props.seq}
                  sessionId={props.sessionId}
                  ctx={deliveryScope}
                  binding={binding}
                />
              ),
            ),
          );
          deliveryScope.effect(() =>
            deliveryScope.sidebarRightTabs.register({
              id: nativeDeliveryTab,
              kind: nativeDeliveryTab,
              patterns: [
                nativeFilePattern,
                exactDeliveryResource + '[\\s\\S]+',
              ],
              priority: 'extension',
              canOpen: (address) =>
                !!(
                  visibleNativeDelivery(deliveryScope, address) ??
                  exactDeliveryAddress(address)
                ),
              title: (address) =>
                nativeDeliveryAddress(deliveryScope, address)?.name ??
                '交付成果',
            }),
          );
          deliveryScope.inject(['remote.workspaceFiles'], (workspaceScope) => {
            workspaceScope.effect(() =>
              workspaceScope.sidebarRightTabs.register({
                id: workspaceSvgTab,
                kind: workspaceSvgTab,
                patterns: [nativeFilePattern],
                priority: 'extension',
                canOpen: (address) =>
                  !!workspaceSvgAddress(workspaceScope, address),
                title: (address) =>
                  workspaceSvgAddress(workspaceScope, address)?.name ?? 'SVG',
              }),
            );
            workspaceScope.slots.inject('sidebar.right.pane.tab', () =>
              workspaceScope.slots.register(
                { name: 'sidebar.right.pane.tab', key: workspaceSvgTab },
                (props: PropsRuntime<'sidebar.right.pane.tab'>) => (
                  <WorkspaceSvgDownload
                    {...props}
                    ctx={workspaceScope}
                    binding={binding}
                  />
                ),
              ),
            );
          });
          deliveryScope.slots.inject('sidebar.right.pane.tab', () =>
            deliveryScope.slots.register(
              { name: 'sidebar.right.pane.tab', key: nativeDeliveryTab },
              (props: PropsRuntime<'sidebar.right.pane.tab'>) => (
                <EmployeeNativeDelivery
                  {...props}
                  ctx={deliveryScope}
                  binding={binding}
                />
              ),
            ),
          );
          deliveryScope.slots.inject('deliverables.file.actions', () =>
            deliveryScope.slots.register(
              {
                name: 'deliverables.file.actions',
                id: 'allrice-native-delivery-version',
              },
              (props: PropsRuntime<'deliverables.file.actions'>) => (
                <NativeDeliveryVersionAction
                  actionUrl={props.actionUrl}
                  sessionId={props.sessionId}
                  ctx={deliveryScope}
                  binding={binding}
                />
              ),
            ),
          );
        },
      );
      for (const kind of Object.keys(
        employeePanelKinds,
      ) as EmployeePanelKind[]) {
        const id = employeePanelKinds[kind];
        scope.effect(() =>
          scope.sidebarRightTabs.register({
            id,
            kind: id,
            title: () => moduleLabels[kind],
            keepMounted: true,
          }),
        );
        const registerBody = (panelScope: Context) =>
          panelScope.slots.inject('sidebar.right.pane.tab', () =>
            panelScope.slots.register(
              { name: 'sidebar.right.pane.tab', key: id },
              (props: PropsRuntime<'sidebar.right.pane.tab'>) => (
                <EmployeePanelBody
                  {...props}
                  ctx={panelScope}
                  binding={binding}
                  kind={kind}
                />
              ),
            ),
          );
        registerBody(scope);
      }
      if (binding.sidebarBrowserEnabled) {
        scope.effect(() =>
          scope.sidebarRightTabs.register({
            id: sidebarBrowserTab,
            kind: sidebarBrowserTab,
            title: () => sidebarBrowserTitle,
          }),
        );
        scope.slots.inject('sidebar.right.pane.tab.title', () =>
          scope.slots.register(
            { name: 'sidebar.right.pane.tab.title', key: sidebarBrowserTab },
            () => (
              <span data-allrice-browser-tab-title>{sidebarBrowserTitle}</span>
            ),
          ),
        );
        scope.slots.inject('sidebar.right.pane.tab', () =>
          scope.slots.register(
            { name: 'sidebar.right.pane.tab', key: sidebarBrowserTab },
            (props: PropsRuntime<'sidebar.right.pane.tab'>) => (
              <SidebarBrowserPane {...props} binding={binding} />
            ),
          ),
        );
        scope.slots.inject('conversation.input.dock', () =>
          scope.slots.register(
            {
              name: 'conversation.input.dock',
              id: 'allrice-sidebar-browser-status',
              order: 15,
            },
            (props: PropsRuntime<'conversation.input.dock'>) => (
              <SidebarBrowserDock {...props} ctx={scope} binding={binding} />
            ),
          ),
        );
      }
      scope.slots.inject('conversation.session.header.utilities', () =>
        scope.slots.register(
          {
            name: 'conversation.session.header.utilities',
            id: 'allrice-employee-panels.header',
            order: 20,
          },
          (props: PropsRuntime<'conversation.session.header.utilities'>) => (
            <EmployeePanelsHeader {...props} ctx={scope} binding={binding} />
          ),
        ),
      );
      scope.slots.inject('sidebar.right.tab.guide', () =>
        scope.slots.register(
          { name: 'sidebar.right.tab.guide', select: () => ({}) },
          (props: PropsRuntime<'sidebar.right.tab.guide'>) => (
            <EmployeePanelsGuide {...props} ctx={scope} binding={binding} />
          ),
        ),
      );
    },
  );
}

/** Authenticated owner installs this child in its own Cordis lifetime.
 * Disposing the returned fork removes the service and aborts detached intents. */
export function bindEmployeePanels(
  ctx: Context,
  port: EmployeePanelsPort,
  resolve: EmployeePanelsDataResolver = () => null,
  {
    sidebarBrowserEnabled,
  }: Pick<EmployeePanelsBinding, 'sidebarBrowserEnabled'> = {},
) {
  return ctx.plugin({
    apply(owner: Context) {
      const lifetime = new AbortController();
      owner.effect(() => () => lifetime.abort());
      owner.provide('allriceEmployeePanels', {
        port: createEmployeePanelsDataPort(port, resolve, lifetime.signal),
        signal: lifetime.signal,
        sidebarBrowserEnabled,
      });
    },
  });
}

/** Explicit data entry remains an alias of the guarded public default. */
export const bindEmployeePanelsData = bindEmployeePanels;

export type EmployeePanelsHttpOwnerResolver = Parameters<
  typeof createEmployeePanelsHttpResolver<EmployeePanelsSnapshot>
>[0];

/** The authenticated owner supplies its current catalog selection. A native
 * Session id is only an address; an absent owner never selects a legacy route. */
export function bindEmployeePanelsHttp(
  ctx: Context,
  port: EmployeePanelsPort,
  resolve: EmployeePanelsHttpOwnerResolver = () => null,
  {
    sidebarBrowserEnabled,
    ...options
  }: Pick<EmployeePanelsHttpOptions, 'fetch' | 'beginWrite' | 'recordWrite'> &
    Pick<EmployeePanelsBinding, 'sidebarBrowserEnabled'> = {},
) {
  return ctx.plugin({
    async apply(owner: Context) {
      const lifetime = new AbortController();
      owner.effect(() => () => lifetime.abort());
      await bindEmployeePanels(
        owner,
        port,
        createEmployeePanelsHttpResolver(resolve, lifetime.signal, options),
        { sidebarBrowserEnabled },
      );
    },
  });
}

export { createEmployeePanelsDataPort } from './employee-panels-data';
export { createEmployeePanelDataClient } from '../../../apps/web/lib/chatflow/employee-panel-data';
export { uploadPersonalDeliverable } from '../../../apps/web/lib/chatflow/employee-panel-upload';
export {
  createEmployeePanelsHttpResolver,
  readEmployeePanelsWriteReceipt,
  EmployeePanelsWriteUnknownError,
} from '../../../apps/web/lib/chatflow/employee-panel-data-http';

export type {
  EmployeePanelsBinding,
  EmployeePanelsPort,
  EmployeePanelsReference,
  EmployeePanelsSnapshot,
} from './employee-panels-port';
