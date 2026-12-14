// Test-only business port substitute. The panels, preview and publication form
// are product components; no backend identity, storage or delivery is claimed.
import '../../../../../apps/web/app/dsh-upstream/design-platform.css';
import '../../../../../apps/web/app/dsh-upstream/base.css';
import '../../../../../apps/web/app/dsh-upstream/scrollbar.css';
import '@allrice/ui/tokens.css';
import '../../../../../apps/web/app/styles/base.css';
import '../../../../../apps/web/app/styles/focus.css';
import '@allrice/ui/styles.css';
import { createRoot } from 'react-dom/client';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@deepseek-ai/dsh-client-ui-primitives';
import { Context } from '@deepseek-ai/cordis';
import { sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path';
import {
  createWorkbenchQueryDocument,
  type WorkbenchQueryScope,
} from '@allrice/ui/workbench';
import {
  bindEmployeePanels,
  EmployeeNativeDelivery,
  EmployeePanelContent,
} from '../../../src/employee-panels';
import type { EmployeePanelsPort } from '../../../src/employee-panels-port';
import { syntheticPanelSnapshot } from './presentation-live';
import type { ReferenceRevision } from '../../../../contracts/src/index';
import {
  createEmployeePanelDataClient,
  type EmployeePanelDataMethod,
} from '../../../../../apps/web/lib/chatflow/employee-panel-data';
import { uploadPersonalDeliverable } from '../../../../../apps/web/lib/chatflow/employee-panel-upload';
import {
  createEmployeePanelsHttpClient,
  EmployeePanelsWriteRejectedError,
  EmployeePanelsWriteUnknownError,
} from '../../../../../apps/web/lib/chatflow/employee-panel-data-http';
import { EnterpriseMaterialsPanel } from '../../../../../apps/web/app/chatflow/enterprise-materials-panel';
import {
  getPendingDeliverableFavorites,
  MATERIAL_PREVIEW_RESOURCE,
  previewLruForScope,
  setPendingDeliverableFavorite,
  WORKBENCH_FILE_DETAIL_RESOURCE,
} from '../../../../../apps/web/app/chatflow/use-workbench-panel-query-scope';
import legacyWorkbench from '../../../../../apps/web/app/chatflow/workbench.module.css';
import { WorkbenchFilesPanel } from '../../../../../apps/web/app/chatflow/workbench-files-panel';
import { WorkbenchDeliverablePreview } from '../../../../../apps/web/app/chatflow/workspace-file-preview';
import {
  ReferencePublicationDialog,
  type ReferencePublicationTarget,
} from '../../../../../apps/web/app/chatflow/reference-publication-dialog';
import { applyTheme } from '../../../../../apps/web/lib/theme/theme';
import {
  createSyntheticPanelsData,
  panelsEmployee,
  panelsViewer,
  panelsWorkspace,
  uid,
} from './data';

import type {
  PanelDataCall,
  PanelDataState,
} from './employee-panel-data-types';

const sample = createSyntheticPanelsData();
let files = structuredClone(sample.files.files);
const otherEmployee = uid(8);
files[2]!.sources[0]!.employeeInstanceId = otherEmployee;
files[2]!.sources[0]!.employeeName = 'Mika';
files[2]!.favorite = true;
let references = structuredClone(sample.references);
if (new URLSearchParams(location.search).has('quoteProcessingReasons')) {
  const statuses = ['unsupported', 'processing', 'failed'] as const;
  references = references.map((reference, index) => {
    const processing = statuses[index];
    return processing
      ? { ...reference, processing, canReference: false }
      : reference;
  });
}
let state: PanelDataState = 'list';
let referenceExcerpt = '销售正文与统计口径';
let referencePreparationGate: PromiseWithResolvers<void> | undefined;
let previewGate:
  | (PromiseWithResolvers<void> & { method: EmployeePanelDataMethod })
  | undefined;
let metadataStatus: number | undefined;
let metadataCode: string | undefined;
let withdrawOnRead: 'previewMaterial' | 'downloadMaterial' | undefined;
let publicationReplyLost = false;
let publicationRejected: number | undefined;
let publicationGate: PromiseWithResolvers<void> | undefined;
let receiptReady = false;
let receiptGate: PromiseWithResolvers<void> | undefined;
let serial = 850;
const calls: PanelDataCall[] = [];
const used: unknown[] = [];
const writes = new Map<string, { sourceId: string; revisionId: string }>();
const uploads = new Map<string, { objectId: string }>();
const bytes = new Map(files.map((file) => [file.objectId, '固定原件内容']));
if (new URLSearchParams(location.search).has('same-name-deliveries')) {
  files = ['同名交付.md', '同名交付（2）.md', '同名交付（3）.md'].map(
    (fileName, index) => {
      const objectId = uid(980 + index);
      bytes.set(objectId, `第 ${index + 1} 份对象的原始字节`);
      return {
        ...files[0]!,
        objectId,
        fileName,
        mediaType: 'text/markdown',
        category: 'artifact',
        origin: 'business-deliverable',
      };
    },
  );
}
const copies = new Map<string, string>();
const headers = {};

async function call(
  name: EmployeePanelDataMethod,
  input: unknown,
  signal: AbortSignal,
) {
  const event = { method: name, input: structuredClone(input), aborted: false };
  calls.push(event);
  signal.addEventListener(
    'abort',
    () => {
      event.aborted = true;
    },
    { once: true },
  );
  const gate =
    name === 'selectMaterial'
      ? referencePreparationGate
      : previewGate?.method === name
        ? previewGate
        : undefined;
  if (state === 'loading' || gate) {
    const aborted = Promise.withResolvers<never>();
    const onAbort = () => aborted.reject(signal.reason);
    signal.throwIfAborted();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      await Promise.race([aborted.promise, ...(gate ? [gate.promise] : [])]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }
  signal.throwIfAborted();
  if (name === withdrawOnRead) {
    withdrawOnRead = undefined;
    references = [];
    throw Object.assign(Error('此资料版本已不可用。'), { status: 404 });
  }
  if (state === 'denied')
    throw Object.assign(Error('当前权限已撤销或不允许此操作。'), {
      status: 403,
    });
  if (state === 'error') throw Error('合同替身读取失败，请重试。');
  if (
    state === 'download-error' &&
    (name === 'downloadDeliverable' || name === 'downloadMaterial')
  )
    throw Object.assign(Error('文件服务请求失败 (502)。'), { status: 502 });
}
const bound = createEmployeePanelDataClient({
  async queryMaterials(input, signal) {
    await call('queryMaterials', input, signal);
    const q = input.query;
    const visible =
      state === 'empty'
        ? []
        : references.filter(
            (r) =>
              r.status === 'active' &&
              (!q.sourceId || q.sourceId === r.sourceId) &&
              (q.category === 'all' ||
                (q.category === 'mine'
                  ? r.publication?.publisherId === panelsViewer
                  : r.publication?.audience.scope === q.category)) &&
              (!q.query ||
                `${r.fileName} ${r.purpose} 销售正文`.includes(q.query)),
          );
    return {
      ...sample.catalog,
      references: visible,
      fullTextCoverage: {
        ready: visible.filter((reference) => reference.processing === 'ready')
          .length,
        unavailable: visible.filter(
          (reference) => reference.processing !== 'ready',
        ).length,
      },
      matches: q.query
        ? visible.map((r) => ({
            revisionId: r.revisionId,
            content: referenceExcerpt,
            start: 0,
            end: referenceExcerpt.length,
            locations: [],
            warnings: [],
          }))
        : [],
    };
  },
  async publicationOptions(input, signal) {
    await call('publicationOptions', input, signal);
    return { viewerId: panelsViewer, options: sample.options };
  },
  async selectMaterial(input, signal) {
    await call('selectMaterial', input, signal);
    if (new URLSearchParams(location.search).has('httpSelection'))
      return createEmployeePanelsHttpClient({
        workspaceId: panelsWorkspace,
        employeeInstanceId: panelsEmployee,
        threadId: uid(7),
      }).selectMaterial(input, signal);
    return sample.selection(input.revisionId);
  },
  async listDeliverables(input, signal) {
    await call('listDeliverables', input, signal);
    if (input.objectId && metadataStatus)
      throw Object.assign(Error('文件服务拒绝读取'), {
        status: metadataStatus,
        code: metadataCode,
      });
    const visible =
      state === 'empty'
        ? []
        : files.filter(
            (file) =>
              (!input.objectId || file.objectId === input.objectId) &&
              (!input.employeeInstanceId ||
                file.sources.some(
                  (s) => s.employeeInstanceId === input.employeeInstanceId,
                )) &&
              (!input.query || file.fileName.includes(input.query)) &&
              (input.category === 'all' ||
                (input.category === 'favorite'
                  ? file.favorite
                  : file.category === input.category)),
          );
    return {
      ...sample.files,
      files: visible,
      employees: [
        ...sample.files.employees,
        { id: otherEmployee, name: 'Mika' },
      ],
      quotableFileIds: visible.map((f) => f.objectId),
    };
  },
  async favorite(input, signal) {
    await call('favorite', input, signal);
    files = files.map((f) =>
      f.objectId === input.objectId
        ? { ...f, favorite: input.body.favorite }
        : f,
    );
    return {
      viewerId: panelsViewer,
      objectId: input.objectId,
      favorite: input.body.favorite,
    };
  },
  async captureReference(input, signal) {
    await call('captureReference', input, signal);
    const reference =
      sample.references[files.findIndex((f) => f.objectId === input.objectId)]!;
    return {
      reference: referencePreparationGate
        ? { ...reference, processing: 'processing' }
        : reference,
    };
  },
  async readPreparedReference(input, signal) {
    await call('readPreparedReference', input, signal);
    const reference = references.find(
      (r) => r.revisionId === input.revisionId,
    )!;
    return referencePreparationGate
      ? { ...reference, processing: 'processing' }
      : reference;
  },
  async previewDeliverable(input, signal) {
    await call('previewDeliverable', input, signal);
    return textPage(input.offset);
  },
  async previewMaterial(input, signal) {
    await call('previewMaterial', input, signal);
    return textPage(input.offset);
  },
  async downloadDeliverable(input, signal) {
    await call('downloadDeliverable', input, signal);
    return new Blob([bytes.get(input.objectId)!], { type: 'text/plain' });
  },
  async downloadMaterial(input, signal) {
    await call('downloadMaterial', input, signal);
    return new Blob([copies.get(input.revisionId) ?? '固定资料内容'], {
      type: 'text/plain',
    });
  },
  async publishFile(input, signal) {
    await call('publishFile', input, signal);
    const prior = writes.get(input.requestId);
    if (prior) return prior;
    const saved = { sourceId: uid(serial++), revisionId: uid(serial++) };
    copies.set(saved.revisionId, bytes.get(input.objectId)!);
    files = files.map((f) =>
      f.objectId === input.objectId
        ? { ...f, publication: { ...saved, audience: input.audience } }
        : f,
    );
    references.push({
      ...sample.references[0]!,
      ...saved,
      fileName: files.find((f) => f.objectId === input.objectId)!.fileName,
      purpose: input.purpose,
      publication: {
        ...sample.references[0]!.publication!,
        audience: input.audience,
        origin: 'file',
      },
    });
    writes.set(input.requestId, saved);
    return saved;
  },
  async publishUpload(input, signal) {
    await call('publishUpload', input, signal);
    const rejection = publicationRejected;
    publicationRejected = undefined;
    if (rejection)
      throw new EmployeePanelsWriteRejectedError(
        rejection,
        'fixture rejection',
      );
    await publicationGate?.promise;
    signal.throwIfAborted();
    const saved = { sourceId: uid(serial++), revisionId: uid(serial++) };
    references.push({
      ...sample.references[0]!,
      ...saved,
      fileName: input.fileName,
      purpose: input.purpose,
      publication: {
        ...sample.references[0]!.publication!,
        audience: input.audience,
        origin: 'upload',
      },
    });
    if (publicationReplyLost) {
      writes.set(input.requestId, saved);
      throw new EmployeePanelsWriteUnknownError(
        'publish-upload',
        input.requestId,
        input,
        {
          cause: Error('fixture: publication reply lost'),
        },
      );
    }
    return saved;
  },
  async readWriteReceipt(input, signal) {
    await call('readWriteReceipt', input, signal);
    const gate = receiptGate;
    if (gate) await gate.promise;
    signal.throwIfAborted();
    const result = writes.get(input.requestId) ?? null;
    return {
      requestId: input.requestId,
      operation: input.operation,
      status: result ? 'recorded' : 'unknown',
      inputDigest: result ? 'sha256:' + '0'.repeat(64) : null,
      result,
      ready: result ? receiptReady : null,
    };
  },
  async changePublication(input, signal) {
    await call('changePublication', input, signal);
    references = references.map((r) =>
      r.sourceId === input.sourceId ? { ...r, status: 'archived' } : r,
    );
    return { sourceId: input.sourceId };
  },
  async changeSource(input, signal) {
    await call('changeSource', input, signal);
    return { sourceId: input.sourceId };
  },
  async uploadDeliverable(input, signal) {
    await call('uploadDeliverable', input, signal);
    const prior = uploads.get(input.requestId);
    if (prior) return prior;
    const objectId = uid(serial++);
    const count = files.filter(
      (f) =>
        f.fileName === input.fileName ||
        f.fileName.startsWith(input.fileName + ' ('),
    ).length;
    files.push({
      ...sample.files.files[0]!,
      objectId,
      fileName: input.fileName + (count ? ` (${count + 1})` : ''),
      category: 'upload',
      origin: 'user-upload',
      sources: [],
      favorite: false,
      publication: null,
    });
    bytes.set(objectId, atob(input.contentBase64));
    const result = { objectId };
    uploads.set(input.requestId, result);
    return result;
  },
});
function textPage(offset = 1) {
  return {
    kind: 'text',
    mediaType: 'text/plain',
    text:
      offset === 1
        ? '销售正文与统计口径\n这是固定文件第一页。'
        : '这是固定文件末页。',
    offset,
    lines: 2,
    eof: offset > 1,
  } as const;
}

function Fixture() {
  const publicationDocument = useRef<ReturnType<
    typeof createWorkbenchQueryDocument
  > | null>(null);
  const [owner, setOwner] = useState<{
    hosted: boolean;
    queryScope: WorkbenchQueryScope;
  }>();
  const [kind, setKind] = useState<'files' | 'materials'>('files');
  const [revision, setRevision] = useState(0);
  const [opened, setOpened] = useState<string | null>(null);
  const [publication, setPublication] =
    useState<ReferencePublicationTarget | null>(null);
  const [scope, setScope] = useState({
    employeeInstanceId: panelsEmployee,
    threadId: uid(7),
  });
  const [receiptViewer, setReceiptViewer] = useState(panelsViewer);
  const [error, setError] = useState('');
  const [referenceReadOnly, setReferenceReadOnly] = useState(false);
  const [legacyPanel, setLegacyPanel] = useState(false);
  const uploadInput = useRef<HTMLInputElement>(null);
  const client = state === 'unbound' ? unbound : bound;
  const common = {
    ownerKey: `substitute/${revision}`,
    viewerId: panelsViewer,
    workspaceId: panelsWorkspace,
    sessionId: uid(7),
    headers,
    active: true,
    dataClient: client,
  };
  const onUse = (reference: unknown) => {
    used.push(reference);
  };
  const onSaved = () => {
    setPublication(null);
    window.dispatchEvent(new Event('allrice:workbench-files-changed'));
  };
  useEffect(() => {
    let materialsScope: WorkbenchQueryScope;
    window.__panelDataFixture = {
      setState(value) {
        state = value;
        setOpened(null);
        setPublication(null);
        setRevision((n) => n + 1);
      },
      setKind(value) {
        setOpened(null);
        setKind(value);
      },
      mutateOriginal() {
        bytes.set(uid(300), '后续另存的内容');
      },
      refusePreview(status, code) {
        metadataStatus = status;
        metadataCode = code;
        window.dispatchEvent(new Event('allrice:workbench-files-changed'));
      },
      withdrawOnMaterialRead(method) {
        withdrawOnRead = method;
      },
      losePublicationReply() {
        publicationReplyLost = true;
      },
      rejectNextPublication(status = 409) {
        publicationRejected = status;
      },
      setReferenceExcerpt(value) {
        referenceExcerpt = value;
      },
      setReferenceReadOnly,
      holdReferencePreparation() {
        referencePreparationGate = Promise.withResolvers<void>();
      },
      finishReferencePreparation() {
        referencePreparationGate?.resolve();
        referencePreparationGate = undefined;
      },
      holdPreview(method) {
        previewGate = { ...Promise.withResolvers<void>(), method };
      },
      finishPreview() {
        previewGate?.resolve();
        previewGate = undefined;
      },
      setLegacyPanel,
      openPublicationScope(hosted) {
        publicationDocument.current?.dispose();
        const doc = createWorkbenchQueryDocument(
          {
            organizationId: uid(1),
            personId: panelsViewer,
            documentGeneration: crypto.randomUUID(),
          },
          unboundOwner.allriceEmployeePanels.signal,
        );
        publicationDocument.current = doc;
        setKind('materials');
        materialsScope = doc.openWorkspaceScope(
          { workspaceId: panelsWorkspace, moduleId: 'enterprise-materials' },
          doc.signal,
        );
        setOwner({ hosted, queryScope: materialsScope });
      },
      hasMaterialPreview() {
        return previewLruForScope(materialsScope).has(
          MATERIAL_PREVIEW_RESOURCE,
          references[0]!.revisionId,
          panelsWorkspace,
        );
      },
      denyPublicationScope() {
        publicationDocument.current!.denyScope('workspace', {
          workspaceId: panelsWorkspace,
        });
      },
      holdPublication() {
        publicationGate = Promise.withResolvers<void>();
      },
      finishPublication() {
        publicationGate?.resolve();
        publicationGate = undefined;
      },
      finishReceipt() {
        receiptReady = true;
        receiptGate?.resolve();
        receiptGate = undefined;
      },
      holdReceipt() {
        receiptGate = Promise.withResolvers<void>();
      },
      selectReceiptScope(employeeInstanceId, threadId) {
        setScope({ employeeInstanceId, threadId });
      },
      selectReceiptViewer: setReceiptViewer,
      evidence: () => ({
        calls,
        used,
        files,
        copies: [...copies],
        writes: [...writes],
      }),
    };
  }, []);
  const hosted = owner?.hosted && {
    ...unboundSnapshot,
    publicationManagement: { organizationId: uid(1), ...scope },
    materials: {
      ...unboundSnapshot.materials,
      dataClient: client,
      queryScope: owner.queryScope,
    },
  };
  return (
    <>
      <nav aria-label="测试控制（合同替身）">
        <Button
          onClick={() => {
            setOpened(null);
            setKind('files');
          }}
        >
          交付成果
        </Button>
        <Button
          onClick={() => {
            setOpened(null);
            setKind('materials');
          }}
        >
          企业资料
        </Button>
        <Button onClick={() => uploadInput.current?.click()}>
          现有上传入口合同替身
        </Button>
        <input
          ref={uploadInput}
          type="file"
          hidden
          aria-label="上传个人成果"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file)
              void uploadPersonalDeliverable(
                client,
                {
                  workspaceId: panelsWorkspace,
                  requestId: crypto.randomUUID(),
                  file,
                },
                new AbortController().signal,
              ).catch((cause: Error) => setError(cause.message));
            event.target.value = '';
          }}
        />
      </nav>
      {error && <p role="alert">{error}</p>}
      <main
        className={legacyPanel ? legacyWorkbench.panel : undefined}
        aria-label="资料成果真实组件"
        style={{
          width: 'min(100%, 420px)',
          height: 'calc(100vh - 72px)',
          margin: '0 auto',
          background: 'var(--dsw-alias-bg-base)',
        }}
      >
        {hosted ? (
          <EmployeePanelContent
            ctx={unboundOwner}
            binding={{
              signal: unboundOwner.allriceEmployeePanels.signal,
              port: {
                getSnapshot: () => hosted,
                subscribe: () => () => {},
                useReference: () => true,
              },
            }}
            sessionId={unboundSession}
            signal={unboundOwner.allriceEmployeePanels.signal}
            snapshot={hosted}
            kind="materials"
          />
        ) : kind === 'materials' ? (
          <EnterpriseMaterialsPanel
            {...common}
            queryScope={owner?.queryScope}
            key={common.ownerKey + kind}
            readOnly={referenceReadOnly}
            onUse={onUse}
            onUpload={() => setPublication({ kind: 'upload' })}
            onManage={(reference: ReferenceRevision, action) =>
              setPublication({ kind: action, reference })
            }
          />
        ) : opened ? (
          <WorkbenchDeliverablePreview
            {...common}
            key={common.ownerKey + opened}
            scope={common.ownerKey}
            objectId={opened}
            tenantHeaders={headers}
            onBack={() => setOpened(null)}
            onPublish={(file) => setPublication({ kind: 'file', file })}
            fileActions={{ sessionId: uid(7), onUse }}
          />
        ) : (
          <WorkbenchFilesPanel
            {...common}
            key={common.ownerKey + kind}
            refreshKey={String(revision)}
            currentEmployee={{ id: panelsEmployee, name: 'Rice' }}
            onUse={onUse}
            onOpen={(file) => setOpened(file.objectId)}
            onPublish={(file) => setPublication({ kind: 'file', file })}
          />
        )}
      </main>
      {publication && (
        <ReferencePublicationDialog
          queryScope={owner?.queryScope}
          workspaceId={panelsWorkspace}
          viewerId={receiptViewer}
          headers={headers}
          dataClient={client}
          receiptScope={{ organizationId: uid(1), ...scope }}
          options={sample.options}
          target={publication}
          onClose={() => setPublication(null)}
          onSaved={onSaved}
        />
      )}
    </>
  );
}
// Exercise the formal default binder, without a resolver. The existing unbound
// matrix opens both real panels and asserts zero legacy HTTP requests.
const unboundOwner = new Context();
const unboundSession = uid(7) as Parameters<
  EmployeePanelsPort['getSnapshot']
