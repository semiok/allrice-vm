import { createRoot } from 'react-dom/client';
import { StrictMode, useState } from 'react';
import type { WorkbenchDeliverable } from '@allrice/contracts';
import {
  createWorkbenchQueryDocument,
  type WorkbenchQueryScope,
} from '@allrice/ui/workbench';
import { EmployeeNativeDelivery } from '../../../packages/dsh-web-composition/src/employee-panels';
import type { EmployeePanelsBinding } from '../../../packages/dsh-web-composition/src/employee-panels-port';
import {
  WorkbenchDeliverablePreview,
  WorkspaceFilePreview,
} from '../app/chatflow/workspace-file-preview';
import { createEmployeePanelsHttpClient } from '../lib/chatflow/employee-panel-data-http';
import { WorkbenchFilesPanel } from '../app/chatflow/workbench-files-panel';
import { DocumentToolbar } from '../app/chatflow/document-reader';
import { NativeDocumentPreview } from '../app/chatflow/native-document-preview';
import { NativeHtmlPreview } from '../app/chatflow/native-html-preview';
import { parseArtifactPreview } from '../lib/chatflow/workbench-model';
import workbench from '../app/chatflow/workbench.module.css';
import '../app/dsh-upstream/design-platform.css';
import '../app/dsh-upstream/base.css';
import '../app/dsh-upstream/scrollbar.css';
import '@allrice/ui/tokens.css';
import '../app/styles/base.css';
const nativePanel = createEmployeePanelsHttpClient({
  workspaceId: '00000000-0000-4000-8000-000000000004',
  employeeInstanceId: '00000000-0000-4000-8000-000000000007',
});

type NativeDeliveryProps = Parameters<typeof EmployeeNativeDelivery>[0];

function NativeDeliveryTab({ file }: { file: WorkbenchDeliverable }) {
  const [visible, setVisible] = useState(true);
  const [owner] = useState(() => {
    const sessionId =
      'session-00000000-0000-4000-8000-000000000009' as NativeDeliveryProps['sessionId'];
    const signal = new AbortController().signal;
    const document = createWorkbenchQueryDocument(
      {
        documentGeneration: 'preview',
        organizationId: 'fixture-org',
        personId: 'fixture-viewer',
      },
      signal,
    );
    const scopeKey = 'retained-delivery-test';
    const files = {
      ownerKey: scopeKey,
      workspaceId: file.workspaceId,
      sessionId,
      headers: {},
      refreshKey: 'fixture',
      onOpen: () => {},
      dataClient: nativePanel,
      queryScope: document.openWorkspaceScope(
        { workspaceId: file.workspaceId, moduleId: 'workbench-files' },
        signal,
      ),
    };
    const snapshot = { scopeKey, filesUnread: 0, files, materials: files };
    const binding: EmployeePanelsBinding = {
      signal,
      port: { getSnapshot: () => snapshot, subscribe: () => () => {} },
    };
    const entries = [
      {
        event: {
          type: 'tool/call',
          seq: 1,
          data: { turn: 1, name: 'present', callId: 'present' },
        },
      },
      {
        event: {
          type: 'deliverables/presented',
          seq: 2,
          data: {
            turn: 1,
            callId: 'present',
            files: [{ path: '/work/' + file.fileName }],
          },
        },
      },
    ];
    const ctx = {
      sidebarRight: { mounted: { getSnapshot: () => sessionId } },
      sessions: {
        binding: () => ({ eventSource: { getSnapshot: () => ({ entries }) } }),
      },
    } as unknown as NativeDeliveryProps['ctx'];
    const contentId = `dsh-resource://allrice-delivery-version/${sessionId}/2/0`;
    return { binding, ctx, sessionId, contentId, signal };
  });
  const { binding, ctx, sessionId, contentId, signal } = owner;
  const useTabInfo = () =>
    ({
      tab: {
        visible,
        navigation: { revision: 1 },
        contentId,
        signal,
        actions: { close: () => setVisible(false) },
      },
    }) as ReturnType<NativeDeliveryProps['useTabInfo']>;
  const props = { binding, ctx, sessionId, useTabInfo } as NativeDeliveryProps;
  return (
    <section aria-label="交付预览">
      <button type="button" onClick={() => setVisible(!visible)}>
        {visible ? '收起预览' : '重新打开预览'}
      </button>
      <EmployeeNativeDelivery {...props} />
    </section>
  );
}

