import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  createDeniedWorkbenchQueryScope,
  createWorkbenchQueryDocument,
  type WorkbenchQueryDocument,
  type WorkbenchQueryScope,
} from '@allrice/ui/workbench';
import type { WorkbenchDeliverable } from '@allrice/contracts';
import { createEmployeePanelDataClient } from '../../../../../apps/web/lib/chatflow/employee-panel-data';
import { createEmployeePanelsHttpClient } from '../../../../../apps/web/lib/chatflow/employee-panel-data-http';
import { ReferencePublicationDialog } from '../../../../../apps/web/app/chatflow/reference-publication-dialog';
import { ReferenceSnapshotPreview } from '../../../../../apps/web/app/chatflow/workbench-reference-preview';
import { WorkbenchEntries } from '../../../../../apps/web/app/chatflow/workbench-modules';
import {
  WorkbenchFilesPanel,
  prefetchEmployeeFiles,
} from '../../../../../apps/web/app/chatflow/workbench-files-panel';
import { EnterpriseMaterialsPanel } from '../../../../../apps/web/app/chatflow/enterprise-materials-panel';
import { WorkbenchDeliverablePreview } from '../../../../../apps/web/app/chatflow/workspace-file-preview';
import {
  deliverablesQueryParams,
  ENTERPRISE_MATERIALS_RESOURCE,
  materialsQueryParams,
  WORKBENCH_FILE_DETAIL_RESOURCE,
  WORKBENCH_FILES_RESOURCE,
} from '../../../../../apps/web/app/chatflow/use-workbench-panel-query-scope';
import '../../../../../apps/web/app/dsh-upstream/design-platform.css';
import '../../../../../apps/web/app/dsh-upstream/base.css';
import '@allrice/ui/tokens.css';
import {
  createSyntheticPanelsData,
  panelsEmployee,
  panelsViewer,
  panelsWorkspace,
  uid,
} from './data';

import type { ConvergenceMode as Mode } from './employee-panel-data-types';

const sample = createSyntheticPanelsData('list');
const file0: WorkbenchDeliverable = sample.files.files[0]!;

let docSeq = 0;
function openFreshSession() {
  const authority = new AbortController();
  const doc = createWorkbenchQueryDocument(
    {
      documentGeneration: `conv-doc-${++docSeq}`,
      organizationId: uid(1),
      personId: panelsViewer,
    },
    authority.signal,
  );
  const filesScope = doc.openWorkspaceScope(
    { workspaceId: panelsWorkspace, moduleId: 'workbench-files' },
    authority.signal,
  );
  const materialsScope = doc.openWorkspaceScope(
    { workspaceId: panelsWorkspace, moduleId: 'enterprise-materials' },
    authority.signal,
  );
  return { doc, filesScope, materialsScope };
}

