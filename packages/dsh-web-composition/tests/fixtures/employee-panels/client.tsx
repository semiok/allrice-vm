import { createWorkbenchQueryDocument } from '../../../../ui/src/workbench/query';
import { useEffect } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type {
  PropsRuntime,
  SessionIdOf,
} from '@deepseek-ai/dsh-client-ui-slots';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import type {} from '@deepseek-ai/dsh-client-ui-input-trigger/client';
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client';
import type {} from '@deepseek-ai/dsh-client-ui-theme/client';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type {
  EmployeePanelsBinding,
  EmployeePanelsPort,
  EmployeePanelsSnapshot,
} from '../../../src/employee-panels-port';
import type * as SidebarProduct from '../../../src/employee-sidebar';
import type * as Primitives from '@deepseek-ai/dsh-client-ui-primitives';
import type { createSidebarFixtureData } from '../sidebar-data.mjs';
import type * as PanelsProduct from '../../../src/employee-panels';
import { syntheticMainKey, syntheticPanelSnapshot } from './presentation-live';
import {
  createSyntheticPanelsData,
  panelsEmployee,
  panelsViewer,
  panelsWorkspace,
  uid,
  type PanelsState,
} from './data';
import { legacyEmployeePanelDataClient } from '../../../../../apps/web/lib/chatflow/employee-panel-data-legacy';

export const panelSessionA =
  'session-00000000-0000-4000-8000-000000000036' as SessionIdOf;
export const panelSessionB =
  'session-00000000-0000-4000-8000-000000000038' as SessionIdOf;
type Product = Pick<
  typeof PanelsProduct,
  'bindEmployeePanels' | 'bindEmployeePanelsHttp'
>;

/** Loaded as a separate test package, excluded from the actual product tarball.
 * Only the business owner is synthetic. Native registry/layout/input are real. */
export function createFixture(require: (name: string) => unknown) {
  const product = require('@allrice/dsh-web-composition') as Product;
  return {
    inject: [
      'slots',
      'layout',
      'theme',
      'sessions',
      'workspaces',
      'uiWorkspace',
      'sidebarRight',
      'conversation',
      'inputTriggers',
    ],
    apply(ctx: Context) {
      if (window.__mobileShell) {
        const { bindEmployeeSidebar } =
          require('@allrice/dsh-web-composition') as typeof SidebarProduct;
        const data = window.__mobileShell;
        const tree = {
          activeId: 'thread-0',
          sessions: data.sessions,
          workspace: {
            organizationId: uid(4),
            workspaceId: panelsWorkspace,
            viewerId: panelsViewer,
            employees: data.employees,
            employeeProfiles: [],
            sessionModels: [],
          },
          onNewSession() {},
          onDetails() {},
          onEmployeeNavigate() {},
          onSelectSession() {},
          onNavigate() {},
        };
        const snapshot = { settingsOpen: false, tree };
        bindEmployeeSidebar(ctx, {
          getSnapshot: () => snapshot,
          createEmployee() {},
          openArchive() {},
          openEmployeeSettings() {},
          subscribe: () => () => {},
        });
        // Exercise native card layout without needing an authenticated science pack.
        const { Button } =
          require('@deepseek-ai/dsh-client-ui-primitives') as typeof Primitives;
        ctx.slots.inject('deliverables.file.actions', () =>
          ctx.slots.register(
            { name: 'deliverables.file.actions', id: 'fixture-board' },
            () => (
              <Button type="button" size="sm" variant="outline">
                科研评审板
              </Button>
            ),
          ),
        );
      }
      installSyntheticPanelsOwner(ctx, product);
    },
  };
}