function OrdinaryDeliveryPanels({
  file,
  count,
}: {
  file: WorkbenchDeliverable;
  count: number;
}) {
  const [queryScope] = useState(() => {
    const { signal } = new AbortController();
    const document = createWorkbenchQueryDocument(
      {
        documentGeneration: 'ordinary-delivery',
        organizationId: 'fixture-org',
        personId: 'fixture-viewer',
      },
      signal,
    );
    return document.openWorkspaceScope(
      { workspaceId: file.workspaceId, moduleId: 'workbench-files' },
      signal,
    );
  });
  return Array.from({ length: count }, (_, index) => (
    <OrdinaryDeliveryPanel
      key={index}
      label={`交付面板 ${index + 1}`}
      file={file}
      queryScope={queryScope}
    />
  ));
}

function OrdinaryDeliveryPanel({
  file,
  label,
  queryScope,
}: {
  file: WorkbenchDeliverable;
  label: string;
  queryScope: WorkbenchQueryScope;
}) {
  const [open, setOpen] = useState(false);
  const [visible, setVisible] = useState(true);
  const common = {
    workspaceId: file.workspaceId,
    dataClient: nativePanel,
    queryScope,
    active: visible,
  };
  return (
    <section
      aria-label={label}
      style={{ flex: 1, minWidth: 0, height: '100%' }}
    >
      <button type="button" onClick={() => setVisible((value) => !value)}>
        {visible ? '收起交付面板' : '重新打开交付面板'}
      </button>
      <div hidden={!visible}>
        {open ? (
          <WorkbenchDeliverablePreview
            {...common}
            scope={label}
            objectId={file.objectId}
            initialDeliverable={file}
            tenantHeaders={{}}
            onBack={() => setOpen(false)}
          />
        ) : (
          <WorkbenchFilesPanel
            {...common}
            ownerKey={label}
            sessionId={null}
            headers={{}}
            refreshKey="1"
            readOnly
            onOpen={() => setOpen(true)}
            onUse={() => {}}
          />
        )}
      </div>
    </section>
  );
}

function Page() {
  const [items, setItems] = useState<
    {
      name: string;
      preview: unknown;
      source?: boolean;
      interactive?: boolean;
      pageUrl?: string;
      liveSrc?: string;
      active?: boolean;
      toolResult?: boolean;
      deliverable?: WorkbenchDeliverable;
      resolvedDelivery?: boolean;
      retainedDeliveryTab?: boolean;
      ordinaryDeliveryPanes?: number;
    }[]
  >([]);
  Object.assign(window, { setPreviewItems: setItems });
  return (
    <div style={{ display: 'flex', height: '100dvh', minWidth: 0 }}>
      {items.map((item) => {
        const file = item.deliverable;
        if (file && item.retainedDeliveryTab)
          return <NativeDeliveryTab key={file.objectId} file={file} />;
        if (file && item.ordinaryDeliveryPanes)
          return (
            <OrdinaryDeliveryPanels
              key={file.objectId}
              file={file}
              count={item.ordinaryDeliveryPanes}
            />
          );
        if (file && item.resolvedDelivery)
          return (
            <WorkbenchDeliverablePreview
              key={item.name}
              scope="native-delivery-test"
              workspaceId={file.workspaceId}
              objectId={file.objectId}
              tenantHeaders={{}}
              active={item.active !== false}
              dataClient={nativePanel}
              resolvedPreviewFile={{
                fileName: file.fileName,
                mediaType: file.mediaType,
              }}
              resolvedPreviewRevision={0}
              onBack={() => {}}
            />
          );
        if (file)
          return (
            <section
              key={item.name}
              aria-label={item.name}
              style={{
                width: 'min(100%, 560px)',
                marginInlineStart: 'auto',
                height: '100%',
              }}
            >
              <WorkspaceFilePreview
                objectId={file.objectId}
                title={file.fileName}
                workspaceId={file.workspaceId}
                tenantHeaders={{ 'x-allrice-workspace-id': file.workspaceId }}
                deliverable={file}
              />
            </section>
          );
        const preview = parseArtifactPreview(item.preview);
        return (
          <section
            key={item.name}
            className={workbench.panel}
            style={{
              flex: 1,
              minWidth: 0,
              minHeight: 0,
              display: 'flex',
              flexDirection: 'column',
            }}
            aria-label={item.name}
          >
            <DocumentToolbar
              title={item.name}
              downloadUrl={'/download/' + item.name}
              actions={[]}
              onAction={() => {}}
              missingFonts={
                preview.kind === 'pdf' ? preview.missingFonts : undefined
              }
            />
            {item.liveSrc ? (
              <NativeHtmlPreview liveSrc={item.liveSrc} />
            ) : (
              <NativeDocumentPreview
                active={item.active}
                toolResult={item.toolResult}
                preview={preview}
                fileName={item.name}
                source={item.source}
                interactive={item.interactive}
                pageUrl={item.pageUrl}
              />
            )}
          </section>
        );
      })}
    </div>
  );
}
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Page />
  </StrictMode>,
);
