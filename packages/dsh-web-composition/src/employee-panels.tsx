import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { Context } from '@deepseek-ai/cordis';
import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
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
import { DocumentPreviewLoading } from '../../../apps/web/app/chatflow/document-preview-controls';
import { WorkbenchToastNotice } from '../../../apps/web/app/chatflow/workbench-panel-alert';
import { WorkbenchFilesPanel } from '../../../apps/web/app/chatflow/workbench-files-panel';
import { EmployeeMemorySidebar } from '../../../apps/web/app/chatflow/employee-memory-sidebar';
import { EmployeeMemoryManager } from '../../../apps/web/app/chatflow/employee-memory-manager';
import { EmployeeCapabilitiesPanel } from '../../../apps/web/app/chatflow/employee-capabilities-panel';
import { EmployeeCapabilitiesWorkflow } from '../../../apps/web/app/chatflow/employee-capabilities-workflow';
import {
  WorkbenchEntries,
  WorkbenchStart,
  moduleLabels,
} from '../../../apps/web/app/chatflow/workbench-modules';
import {
  clearDeliverablesScopeOnDenial,
  clearMaterialsScopeOnDenial,
  deliverablesQueryParams,
  ENTERPRISE_MATERIALS_RESOURCE,
  isWorkbenchReadDeniedStatus,
  materialsQueryParams,
  WORKBENCH_FILES_RESOURCE,
  WORKBENCH_LIST_GC_MS,
  WORKBENCH_LIST_STALE_MS,
} from '../../../apps/web/app/chatflow/use-workbench-panel-query-scope';
import {
  ReferencePublicationQuerySchema,
  type ReferenceSearchCursorSchema,
} from '@allrice/contracts';
import type { z } from 'zod';
import {
  assertEmployeePanelsCurrent,
  assertEmployeePanelSession,
  employeePanelKinds,
  employeePanelsActions,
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
import type { ReferencePublicationTarget } from '../../../apps/web/app/chatflow/reference-publication-dialog';
import type { ReferencePublicationOptions } from '../../../apps/web/app/chatflow/use-reference-publication-options';
import '@allrice/ui/tokens.css';
import css from './employee-panels.module.css';
import {
  createEmployeePanelsDataPort,
  type EmployeePanelsDataResolver,
} from './employee-panels-data';
import {
  createEmployeePanelsHttpResolver,
  type EmployeePanelsHttpOptions,
} from '../../../apps/web/lib/chatflow/employee-panel-data-http';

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
  if (
    kind === 'experience' &&
    snapshot.experience &&
    'management' in snapshot.experience
  )
    return (
      <EmployeePersonalMemoryPanel
        {...props}
        management={snapshot.experience.management}
      />
    );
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

function EmployeePersonalMemoryPanel({
  ctx,
  binding,
  sessionId,
  snapshot: { scopeKey },
  signal,
  management,
  active = true,
}: EmployeePanelContentProps & {
  management: React.ComponentProps<typeof EmployeeMemoryManager>;
}) {
  const assertCurrent = useCallback(() => {
    assertEmployeePanelSession(ctx, sessionId);
    assertEmployeePanelsCurrent(binding, sessionId, { scopeKey }, signal);
  }, [ctx, binding, sessionId, scopeKey, signal]);
  return (
    <EmployeeMemoryManager
      {...management}
      active={active}
      lifetimeSignal={signal}
      assertCurrent={assertCurrent}
    />
  );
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
  const { workspaceId, headers, dataClient } = snapshot[kind];
  const [publication, setPublication] = useState<{
    target: ReferencePublicationTarget;
    options?: ReferencePublicationOptions;
  } | null>(null);
  const [notice, setNotice] = useState('');
  const [createdMaterial, setCreatedMaterial] = useState<{
    sourceId: string;
    revisionId: string;
  }>();
  return (
    <>
      {dataClient && snapshot.publicationManagement && (
        <Suspense fallback={null}>
          <ReferencePublicationPending
            workspaceId={workspaceId}
            viewerId={viewerId}
            receiptScope={snapshot.publicationManagement}
            dataClient={dataClient}
            panel={kind}
            dialogOpen={isActive && publication !== null}
            signal={signal}
          />
        </Suspense>
      )}
      {employeePanelView(props, {
        createdMaterial,
        edit(target, options) {
          if (!isActive) return;
          setNotice('');
          setPublication({ target, options });
        },
      })}
      {isActive && publication && (
        <Suspense fallback={null}>
          <ReferencePublicationDialog
            workspaceId={workspaceId}
            viewerId={viewerId}
            headers={headers}
            dataClient={dataClient}
            receiptScope={snapshot.publicationManagement}
            target={publication.target}
            options={publication.options}
            onClose={() => setPublication(null)}
            onSaved={(saved) => {
              if (signal.aborted || binding.signal.aborted) return;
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

let cachedDeniedAbortSignal: AbortSignal | undefined;
function getDeniedAbortSignal(): AbortSignal {
  if (!cachedDeniedAbortSignal) {
    const controller = new AbortController();
    controller.abort();
    cachedDeniedAbortSignal = controller.signal;
  }
  return cachedDeniedAbortSignal;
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
            workspaceId={props.workspaceId}
            tenantHeaders={props.headers}
            dataClient={props.dataClient}
            queryScope={props.queryScope}
            onAuthStatus={snapshot.files.onAuthStatus}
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
    case 'experience':
      if (!snapshot.experience || 'management' in snapshot.experience)
        return null;
      return (
        <EmployeeMemorySidebar
          {...guardEmployeePanelProps(snapshot.experience, current)}
          active={isActive}
        />
      );
    case 'workflow': {
      if (!snapshot.workflow) return null;
      const props = guardEmployeePanelProps(
        snapshot.workflow(
          employeePanelsActions(ctx, binding, sessionId, snapshot, signal),
        ),
        current,
      );
      const selection = snapshot.publicationManagement;
      const { viewerId, workspaceId, headers } = snapshot.files;
      const workflowQuery = (() => {
        const queries = ctx.get?.('allriceWorkbenchQueries');
        if (!selection?.threadId || !queries || signal.aborted)
          return { queryScope: undefined, denied: false };
        const scopeTarget = {
          workspaceId,
          employeeInstanceId: selection.employeeInstanceId,
          moduleId: 'employee',
        };
        if (queries.document.isDenied(scopeTarget))
          return { queryScope: undefined, denied: true };
        try {
          return {
            queryScope: queries.openEmployeeScope(
              workspaceId,
              selection.employeeInstanceId,
              'employee',
            ),
            denied: false,
          };
        } catch {
          return {
            queryScope: undefined,
            denied: queries.document.isDenied(scopeTarget),
          };
        }
      })();
      return (
        <EmployeeCapabilitiesPanel
          {...props}
          active={isActive}
          workflow={
            selection?.threadId && viewerId ? (
              <EmployeeCapabilitiesWorkflow
                key={selection.threadId}
                active={isActive}
                organizationId={selection.organizationId}
                scopeId={snapshot.scopeKey}
                workspaceId={workspaceId}
                viewerId={viewerId}
                instanceId={selection.employeeInstanceId}
                nativeThreadId={selection.threadId}
                employeeName={props.employeeName}
                headers={{
                  ...headers,
                  'x-allrice-expected-viewer-id': viewerId,
                }}
                signal={workflowQuery.denied ? getDeniedAbortSignal() : signal}
                ownerSignal={binding.signal}
                queryScope={workflowQuery.queryScope}
                onStart={async (scene, requireCurrent) => {
                  current();
                  const native = ctx.sessions.binding(sessionId);
                  if (
                    !native ||
                    native.session.getSnapshot().openState !== 'open'
                  )
                    throw Error('当前对话未就绪，请稍后重试。');
                  const frontmatter = scene.personal
                    ? scene.value.frontmatter
                    : undefined;
                  if (
                    !frontmatter?.invocation.userInvocable ||
                    scene.value.resources.length
                  )
                    throw Error('这个工作场景当前无法在 4.0 对话中使用。');
                  const catalog = await ctx.remote.skills.list(
                    { sessionId },
                    signal,
                  );
                  current();
                  if (
                    !catalog.ok ||
                    !catalog.value.skills.some(
                      (skill) => skill.name === frontmatter.name,
                    ) ||
                    ctx.sessions.binding(sessionId) !== native
                  )
                    throw Error('工作场景尚未同步到当前对话，请稍后重试。');
                  await requireCurrent();
                  current();
                  if (ctx.sessions.binding(sessionId) !== native)
                    throw Error('当前会话已切换，请重新打开工作场景。');
                  const outcome =
                    ctx.conversation.input.requestDraftInitialization(native, {
                      prompt: `/${frontmatter.name} `,
                      clearPreviousDraft: false,
                    });
                  if (outcome !== 'applied')
                    throw Error(
                      '当前输入框已有草稿或正在提交，请先处理后再使用。',
                    );
                }}
                onDeliveries={() => {
                  current();
                  ctx.sidebarRight.openTab(employeePanelKinds.files);
                }}
              />
            ) : undefined
          }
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
  const keepMemory = Boolean(
    kind === 'experience' &&
    snapshot?.experience &&
    'management' in snapshot.experience,
  );
  const [visitedScope, setVisitedScope] = useState<string | null>(() =>
    tab.visible || keepMemory ? (snapshot?.scopeKey ?? null) : null,
  );
  const latestScopeKey = useRef<string | undefined>(snapshot?.scopeKey);
  latestScopeKey.current = snapshot?.scopeKey;
  useEffect(() => {
    if (!snapshot?.scopeKey) {
      if (visitedScope !== null) setVisitedScope(null);
      return;
    }
    if ((tab.visible || keepMemory) && visitedScope !== snapshot.scopeKey) {
      setVisitedScope(snapshot.scopeKey);
    }
  }, [tab.visible, keepMemory, snapshot?.scopeKey, visitedScope]);
  const attached =
    keepMemory ||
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
    <div
      className={`${css.surface} ${css.body}`}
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
    </div>
  );
}

export function EmployeePanelsHeader({
  ctx,
  binding,
  sessionId,
}: PropsRuntime<'conversation.session.header.actions'> & {
  ctx: Context;
  binding: EmployeePanelsBinding;
}) {
  const snapshot = useOwner(binding, sessionId);
  const filesUnread = useEmployeePanelsUnread(snapshot);
  const experience = snapshot?.experience;
  const memory =
    experience && 'management' in experience
      ? experience.management.listSource
      : undefined;
  const memoryPending = useSyncExternalStore(
    memory?.subscribe ?? noUnreadSubscription,
    () => {
      const state = memory?.getSnapshot();
      return state?.error ? 0 : (state?.page?.counts.pending ?? 0);
    },
    () => 0,
  );
  return snapshot ? (
    <div className={`${css.surface} ${css.header}`}>
      <EmployeePanelsEntries
        ctx={ctx}
        binding={binding}
        sessionId={sessionId}
        snapshot={snapshot}
        filesUnread={filesUnread}
        memoryPending={memoryPending > 0}
      />
    </div>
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
  memoryPending = false,
}: {
  ctx: Context;
  binding: EmployeePanelsBinding;
  sessionId: SessionIdOf;
  snapshot: EmployeePanelsSnapshot;
  filesUnread?: number | null;
  memoryPending?: boolean;
}) {
  return (
    <WorkbenchEntries
      counts={{
        files: filesUnread ?? 0,
        materials: 0,
        experience: 0,
        workflow: 0,
      }}
      experience={!!snapshot.experience}
      memoryPending={memoryPending}
      workflow={!!snapshot.workflow}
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
        if (kind === 'experience') {
          if (snapshot.experience && 'management' in snapshot.experience) {
            void snapshot.experience.management.listSource
              ?.ensure()
              ?.catch(() => {});
          }
          return;
        }
        if (kind === 'files') {
          const {
            queryScope,
            dataClient,
            workspaceId,
            currentEmployee,
            viewerId,
          } = snapshot.files;
          if (
            !queryScope ||
            queryScope.signal.aborted ||
            !dataClient ||
            !viewerId
          )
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
                  if (
                    value.viewerId &&
                    viewerId &&
                    value.viewerId !== viewerId
                  ) {
                    throw Error('文件加载失败，请重新加载。');
                  }
                  return value;
                } catch (cause) {
                  if (!signal.aborted && isWorkbenchReadDeniedStatus(cause)) {
                    clearDeliverablesScopeOnDenial(queryScope, {
                      cause,
                      onAuthStatus: snapshot.files.onAuthStatus,
                      excludeListParams: params,
                    });
                  }
                  throw cause;
                }
              },
            })
            .catch(() => {});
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

/** Native guide tab/chrome remain the owner; reuse the existing four cards. */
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
  if (!snapshot || !tab.visible) return null;
  return (
    <div className={`${css.surface} ${css.body}`}>
      <WorkbenchStart
        experience={!!snapshot.experience}
        workflow={!!snapshot.workflow}
        onOpen={(kind) => {
          assertEmployeePanelSession(ctx, sessionId);
          assertEmployeePanelsCurrent(binding, sessionId, snapshot, tab.signal);
          tab.actions.openTab(employeePanelKinds[kind], { replaceTab: true });
        }}
      />
    </div>
  );
}

const nativeDeliveryTab = 'allrice-native-delivery';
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

function NativeDeliveryVersionAction({
  actionUrl,
  sessionId,
  ctx,
  binding,
}: PropsRuntime<'deliverables.file.actions'> & {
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
    <Button
      type="button"
      size="sm"
      variant="outline"
      onClick={(event) => {
        event.stopPropagation();
        assertEmployeePanelSession(ctx, sessionId);
        assertEmployeePanelsCurrent(
          binding,
          sessionId,
          { scopeKey: snapshot.scopeKey },
          binding.signal,
        );
        ctx.sidebarRight.openResource(
          exactDeliveryResource +
            [encodeURIComponent(sessionId), coords.sequence, coords.index].join(
              '/',
            ),
        );
      }}
    >
      {label}
    </Button>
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
    if (
      chat?.nodes.values().some(({ location }) => {
        if (location.kind !== 'turn' && location.kind !== 'step') return false;
        const data = location.turn.data as {
          get(
            key: 'deliverables',
          ): { presented?: readonly { path: string }[] } | undefined;
        };
        return (
          data
            .get('deliverables')
            ?.presented?.some(({ path }) => path === file.path) ?? false
        );
      })
    )
      return file;
  } catch {
    // A disposed native Session does not own any deliverable addresses.
  }
}

async function deliveryDigest(value: readonly (string | number)[]) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
}

function EmployeeNativeDelivery({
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
  const lifetime = useMemo(
    () => new AbortController(),
    [
      sessionId,
      tab.signal,
      tab.contentId,
      tab.visible,
      snapshot?.scopeKey,
      visit,
    ],
  );
  useEffect(() => () => lifetime.abort(), [lifetime]);
  const signal = useMemo(
    () => AbortSignal.any([binding.signal, tab.signal, lifetime.signal]),
    [binding.signal, tab.signal, lifetime.signal],
  );
  const data = snapshot?.files.dataClient;
  const workspaceId = snapshot?.files.workspaceId;
  const scopeKey = snapshot?.scopeKey;
  const [resolution, setResolution] = useState<{
    signal: AbortSignal;
    objectId: string | null;
  }>();
  useEffect(() => {
    const address = nativeDeliveryAddress(ctx, tab.contentId);
    const exact = exactDeliveryAddress(tab.contentId);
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
    const assertCurrent = () => {
      assertEmployeePanelSession(ctx, sessionId);
      assertEmployeePanelsCurrent(binding, sessionId, { scopeKey }, active);
    };
    const load = async () => {
      assertCurrent();
      let path = address?.path;
      let occurrence: string | undefined;
      if (exact) {
        if (exact.sessionId !== sessionId)
          throw Error('DELIVERY_VERSION_UNAVAILABLE');
        // The native history endpoint is already admitted for this exact Session.
        // Its event is only a selector; it cannot create or replace stored bytes.
        const page = await ctx.remote.session.page(
          {
            address: { kind: 'session', sessionId },
            throughSeq: exact.sequence,
            maxMessages: 1,
          },
          active,
        );
        const event =
          page.ok &&
          page.value.records.find(
            ({ event }) =>
              event.seq === exact.sequence &&
              event.type === 'deliverables/presented',
          )?.event;
        const value =
          event &&
          (event.data as {
            turn?: number;
            callId?: string;
            files?: { path?: string }[];
          });
        if (
          !value ||
          !Number.isSafeInteger(value.turn) ||
          typeof value.callId !== 'string'
        )
          throw Error('DELIVERY_VERSION_UNAVAILABLE');
        const call =
          page.ok &&
          page.value.records
            .map(({ event }) => event)
            .filter((event) => {
              if (event.type !== 'tool/call' || event.seq >= exact.sequence)
                return false;
              const data = event.data as {
                name?: string;
                turn?: number;
                callId?: string;
              };
              return (
                data.name === 'present' &&
                data.turn === value.turn &&
                data.callId === value.callId
              );
            })
            .sort((a, b) => b.seq - a.seq)[0];
        if (!call) throw Error('DELIVERY_VERSION_UNAVAILABLE');
        path = value.files?.[exact.index]?.path;
        occurrence = await deliveryDigest([
          value.turn!,
          call.seq,
          value.callId,
          exact.index,
        ]);
      }
      if (!path?.startsWith('/work/'))
        throw Error('DELIVERY_VERSION_UNAVAILABLE');
      const coordinate = await deliveryDigest([
        (address ?? exact)!.sessionId,
        path,
      ]);
      assertCurrent();
      const { objectId } = await data.resolveNativeDelivery(
        { workspaceId, coordinate, occurrence },
        active,
      );
      active.throwIfAborted();
      setResolution({ signal, objectId });
    };
    void load().catch((cause) => {
      if (
        !active.aborted &&
        (cause as { status?: unknown } | null | undefined)?.status === 401
      ) {
        snapshot?.files.onAuthStatus?.(401);
      }
      if (!active.aborted) setResolution({ signal, objectId: null });
    });
    return () => pending.abort();
  }, [
    ctx,
    binding,
    data,
    workspaceId,
    scopeKey,
    sessionId,
    signal,
    tab.contentId,
    tab.visible,
  ]);
  if (!snapshot || !tab.visible || signal.aborted) return null;
  const current = resolution?.signal === signal ? resolution : undefined;
  return (
    <div className={`${css.surface} ${css.body}`}>
      {current?.objectId ? (
        <EmployeePanelContent
          ctx={ctx}
          binding={binding}
          sessionId={sessionId}
          signal={signal}
          kind="files"
          snapshot={{
            ...snapshot,
            filePreview: {
              objectId: current.objectId,
              close: tab.actions.close,
            },
          }}
        />
      ) : current ? (
        <p role="status">文件尚未归档到交付成果。</p>
      ) : (
        <DocumentPreviewLoading label="正在读取交付成果…" />
      )}
    </div>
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
          deliveryScope.effect(() =>
            deliveryScope.sidebarRightTabs.register({
              id: nativeDeliveryTab,
              kind: nativeDeliveryTab,
              patterns: [
                'dsh-resource://file/session/[\\s\\S]+',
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
                  {...props}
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
        if (kind === 'workflow')
          scope.inject(
            ['sessions', 'remote', 'remote.skills', 'conversation'],
            (workflowScope) => {
              registerBody(workflowScope);
            },
          );
        else registerBody(scope);
      }
      scope.slots.inject('conversation.session.header.actions', () =>
        scope.slots.register(
          {
            name: 'conversation.session.header.actions',
            id: 'allrice-employee-panels.header',
            order: 20,
          },
          (props: PropsRuntime<'conversation.session.header.actions'>) => (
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
) {
  return ctx.plugin({
    apply(owner: Context) {
      const lifetime = new AbortController();
      owner.effect(() => () => lifetime.abort());
      owner.provide('allriceEmployeePanels', {
        port: createEmployeePanelsDataPort(port, resolve, lifetime.signal),
        signal: lifetime.signal,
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
  options: Pick<
    EmployeePanelsHttpOptions,
    'fetch' | 'beginWrite' | 'recordWrite'
  > = {},
) {
  return ctx.plugin({
    async apply(owner: Context) {
      const lifetime = new AbortController();
      owner.effect(() => () => lifetime.abort());
      await bindEmployeePanels(
        owner,
        port,
        createEmployeePanelsHttpResolver(resolve, lifetime.signal, options),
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
  EmployeePanelsActions,
  EmployeePanelsBinding,
  EmployeePanelsPort,
  EmployeePanelsReference,
  EmployeePanelsSnapshot,
} from './employee-panels-port';