>[0];
unboundOwner.provide('sidebarRight', {
  mounted: { getSnapshot: () => unboundSession },
} as unknown as Context['sidebarRight']);
const unboundSnapshot = syntheticPanelSnapshot(
  'default-unbound',
  'list',
  () => {},
);
await bindEmployeePanels(unboundOwner, {
  getSnapshot: (id) => (id === unboundSession ? unboundSnapshot : null),
  subscribe: () => () => {},
});
const unbound =
  unboundOwner.allriceEmployeePanels.port.getSnapshot(unboundSession)!.files
    .dataClient!;
window.addEventListener(
  'pagehide',
  () => {
    void unboundOwner.fiber.dispose();
  },
  { once: true },
);
applyTheme(
  new URLSearchParams(location.search).get('theme') === 'dark'
    ? 'dark'
    : 'light',
);
const root = createRoot(document.getElementById('root')!);
const delivery = new URLSearchParams(location.search).get('nativeDelivery');
if (delivery) {
  const signal = unboundOwner.allriceEmployeePanels.signal;
  const doc = createWorkbenchQueryDocument(
    {
      organizationId: uid(1),
      personId: panelsViewer,
      documentGeneration: 'delivery',
    },
    signal,
  );
  const queryScope =
    delivery === 'scoped'
      ? doc.openWorkspaceScope(
          { workspaceId: panelsWorkspace, moduleId: 'workbench-files' },
          signal,
        )
      : undefined;
  if (queryScope) {
    const file = files[0]!;
    window.__nativeDeliveryCache = {
      async warm() {
        await queryScope.setData(
          WORKBENCH_FILE_DETAIL_RESOURCE,
          { file, quotable: true },
          file.objectId,
        );
        setPendingDeliverableFavorite(queryScope, file.objectId, {
          favorite: true,
          file,
        });
      },
      snapshot: () => ({
        revision: queryScope.denialRevision,
        pending: getPendingDeliverableFavorites(queryScope).has(file.objectId),
        cached: !!queryScope.getData(
          WORKBENCH_FILE_DETAIL_RESOURCE,
          file.objectId,
        ),
        aborted: queryScope.signal.aborted,
      }),
    };
  }
  const dataClient = createEmployeePanelDataClient(
    createEmployeePanelsHttpClient({
      workspaceId: panelsWorkspace,
      employeeInstanceId: panelsEmployee,
      threadId: uid(7),
    }),
  );
  const snapshot = {
    ...unboundSnapshot,
    files: { ...unboundSnapshot.files, dataClient, queryScope },
  };
  const binding: typeof unboundOwner.allriceEmployeePanels = {
    signal,
    port: { getSnapshot: () => snapshot, subscribe: () => () => {} },
  };
  // Keep the same mounted pane and owner as the native tab changes address.
  function renderDelivery() {
    const tab = {
      signal,
      visible: true,
      navigation: { revision: 1 },
      contentId: sessionFileAddress(
        unboundSession,
        '/work/' + location.hash.slice(1),
      ),
    };
    const props = {
      ctx: unboundOwner,
      binding,
      sessionId: unboundSession,
      useTabInfo: () => ({ tab }),
    } as Parameters<typeof EmployeeNativeDelivery>[0];
    root.render(<EmployeeNativeDelivery {...props} />);
  }
  window.addEventListener('hashchange', renderDelivery);
  renderDelivery();
} else root.render(<Fixture />);