function ConvergenceHarness() {
  const [session, setSession] = useState<{
    doc: WorkbenchQueryDocument;
    filesScope: WorkbenchQueryScope;
    materialsScope: WorkbenchQueryScope;
    key: number;
  }>(() => ({ ...openFreshSession(), key: 1 }));
  const [mode, setMode] = useState<Mode>(() => {
    const initial = new URLSearchParams(window.location.search).get('mode');
    return initial === 'idle' ||
      initial === 'files' ||
      initial === 'preview' ||
      initial === 'materials' ||
      initial === 'denied-both'
      ? initial
      : 'files';
  });
  const [active, setActive] = useState(true);
  const [previewOpenedRev, setPreviewOpenedRev] = useState(0);

  const state = ((
    window as unknown as {
      __convInternal?: {
        held: Partial<Record<'download' | 'quote', () => void>>;
        waitFor?: 'download' | 'quote';
        failure?: number | null;
        delivered: number;
        holdList: boolean;
        holdDeepLink: boolean;
        deepLinkRejectStatus: number | null;
        downloadRejectStatus: number | null;
        holdMaterialPreview: boolean;
        holdMaterialsList: boolean;
        heldDeepLinkResolve?: () => void;
        heldMaterialPreviewReject?: (status: number) => void;
        opened: number;
        authStatuses: number[];
        calls: number;
      };
    }
  ).__convInternal ??= {
    holdList: false,
    held: {},
    delivered: 0,
    holdDeepLink: false,
    deepLinkRejectStatus: null,
    downloadRejectStatus: null,
    holdMaterialPreview: false,
    holdMaterialsList: false,
    opened: 0,
    authStatuses: [],
    calls: 0,
  });

  const [deniedScope] = useState(() => createDeniedWorkbenchQueryScope());

  const [dataClient] = useState(() =>
    createEmployeePanelDataClient({
      listDeliverables: async (input) => {
        state.calls += 1;
        if (input.objectId) {
          if (state.deepLinkRejectStatus !== null) {
            throw Object.assign(Error('无权访问'), {
              status: state.deepLinkRejectStatus,
            });
          }
          if (state.holdDeepLink) {
            await new Promise<void>((resolve) => {
              state.heldDeepLinkResolve = resolve;
            });
          }
          return sample.files;
        }
        if (state.holdList) {
          return new Promise(() => {});
        }
        return sample.files;
      },
      previewDeliverable: async () => ({
        kind: 'text',
        text: '预览正文内容',
        mediaType: 'text/plain',
        offset: 1,
        lines: 1,
        eof: true,
      }),
      downloadDeliverable: async () => {
        state.calls += 1;
        if (state.downloadRejectStatus !== null) {
          throw Object.assign(Error('无权访问'), {
            status: state.downloadRejectStatus,
          });
        }
        if (state.waitFor === 'download')
          await new Promise<void>((resolve) => {
            state.held.download = resolve;
          });
        return new Blob(['ok']);
      },
      selectMaterial: async ({ revisionId }) => {
        if (state.waitFor === 'quote')
          await new Promise<void>((resolve) => {
            state.held.quote = resolve;
          });
        return sample.selection(revisionId);
      },
      queryMaterials: async () => {
        state.calls += 1;
        if (state.holdMaterialsList) {
          return new Promise(() => {});
        }
        return sample.catalog;
      },
      previewMaterial: async () => {
        state.calls += 1;
        if (state.failure === 0) throw new TypeError('离线');
        if (state.failure)
          throw Object.assign(Error('失败'), { status: state.failure });
        if (state.holdMaterialPreview) {
          return new Promise((_resolve, reject) => {
            state.heldMaterialPreviewReject = (status: number) =>
              reject(Object.assign(Error('无权访问'), { status }));
          });
        }
        return {
          kind: 'text',
          text: '资料预览正文',
          mediaType: 'text/plain',
          offset: 1,
          lines: 1,
          eof: true,
        };
      },
    }),
  );

  const [http] = useState(() =>
    createEmployeePanelDataClient(
      createEmployeePanelsHttpClient(
        {
          workspaceId: panelsWorkspace,
          employeeInstanceId: panelsEmployee,
          threadId: uid(7),
        },
        { expectedViewerId: panelsViewer },
      ),
    ),
  );
  const onAuthStatus = (status: number) => {
    state.authStatuses.push(status);
  };

  window.__convergenceFixture = {
    setMode(next) {
      if (next === 'preview') {
        setPreviewOpenedRev(session.filesScope.denialRevision);
      }
      setMode(next);
    },
    setActive(next) {
      setActive(next);
    },
    holdList(hold) {
      state.holdList = hold;
    },
    holdDeepLink(hold) {
      state.holdDeepLink = hold;
    },
    resolveHeldDeepLink() {
      state.heldDeepLinkResolve?.();
      state.heldDeepLinkResolve = undefined;
    },
    rejectDeepLinkStatus(status) {
      state.deepLinkRejectStatus = status;
    },
    rejectDownloadStatus(status) {
      state.downloadRejectStatus = status;
    },
    holdMaterialPreview(hold) {
      state.holdMaterialPreview = hold;
    },
    rejectHeldMaterialPreview(status) {
      state.heldMaterialPreviewReject?.(status);
      state.heldMaterialPreviewReject = undefined;
    },
    holdMaterialsList(hold) {
      state.holdMaterialsList = hold;
    },
    revision: () => session.filesScope.denialRevision,
    hold(action) {
      state.waitFor = action;
    },
    pending(action) {
      return action === 'deep'
        ? !!state.heldDeepLinkResolve
        : action === 'preview'
          ? !!state.heldMaterialPreviewReject
          : !!state.held[action];
    },
    resolve(action) {
      state.held[action]!();
      delete state.held[action];
      state.waitFor = undefined;
    },
    previewFailure(status) {
      state.failure = status;
    },
    delivered: () => state.delivered,
    loginLost: () =>
      session.doc.signal.aborted &&
      session.filesScope.signal.aborted &&
      session.materialsScope.signal.aborted,
    denyWorkspace() {
      session.doc.denyScope('workspace', { workspaceId: panelsWorkspace });
    },
    async seedDeliverableDetail() {
      await session.filesScope.setData(
        WORKBENCH_FILE_DETAIL_RESOURCE,
        { file: file0, quotable: true, publicationViewerId: panelsViewer },
        file0.objectId,
      );
    },
    async seedDeliverableList() {
      await session.filesScope.setData(
        WORKBENCH_FILES_RESOURCE,
        { pages: [sample.files], pageParams: [null] },
        ...deliverablesQueryParams('all', panelsEmployee, ''),
      );
    },
    hasDeliverableListCache(category) {
      return (
        session.filesScope.getData(
          WORKBENCH_FILES_RESOURCE,
          ...deliverablesQueryParams(category, panelsEmployee, ''),
        ) !== undefined
      );
    },
    hasDeliverableDetailCache() {
      return (
        session.filesScope.getData(
          WORKBENCH_FILE_DETAIL_RESOURCE,
          file0.objectId,
        ) !== undefined
      );
    },
    hasMaterialsListCache() {
      return (
        session.materialsScope.getData(
          ENTERPRISE_MATERIALS_RESOURCE,
          ...materialsQueryParams('all', '', undefined),
        ) !== undefined
      );
    },
    openedCount: () => state.opened,
    authStatuses: () => [...state.authStatuses],
    clientCallCount: () => state.calls,
    resetDoc() {
      session.doc.dispose();
      state.holdList = false;
      state.holdDeepLink = false;
      state.deepLinkRejectStatus = null;
      state.downloadRejectStatus = null;
      state.holdMaterialPreview = false;
      state.holdMaterialsList = false;
      state.opened = 0;
      state.authStatuses = [];
      state.calls = 0;
      state.failure = null;
      state.delivered = 0;
      state.waitFor = undefined;
      setActive(true);
      setSession((prev) => ({ ...openFreshSession(), key: prev.key + 1 }));
    },
  };

  if (mode === 'denied-both') {
    return (
      <main aria-label="缓存收敛夹具">
        <div data-testid="denied-files">
          <WorkbenchFilesPanel
            ownerKey="denied-files"
            workspaceId={panelsWorkspace}
            viewerId={panelsViewer}
            refreshKey="1"
            sessionId={uid(7)}
            headers={{}}
            active
            dataClient={dataClient}
            queryScope={deniedScope}
            onOpen={() => {
              state.opened += 1;
            }}
            onUse={() => {}}
            onAuthStatus={onAuthStatus}
          />
        </div>
        <div data-testid="denied-materials">
          <EnterpriseMaterialsPanel
            ownerKey="denied-materials"
            workspaceId={panelsWorkspace}
            viewerId={panelsViewer}
            sessionId={uid(7)}
            headers={{}}
            active
            dataClient={dataClient}
            queryScope={deniedScope}
            onUse={() => {}}
            onAuthStatus={onAuthStatus}
          />
        </div>
      </main>
    );
  }

  return (
    <main aria-label="缓存收敛夹具" key={session.key} data-active={active}>
      <WorkbenchEntries
        counts={{ files: 0, materials: 0, experience: 0, workflow: 0 }}
        workflow={false}
        experience={false}
        open={false}
        onOpen={() => {}}
        onToggle={() => {}}
        onPrefetch={(kind) => {
          if (kind === 'files')
            prefetchEmployeeFiles({
              queryScope: session.filesScope,
              dataClient: http,
              workspaceId: panelsWorkspace,
              viewerId: panelsViewer,
              onAuthStatus,
            });
        }}
      />
      {mode === 'publication' && (
        <ReferencePublicationDialog
          workspaceId={panelsWorkspace}
          viewerId={panelsViewer}
          headers={{}}
          queryScope={session.filesScope}
          onAuthStatus={onAuthStatus}
          dataClient={http}
          receiptScope={{
            organizationId: uid(4),
            employeeInstanceId: panelsEmployee,
            threadId: uid(7),
          }}
          target={{
            kind: 'file',
            file: { ...file0, canPublishReference: true },
          }}
          onClose={() => setMode('idle')}
          onSaved={() => {
            state.delivered++;
          }}
        />
      )}
      {mode === 'snapshot' && (
        <ReferenceSnapshotPreview
          revisionId={sample.references[0]!.revisionId}
          title="资料"
          workspaceId={panelsWorkspace}
          headers={{}}
          active={active}
          dataClient={dataClient}
          queryScope={session.materialsScope}
          onAuthStatus={onAuthStatus}
          material={{ purpose: '资料', footer: null }}
        />
      )}
      {mode === 'files' && (
        <WorkbenchFilesPanel
          ownerKey={`files-${session.key}`}
          workspaceId={panelsWorkspace}
          viewerId={panelsViewer}
          refreshKey="1"
          currentEmployee={{ id: panelsEmployee, name: 'Rice' }}
          sessionId={uid(7)}
          headers={{}}
          active={active}
          dataClient={dataClient}
          queryScope={session.filesScope}
          onOpen={() => {
            state.opened += 1;
          }}
          onUse={() => {}}
          onAuthStatus={onAuthStatus}
        />
      )}
      {mode === 'preview' && (
        <WorkbenchDeliverablePreview
          scope={`preview-${session.key}`}
          viewerId={panelsViewer}
          objectId={file0.objectId}
          initialDeliverable={file0}
          initialDeliverableDenialRevision={previewOpenedRev}
          workspaceId={panelsWorkspace}
          tenantHeaders={{}}
          active={active}
          dataClient={dataClient}
          queryScope={session.filesScope}
          onBack={() => setMode('files')}
          onAuthStatus={onAuthStatus}
        />
      )}
      {mode === 'materials' && (
        <EnterpriseMaterialsPanel
          ownerKey={`materials-${session.key}`}
          workspaceId={panelsWorkspace}
          viewerId={panelsViewer}
          sessionId={uid(7)}
          headers={{}}
          active={active}
          dataClient={dataClient}
          queryScope={session.materialsScope}
          onUse={() => {
            state.delivered++;
          }}
          onAuthStatus={onAuthStatus}
        />
      )}
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<ConvergenceHarness />);