function installSyntheticPanelsOwner(ctx: Context, product: Product) {
  const formal =
    typeof document === 'object' &&
    document.getElementById('app')?.dataset.scopeId === uid(11);
  const formalOrganization = uid(4);
  const formalScope = [
    formalOrganization,
    panelsViewer,
    panelsWorkspace,
    uid(11),
  ].join('/');
  let filePreview: EmployeePanelsSnapshot['filePreview'];
  let revision = 1,
    state: PanelsState = 'list',
    available = true,
    unknownCount = false;
  // Cold hover only, after the last files tab has closed. The installed entry
  // calls the scope's public prefetch method. No cross-bundle provider or hooks.
  let coldDocument: ReturnType<typeof createWorkbenchQueryDocument> | undefined;
  let rejectReference = false;
  let mainMode: 'registered' | 'missing' | 'held' = 'registered';
  let releaseMain: ((key: MainPanelId | null) => void) | undefined;
  const events: string[] = [];
  const listeners = new Set<() => void>();
  const snapshots = new Map<SessionIdOf, EmployeePanelsSnapshot>();
  const captures = new Map<
    SessionIdOf,
    PropsRuntime<'conversation.session.header.actions'>['inputActions']
  >();
  type NativeReference = ReturnType<Context['sessions']['retain']>;
  const references = new Map<SessionIdOf, NativeReference>();
  const bindings = new Map<SessionIdOf, Awaited<NativeReference['ready']>>();
  let accepted = 0,
    refused = 0,
    oldOwnerSignal: AbortSignal | undefined;
  let lastReference: {
    sessionId: string;
    scopeKey: string;
    revisionId: string;
    checksum: string;
  } | null = null;
  const event = (name: string) => {
    events.push(name);
  };
  const refresh = () => {
    snapshots.clear();
    for (const listener of [...listeners]) listener();
  };
  const sidebarBrowserEnabled =
    (window as Window & { __sidebarBrowserFixture?: boolean })
      .__sidebarBrowserFixture === true;
  const port: EmployeePanelsPort = {
    getSnapshot(id) {
      if (!available || (id !== panelSessionA && id !== panelSessionB))
        return null;
      if (!snapshots.has(id)) {
        const value = syntheticPanelSnapshot(
          formal ? formalScope : `synthetic/person/employee/${revision}/${id}`,
          state,
          event,
          (signal) => {
            signal.throwIfAborted();
            if (mainMode === 'held')
              return new Promise((resolve) => {
                releaseMain = resolve;
              });
            return Promise.resolve(
              mainMode === 'registered'
                ? syntheticMainKey
                : ('synthetic-unregistered-main' as MainPanelId),
            );
          },
        );
        snapshots.set(id, {
          ...value,
          ...(window.__mobileShell && {
            filePreview,
            files: {
              ...value.files,
              onOpen(file) {
                filePreview = {
                  objectId: file.objectId,
                  initialDeliverable: file,
                  close() {
                    filePreview = undefined;
                    refresh();
                  },
                };
                refresh();
              },
            },
          }),
          ...(coldDocument && {
            files: {
              ...value.files,
              queryScope: coldDocument.openWorkspaceScope(
                { workspaceId: panelsWorkspace, moduleId: 'workbench-files' },
                coldDocument.signal,
              ),
            },
          }),
          filesUnread: unknownCount ? null : value.filesUnread,
          ...((formal || sidebarBrowserEnabled) && {
            publicationManagement: {
              organizationId: formalOrganization,
              employeeInstanceId: panelsEmployee,
              threadId: uid(7),
            },
          }),
          ...(formal && {
            materials: { ...value.materials, readOnly: true },
            files: {
              ...value.files,
              currentEmployee: { id: panelsEmployee, name: '虚拟哥' },
              employees: [{ id: panelsEmployee, name: '虚拟哥' }],
              readOnly: true,
            },
          }),
        });
      }
      return snapshots.get(id)!;
    },
    subscribe(_id, listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    useReference(request) {
      const binding = bindings.get(request.sessionId),
        capture = captures.get(request.sessionId);
      if (
        !binding ||
        !capture ||
        request.signal.aborted ||
        port.getSnapshot(request.sessionId)?.scopeKey !== request.scopeKey
      )
        return false;
      const r = request.reference;
      const exact = createSyntheticPanelsData().references.find(
        (value) =>
          value.sourceId === r.sourceId &&
          value.revisionId === r.revisionId &&
          value.revision === r.revision,
      );
      if (!exact) return false;
      const input = ctx.conversation.input.for(binding.ctx);
      const span = capture.captureInsertion();
      // Deliberate stale-span CAS rejection in the actual native input.
      // Preserve existing chips through the public semantic editing action.
      if (rejectReference) {
        rejectReference = false;
        if (!capture.insertText('（合成并发编辑）', span))
          throw Error(
            'Synthetic concurrent edit was not accepted by native input',
          );
      }
      const result = input.insertReference(
        {
          source: 'allrice-synthetic-reference',
          ref: r.revisionId,
          label: r.fileName,
          appearance: 'file',
          clipboardText: `@${r.fileName}`,
        },
        span,
      );
      if (result) accepted++;
      else refused++;
      lastReference = {
        sessionId: request.sessionId,
        scopeKey: request.scopeKey,
        revisionId: exact.revisionId,
        checksum: exact.checksum,
      };
      return result;
    },
  };
  // Test-only compatibility fixture for the existing 3.x HTTP server. The
  // production 4.0 binder always rejects absent data, including on rebind.
  const bindFixtureOwner = () =>
    formal
      ? product.bindEmployeePanelsHttp(
          ctx,
          { ...port, useReference: undefined },
          (id) =>
            id === panelSessionA
              ? {
                  selection: {
                    workspaceId: panelsWorkspace,
                    employeeInstanceId: panelsEmployee,
                    threadId: uid(7),
                  },
                  viewerId: panelsViewer,
                }
              : null,
          { sidebarBrowserEnabled },
        )
      : product.bindEmployeePanels(
          ctx,
          port,
          (id, snapshot) => {
            const legacy = legacyEmployeePanelDataClient(
              snapshot.files.headers,
              snapshot.files.viewerId,
            );
            if (id !== panelSessionB) return legacy;
            return {
              ...legacy,
              async resolveNativeDelivery(input, signal) {
                signal.throwIfAborted();
                if (!input.occurrence)
                  throw Error('Expected an exact delivery read');
                throw Object.assign(
                  Error('No archived version in the fixture'),
                  {
                    status: 404,
                  },
                );
              },
              async resolveNativeDeliveryBatch({ coordinates }, signal) {
                signal.throwIfAborted();
                return coordinates.map(() => null);
              },
            };
          },
          { sidebarBrowserEnabled },
        );
  let owner = bindFixtureOwner();
  let ownerBinding: EmployeePanelsBinding | undefined;
  ctx.inject(['allriceEmployeePanels'], (scope) => {
    const binding = scope.allriceEmployeePanels;
    ownerBinding = binding;
    scope.effect(() => () => {
      if (ownerBinding === binding) ownerBinding = undefined;
    });
  });
  const CaptureInput = (
    props: PropsRuntime<'conversation.session.header.actions'>,
  ) => {
    useEffect(() => {
      captures.set(props.sessionId, props.inputActions);
      return () => {
        if (captures.get(props.sessionId) === props.inputActions)
          captures.delete(props.sessionId);
      };
    }, [props.sessionId, props.inputActions]);
    return null;
  };
  ctx.slots.inject('conversation.session.header.actions', () =>
    ctx.slots.register(
      {
        name: 'conversation.session.header.actions',
        id: 'synthetic-panels-input-capture',
      },
      CaptureInput,
    ),
  );
  ctx.slots.inject('main', () =>
    ctx.slots.register({ name: 'main', key: syntheticMainKey }, () => (
      <section aria-label="合成能力的实际 native main">
        <h1>合成能力 main（仅接线测试）</h1>
        <p>这是公开 main registry 中实际注册的面板，不代表真实插件业务。</p>
        <button onClick={() => ctx.uiWorkspace.openSession(panelSessionA)}>
          返回真实原生会话
        </button>
      </section>
    )),
  );
  let releaseHistory: (() => void) | undefined;
  let restoreHistory: (() => void) | undefined;
  const test = {
    addAlternateView() {
      ctx.slots.inject('conversation.view', () =>
        ctx.slots.register(
          {
            name: 'conversation.view',
            id: 'fixture-alternate',
            label: () => '测试视图',
          },
          () => <div>另一页内容</div>,
        ),
      );
    },
    historyPending: () => !!releaseHistory,
    finishHistory() {
      if (!releaseHistory)
        throw Error('Expected an in-flight native session.loadThrough');
      releaseHistory();
      releaseHistory = undefined;
    },
    evidence: () => ({
      businessOwner: 'synthetic fixture only; no authenticated BFF/MCP',
      sessionId: ctx.sidebarRight.mounted.getSnapshot() ?? null,
      nativeInputReady: bindings.has(ctx.sidebarRight.mounted.getSnapshot()!),
      expanded: ctx.sidebarRight.isExpanded(),
      activeKind: ctx.sidebarRight.active()?.kind ?? null,
      activeContent: ctx.sidebarRight.active()?.contentId ?? null,
      ownerBound: !!ownerBinding && !ownerBinding.signal.aborted,
      scopeKey: ctx.sidebarRight.mounted.getSnapshot()
        ? (port.getSnapshot(ctx.sidebarRight.mounted.getSnapshot()!)
            ?.scopeKey ?? null)
        : null,
      listeners: listeners.size,
      accepted,
      refused,
      lastReference,
      events: [...events],
      oldOwnerAborted: oldOwnerSignal?.aborted ?? false,
      headerEntries: ctx.slots
        .entries('conversation.session.header.utilities')
        .map((entry) => entry.options.id),
      panelEntries: ctx.slots
        .entries('sidebar.right.pane.tab')
        .map((entry) => entry.options.key)
        .filter((key) => String(key).startsWith('allrice-employee-panels.')),
      registeredMain: ctx.slots
        .entries('main')
        .some((entry) => entry.options.key === syntheticMainKey),
      heldMain: !!releaseMain,
    }),
    input: () => {
      const id = ctx.sidebarRight.mounted.getSnapshot();
      const binding = id && bindings.get(id);
      if (!binding) throw Error('No actual retained native input');
      const { draft, occurrences, draftRev } = ctx.conversation.input
        .for(binding.ctx)
        .state.getSnapshot();
      return { draft, occurrences: [...occurrences], draftRev };
    },
    serializeReference: (index: number) => {
      const id = ctx.sidebarRight.mounted.getSnapshot();
      const binding = id && bindings.get(id);
      if (!binding) throw Error('No retained input for the formal codec test');
      const ref = ctx.conversation.input.for(binding.ctx).state.getSnapshot()
        .occurrences[index];
      if (!ref) throw Error('No inserted reference');
      return ctx.inputTriggers
        .sessionOf(binding.ctx)
        .serializeReference(ref.source, ref.ref, new AbortController().signal);
    },
    clearInput: () => {
      const id = ctx.sidebarRight.mounted.getSnapshot();
      const binding = id && bindings.get(id);
      if (!binding) throw Error('No actual retained native input');
      ctx.conversation.input.for(binding.ctx).setDraft('');
    },
    setTheme: (theme: 'light' | 'dark') => ctx.theme.setTheme(theme),
    renameSession: (title: string) => {
      const id = ctx.sidebarRight.mounted.getSnapshot();
      const binding = id && bindings.get(id);
      if (!binding) throw Error('No actual retained native session');
      return binding.session.rename(title);
    },
    setState(value: PanelsState) {
      // Choosing the current visual state is not an authority/scope change.
      // switchScope below explicitly exercises invalidation when requested.
      if (state === value) return;
      state = value;
      revision++;
      refresh();
    },
    openFilesTab() {
      ctx.sidebarRight.openTab('allrice-employee-panels.files');
    },
    switchScope() {
      revision++;
      refresh();
    },
    coldFilesPrefetch() {
      coldDocument = createWorkbenchQueryDocument(
        {
          documentGeneration: 'hover',
          organizationId: formalOrganization,
          personId: panelsViewer,
        },
        new AbortController().signal,
      );
      refresh();
    },
    denyWorkspace() {
      coldDocument!.denyScope('workspace', { workspaceId: panelsWorkspace });
    },
    finishFilesPrefetch() {
      coldDocument?.dispose();
      coldDocument = undefined;
      refresh();
    },
    unknownFiles(value: boolean) {
      unknownCount = value;
      refresh();
    },
    available(value: boolean) {
      available = value;
      refresh();
    },
    rejectNextReference() {
      rejectReference = true;
    },
    setMainMode(value: typeof mainMode) {
      mainMode = value;
    },
    releaseMain() {
      if (!releaseMain) throw Error('No held actual main resolver');
      const resolve = releaseMain;
      releaseMain = undefined;
      resolve(syntheticMainKey);
    },
    openSession: (id: SessionIdOf) => ctx.uiWorkspace.openSession(id),
    async unload() {
      oldOwnerSignal = ownerBinding?.signal;
      await owner.dispose();
    },
    async rebind() {
      owner = bindFixtureOwner();
      await owner;
    },
  };
  ctx.effect(() => {
    let opened = false,
      stopped = false;
    const open = () => {
      if (
        opened ||
        ctx.sessions.list.getSnapshot().phase !== 'ready' ||
        ctx.workspaces.list.getSnapshot().phase !== 'ready'
      )
        return;
      opened = true;
      for (const id of [panelSessionA, panelSessionB]) {
        const reference = ctx.sessions.retain(id, {
          source: 'workspaceOperation',
        });
        references.set(id, reference);
        if (id === panelSessionA && window.__holdNativeHistory) {
          // Supply only the public session projection and the delayed transport
          // boundary. ChatView, its turn rail, navigation and scroll stores are real.
          const session = reference.binding.session;
          const projections = session.projections;
          const original = projections.faceOf;
          const load = session.loadThrough;
          const outline = [
            { turn: 81, seq: 1, prompt: '历史首轮' },
            { turn: 82, seq: 2, prompt: '历史次轮' },
          ];
          const face = {
            getSnapshot: () => outline,
            subscribe: () => () => {},
          };
          projections.faceOf = (key) =>
            key === 'turnOutline' ? face : original.call(projections, key);
          session.loadThrough = (seq) => {
            if (Number(seq) !== 1 || releaseHistory)
              throw Error('Unexpected native history target');
            return new Promise<void>((done) => {
              releaseHistory = done;
            });
          };
          restoreHistory = () => {
            projections.faceOf = original;
            session.loadThrough = load;
            releaseHistory?.();
          };
        }
        void reference.ready.then(
          (binding) => {
            if (!stopped) bindings.set(id, binding);
          },
          (error: unknown) => {
            event(`native-retain-error:${String(error)}`);
          },
        );
      }
      ctx.uiWorkspace.openSession(panelSessionA);
      window.__allricePanelsIntegration = test;
    };
    const stopSessions = ctx.sessions.list.subscribe(open),
      stopWorkspaces = ctx.workspaces.list.subscribe(open);
    open();
    return () => {
      stopped = true;
      coldDocument?.dispose();
      restoreHistory?.();
      stopSessions();
      stopWorkspaces();
      for (const reference of references.values()) reference.release();
      bindings.clear();
      captures.clear();
      if (window.__allricePanelsIntegration === test)
        delete window.__allricePanelsIntegration;
    };
  });
  return test;
}

export type PanelsIntegration = ReturnType<typeof installSyntheticPanelsOwner>;
declare global {
  interface Window {
    __mobileShell?: ReturnType<typeof createSidebarFixtureData>;
    __holdNativeHistory?: boolean;
    __allricePanelsIntegration?: PanelsIntegration;
  }
}
