import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  onTestFailed,
} from 'vitest';
import {
  createFailureCleanup,
  createFailureEvidence,
} from '../../../../scripts/test-failure-evidence.mjs';
import { officePreview } from '@allrice/office-runtime';
import type { CloudOperationView } from '@allrice/database';
import type {
  Browser,
  Page,
  Locator,
  Request,
} from '../../../worker/node_modules/playwright-core/index.js';
import {
  CompanyAssetSchema,
  defaultUserPreferences,
  defaultWorkAutomation,
  UserPreferencesInputSchema,
  type UserPreferences,
  WorkbenchArtifactSchema,
  type WorkbenchFile,
  type WorkbenchDeliverable,
  ReferenceRevisionSchema,
  type ReferenceRevision,
  CreateEmployeeInstanceInputSchema,
  EmployeeInstanceSchema,
  employeeColorPalette,
  encodeReferenceShortId,
  EmployeeInstanceProfileSchema,
  EmployeeSkillCatalogSchema,
  EmployeeMemoryListSchema,
  PersonalSceneSkillCatalogSchema,
  EmployeeSceneSkillCatalogSchema,
  type PersonalSkillItem,
  type EmployeeInstance,
  TaskNextStepsSchema,
  RuntimeTaskRefSchema,
  type MessageFeedbackItem,
  McpConnectionSchema,
  type McpConnection,
  OfficeRenderResponseSchema,
  WorkflowPackageSchema,
  BrandContentBoardSchema,
  brandContentTemplateKeys,
  brandMediaModule,
  brandMediaRelease,
  type EmployeeModuleBinding,
  RunSnapshotSchema,
  workspaceCapabilityIds,
  type WorkspaceCapability,
  type InteractionStatus,
  type ChatFlowEventEnvelope,
  type EmployeeAccentColor,
  AutomationCatalogQuerySchema,
  type AutomationCatalogTask,
  type Appearance,
  type NativeSubagentSummary,
} from '@allrice/contracts';
import { NativeSubagentFixtureFeed } from '../../test/native-subagent-fixture-feed';
import { observeCdpExceptions } from '../../test/cdp-exception-probe';
import { appearanceScript, themeScript } from '../../lib/theme/theme-script';
import type { ArtifactPreview } from '../../lib/chatflow/workbench-model';
import type {
  BridgeDevice,
  QueuedMessage,
  Message,
  WorkspaceFile,
  Session,
} from './chatflow-types';
import { employeeDetailsFixture } from '../../test/employee-details-fixture';
import { measureFixedDialog } from '../../test/fixed-dialog-geometry';
import { employeeHubErrorResponse } from '../../lib/employeehub/responses';
import { EmployeeInstanceError } from '../../../../packages/database/src/employees/employee-instances.ts';
import { layoutPreferenceKey } from './use-workbench-layout';
import {
  referenceReadFailureFixtures,
  referenceReadErrorFixture,
} from '../../test/reference-read-failure-fixtures';

const settingsReviewDir = process.env.ALLRICE_SETTINGS_REVIEW_DIR;
const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;
// Wrap only measured pixel geometry; retain array/object shape and exact nonnumeric values.
function pixelGeometry(expected: object): object;
function pixelGeometry(expected: unknown): unknown;
function pixelGeometry(expected: unknown): unknown {
  if (typeof expected === 'number') {
    return {
      expectedPx: expected,
      asymmetricMatch: (actual: unknown) =>
        typeof actual === 'number' && Math.abs(actual - expected) <= 0.5,
    };
  }
  if (Array.isArray(expected)) return expected.map(pixelGeometry);
  if (expected !== null && typeof expected === 'object') {
    return Object.fromEntries(
      Object.entries(expected).map(([key, value]) => [
        key,
        pixelGeometry(value),
      ]),
    );
  }
  return expected;
}

async function selectSettings(dialog: Locator, label: string) {
  const mobile = dialog.getByRole('combobox', { name: '设置页面' });
  if (await mobile.isVisible()) await mobile.selectOption({ label });
  else
    await dialog
      .locator('nav')
      .getByRole('button', { name: label, exact: true })
      .click();
}

async function selectSessionAction(page: Page, row: Locator, name: string) {
  await row.hover();
  await row.getByRole('button', { name: /^会话.*的操作$/ }).click();
  await page.getByRole('menuitem', { name, exact: true }).click();
}

async function startEmployeeWork(page: Page, name = 'Rice') {
  const expand = page.getByRole('button', { name: '展开侧边栏', exact: true });
  if (await expand.isVisible()) await expand.click();
  await page
    .getByRole('button', { name: `和 ${name} 开新会话`, exact: true })
    .click();
}

async function archiveConversations(page: Page) {
  const dialog = page.getByRole('dialog', { name: '已归档', exact: true });
  await dialog.getByRole('tab', { name: '对话', exact: true }).click();
  return dialog;
}

/** Read-only browser observations; retain the original input sequence and assertions. */
async function observeScrollDiagnostics(target: Locator) {
  const handle = await target.evaluateHandle((node) => {
    const identify = (element: Element | null) =>
      element && {
        tag: element.tagName,
        id: element.id,
        className: element.getAttribute('class'),
        role: element.getAttribute('role'),
        attributes: Object.fromEntries(
          element
            .getAttributeNames()
            .filter(
              (name) => name.startsWith('data-') || name.startsWith('aria-'),
            )
            .map((name) => [name, element.getAttribute(name)]),
        ),
        text: element.textContent?.slice(0, 100),
      };
    const geometry = (element: Element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        ...identify(element),
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        scrollTop: element.scrollTop,
        scrollLeft: element.scrollLeft,
        scrollHeight: element.scrollHeight,
        scrollWidth: element.scrollWidth,
        clientHeight: element.clientHeight,
        clientWidth: element.clientWidth,
        overflowX: style.overflowX,
        overflowY: style.overflowY,
        overscrollBehaviorX: style.overscrollBehaviorX,
        overscrollBehaviorY: style.overscrollBehaviorY,
        scrollBehavior: style.scrollBehavior,
        overflowAnchor: style.overflowAnchor,
        contain: style.contain,
      };
    };
    const ancestors = (element: Element | null) => {
      const result = [];
      for (let current = element; current; current = current.parentElement)
        result.push(current);
      return result;
    };
    const records: {
      phase: string;
      at: number;
      details?: unknown;
      point: { x: number; y: number };
      activeElement: ReturnType<typeof identify>;
      targetChain: ReturnType<typeof geometry>[];
      hitChain: ReturnType<typeof geometry>[];
      deliveryFooters: ReturnType<typeof geometry>[];
    }[] = [];
    let lastPoint: { x: number; y: number } | undefined;
    const mark = (phase: string, details?: unknown) => {
      const rect = node.getBoundingClientRect();
      const point = lastPoint ?? {
        x: rect.x + rect.width / 2,
        y: rect.y + rect.height / 2,
      };
      const hit = document.elementFromPoint(point.x, point.y);
      records.push({
        phase,
        at: performance.now(),
        details,
        point,
        activeElement: identify(document.activeElement),
        targetChain: ancestors(node).map(geometry),
        hitChain: ancestors(hit).map(geometry),
        deliveryFooters: [
          ...(node.closest('[data-document-id]')?.querySelectorAll('footer') ??
            []),
        ].map(geometry),
      });
      if (records.length > 160) records.shift();
    };
    const observe = (stage: string) => (event: Event) => {
      const source = event.target;
      if (
        !(source instanceof Element) ||
        (!node.contains(source) &&
          !(event.type === 'scroll' && ancestors(node).includes(source)))
      )
        return;
      if (event instanceof MouseEvent)
        lastPoint = { x: event.clientX, y: event.clientY };
      mark(`${event.type}-${stage}`, {
        source: identify(source),
        defaultPrevented: event.defaultPrevented,
        ...(event instanceof KeyboardEvent ? { key: event.key } : {}),
        ...(event instanceof WheelEvent
          ? {
              deltaX: event.deltaX,
              deltaY: event.deltaY,
              deltaMode: event.deltaMode,
              ctrlKey: event.ctrlKey,
              metaKey: event.metaKey,
            }
          : {}),
      });
    };
    for (const name of [
      'pointerdown',
      'mousedown',
      'click',
      'keydown',
      'wheel',
      'scroll',
    ]) {
      // Observation only: no preventDefault, propagation changes, or scroll writes.
      document.addEventListener(name, observe('capture'), {
        capture: true,
        passive: true,
      });
      document.addEventListener(name, observe('bubble'), { passive: true });
    }
    document.addEventListener(
      'pointermove',
      (event) => {
        lastPoint = { x: event.clientX, y: event.clientY };
      },
      { capture: true, passive: true },
    );
    mark('installed');
    return { records, mark };
  });
  return {
    mark: (phase: string, details?: unknown) =>
      handle.evaluate(
        (state, input) => state.mark(input.phase, input.details),
        {
          phase,
          details,
        },
      ),
    read: () =>
      handle.evaluate((state) => {
        state.mark('failure-capture');
        return state.records;
      }),
    summary: () =>
      handle.evaluate((state) =>
        state.records
          .filter(
            (record) =>
              record.phase.includes('expand') ||
              [
                'pointerdown-capture',
                'mousedown-capture',
                'click-capture',
                'click-bubble',
                'keydown-capture',
                'keydown-bubble',
              ].includes(record.phase),
          )
          .map((record) => ({
            phase: record.phase,
            at: record.at,
            details: record.details,
            point: record.point,
            activeElement: record.activeElement,
            target: record.targetChain[0],
            hit: record.hitChain[0],
            scrollports: record.targetChain
              .filter((node) => ['auto', 'scroll'].includes(node.overflowY))
              .map((node) => ({
                className: node.className,
                rect: node.rect,
                scrollTop: node.scrollTop,
                scrollHeight: node.scrollHeight,
                clientHeight: node.clientHeight,
              })),
          })),
      ),
  };
}

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const A = id(1),
  B = id(2),
  org = id(3),
  workspace = id(4),
  user = id(5),
  run = id(6);
const now = '2026-09-20T00:00:00.000Z';
const sidebarStreams = (page: Page) =>
  page.evaluate(() =>
    (
      JSON.parse(
        document.documentElement.dataset.runStreams ?? '[]',
      ) as string[]
    )
      .filter((url) => url.startsWith('/api/v1/runs/'))
      .map((url) => new URL(url, location.href).pathname.split('/')[4]!),
  );
const finishSidebarRun = (page: Page, runId: string) =>
  page.evaluate(
    (detail) =>
      window.dispatchEvent(new CustomEvent('allrice-test-stream', { detail })),
    {
      runId,
      body: `data: ${JSON.stringify({ schemaVersion: 3, eventId: id(9901), organizationId: org, workspaceId: workspace, conversationId: A, runId, generation: 1, cursor: `${runId}:1`, sequence: 1, harness: 'dsh', occurredAt: now, sourceEvent: null, type: 'run.succeeded', payload: {} })}\n\n`,
    },
  );
const operationTask = () =>
  RuntimeTaskRefSchema.parse({
    scope: { organizationId: org, workspaceId: workspace, projectId: null },
    chatSessionId: A,
    runId: run,
    rootRunId: run,
    parentRunId: null,
    frozenConfiguration: {
      employeeVersionId: id(8),
      digest: `sha256:${'a'.repeat(64)}`,
    },
  });
const report =
  '# COIN / MSTR / CRCL · 合成研究报告\n\n| 标的 | 说明 |\n| --- | --- |\n| COIN | 测试数据，非投资建议 |\n\n' +
  '多步研究结果与引用说明。'.repeat(100);

function nativeChildSummary(): NativeSubagentSummary {
  return {
    rootId: 'native-root',
    root: { source: 'live', cursor: 8 },
    descendants: ['child-a', 'child-b'].map((childId, index) => ({
      kind: 'child',
      id: childId,
      parentId: 'native-root',
      depth: 1,
      mode: 'continuable',
      label: '同名复核',
      task: `${childId} 自己的任务`,
      lastReply: `${childId} 获授权的回复`,
      running: index === 0,
      activity: index === 0 ? 'running' : 'inactive',
      observation: { source: 'live', cursor: 8 },
      timing: { settledMs: 1000, lastTurnCompleted: true },
      usage: {
        uncachedInputTokens: 1,
        cacheReadTokens: 2,
        cacheWriteTokens: 3,
        outputTokens: 4,
      },
    })),
  };
}
function nativeChildCalls(): ChatFlowEventEnvelope[] {
  return ['subagent', 'list_agents'].flatMap((name, index) =>
    ['started', 'completed'].map((status, offset): ChatFlowEventEnvelope => {
      const sequence = index * 2 + offset + 1;
      return {
        schemaVersion: 3,
        eventId: id(7100 + sequence),
        organizationId: org,
        workspaceId: workspace,
        conversationId: A,
        runId: run,
        generation: 0,
        cursor: `${run}:${sequence}`,
        sequence,
        harness: 'dsh',
        type: status === 'started' ? 'tool.started' : 'tool.completed',
        occurredAt: now,
        sourceEvent: null,
        payload: { name, toolCallId: `native-${index}` },
      };
    }),
  );
}

function brandContentPackage() {
  return WorkflowPackageSchema.parse({
    organizationId: org,
    workspaceId: workspace,
    ownerId: user,
    assignmentId: id(7),
    employeeId: id(9),
    instanceId: id(8100),
    sceneId: null,
    workflow: {
      kind: 'workflow',
      id: id(8200),
      workflowId: id(8201),
      slug: 'brand-topics',
      name: '生成内容选题',
      description: '仅用于组件fixture',
      revision: 1,
      status: 'published',
      checksum: `sha256:${'a'.repeat(64)}`,
      definition: {
        schemaVersion: 1,
        steps: [{ key: 'topics', name: '选题', kind: 'model' }],
      },
      publishedAt: now,
    },
    manifest: {
      schemaVersion: 1,
      templateKey: brandContentTemplateKeys.topics,
      method: {
        sourceKind: 'procedure',
        contentId: id(8202),
        revisionId: id(8203),
        digest: `sha256:${'b'.repeat(64)}`,
      },
      definitionChecksum: `sha256:${'a'.repeat(64)}`,
    },
    checksum: `sha256:${'c'.repeat(64)}`,
    createdAt: now,
  });
}

function brandContentBoard() {
  return BrandContentBoardSchema.parse({
    brand: {
      id: id(8210),
      name: '合成测试品牌',
      revision: 1,
      contextRevisionId: id(8211),
      createdAt: now,
      updatedAt: now,
    },
    contexts: [
      {
        id: id(8211),
        brandName: '合成测试品牌',
        number: 1,
        digest: `sha256:${'d'.repeat(64)}`,
        content: {
          audience: '单测受众',
          tone: '准确',
          requirements: '真实事实',
          visualBrief: '',
          facts: [{ id: 'one', text: '仅用于UI单测的事实' }],
          sourceFiles: [],
          strategies: [],
        },
        createdAt: now,
      },
    ],
    batches: [],
    topics: [],
    articles: [],
    bundles: [],
    reviews: [],
    plans: [],
    receipts: [],
    truncated: false,
  });
}
function session(sessionId: string): Session {
  return {
    id: sessionId,
    title: sessionId === A ? '研究任务 A' : '研究任务 B',
    employeeAssignmentId: id(7),
    employeeVersionId: id(8),
    visibility: 'private',
    updatedAt: now,
    archivedAt: null,
  };
}
function artifact(n: number, sessionId = A) {
  const artifactId = id(n),
    objectId = id(n + 100);
  return WorkbenchArtifactSchema.parse({
    contractVersion: 1,
    id: artifactId,
    kind: 'document',
    version: {
      id: artifactId,
      organizationId: org,
      workspaceId: workspace,
      ownerId: user,
      objectId,
      seriesId: artifactId,
      version: 1,
      parentVersionId: null,
      parentObjectId: null,
      sessionId,
      platformTestRunId: null,
      fileName: `report-${n}.md`,
      format: 'markdown',
      changeSummary: null,
      createdAt: `2026-09-20T00:${String(n).padStart(2, '0')}:00.000Z`,
    },
    object: {
      id: objectId,
      organizationId: org,
      workspaceId: workspace,
      ownerId: user,
      key: `organizations/${org}/workspaces/${workspace}/owners/${user}/exports/${objectId}`,
      mediaType: 'text/markdown',
      checksum: `sha256:${'a'.repeat(64)}`,
      sizeBytes: report.length,
      retentionUntil: null,
      deletedAt: null,
      immutable: true,
    },
    provenance: {
      kind: 'model_proposal',
      runId: run,
      operationId: null,
      stepId: null,
    },
    execution: null,
    latestVersionId: artifactId,
    stale: false,
  });
}

function catalogFile(
  n: number,
  overrides: Partial<WorkbenchFile> = {},
): WorkbenchFile {
  return {
    objectId: id(n),
    workspaceId: workspace,
    fileName: `资料-${n}.txt`,
    mediaType: 'text/plain',
    checksum: `sha256:${'a'.repeat(64)}`,
    sizeBytes: 64,
    createdAt: now,
    ownedByMe: true,
    canMaintain: true,
    revision: 1,
    sharing: { scope: 'personal', departmentIds: [], departmentNames: [] },
    category: 'upload',
    sessionIds: [A],
    artifact: null,
    isReference: false,
    reference: null,
    ...overrides,
  };
}

function fileReference(n: number, file: WorkbenchFile): ReferenceRevision {
  return ReferenceRevisionSchema.parse({
    sourceId: id(n),
    revisionId: id(n + 1),
    revision: 1,
    ownership: { scope: 'personal', organizationId: org, ownerId: user },
    fileName: file.fileName,
    purpose: '',
    checksum: file.checksum,
    sizeBytes: file.sizeBytes,
    mediaType: file.mediaType,
    status: 'active',
    processing: 'ready',
    failure: null,
    canMaintain: true,
    createdAt: now,
  });
}

function recurringTask(
  n: number,
  sessionId = A,
  status: 'enabled' | 'paused' = 'enabled',
): AutomationCatalogTask {
  return {
    id: id(n),
    name: `定时工作 ${n}`,
    prompt: `检查合成工作 ${n} 的进度`,
    employeeId: id(7),
    employeeName: 'Rice',
    sessionId,
    sessionTitle: session(sessionId).title,
    sourceArchived: false,
    createdAt: now,
    nextRunAt: status === 'enabled' ? '2099-01-01T01:00:00.000Z' : null,
    canStop: true,
    definition: {
      kind: 'recurring',
      task: {
        id: id(n),
        name: `定时工作 ${n}`,
        prompt: `检查合成工作 ${n} 的进度`,
        sessionId,
        clientRequestId: id(n + 100),
        rule: { kind: 'every', seconds: 120 },
        revision: 1,
        status,
        nextRunAt: status === 'enabled' ? '2099-01-01T01:00:00.000Z' : null,
        errorMessage: null,
        createdAt: now,
        updatedAt: now,
        canManage: true,
        latestOccurrence: null,
      },
    },
  };
}

function navigationHistory(count: number, paragraphs = 90): Message[] {
  return Array.from({ length: count }, (_, i) => [
    {
      id: id(2000 + i * 2),
      role: 'user' as const,
      runId: id(3000 + i),
      status: 'completed' as const,
      content: { text: `第 ${i + 1} 项工作：分析文档` },
      createdAt: now,
    },
    {
      id: id(2001 + i * 2),
      role: 'assistant' as const,
      runId: id(3000 + i),
      status: 'completed' as const,
      content: {
        text: `第 ${i + 1} 项答复\n\n${'已有资料的分析结论。'.repeat(paragraphs)}`,
      },
      createdAt: now,
    },
  ]).flat();
}

function deliverablePdf(
  missingFonts?: string[],
  pageCount = 1,
): ArtifactPreview {
  const text = 'BT /F1 16 Tf 30 350 Td (Delivery original preview) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${Array.from({ length: pageCount }, (_, page) => `${page ? 4 + page * 2 : 3} 0 R`).join(' ')}] /Count ${pageCount} >>`,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
  ];
  for (let page = 1; page < pageCount; page++) {
    const pageText = `BT /F1 16 Tf 30 350 Td (Delivery original preview page ${page + 1}) Tj ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 4 0 R >> >> /Contents ${5 + page * 2} 0 R >>`,
      `<< /Length ${pageText.length} >>\nstream\n${pageText}\nendstream`,
    );
  }
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
    .slice(1)
    .map((offset) => String(offset).padStart(10, '0') + ' 00000 n ')
    .join(
      '\n',
    )}\ntrailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return {
    kind: 'pdf',
    base64: Buffer.from(pdf).toString('base64'),
    converted: true,
    ...(missingFonts ? { missingFonts } : {}),
  };
}

suite('MET-147 UX01-A full tenant workbench (synthetic HTTP, no model)', () => {
  let browser: Browser, server: Server, origin: string;
  const unreadCleanups = new WeakMap<
    object,
    ReturnType<typeof createFailureCleanup>
  >();
  afterEach(async ({ task }) => {
    const cleanup = unreadCleanups.get(task);
    unreadCleanups.delete(task);
    if (cleanup) await cleanup.finish(task.result);
  });
  const subagentFeed = new NativeSubagentFixtureFeed();
  const nativeDocuments = new Map<string, () => string>();
  const downloadFixtures = new Map<
    string,
    { fileName: string; body: string }
  >();
  beforeAll(async () => {
    const root = process.cwd(),
      require = createRequire(import.meta.url);
    const { build } = createRequire(require.resolve('tsx'))('esbuild');
    const built = await build({
      absWorkingDir: root,
      entryPoints: ['apps/web/test/met147-workbench-page.tsx'],
      bundle: true,
      format: 'iife',
      platform: 'browser',
      write: false,
      outdir: '/unused-met147',
      jsx: 'automatic',
      loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
      define: {
        'process.env.NODE_ENV': JSON.stringify(
          process.env.ALLRICE_BROWSER_PRODUCTION === '1'
            ? 'production'
            : 'development',
        ),
        'process.env': '{}',
      },
    });
    const js = built.outputFiles.find((f: { path: string }) =>
      f.path.endsWith('.js'),
    ).contents;
    const css = built.outputFiles.find((f: { path: string }) =>
      f.path.endsWith('.css'),
    ).contents;
    server = createServer((request, response) => {
      if (subagentFeed.handle(request, response)) return;
      const download = downloadFixtures.get(request.url!);
      if (download) {
        response.writeHead(200, {
          'content-type': 'text/plain; charset=utf-8',
          'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(download.fileName)}`,
        });
        response.end(download.body);
        return;
      }
      const path = new URL(request.url!, 'http://localhost').pathname;
      const nativeDocument =
        path === '/'
          ? nativeDocuments.get(
              request.headers.cookie?.match(
                /(?:^|; )native-subagent-fixture=([^;]+)/,
              )?.[1] ?? '',
            )
          : undefined;
      response.writeHead(200, {
        'content-type':
          path === '/app.js'
            ? 'application/javascript'
            : path === '/app.css'
              ? 'text/css'
              : 'text/html',
      });
      response.end(
        path === '/app.js'
          ? js
          : path === '/app.css'
            ? css
            : (nativeDocument?.() ??
              '<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body style="margin:0"><div id="root"></div><script src="/app.js"></script></body></html>'),
      );
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string')
      throw Error('No loopback address');
    origin = `http://127.0.0.1:${address.port}`;
    subagentFeed.attach(server);
    const { chromium } = createRequire(
      resolve(root, 'apps/worker/package.json'),
    )('playwright-core');
    browser = await chromium.launch({
      headless: true,
      executablePath:
        process.env.ALLRICE_TEST_CHROME_EXECUTABLE ??
        (process.platform === 'darwin'
          ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
          : chromium.executablePath()),
    });
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    await subagentFeed.close();
    server?.closeAllConnections();
    if (server) await new Promise<void>((done) => server.close(() => done()));
  }, 30_000);

  async function fixture(
    options: {
      settingsEntry?:
        | 'preferences'
        | 'computer'
        | 'work'
        | 'apps'
        | 'account'
        | 'capabilities'
        | 'skills';
      personalSkills?: boolean;
      archiveCount?: number;
      archiveActive?: boolean;
      tenantAdmin?: boolean;
      employeeCount?: number;
      employeeHistory?: boolean;
      employeeDetails?: boolean;
      brandMediaBinding?: EmployeeModuleBinding;
      employeeHistoryCount?: number;
      officeHistoryCount?: number;
      touch?: boolean;
      employeeColor?: EmployeeAccentColor;
      width?: number;
      artifacts?: boolean;
      technicalArtifacts?: boolean;
      initialArtifacts?: ReturnType<typeof artifact>[];
      initialFiles?: WorkspaceFile[];
      initialMessages?: Message[];
      nativeSubagents?: NativeSubagentSummary;
      nativeEvents?: ChatFlowEventEnvelope[];
      eventsDelay?: Promise<void>;
      disabled?: boolean;
      taskSuggestions?: boolean;
      localMcp?: boolean;
      noSession?: boolean;
      noStorage?: boolean;
      startup?: 'failed' | 'slow';
      running?: boolean;
      streamingOutput?: boolean;
      controlledStream?: boolean;
      sidebarActivity?: boolean;
      queue?: boolean;
      brandContent?: { kind: 'general' | 'custom'; registered: boolean };
      scheduledTasks?: AutomationCatalogTask[];
      // Serve the page as the server does for a signed-in employee: the
      // theme scripts with the saved appearance, read when the page loads.
      appearance?: Appearance;
      // Another browser of the same account shares these saved preferences.
      preferences?: Record<string, UserPreferences>;
      failureEvidence?: ReturnType<typeof createFailureEvidence>;
      failureCleanup?: ReturnType<typeof createFailureCleanup>;
    } = {},
  ) {
    const serverTheme =
      options.appearance !== undefined || options.preferences !== undefined;
    const context = await browser.newContext({
      viewport: { width: options.width ?? 1440, height: 950 },
      colorScheme: settingsReviewDir ? 'light' : undefined,
      hasTouch: options.touch,
      isMobile: options.touch,
    });
    const contextOwner = options.failureCleanup?.own(() => context.close());
    if (contextOwner?.late) await contextOwner.late;
    const page = await context.newPage();
    options.failureCleanup?.check();
    options.failureEvidence?.observePage(page);
    page.setDefaultTimeout(5000);
    // Loading the development bundle can outlast interaction waits under CI load.
    page.setDefaultNavigationTimeout(15_000);
    const employeeHistorySessions = [
      ...Array.from({ length: options.employeeHistoryCount ?? 7 }, (_, n) => ({
        ...session(id(600 + n)),
        title: `历史工作 ${n + 1}`,
      })),
      ...Array.from({ length: options.officeHistoryCount ?? 1 }, (_, n) => ({
        ...session(n === 0 ? B : id(7000 + n)),
        employeeAssignmentId: id(17),
        ...(n ? { title: `Office 工作 ${n + 1}` } : {}),
      })),
      {
        ...session(id(6750)),
        employeeAssignmentId: id(99),
        employeeName: '旧员工',
        title: '已撤回员工的工作',
      },
    ];
    const errors: string[] = [],
      writes: string[] = [],
      unexpected: string[] = [];
    const state = {
      personalSkillWrites: [] as string[],
      personalSkills: options.personalSkills
        ? ([
            {
              id: id(8500),
              name: 'private-checklist',
              description: '交付前核对三项',
              revision: 1,
              state: 'installed',
              versionId: id(8501),
              version: 1,
              source: {
                kind: 'attachment',
                objectId: id(8502),
                fileName: 'SKILL.md',
                originalChecksum: `sha256:${'a'.repeat(64)}`,
                byteLength: 100,
              },
              definitionChecksum: `sha256:${'b'.repeat(64)}`,
              compatibility: 'instruction_format_checked',
              businessVerification: 'not_verified',
              bindings: [
                {
                  id: id(8503),
                  instanceId: id(7),
                  workspaceId: workspace,
                  enabled: true,
                  epoch: 1,
                  label: 'Rice',
                },
              ],
              createdAt: now,
              updatedAt: now,
            },
          ] as PersonalSkillItem[])
        : [],
      createdEmployeeInstances: [] as EmployeeInstance[],
      brandContentKind: options.brandContent?.kind,
      brandContentRegistered: options.brandContent?.registered ?? false,
      brandContentCatalogReads: [] as Array<{
        instanceId: string;
        viewerId: string;
      }>,
      brandContentCatalogDelay: null as Promise<void> | null,
      sceneCatalogReads: [] as Array<{ instanceId: string; viewerId: string }>,
      sceneCatalogDelay: null as Promise<void> | null,
      brandContentBoardReads: 0,
      brandContentLaunches: [] as Array<Record<string, unknown>>,
      historyRunning: options.running ?? false,
      sidebarRunIds: (options.running ? { [A]: [run] } : {}) as Record<
        string,
        string[]
      >,
      bridgeDevices: [] as BridgeDevice[],
      bridgeError: false,
      bridgeSelections: [] as string[],
      archivedIds: new Set<string>(),
      sessionEdits: new Map<string, Partial<Session>>(),
      archiveActive: options.archiveActive ?? false,
      archiveError: false,
      sessionListError: false,
      sessionListDelay: null as Promise<void> | null,
      historyError: false,
      historyDelay: null as Promise<void> | null,
      sessionListRequests: 0,
      sessionPageError: false,
      sessionPageDelay: null as Promise<void> | null,
      sessionPageRequests: [] as string[],
      archiveRequests: [] as Array<{
        archived: boolean;
        stopActivity?: boolean;
      }>,
      startupFailure: options.startup === 'failed',
      messages: (options.initialMessages ?? null) as Message[] | null,
      workMethods: [] as NonNullable<Message['workMethods']>,
      queue: [] as QueuedMessage[],
      queuedStarted: [] as Message[],
      queueError: false,
      queueDelay: null as Promise<void> | null,
      queueActions: [] as Array<{
        action: string;
        expectedTurnId?: string;
        expectedGeneration?: number;
      }>,
      messageInputs: [] as Array<{
        text: string;
        attachmentIds: string[];
        referenceRevisionIds?: string[];
      }>,
      messageReceiptDelay: null as Promise<void> | null,
      connections: [] as McpConnection[],
      connectionReads: 0,
      connectionError: false,
      connectionActions: [] as string[],
      readinessError: false,
      readinessWrongScope: false,
      readinessDelay: null as Promise<void> | null,
      readinessRequests: 0,
      canAdminister: false,
      capabilities: workspaceCapabilityIds.map((id): WorkspaceCapability => ({
        id,
        state:
          id === 'report'
            ? 'ready'
            : id === 'local_files'
              ? 'needs_configuration'
              : 'not_released',
        reason:
          id === 'report'
            ? 'ready'
            : id === 'local_files'
              ? 'bridge_missing'
              : 'release_disabled',
        action:
          id === 'report'
            ? 'compose'
            : id === 'local_files'
              ? 'bridge'
              : 'guide',
        target: id === 'local_files' ? 'local' : 'cloud',
        responsibleRole: 'user',
        releaseEnabled: ['report', 'local_files'].includes(id),
        authorization: 'normal_policy',
      })),
      viewer: user,
      preferences:
        options.preferences ??
        ({
          [user]: {
            ...defaultUserPreferences,
            streamingOutput:
              options.streamingOutput ?? defaultUserPreferences.streamingOutput,
            appearance: options.appearance ?? defaultUserPreferences.appearance,
          },
        } as Record<string, UserPreferences>),
      preferenceError: false,
      preferenceDelay: null as Promise<void> | null,
      workspace,
      employeeDetails: employeeDetailsFixture(),
      employeeDetailStatus: 200,
      employeeDetailDelay: null as Promise<void> | null,
      employeeDetailReads: 0,
      employeeInstanceDelay: null as Promise<void> | null,
      employeeInstanceStatus: 200,
      employeeInstanceArchived: false,
      employeeHistoryDelay: null as Promise<void> | null,
      employeeHistoryStatus: 200,
      experienceReads: 0,
      employeeModel: 'configured-model',
      employeeReasoningEffort: 'medium',
      omitSessionA: false,
      deepLinkDenied: false,
      items:
        options.initialArtifacts ?? (options.artifacts ? [artifact(10)] : []),
      listError: false,
      artifactReads: 0,
      detailReads: {} as Record<string, number>,
      detailStatus: 200,
      messageFeedback: [] as MessageFeedbackItem[],
      feedbackError: false,
      feedbackWrites: 0,
      feedbackReview: { status: 'new', note: '' },
      contentError: false,
      officePreview: null as ArtifactPreview | null,
      files: options.initialFiles ?? ([] as WorkspaceFile[]),
      fileReads: 0,
      workspaceReads: 0,
      workbenchReads: 0,
      deliverablesStatus: 200,
      filePreviewStatus: 200,
      deliverableRequests: [] as Record<string, string>[],
      deliverableSettled: new Set<Record<string, string>>(),
      favoriteIds: new Set<string>(),
      favoriteDelay: null as Promise<void> | null,
      favoriteStatus: 200,
      favoriteWrites: [] as Array<{
        viewerId: string;
        workspaceId: string;
        objectId: string;
        favorite: boolean;
        expected: string | null;
      }>,
      favoriteSettled: new Set<number>(),
      deliverableRequestObjects: new Map<Request, Record<string, string>>(),
      updateReads: 0,
      workbenchFiles: [] as WorkbenchFile[],
      workbenchReferenceUses: [] as string[],
      workbenchPreviewReads: 0,
      scheduledTasks: options.scheduledTasks ?? [],
      scheduledReads: [] as Array<{
        sessionId: string | null;
        cursor: string | null;
        status?: 'active' | 'inactive';
      }>,
      workbenchMutations: [] as Array<{
        method: string;
        objectId?: string;
        body: Record<string, unknown>;
      }>,
      filePreview: {
        kind: 'text',
        mediaType: 'text/markdown',
        text: '# 上传的文件',
      } as ArtifactPreview,
      fileDelay: null as Promise<void> | null,
      text: report,
      artifactTexts: {} as Record<string, string>,
      textPageLines: null as number | null,
      reply: report,
      messageStatus: options.running ? 'pending' : 'completed',
      streamRequests: 0,
      events: options.nativeEvents ?? ([] as ChatFlowEventEnvelope[]),
      nativeSubagents: options.nativeSubagents ?? null,
      eventsDelay: options.eventsDelay ?? (null as Promise<void> | null),
      streamEvents: null as ChatFlowEventEnvelope[] | null,
      employeeName: 'Rice',
      runTimings: [] as NonNullable<InteractionStatus['runTimings']>,
      timingError: false,
      inputs: [] as InteractionStatus['inputs'],
      delay: null as null | Promise<void>,
    };
    if (options.technicalArtifacts)
      for (const item of state.items) item.provenance.kind = 'project_snapshot';
    const nativeFixture = options.nativeSubagents
      ? subagentFeed.register({
          summary: (sessionId) =>
            sessionId === A
              ? state.nativeSubagents
              : {
                  rootId: sessionId,
                  root: { source: 'live', cursor: -1 },
                  descendants: [],
                },
        })
      : undefined;
    if (nativeFixture) await subagentFeed.bindPage(page, origin, nativeFixture);
    const archivedHistory = Array.from(
      { length: options.archiveCount ?? 0 },
      (_, n) => ({
        ...session(id(1600 + n)),
        title: `归档工作 ${n + 1}`,
        archivedAt: now,
      }),
    );
    const withArchive = (item: Session): Session => ({
      ...item,
      ...(options.sidebarActivity
        ? {
            ownerId: user,
            activeRunIds: state.sidebarRunIds[item.id] ?? [],
            running: !!state.sidebarRunIds[item.id]?.length,
          }
        : {}),
      ...(options.brandContent
        ? {
            employeeInstanceId:
              (item.id === A && state.brandContentKind === 'custom') ||
              item.id === id(8300)
                ? id(8100)
                : id(7),
          }
        : {}),
      ...(options.employeeHistory && item.id === id(600)
        ? { running: state.historyRunning }
        : {}),
      archivedAt: state.archivedIds.has(item.id) ? now : item.archivedAt,
      ...state.sessionEdits.get(item.id),
    });
    const sessionList = () =>
      (options.employeeHistory
        ? employeeHistorySessions
        : options.noSession
          ? []
          : state.omitSessionA
            ? [session(B)]
            : [
                ...(state.brandContentLaunches.length
                  ? [{ ...session(id(8300)), title: '内容选题工作' }]
                  : []),
                session(A),
                session(B),
              ]
      ).map(withArchive);
    let releaseStartup!: () => void;
    const startupGate = new Promise<void>((resolve) => {
      releaseStartup = resolve;
    });
    if (options.startup === 'slow') await page.clock.install();
    let finishStream!: () => void;
    const streamGate = new Promise<void>((done) => {
      finishStream = done;
    });
    contextOwner?.replace(async () => {
      releaseStartup();
      finishStream();
      await context.close();
    });
    page.on('pageerror', (e) => errors.push(e.stack ?? e.message));
    if (options.controlledStream)
      await page.addInitScript(() => {
        const originalFetch = window.fetch.bind(window);
        const streams = new Map<number, string>();
        let streamId = 0;
        const record = () => {
          document.documentElement.dataset.runStreams = JSON.stringify([
            ...streams.values(),
          ]);
        };
        window.fetch = async (input, init) => {
          const url = new URL(String(input), location.origin);
          if (
            !url.pathname.endsWith('/events') ||
            url.searchParams.has('format')
          )
            return originalFetch(input, init);
          let closed = false;
          let cleanup = () => {};
          const key = ++streamId;
          document.documentElement.dataset.streamStarted = String(streamId);
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              streams.set(key, url.pathname + url.search);
              record();
              const push = (event: Event) => {
                const detail = (
                  event as CustomEvent<
                    | string
                    | { runId: string; body: string }
                    | { runId: string; close: true }
                  >
                ).detail;
                if (
                  typeof detail !== 'string' &&
                  url.pathname !== `/api/v1/runs/${detail.runId}/events`
                )
                  return;
                if (typeof detail !== 'string' && 'close' in detail) {
                  cleanup();
                  controller.close();
                  return;
                }
                controller.enqueue(
                  new TextEncoder().encode(
                    typeof detail === 'string' ? detail : detail.body,
                  ),
                );
              };
              cleanup = () => {
                if (closed) return;
                closed = true;
                streams.delete(key);
                record();
                window.removeEventListener('allrice-test-stream', push);
              };
              window.addEventListener('allrice-test-stream', push);
              document.documentElement.dataset.streamReady = 'true';
              init?.signal?.addEventListener(
                'abort',
                () => {
                  if (closed) return;
                  cleanup();
                  controller.close();
                },
                { once: true },
              );
            },
            cancel() {
              cleanup();
            },
          });
          return new Response(stream, {
            headers: { 'Content-Type': 'text/event-stream' },
          });
        };
      });
    if (options.noStorage)
      await page.addInitScript(() => {
        Object.defineProperty(window, 'localStorage', {
          get() {
            throw Error('Storage disabled');
          },
        });
      });
    await page.route('**/api/**', async (route) => {
      const url = new URL(route.request().url()),
        path = url.pathname;
      const answer = (data: unknown, status = 200) =>
        route.fulfill({
          status,
          contentType: 'application/json',
          body: JSON.stringify(data),
        });
      const workbenchFiles = (personal = false) => {
        const latestBySeries = new Map<string, ReturnType<typeof artifact>>();
        for (const item of state.items) {
          const previous = latestBySeries.get(item.version.seriesId);
          if (!previous || previous.version.version < item.version.version)
            latestBySeries.set(item.version.seriesId, item);
        }
        const latest = personal ? state.items : [...latestBySeries.values()];
        const superseded = new Set(
          state.items
            .filter(
              (item) =>
                latestBySeries.get(item.version.seriesId)?.id !== item.id,
            )
            .map((item) => item.object.id),
        );
        return Array.from(
          new Map(
            [
              ...state.files
                .filter((file) => personal || !superseded.has(file.id))
                .map((file): WorkbenchFile => ({
                  objectId: file.id,
                  workspaceId: state.workspace,
                  fileName: file.fileName,
                  mediaType: file.mediaType,
                  checksum: `sha256:${'a'.repeat(64)}`,
                  sizeBytes: file.sizeBytes,
                  createdAt: now,
                  ownedByMe: file.ownedByMe ?? true,
                  canMaintain: true,
                  revision: 0,
                  sharing: {
                    scope:
                      file.visibility === 'private'
                        ? 'personal'
                        : file.visibility === 'organization'
                          ? 'company'
                          : 'workspace',
                    departmentIds: [],
                    departmentNames: [],
                  },
                  category: file.fileName.startsWith('tool-result-')
                    ? 'upload'
                    : file.category === 'exports'
                      ? 'artifact'
                      : 'upload',
                  sessionIds: [A],
                  artifact: null,
                  isReference: false,
                  reference: null,
                })),
              ...latest.map((item): WorkbenchFile => ({
                objectId: item.object.id,
                workspaceId: state.workspace,
                fileName: item.version.fileName,
                mediaType: item.object.mediaType,
                checksum: item.object.checksum,
                sizeBytes: item.object.sizeBytes,
                createdAt: item.version.createdAt,
                ownedByMe: true,
                canMaintain: true,
                revision: 0,
                sharing: {
                  scope: 'personal',
                  departmentIds: [],
                  departmentNames: [],
                },
                category: item.version.changeSummary?.startsWith('Tool result ')
                  ? 'upload'
                  : 'artifact',
                sessionIds: item.version.sessionId
                  ? [item.version.sessionId]
                  : [],
                artifact: item.version.sessionId
                  ? {
                      id: item.id,
                      sessionId: item.version.sessionId,
                      version: item.version.version,
                    }
                  : null,
                isReference: false,
                reference: null,
              })),
              ...state.workbenchFiles,
            ].map((file) => [file.objectId, file]),
          ).values(),
        );
      };

      if (
        path === '/api/v1/scheduled-tasks' &&
        route.request().method() === 'GET'
      ) {
        const { sessionId, cursor, status } =
          AutomationCatalogQuerySchema.parse(
            Object.fromEntries(url.searchParams),
          );
        state.scheduledReads.push({
          sessionId: sessionId ?? null,
          cursor: cursor ?? null,
          status,
        });
        return answer({
          tasks: state.scheduledTasks.filter((task) => {
            if (sessionId && task.sessionId !== sessionId) return false;
            if (!status) return true;
            const { definition } = task;
            const active = [
              'preparing',
              'enabled',
              'pending',
              'queued',
              'running',
              'awaiting_input',
            ].includes(
              definition.kind === 'legacy'
                ? definition.status
                : definition.task.status,
            );
            return active === (status === 'active');
          }),
          nextCursor: null,
        });
      }
      const scheduledTaskDetail = path.match(
        /^\/api\/v1\/scheduled-tasks\/([a-f0-9-]{36})$/,
      );
      if (scheduledTaskDetail && route.request().method() === 'GET') {
        const task = state.scheduledTasks.find(
          (item) => item.id === scheduledTaskDetail[1],
        );
        return task
          ? answer({ task, occurrences: [], nextCursor: null })
          : answer({ error: { message: '任务不存在' } }, 404);
      }
      if (
        path === '/api/v1/references/publications' &&
        route.request().method() === 'GET'
      ) {
        expect(url.searchParams.get('workspaceId')).toBe(state.workspace);
        return answer({
          viewerId: state.viewer,
          references: [],
          nextCursor: null,
          matches: [],
          fullTextCoverage: { ready: 0, unavailable: 0 },
          options: {
            workspaceId: state.workspace,
            platformMaintainer: false,
            maintenanceLevel: 'personal',
            writable: true,
            departmentId: null,
            departments: [],
          },
        });
      }
      if (path === '/api/v1/workbench/updates') {
        state.updateReads++;
        const payload = {
          fileIds: workbenchFiles().map((file) => file.objectId),
        };
        options.failureEvidence?.mark('updates-route-received', {
          updateReads: state.updateReads,
          fileIds: payload.fileIds,
        });
        return answer(payload);
      }
      if (
        path === '/api/v1/workbench/files' &&
        url.searchParams.get('view') === 'deliverables'
      ) {
        state.workbenchReads++;
        const request = Object.fromEntries(url.searchParams);
        state.deliverableRequests.push(request);
        state.deliverableRequestObjects.set(route.request(), request);
        const reply = async (data: unknown, status = 200) => {
          try {
            return await answer(data, status);
          } finally {
            state.deliverableSettled.add(request);
          }
        };
        const owner = state.viewer,
          scope = state.workspace,
          delay = state.fileDelay;
        if (state.deliverablesStatus !== 200)
          return reply({}, state.deliverablesStatus);
        const files = workbenchFiles(true)
          .filter(
            (file) =>
              file.ownedByMe &&
              file.category !== 'reference' &&
              !state.items.some(
                (item) =>
                  item.object.id === file.objectId &&
                  (item.provenance.kind === 'project_snapshot' ||
                    !['document', 'plan', 'file'].includes(item.kind) ||
                    item.version.changeSummary?.startsWith('Tool result ')),
              ),
          )
          .map((file): WorkbenchDeliverable => ({
            ...file,
            favorite: state.favoriteIds.has(
              `${owner}/${scope}/${file.objectId}`,
            ),
            origin:
              file.category === 'artifact'
                ? 'business-deliverable'
                : 'user-upload',
            sources: file.sessionIds.map((sessionId) => {
              const source =
                sessionList().find((session) => session.id === sessionId) ??
                session(sessionId);
              return {
                sessionId,
                sessionTitle: source.title,
                employeeAssignmentId: source.employeeAssignmentId,
                employeeInstanceId:
                  source.employeeInstanceId ?? source.employeeAssignmentId,
                employeeName: source.employeeName ?? state.employeeName,
              };
            }),
          }));
        const filtered = files.filter(
          (file) =>
            (!url.searchParams.get('objectId') ||
              file.objectId === url.searchParams.get('objectId')) &&
            (url.searchParams.get('category') === 'favorite' ||
              !url.searchParams.get('employeeInstanceId') ||
              file.sources.some(
                (source) =>
                  source.employeeInstanceId ===
                  url.searchParams.get('employeeInstanceId'),
              )) &&
            (!url.searchParams.get('category') ||
              url.searchParams.get('category') === 'all' ||
              (url.searchParams.get('category') === 'favorite' &&
                file.favorite) ||
              file.category === url.searchParams.get('category')) &&
            (!url.searchParams.get('query') ||
              file.fileName.includes(url.searchParams.get('query')!)),
        );
        if (delay) await delay;
        if (
          url.searchParams.has('objectId') &&
          (!filtered.length || owner !== user || scope !== workspace)
        )
          return reply({}, 404);
        const start = url.searchParams.get('cursor')
          ? filtered.findIndex(
              (file) => file.objectId === url.searchParams.get('cursor'),
            ) + 1
          : 0;
        const page = filtered.slice(start, start + 50);
        // Capture the response under its original authenticated fixture identity.
        return reply({
          files: owner === user && scope === workspace ? page : [],
          employees: [
            ...new Map(
              files.flatMap((file) =>
                file.sources.map(
                  (source) =>
                    [
                      source.employeeInstanceId,
                      {
                        id: source.employeeInstanceId,
                        name: source.employeeName,
                      },
                    ] as const,
                ),
              ),
            ).values(),
          ],
          nextCursor:
            start + 50 < filtered.length ? page.at(-1)!.objectId : null,
          quotableFileIds: page
            .filter(
              (file) =>
                /\.(?:txt|md|markdown|json|csv|html?)$/i.test(file.fileName) &&
                file.reference?.processing !== 'unsupported',
            )
            .map((file) => file.objectId),
        });
      }
      if (path === '/api/v1/workbench/files') {
        state.workbenchReads++;
        if (state.fileDelay) await state.fileDelay;
        if (route.request().method() === 'POST') {
          const body = route.request().postDataJSON();
          state.workbenchMutations.push({ method: 'POST', body });
          const file: WorkbenchFile = {
            objectId: id(9900 + state.workbenchMutations.length),
            workspaceId: state.workspace,
            fileName: body.fileName,
            mediaType: body.mediaType,
            checksum: `sha256:${'a'.repeat(64)}`,
            sizeBytes: 10,
            createdAt: now,
            ownedByMe: true,
            canMaintain: true,
            revision: 1,
            sharing: { ...body.sharing, departmentNames: [] },
            category: 'upload',
            sessionIds: [],
            artifact: null,
            isReference: false,
            reference: null,
          };
          state.workbenchFiles.push(file);
          return answer({ objectId: file.objectId }, 201);
        }
        const files = workbenchFiles().filter(
          (file) =>
            (url.searchParams.get('scope') !== 'my' || file.ownedByMe) &&
            (!url.searchParams.get('query') ||
              file.fileName.includes(url.searchParams.get('query')!)),
        );
        return answer({
          files,
          // This synthetic catalog explicitly offers text files and fixed company
          // templates; images and unsupported reference revisions stay unquotable.
          quotableFileIds: files
            .filter(
              (file) =>
                file.reference?.companyTemplate ||
                (/\.(?:txt|md|markdown|json|csv|html?)$/i.test(file.fileName) &&
                  file.reference?.processing !== 'unsupported'),
            )
            .map((file) => file.objectId),
          truncated: false,
          options: {
            writable: true,
            maintenanceLevel: 'company',
            departmentId: id(60),
            departments: [
              { id: id(60), name: '内容部' },
              { id: id(61), name: '运营部' },
            ],
          },
        });
      }
      const favoriteTarget = path.match(
        /^\/api\/v1\/workbench\/files\/([a-f0-9-]{36})\/favorite$/,
      );
      if (favoriteTarget && route.request().method() === 'PUT') {
        const viewerId = state.viewer,
          workspaceId = state.workspace,
          objectId = favoriteTarget[1]!,
          favorite = route.request().postDataJSON().favorite === true,
          expected =
            route.request().headers()['x-allrice-expected-viewer-id'] ?? null;
        if (expected !== null && expected !== viewerId) return answer({}, 409);
        if (
          viewerId !== user ||
          workspaceId !== workspace ||
          !workbenchFiles().some(
            (file) => file.objectId === objectId && file.ownedByMe,
          )
        )
          return answer({}, 404);
        const index = state.favoriteWrites.length;
        state.favoriteWrites.push({
          viewerId,
          workspaceId,
          objectId,
          favorite,
          expected,
        });
        const delay = state.favoriteDelay,
          status = state.favoriteStatus;
        if (delay) await delay;
        try {
          if (status !== 200) return await answer({}, status);
          const key = `${viewerId}/${workspaceId}/${objectId}`;
          if (favorite) state.favoriteIds.add(key);
          else state.favoriteIds.delete(key);
          return await answer({ viewerId, objectId, favorite });
        } finally {
          state.favoriteSettled.add(index);
        }
      }
      const workbenchReference = path.match(
        /^\/api\/v1\/workbench\/files\/([a-f0-9-]{36})\/reference$/,
      );
      if (workbenchReference && route.request().method() === 'POST') {
        const file = workbenchFiles().find(
          (file) => file.objectId === workbenchReference[1],
        );
        if (!file) return answer({ error: { message: '文件已不存在' } }, 404);
        const body = route.request().postDataJSON();
        expect(body.requestId).toMatch(/^[a-f0-9-]{36}$/);
        state.workbenchReferenceUses.push(file.objectId);
        return answer({
          reference: fileReference(
            9800 + state.workbenchReferenceUses.length * 2,
            file,
          ),
        });
      }
      const workbenchFile = path.match(
        /^\/api\/v1\/workbench\/files\/([a-f0-9-]{36})(?:\/(preview|versions))?$/,
      );
      if (workbenchFile) {
        if (route.request().method() === 'PATCH') {
          const body = route.request().postDataJSON();
          state.workbenchMutations.push({
            method: 'PATCH',
            objectId: workbenchFile[1],
            body,
          });
          const file = state.workbenchFiles.find(
            (file) => file.objectId === workbenchFile[1],
          );
          if (file) {
            if (body.sharing)
              file.sharing = {
                ...body.sharing,
                departmentNames: body.sharing.departmentIds.map(
                  (departmentId: string) =>
                    departmentId === id(60) ? '内容部' : '运营部',
                ),
              };
            if (body.isReference !== undefined)
              file.isReference = body.isReference;
            file.revision++;
          }
          return answer({
            objectId: workbenchFile[1],
            revision: body.expectedRevision + 1,
          });
        }
        if (workbenchFile[2] === 'versions')
          return answer({ versions: state.items.map((item) => item.version) });
        if (workbenchFile[2] === 'preview') {
          state.workbenchPreviewReads++;
          if (state.filePreviewStatus !== 200)
            return answer({}, state.filePreviewStatus);
          const item = state.items.find(
            (item) => item.object.id === workbenchFile[1],
          );
          if (item)
            return answer(
              state.officePreview ?? {
                kind: 'text',
                mediaType: 'text/markdown',
                text: state.artifactTexts[item.id] ?? state.text,
              },
              state.contentError ? 503 : 200,
            );
        }
        return workbenchFiles().some(
          (file) => file.objectId === workbenchFile[1],
        )
          ? answer(state.filePreview)
          : answer({ error: { message: '文件已不存在' } }, 404);
      }
      const brandContentPath = path.match(
        /^\/api\/v1\/employee-instances\/([a-f0-9-]{36})\/brand-content(?:\/(workflow))?$/,
      );
      if (brandContentPath) {
        const instanceId = brandContentPath[1]!;
        if (brandContentPath[2] === 'workflow') {
          state.brandContentLaunches.push(route.request().postDataJSON());
          return answer({ error: { message: 'Retired Workflow entry' } }, 404);
        }
        const packages = state.brandContentRegistered
          ? [brandContentPackage()]
          : [];
        if (url.searchParams.get('catalogOnly') === '1') {
          state.brandContentCatalogReads.push({
            instanceId,
            viewerId: state.viewer,
          });
          if (state.brandContentCatalogDelay)
            await state.brandContentCatalogDelay;
          return answer({ packages });
        }
        state.brandContentBoardReads++;
        const board = brandContentBoard();
        return answer({ brands: [board.brand], board, packages, files: [] });
      }
      if (path === '/api/v1/personal-skills') {
        if (route.request().method() === 'POST') {
          const body = route.request().postDataJSON(),
            skill = state.personalSkills[0]!;
          expect(body).toMatchObject({
            installationId: skill.id,
            ...(body.operation === 'uninstall' ? {} : { instanceId: id(7) }),
            workspaceId: workspace,
            expectedRevision: skill.revision,
          });
          if (body.operation === 'uninstall')
            expect(body.instanceId).toBeUndefined();
          expect(body.requestId).toMatch(/^[a-f0-9-]{36}$/);
          state.personalSkillWrites.push(body.operation);
          skill.revision++;
          for (const binding of skill.bindings) {
            binding.epoch++;
            binding.enabled = body.operation === 'enable';
          }
          if (body.operation === 'uninstall') skill.state = 'uninstalled';
          return answer({ skill });
        }
        if (url.searchParams.has('installationId')) {
          const skill = state.personalSkills[0]!;
          return answer({
            skill,
            versions: [
              {
                id: skill.versionId,
                version: skill.version,
                source: skill.source,
                definitionChecksum: skill.definitionChecksum,
                current: true,
                createdAt: skill.createdAt,
              },
              {
                id: id(194),
                version: 2,
                source: skill.source,
                definitionChecksum: skill.definitionChecksum,
                current: false,
                createdAt: skill.createdAt,
              },
            ],
          });
        }
        return answer({ skills: state.personalSkills });
      }
      if (path === '/api/v1/auth/session') {
        return answer({
          context: {
            sessionId: state.viewer,
            organizationId: org,
            actor: { type: 'user', id: state.viewer },
          },
        });
      }
      if (path === '/api/v1/me/work-automation') {
        expect(route.request().method()).toBe('GET');
        return answer({
          workspaceId: state.workspace,
          revision: 0,
          settings: defaultWorkAutomation,
          editable: true,
        });
      }
      if (path === '/api/v1/me/preferences') {
        const viewerId = state.viewer;
        if (state.preferenceDelay) await state.preferenceDelay;
        if (state.preferenceError)
          return answer({ error: { message: '保存失败，请重试' } }, 503);
        if (route.request().method() === 'PATCH') {
          const body = UserPreferencesInputSchema.parse(
            route.request().postDataJSON(),
          );
          state.preferences[viewerId] = {
            ...defaultUserPreferences,
            ...state.preferences[viewerId],
            ...body,
            updatedAt: now,
          };
        }
        return answer({
          viewerId,
          preferences: state.preferences[viewerId] ?? defaultUserPreferences,
        });
      }
      if (path.endsWith('/message-feedback')) {
        if (route.request().method() === 'GET')
          return answer({
            ok: true,
            value: { items: path.includes(A) ? state.messageFeedback : [] },
          });
        if (state.feedbackError) return answer({}, 503);
        state.feedbackWrites++;
        const body = route.request().postDataJSON();
        if (route.request().method() === 'DELETE') {
          state.messageFeedback = [];
          return answer({ ok: true, value: { absent: true } });
        }
        const saved: MessageFeedbackItem = {
          messageId: body.messageId,
          rating: body.rating,
          ...(body.note ? { note: body.note } : {}),
          ...(body.category ? { category: body.category } : {}),
          version: id(950 + state.feedbackWrites),
          createdAt: Date.parse(now),
          updatedAt: Date.parse(now),
        };
        state.messageFeedback = [saved];
        return answer({ ok: true, value: saved });
      }
      if (path.startsWith('/api/v1/admin/tenant-feedback')) {
        const entry = state.messageFeedback[0];
        const row = entry && {
          id: entry.messageId,
          version: entry.version,
          helpful: entry.rating === 'positive',
          reason: entry.note,
          category: entry.category,
          organization_name: '测试租户',
          workspace_name: '工作区',
          actor_name: '测试用户',
          employee_name: 'Office 文档助手',
          employee_version: 1,
          updated_at: now,
          review_status: state.feedbackReview.status,
          review_note: state.feedbackReview.note,
          response_preview: '报告已经完成',
          question: '制作一份报告',
          answer: '报告已经完成',
          model: 'synthetic',
          run_id: run,
          session_id: A,
          run_status: 'succeeded',
        };
        if (route.request().method() === 'PATCH') {
          const body = route.request().postDataJSON();
          state.feedbackReview = { status: body.status, note: body.note };
          return answer({ updated: true });
        }
        if (path.endsWith('/tenant-feedback'))
          return answer({
            items: row ? [row] : [],
            total: row ? 1 : 0,
            pending: state.feedbackReview.status === 'new' ? 1 : 0,
            page: 1,
            organizations: [{ id: org, name: '测试租户' }],
            employees: [{ id: id(7), name: 'Office 文档助手' }],
          });
        return answer({ feedback: row });
      }
      if (
        !options.queue &&
        path.endsWith('/messages') &&
        route.request().method() === 'POST'
      ) {
        const body = route.request().postDataJSON();
        state.messageInputs.push(body);
        if (options.sidebarActivity) {
          const sessionId = path.split('/')[4]!;
          state.sidebarRunIds[sessionId] = [run];
          state.messageStatus = 'pending';
        }
        if (state.messageReceiptDelay) await state.messageReceiptDelay;
        return answer({
          run: { id: run },
          delivery: 'immediate',
          fallbackRunId: null,
          created: true,
          userMessage: {
            id: id(300),
            role: 'user',
            content: { text: body.text },
            status: 'completed',
            runId: run,
            createdAt: now,
          },
          assistantMessage: {
            id: id(500),
            role: 'assistant',
            content: { text: '正在处理…' },
            status: 'pending',
            runId: run,
            createdAt: now,
          },
        });
      }
      if (options.queue && route.request().method() === 'POST') {
        if (path.endsWith('/messages')) {
          const body = route.request().postDataJSON();
          state.messageInputs.push(body);
          const messageId = id(300 + state.messageInputs.length);
          const assistantMessageId = id(500 + state.messageInputs.length);
          const queued: QueuedMessage = {
            id: messageId,
            runId: id(400 + state.messageInputs.length),
            text: body.text,
            attachments: (body.attachmentIds ?? []).map((value: string) => ({
              id: value,
              fileName: 'inputs.txt',
              mediaType: 'text/plain',
              sizeBytes: 10,
            })),
            createdAt: now,
          };
          state.queue.push(queued);
          if (options.sidebarActivity) {
            const sessionId = path.split('/')[4]!;
            state.sidebarRunIds[sessionId] = [
              ...(state.sidebarRunIds[sessionId] ?? []),
              queued.runId!,
            ];
          }
          if (state.messageReceiptDelay) await state.messageReceiptDelay;
          return answer({
            delivery: 'follow_up',
            fallbackRunId: queued.runId,
            run: { id: queued.runId },
            userMessage: {
              id: messageId,
              role: 'user',
              content: { text: body.text },
              status: 'completed',
              runId: null,
              createdAt: now,
            },
            assistantMessage: {
              id: assistantMessageId,
              role: 'assistant',
              content: { text: 'Rice 正在处理…' },
              status: 'pending',
              runId: queued.runId,
              createdAt: now,
            },
          });
        }
        if (path.includes('/queued-messages/')) {
          const action = route.request().postDataJSON();
          state.queueActions.push(action);
          if (state.queueDelay) await state.queueDelay;
          if (state.queueError)
            return answer(
              { error: { message: '这条消息已开始处理，不能再从队列修改。' } },
              409,
            );
          const removed = state.queue.find(
            (item) => item.id === path.split('/').at(-1),
          );
          if (options.sidebarActivity && removed?.runId) {
            const sessionId = path.split('/')[4]!;
            state.sidebarRunIds[sessionId] = (
              state.sidebarRunIds[sessionId] ?? []
            ).filter((runId) => runId !== removed.runId);
          }
          state.queue = state.queue.filter(
            (item) => item.id !== path.split('/').at(-1),
          );
          return answer({ ok: true });
        }
      }
      if (path === '/api/v1/connections') {
        if (route.request().method() === 'PATCH') {
          const input = route.request().postDataJSON();
          expect(input.workspaceId).toBe(state.workspace);
          const connection = state.connections.find(
            (c) => c.id === input.connectionId,
          )!;
          state.connectionActions.push(input.action);
          if (input.action === 'disconnect') connection.disconnected = true;
          if (input.action === 'reconnect') connection.disconnected = false;
          if (input.action === 'delete') {
            connection.disconnected = true;
            connection.removed = true;
          }
          return answer({ connection });
        }
        expect(url.searchParams.get('workspaceId')).toBe(state.workspace);
        state.connectionReads++;
        if (state.connectionError)
          return answer({ error: { message: 'connection failed' } }, 503);
        return answer({
          scope: {
            sessionId: state.viewer,
            viewerId: state.viewer,
            organizationId: org,
            workspaceId: state.workspace,
          },
          connections: state.connections,
        });
      }
      if (
        path.startsWith('/api/v1/sessions/') &&
        route.request().method() === 'PATCH' &&
        !path.includes('/queued-messages/')
      ) {
        const body = route.request().postDataJSON();
        if (body.archived !== undefined) state.archiveRequests.push(body);
        if (state.archiveError)
          return answer({ error: { message: '测试：归档暂时失败' } }, 503);
        if (body.archived && state.archiveActive && !body.stopActivity)
          return answer(
            {
              error: {
                code: 'SESSION_ACTIVE',
                activity: [
                  { kind: 'job', items: [{ id: run, label: '正在分析报表' }] },
                ],
              },
            },
            409,
          );
        const target = path.split('/').at(-1)!;
        if (body.archived !== undefined) {
          if (body.archived) state.archivedIds.add(target);
          else state.archivedIds.delete(target);
          if (options.sidebarActivity && body.archived) {
            state.sidebarRunIds[target] = [];
            if (target === A) state.messageStatus = 'completed';
          }
        }
        const changes = state.sessionEdits.get(target) ?? {};
        if (body.title !== undefined) changes.title = body.title;
        if (body.pinned !== undefined)
          changes.pinnedAt = body.pinned ? now : null;
        state.sessionEdits.set(target, changes);
        const updated = withArchive(session(target));
        if (options.sidebarActivity) {
          // PATCH returns the base Session DTO, not the list's activity read.
          delete updated.running;
          delete updated.activeRunIds;
          delete updated.pendingInteraction;
        }
        return answer({ session: updated });
      }
      if (path.endsWith('/workspace-selection')) {
        state.bridgeSelections.push(path);
        return answer({ ok: true });
      }
      if (
        path.startsWith('/api/v1/bridge/grants/') &&
        route.request().method() === 'DELETE'
      ) {
        const grantId = path.split('/').at(-1);
        for (const device of state.bridgeDevices)
          device.folderGrants = device.folderGrants.filter(
            (grant) => grant.id !== grantId,
          );
        return answer({ ok: true });
      }
      if (path === '/api/v1/bridge/pairings')
        return answer({
          pairing: {
            id: id(908),
            code: 'ABCD-1234',
            expiresAt: new Date(Date.now() + 600000).toISOString(),
          },
        });
      if (route.request().method() !== 'GET') {
        writes.push(path);
        return answer({}, 500);
      }
      if (path === '/api/v1/sessions' && route.request().method() === 'GET') {
        const filter = url.searchParams.get('archived');
        const records = [...sessionList(), ...archivedHistory].filter(
          (item) =>
            filter === 'true' ||
            (filter === 'only' ? !!item.archivedAt : !item.archivedAt),
        );
        const offset = Number(url.searchParams.get('cursor') ?? 0);
        const employeeId =
          url.searchParams.get('employeeInstanceId') ??
          url.searchParams.get('employeeAssignmentId');
        if (!employeeId) {
          state.sessionListRequests++;
          if (state.sessionListDelay) await state.sessionListDelay;
          if (state.sessionListError)
            return answer(
              { error: { message: 'Unknown synthetic route' } },
              503,
            );
        }
        if (employeeId) {
          state.sessionPageRequests.push(employeeId);
          if (state.sessionPageDelay) await state.sessionPageDelay;
          if (state.sessionPageError)
            return answer({ error: { message: '测试：会话加载失败' } }, 503);
        }
        const eligible = records
          .map((item, index) => ({ item, index }))
          .filter(
            ({ item, index }) =>
              index >= offset &&
              (!employeeId ||
                (item.employeeInstanceId ?? item.employeeAssignmentId) ===
                  employeeId),
          );
        const visible = eligible.slice(0, 30);
        const groups = new Map<
          string,
          {
            employeeAssignmentId: string;
            employeeInstanceId: string;
            employeeName: string;
            count: number;
          }
        >();
        for (const item of records) {
          const key = item.employeeInstanceId ?? item.employeeAssignmentId;
          const group = groups.get(key) ?? {
            employeeAssignmentId: item.employeeAssignmentId,
            employeeInstanceId: key,
            employeeName: item.employeeName ?? 'Rice',
            count: 0,
          };
          group.count++;
          groups.set(key, group);
        }
        return answer({
          sessions: visible.map(({ item }) => item),
          nextCursor:
            eligible.length > 30 ? String(visible.at(-1)!.index + 1) : null,
          employeeGroups: employeeId ? undefined : [...groups.values()],
        });
      }
      if (
        options.employeeDetails &&
        path === '/api/v1/memories/manage' &&
        route.request().method() === 'GET'
      ) {
        expect([...url.searchParams.keys()].sort()).toEqual([
          'instanceId',
          'workspaceId',
        ]);
        expect(url.searchParams.get('workspaceId')).toBe(state.workspace);
        expect(url.searchParams.get('instanceId')).toBe(
          state.employeeDetails.profile.instanceId,
        );
        return answer(
          EmployeeMemoryListSchema.parse({
            schemaVersion: 2,
            workspaceId: state.workspace,
            instanceId: state.employeeDetails.profile.instanceId,
            counts: { active: 0, pending: 0, maxActive: 100 },
            active: [],
            pending: [],
          }),
        );
      }
      const moduleCatalogTarget = path.match(
        /^\/api\/v1\/employee-instances\/([^/]+)\/modules$/,
      );
      if (moduleCatalogTarget && route.request().method() === 'GET') {
        const instanceId = moduleCatalogTarget[1]!;
        expect([
          id(7),
          id(17),
          id(99),
          ...(options.brandContent ? [id(8100)] : []),
          ...state.createdEmployeeInstances.map((instance) => instance.id),
        ]).toContain(instanceId);
        expect([...url.searchParams.keys()]).toEqual(['workspaceId']);
        expect(route.request().headers()['x-allrice-organization-id']).toBe(
          org,
        );
        expect(route.request().headers()['x-allrice-workspace-id']).toBe(
          url.searchParams.get('workspaceId'),
        );
        if (
          state.viewer !== user ||
          url.searchParams.get('workspaceId') !== state.workspace
        )
          return answer({ error: { message: 'No access' } }, 403);
        if (options.employeeDetails && state.employeeDetailStatus !== 200)
          return answer(
            { error: { message: 'No access' } },
            state.employeeDetailStatus,
          );
        if (instanceId === id(7) && state.employeeInstanceArchived) {
          const response = employeeHubErrorResponse(
            new EmployeeInstanceError('instance_archived'),
          );
          return answer(await response.json(), response.status);
        }
        const binding =
          instanceId === id(7) ? (options.brandMediaBinding ?? null) : null;
        return answer({
          modules: [
            {
              descriptor: brandMediaModule,
              binding,
              available: !binding,
              enabled: !!binding,
            },
          ],
        });
      }
      const skillCatalogTarget = path.match(
        /^\/api\/v1\/employee-instances\/([^/]+)\/skills$/,
      );
      if (skillCatalogTarget && route.request().method() === 'GET') {
        const instanceId = skillCatalogTarget[1]!;
        expect([
          id(7),
          id(17),
          id(99),
          ...(options.brandContent ? [id(8100)] : []),
          ...state.createdEmployeeInstances.map((instance) => instance.id),
        ]).toContain(instanceId);
        expect([...url.searchParams.keys()]).toEqual(['workspaceId']);
        expect(route.request().headers()['x-allrice-organization-id']).toBe(
          org,
        );
        expect(route.request().headers()['x-allrice-workspace-id']).toBe(
          url.searchParams.get('workspaceId'),
        );
        if (
          state.viewer !== user ||
          url.searchParams.get('workspaceId') !== state.workspace
        )
          return answer({ error: { message: 'No access' } }, 403);
        if (options.employeeDetails && state.employeeDetailStatus !== 200)
          return answer(
            { error: { message: 'No access' } },
            state.employeeDetailStatus,
          );
        if (instanceId === id(7) && state.employeeInstanceArchived) {
          const response = employeeHubErrorResponse(
            new EmployeeInstanceError('instance_archived'),
          );
          return answer(await response.json(), response.status);
        }
        return answer(
          EmployeeSkillCatalogSchema.parse({
            instanceId,
            canInstall: true,
            platformSkills: [],
            personalSkills: [],
          }),
        );
      }
      const sceneCatalogTarget = path.match(
        /^\/api\/v1\/employee-instances\/([^/]+)\/scene-skills$/,
      );
      if (sceneCatalogTarget && route.request().method() === 'GET') {
        const instanceId = sceneCatalogTarget[1]!;
        expect(route.request().headers()['x-allrice-organization-id']).toBe(
          org,
        );
        expect(route.request().headers()['x-allrice-workspace-id']).toBe(
          url.searchParams.get('workspaceId'),
        );
        state.sceneCatalogReads.push({ instanceId, viewerId: state.viewer });
        if (
          state.viewer !== user ||
          url.searchParams.get('workspaceId') !== state.workspace
        )
          return answer({ error: { message: 'No access' } }, 403);
        const custom =
          instanceId === id(8100) ||
          state.employeeDetails.profile.kind === 'custom';
        const body = custom
          ? PersonalSceneSkillCatalogSchema.parse({
              instanceId,
              revision: 0,
              skills: [],
            })
          : EmployeeSceneSkillCatalogSchema.parse({
              instanceId,
              employeeId: id(9),
              skills: [],
            });
        if (state.sceneCatalogDelay) await state.sceneCatalogDelay;
        return answer(body);
      }
      if (
        options.brandContent &&
        path === `/api/v1/employee-instances/${id(8100)}/content`
      ) {
        if (state.viewer !== user)
          return answer({ error: { message: 'No access' } }, 403);
        const body = structuredClone(state.employeeDetails);
        body.profile.instanceId = id(8100);
        body.content.instanceId = id(8100);
        body.profile.kind = 'custom';
        body.profile.name = '内容同事';
        body.profile.revision = 1;
        body.profile.source = {
          kind: 'tenant_version',
          employeeVersionId: id(8),
        };
        return answer(body);
      }
      if (
        (options.employeeDetails || options.brandContent) &&
        [
          `/api/v1/employee-instances/${id(7)}`,
          `/api/v1/employee-instances/${id(8100)}`,
        ].includes(path) &&
        route.request().method() === 'GET' &&
        state.employeeDetailStatus === 200
      ) {
        const target = path.split('/').at(-1)!;
        const profile = state.employeeDetails.profile;
        return answer({
          instance: EmployeeInstanceSchema.parse({
            id: target,
            assignmentId: id(7),
            organizationId: org,
            workspaceId: state.workspace,
            ownerId: user,
            kind: target === id(8100) ? 'custom' : profile.kind,
            revision: target === id(8100) ? 1 : profile.revision,
            profile: {
              name: target === id(8100) ? '内容同事' : profile.name,
              appearance: profile.appearance,
              mission: profile.identity.mission,
              workStyle: profile.identity.workStyle,
              expressionStyle: profile.expressionStyle,
            },
            creationSource: profile.source,
            source:
              target === id(8100)
                ? { kind: 'tenant_version', employeeVersionId: id(8) }
                : profile.source,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
          }),
        });
      }
      if (
        (options.employeeDetails || options.brandContent) &&
        path === `/api/v1/employee-instances/${id(7)}/content`
      ) {
        state.employeeDetailReads++;
        const body = structuredClone(state.employeeDetails);
        if (state.employeeDetailDelay) await state.employeeDetailDelay;
        return answer(
          state.employeeDetailStatus === 200
            ? body
            : { error: { message: 'No access' } },
          state.employeeDetailStatus,
        );
      }
      if (
        options.employeeDetails &&
        path === `/api/v1/employee-instances/${id(7)}` &&
        state.employeeDetailStatus !== 200
      )
        // The real dialog also checks the existing owner/history endpoint.
        // This fixture models revoked membership, so both read gates deny it.
        return answer(
          { error: { message: 'No access' } },
          state.employeeDetailStatus,
        );
      if (
        route.request().method() === 'GET' &&
        (path === '/api/v1/employee-instances' ||
          /^\/api\/v1\/employee-instances\/[a-f0-9-]{36}$/.test(path))
      ) {
        if (path === '/api/v1/employee-instances') {
          if (state.employeeHistoryDelay) await state.employeeHistoryDelay;
          if (state.employeeHistoryStatus !== 200)
            return answer(
              { error: { message: 'No access' } },
              state.employeeHistoryStatus,
            );
        } else {
          if (state.employeeInstanceDelay) await state.employeeInstanceDelay;
          if (state.employeeInstanceStatus !== 200)
            return answer(
              { error: { message: 'No access' } },
              state.employeeInstanceStatus,
            );
        }
        if (options.employeeDetails && state.employeeDetailStatus !== 200)
          return answer(
            { error: { message: 'No access' } },
            state.employeeDetailStatus,
          );
        const instances = [7, 17, 99].map((n) =>
          EmployeeInstanceSchema.parse({
            id: id(n),
            assignmentId: id(n),
            organizationId: org,
            workspaceId: state.workspace,
            ownerId: state.viewer,
            kind: 'general',
            revision: 1,
            profile: {},
            creationSource: {
              kind: 'tenant_version',
              employeeVersionId: id(n + 1),
            },
            source: { kind: 'tenant_version', employeeVersionId: id(n + 1) },
            createdAt: now,
            updatedAt: now,
            archivedAt: n === 7 && state.employeeInstanceArchived ? now : null,
          }),
        );
        for (const created of state.createdEmployeeInstances) {
          const index = instances.findIndex(
            (instance) => instance.id === created.id,
          );
          if (index < 0) instances.push(created);
          else instances[index] = created;
        }
        if (options.brandContent)
          instances.push(
            EmployeeInstanceSchema.parse({
              ...instances[0]!,
              id: id(8100),
              assignmentId: id(7),
              kind: 'custom',
              profile: { name: '内容同事' },
            }),
          );
        if (path === '/api/v1/employee-instances')
          return answer({ instances, nextBeforeId: null });
        const instance = instances.find(
          (row) => row.id === path.split('/').at(-1),
        );
        return instance
          ? answer({ instance })
          : answer({ error: { message: 'synthetic instance missing' } }, 404);
      }
      // A retired route is never loaded by a current memory entry.
      if (path === '/api/v1/experiences') {
        state.experienceReads++;
        return answer({}, 404);
      }
      if (path === '/api/v1/workspace' && state.startupFailure)
        return answer(
          { error: { message: 'Service temporarily unavailable' } },
          503,
        );
      if (path === '/api/v1/workspace' && options.startup === 'slow')
        await startupGate;
      if (path === '/api/v1/workspace') state.workspaceReads++;
      if (path === '/api/v1/workspace')
        return answer({
          workspace: {
            organizationId: org,
            workspaceId: state.workspace,
            viewerId: state.viewer,
            loginSessionId: state.viewer,
            preferences:
              state.preferences[state.viewer] ?? defaultUserPreferences,
            canAdminister: false,
            sessions: sessionList(),
            sessionModels: [],
            employeeProfiles: options.employeeHistory
              ? [
                  {
                    assignmentId: id(7),
                    employeeId: id(9),
                    name: 'Rice',
                    description: '负责研究、分析与文件交付',
                    appearance: { accentColor: options.employeeColor },
                    identity: {
                      role: '研究助理',
                      mission: '帮助完成研究',
                      workStyle: '按步骤交付',
                      behaviorRules: [],
                      safetyBoundaries: [],
                    },
                    skills: [
                      {
                        id: 'office',
                        name: 'Office',
                        description: '阅读和交付文档',
                      },
                    ],
                    model: {
                      harness: 'dsh',
                      provider: 'codex',
                      model: state.employeeModel,
                      reasoningEffort: state.employeeReasoningEffort,
                    },
                  },
                ]
              : [],
            employees:
              options.employeeCount === 0
                ? []
                : [
                    ...(options.employeeCount === 2
                      ? [
                          {
                            id: id(17),
                            employeeId: id(19),
                            isDefault: false,
                            versions: [],
                            currentVersion: {
                              id: id(18),
                              manifest: {
                                name: 'Office 文档助手',
                                description:
                                  '阅读文档并制作报告、表格与演示文稿。',
                                runtimePolicy: {
                                  harness: 'dsh',
                                  provider: 'codex',
                                },
                              },
                            },
                          },
                        ]
                      : []),
                    {
                      id: id(7),
                      ...(options.employeeDetails ? { instanceId: id(7) } : {}),
                      employeeId: id(9),
                      isDefault: true,
                      ...(options.brandContent
                        ? {
                            instances: (['general', 'custom'] as const).map(
                              (kind) =>
                                EmployeeInstanceSchema.parse({
                                  id: kind === 'custom' ? id(8100) : id(7),
                                  assignmentId: id(7),
                                  organizationId: org,
                                  workspaceId: state.workspace,
                                  ownerId: user,
                                  kind,
                                  revision: 1,
                                  profile:
                                    kind === 'custom'
                                      ? { name: '内容同事' }
                                      : {},
                                  creationSource: {
                                    kind: 'tenant_version',
                                    employeeVersionId: id(8),
                                  },
                                  source: {
                                    kind: 'tenant_version',
                                    employeeVersionId: id(8),
                                  },
                                  createdAt: now,
                                  updatedAt: now,
                                  archivedAt: null,
                                }),
                            ),
                          }
                        : state.createdEmployeeInstances.length
                          ? {
                              instances: [
                                ...(state.createdEmployeeInstances[0]!.id ===
                                id(7)
                                  ? []
                                  : [
                                      {
                                        ...state.createdEmployeeInstances[0]!,
                                        id: id(7),
                                        kind: 'general',
                                        profile: {},
                                      },
                                    ]),
                                ...state.createdEmployeeInstances,
                              ],
                            }
                          : {}),
                      versions: [],
                      currentVersion: {
                        id: id(8),
                        manifest: {
                          name: state.employeeName,
                          appearance: { accentColor: options.employeeColor },
                          runtimePolicy: { harness: 'dsh', provider: 'codex' },
                        },
                      },
                    },
                  ],
          },
        });
      if (path === '/api/v1/saas/capabilities')
        return answer({
          capabilities: {
            schemaVersion: 1,
            roles: options.tenantAdmin
              ? ['member', 'tenant_admin']
              : ['member'],
            surfaces: ['chatflow'],
            actions: [],
            features: { chatFlowV3: true, nativeHarnessEvents: true },
          },
        });
      if (
        [
          '/api/v1/admin/mcp',
          '/api/v1/admin/local-mcp',
          '/api/v1/admin/browser-control',
          '/api/v1/admin/local-browser',
        ].includes(path)
      ) {
        expect(options.tenantAdmin).toBe(true);
        expect(url.searchParams.get('workspaceId')).toBe(state.workspace);
        return answer({
          enabled: true,
          connections: [],
          employees: [],
          devices: [],
          targets: [],
          members: [],
          grants: [],
          humanCredentialsConfigured: false,
        });
      }
      const subagentSession = path.match(
        /^\/api\/v1\/sessions\/([a-f0-9-]{36})\/subagents$/,
      )?.[1];
      if (subagentSession && route.request().method() === 'GET') {
        if (nativeFixture && url.searchParams.get('follow') === 'true')
          return route.continue();
        // No native children in this fixture. Explicitly allow this scoped read;
        // unknown routes and every write keep their existing assertions.
        if (url.searchParams.get('workspaceId') !== state.workspace)
          return answer({ error: { code: 'authorization_denied' } }, 403);
        return answer({
          summary:
            nativeFixture && subagentSession === A
              ? state.nativeSubagents
              : {
                  rootId: subagentSession,
                  root: { source: 'live', cursor: -1 },
                  descendants: [],
                },
        });
      }
      const nextStepsSession = path.match(
        /^\/api\/v1\/sessions\/([a-f0-9-]{36})\/next-steps$/,
      )?.[1];
      if (nextStepsSession && route.request().method() === 'GET') {
        // This fixture has no contextual recommendations. Register the new
        // read explicitly; unexpected requests and all writes remain failures.
        if (url.searchParams.get('workspaceId') !== state.workspace)
          return answer({ error: { code: 'authorization_denied' } }, 403);
        return answer(
          TaskNextStepsSchema.parse({
            contractVersion: 1,
            scope: {
              organizationId: org,
              workspaceId: state.workspace,
              viewerId: state.viewer,
              sessionId: nextStepsSession,
              employeeAssignmentId: url.searchParams.get(
                'employeeAssignmentId',
              ),
              employeeVersionId: url.searchParams.get('employeeVersionId'),
              sourceRunId: null,
              contextRevision: `sha256:${'0'.repeat(64)}`,
            },
            state: 'idle',
            readableArtifactCount: 0,
            notice: '',
            suggestions: [],
          }),
        );
      }
      if (path === '/api/v1/bridge/devices')
        return state.bridgeError
          ? answer({ error: { message: '连接状态刷新失败' } }, 503)
          : answer({ devices: state.bridgeDevices });
      if (/^\/api\/v1\/bridge\/devices\/[^/]+\/sandbox-network$/.test(path)) {
        expect(url.searchParams.get('workspaceId')).toBe(state.workspace);
        const device = state.bridgeDevices.find(
          (device) => device.id === path.split('/').at(-2),
        );
        // Register this settings read; writes and unknown devices still fail.
        return device
          ? answer({ version: 0, enabled: false, profile: null })
          : answer({ error: { message: 'synthetic device missing' } }, 404);
      }
      if (
        /^\/api\/v1\/bridge\/devices\/[^/]+\/settings$/.test(path) &&
        route.request().method() === 'GET'
      ) {
        const device = state.bridgeDevices.find(
          (device) => device.id === path.split('/').at(-2),
        );
        return device
          ? answer({
              device,
              settings: {
                localCommand: true,
                localBrowser: true,
                development: true,
              },
              environment: null,
              revision: 1,
              pending: false,
              supported: false,
            })
          : answer({ error: { message: 'synthetic device missing' } }, 404);
      }
      if (path === '/api/v1/bridge/client/releases')
        return answer({
          releases: [
            {
              platform: 'macos-arm64',
              available: true,
              version: '0.6.0-dev.7',
            },
          ],
        });
      if (path === '/api/v1/workspace/monthly-quota') {
        // A completed turn may still have a read in flight for the old scope.
        // Model the server denying it after a workspace switch, rather than
        // throwing inside Playwright's asynchronous route handler.
        if (url.searchParams.get('workspaceId') !== state.workspace)
          return answer({ error: { code: 'authorization_denied' } }, 403);
        return answer({
          organizationId: org,
          workspaceId: state.workspace,
          userId: state.viewer,
          displayName: 'Synthetic member',
          monthlyTokenLimit: 5000000,
          usedTokens: 2824029,
          remainingTokens: 2175971,
          remainingPercent: 43.51942,
          unknownUsageRuns: 0,
          periodStart: now,
          resetsAt: now,
          observedAt: now,
        });
      }
      if (path === '/api/v1/workspace/readiness') {
        state.readinessRequests++;
        const snapshot = {
          schemaVersion: 1,
          organizationId: org,
          workspaceId: state.workspace,
          viewerId: state.readinessWrongScope ? id(99) : state.viewer,
          sessionId: url.searchParams.get('sessionId'),
          employeeVersionId: id(8),
          observedAt: new Date().toISOString(),
          basis: 'next_task',
          canAdminister: state.canAdminister,
          capabilities: structuredClone(state.capabilities),
        };
        if (state.readinessDelay && url.searchParams.get('sessionId') === A)
          await state.readinessDelay;
        return answer(snapshot, state.readinessError ? 503 : 200);
      }
      if (path === '/api/v1/runtime/cloud-operations')
        return answer({ operations: [] });
      if (path.endsWith('/interactions'))
        return answer(
          {
            runtime: options.queue
              ? {
                  state: 'running',
                  runId: run,
                  turnId: 'native-turn:1',
                  generation: 3,
                  configChecksum: 'queue-test',
                  currentVersionId: id(8),
                  nextVersionId: null,
                }
              : null,
            pendingActions: [],
            inputs: state.inputs,
            runTimings: path.includes(A) ? state.runTimings : [],
          },
          state.timingError ? 503 : 200,
        );
      if (path.endsWith('/timings'))
        return answer(
          { runTimings: path.includes(A) ? state.runTimings : [] },
          state.timingError ? 503 : 200,
        );
      if (path.endsWith('/events')) {
        if (url.searchParams.get('format') === 'json' || !options.running) {
          if (state.eventsDelay) await state.eventsDelay;
          return answer({ events: state.events });
        }
        state.streamRequests++;
        await streamGate;
        return route.fulfill({
          contentType: 'text/event-stream',
          body: (
            state.streamEvents ?? [
              { type: 'assistant.text.delta', payload: { text: report } },
              { type: 'run.succeeded', payload: {} },
            ]
          )
            .map(
              (event, i) =>
                `data: ${JSON.stringify({
                  schemaVersion: 3,
                  eventId: id(200 + i),
                  organizationId: org,
                  workspaceId: workspace,
                  conversationId: null,
                  runId: run,
                  generation: 1,
                  cursor: `${run}:${i + 1}`,
                  sequence: i + 1,
                  harness: 'dsh',
                  occurredAt: now,
                  sourceEvent: null,
                  ...event,
                })}\n\n`,
            )
            .join(''),
        });
      }
      if (path === '/api/dsh-ui/pdf' || path === '/api/dsh-ui/excel') {
        const require = createRequire(resolve('apps/web/package.json'));
        const file = join(
          dirname(
            require.resolve('@deepseek-ai/dsh-client-ui-sidebar-documentpreview/package.json'),
          ),
          `lib/client.${path.endsWith('/excel') ? 'excel' : 'pdf'}.js`,
        );
        return route.fulfill({
          contentType: 'text/javascript',
          body: await readFile(file),
        });
      }
      if (path === '/api/v1/files') {
        if (url.searchParams.get('summary') === '1')
          return answer({
            workspaceId: workspace,
            usedBytes: 2147483648,
            limitBytes: null,
          });
        state.fileReads++;
        if (state.fileDelay) await state.fileDelay;
        return answer({ files: state.files });
      }
      if (path.startsWith('/api/v1/files/') && path.endsWith('/versions'))
        return answer({
          versions: state.items
            .filter(
              (a) =>
                a.version.seriesId ===
                state.items.find((item) => path.includes(item.object.id))
                  ?.version.seriesId,
            )
            .map((a) => a.version),
        });
      if (path.startsWith('/api/v1/files/') && path.endsWith('/preview'))
        return state.files.some((file) => path.includes(file.id))
          ? answer(state.filePreview)
          : answer({ error: { message: '文件已不存在' } }, 404);
      if (path.endsWith('/artifacts')) {
        state.artifactReads++;
        const items = path.includes(A) ? [...state.items] : [];
        if (state.delay && path.includes(A)) await state.delay;
        return answer(
          { artifacts: items, nextCursor: null },
          state.listError ? 503 : 200,
        );
      }
      if (path.includes('/artifacts/')) {
        const a = state.items.find((item) => path.includes(item.id));
        if (!a) return answer({}, 404);
        if (path.endsWith('/content')) {
          const offset = Number(
            new URL(route.request().url()).searchParams.get('offset') ?? 1,
          );
          const contentText = state.artifactTexts[a.id] ?? state.text;
          const lines = contentText.split('\n');
          const page =
            state.textPageLines === null
              ? null
              : lines.slice(offset - 1, offset - 1 + state.textPageLines);
          return answer(
            state.officePreview ?? {
              kind: 'text',
              mediaType: 'text/markdown',
              text: page ? page.join('\n') : contentText,
              ...(page
                ? {
                    offset,
                    lines: page.length,
                    eof: offset + page.length > lines.length,
                  }
                : {}),
            },
            state.contentError ? 503 : 200,
          );
        }
        state.detailReads[a.id] = (state.detailReads[a.id] ?? 0) + 1;
        if (state.detailStatus !== 200)
          return answer(
            { error: { code: 'ARTIFACT_UNAVAILABLE' } },
            state.detailStatus,
          );
        return answer({ artifact: a, feedback: [] });
      }
      if (
        path === `/api/v1/sessions/${A}` &&
        route.request().method() === 'GET'
      ) {
        if (state.historyDelay) await state.historyDelay;
        if (state.historyError)
          return answer(
            {
              error: { code: 'INTERNAL_ERROR', message: 'Session read failed' },
            },
            503,
          );
      }
      if (path === `/api/v1/sessions/${A}` && state.deepLinkDenied)
        return answer({ error: { message: 'Not accessible' } }, 403);
      const listedHistory =
        state.brandContentLaunches.length &&
        path === `/api/v1/sessions/${id(8300)}`
          ? { ...session(id(8300)), title: '内容选题工作' }
          : options.employeeHistory
            ? employeeHistorySessions.find(
                (item) => path === `/api/v1/sessions/${item.id}`,
              )
            : undefined;
      if (
        path === `/api/v1/sessions/${A}` ||
        path === `/api/v1/sessions/${B}` ||
        listedHistory
      )
        return answer({
          history: {
            session: withArchive(
              listedHistory ?? session(path.endsWith(A) ? A : B),
            ),
            queuedMessages: path.endsWith(A) ? state.queue : [],
            messages: path.endsWith(A)
              ? (state.messages ?? [
                  {
                    id: id(20),
                    role: 'assistant',
                    runId: run,
                    status: state.messageStatus,
                    workMethods: state.workMethods,
                    content: {
                      text:
                        state.messageStatus === 'pending' ? '' : state.reply,
                    },
                    createdAt: now,
                  },
                  ...state.queuedStarted,
                ])
              : [],
            contextStatus: {
              percentage: 0,
              pressureTokens: 0,
              thresholdTokens: 40000,
              compactionDue: false,
            },
            nativeContextStatus: null,
          },
        });
      unexpected.push(path);
      return answer({}, 404);
    });
    if (serverTheme) {
      const document = () => {
        const saved = state.preferences[state.viewer]?.appearance;
        // What the page looked like right after the theme scripts, before
        // the app loads and hydrates.
        const firstPaint = `window.firstPaint={theme:document.documentElement.getAttribute('data-theme'),dark:document.body.hasAttribute('data-ds-dark-theme')}`;
        return `<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body style="margin:0"><script>${themeScript}</script><script>${appearanceScript({ choice: saved ?? null, viewer: state.viewer })}</script><script>${firstPaint}</script><div id="root"></div><script src="/app.js"></script></body></html>`;
      };
      if (nativeFixture) {
        nativeDocuments.set(nativeFixture, document);
        const documentOwner = options.failureCleanup?.own(() =>
          nativeDocuments.delete(nativeFixture),
        );
        if (documentOwner?.late) await documentOwner.late;
      } else
        await page.route(
          (url) => url.origin === origin && url.pathname === '/',
          (route) =>
            route.fulfill({
              contentType: 'text/html',
              body: document(),
            }),
        );
    }
    options.failureCleanup?.check();
    await page.goto(
      `${origin}/?session=${options.noSession ? '' : A}${serverTheme ? '&theme=1' : ''}${options.disabled ? '&disabled=1' : ''}${options.taskSuggestions ? '&task-suggestions=1' : ''}${options.localMcp ? '&local-mcp=1' : ''}${options.settingsEntry ? `&settings=${options.settingsEntry}` : ''}`,
    );
    options.failureCleanup?.check();
    await (
      options.startup
        ? page.getByRole('region', { name: '进入工作区', exact: true })
        : page
            .getByRole('textbox', { name: /^给 .+ 的消息$/ })
            .or(page.getByRole('region', { name: 'AI 员工空态', exact: true }))
            .first()
    )
      .waitFor()
      .catch(async (error) => {
        console.error(
          'UI mount',
          errors,
          await page.locator('body').innerText(),
        );
        throw error;
      });
    options.failureCleanup?.check();
    const panel = page.locator('#artifact-workbench:not([aria-hidden="true"])');
    // Dock refresh can hide a retained tab between resolving a role locator
    // and clicking. Resolve the currently visible menu throughout the action.
    const fileMenu = panel
      .locator('button[aria-label="更多文件操作"]:visible')
      .last();
    const entry = page.getByRole('button', { name: /^(?:展开|收起)工作台$/ });
    const result = {
      context,
      page,
      state,
      errors,
      writes,
      unexpected,
      nativeFixture,
      panel,
      entry,
      releaseStream: finishStream,
      releaseStartup,
      finishRun() {
        state.messageStatus = 'completed';
        state.items = [artifact(11)];
        finishStream();
      },
      async fileAction(name: string) {
        const direct = panel.getByRole('button', { name, exact: true }).last();
        if (await direct.count()) {
          await direct.click();
          return;
        }
        await fileMenu.click();
        await page.getByRole('menuitem', { name, exact: true }).click();
      },
      async selectArtifact(n: number) {
        await fileMenu.click();
        await page
          .getByRole('menuitem', { name: '查看所有成果', exact: true })
          .click();
        await panel
          .getByRole('button', { name: `侧栏预览 report-${n}.md`, exact: true })
          .click();
      },
      async reloadList() {
        if ((options.width ?? 1440) <= 760) await entry.click();
        else
          await panel
            .getByRole('button', { name: '刷新文件', exact: true })
            .last()
            .click();
        await panel
          .getByRole('button', { name: '刷新文件', exact: true })
          .last()
          .waitFor();
      },
      async openWorkbench() {
        if ((options.width ?? 1440) <= 760) {
          await entry.click();
          return;
        }
        if ((await panel.count()) === 0) {
          if (state.items.length)
            await page
              .locator('[data-chat-scroll]')
              .getByRole('button', {
                name: `侧栏预览 ${state.items[0]!.version.fileName}`,
                exact: true,
              })
              .click();
          else await entry.click();
        } else if (await fileMenu.count()) {
          return;
        } else if (state.items.length) {
          const name = state.items[0]!.version.fileName;
          const tab = panel.getByRole('tab').filter({ hasText: name }).last();
          if (await tab.count()) await tab.click();
          else
            await panel
              .getByRole('region', { name: '交付成果', exact: true })
              .getByRole('button', {
                name,
                exact: true,
              })
              .click();
        }
      },
      async close() {
        releaseStartup();
        finishStream();
        await context.close();
        if (nativeFixture) nativeDocuments.delete(nativeFixture);
        expect(errors).toEqual([]);
        expect(writes).toEqual([]);
        expect(unexpected).toEqual([]);
      },
    };
    contextOwner?.replace(async () => {
      if (errors.length || writes.length || unexpected.length)
        await options.failureEvidence?.capture({ errors, writes, unexpected });
      await result.close();
    });
    return result;
  }

  async function openNativeChild(
    f: Awaited<ReturnType<typeof fixture>>,
    childId = 'child-a',
  ) {
    await f.page.getByRole('button', { name: /2 个子智能体/ }).click();
    await f.page
      .locator(`[data-child="${childId}"]`)
      .getByRole('button', { name: /在工作台打开/ })
      .click();
    const view = f.panel.locator(`[data-native-subagent-id="${childId}"]`);
    await view.getByLabel('交给子智能体的任务').waitFor();
    return view;
  }

  async function settleWorkbenchMotion(f: Awaited<ReturnType<typeof fixture>>) {
    await f.panel.evaluate(async (panel) => {
      await Promise.all(
        panel.getAnimations().map((animation) => animation.finished),
      );
    });
  }

  it('opens native child tabs from the same directory with no artifacts, isolates same names and stops inactive reads', async () => {
    const f = await fixture({
      disabled: true,
      nativeSubagents: nativeChildSummary(),
      nativeEvents: nativeChildCalls(),
    });
    const connections = () =>
      [...subagentFeed.connections].filter(
        (connection) =>
          connection.fixture === f.nativeFixture && connection.childId,
      );
    try {
      await f.page
        .locator('[data-step-id="tool:native-0"]')
        .waitFor({ state: 'attached' });
      const process = f.page.locator('section[aria-label="工作过程"]').first();
      if ((await process.getAttribute('data-process-open')) === 'false')
        await process.getByRole('button').first().click();
      await f.page
        .getByRole('button', { name: /^查看子智能体 · 2 个智能体/ })
        .click();
      await f.page.getByRole('tree', { name: '子智能体目录' }).waitFor();
      expect(
        await f.page.getByRole('tree', { name: '子智能体目录' }).count(),
      ).toBe(1);
      await f.page
        .locator('[data-child="child-a"]')
        .getByRole('button', { name: /在工作台打开/ })
        .click();
      const first = f.panel.locator('[data-native-subagent-id="child-a"]');
      await expect
        .poll(() => first.innerText())
        .toContain('child-a 获授权的回复');
      expect(f.state.items).toEqual([]);
      await expect
        .poll(() => connections().map((connection) => connection.childId))
        .toEqual(['child-a']);
      const childTabs = f.panel.locator(
        '[role="tab"]:has([data-native-subagent-tab])',
      );
      expect(await childTabs.count()).toBe(1);
      await openNativeChild(f);
      expect(await childTabs.count()).toBe(1);
      await openNativeChild(f, 'child-b');
      expect(await childTabs.count()).toBe(2);
      await expect
        .poll(() => connections().map((connection) => connection.childId))
        .toEqual(['child-b']);
      expect(await first.count()).toBe(0);
      await childTabs.first().click();
      await expect
        .poll(() => connections().map((connection) => connection.childId))
        .toEqual(['child-a']);
      await childTabs
        .first()
        .getByRole('button', { name: '关闭标签', exact: true })
        .click();
      await expect
        .poll(() =>
          connections().some((connection) => connection.childId === 'child-a'),
        )
        .toBe(false);
      await childTabs.first().click();
      await expect
        .poll(() => connections().map((connection) => connection.childId))
        .toEqual(['child-b']);
      const guide = f.panel.getByRole('tab').filter({ hasText: '开始' });
      if (await guide.count()) await guide.click();
      else
        await f.panel
          .getByRole('button', { name: '新建标签页', exact: true })
          .click();
      await expect.poll(() => connections().length).toBe(0);
      await childTabs.first().click();
      await expect.poll(() => connections().length).toBe(1);
      await f.panel
        .getByRole('button', { name: '关闭工作台', exact: true })
        .click();
      await expect.poll(() => connections().length).toBe(0);
      await openNativeChild(f, 'child-b');
      expect(await childTabs.count()).toBe(1);
      const read = f.state.nativeSubagents!;
      read.descendants = read.descendants.map((entry) =>
        entry.id === 'child-b'
          ? {
              kind: 'diagnostic',
              id: entry.id,
              parentId: entry.parentId,
              depth: entry.depth,
              reason: 'identity_mismatch',
            }
          : entry,
      );
      subagentFeed.push(
        f.nativeFixture!,
        { type: 'directory', summary: read },
        null,
        A,
      );
      await expect.poll(() => f.panel.innerText()).toContain('身份校验未通过');
      await expect.poll(() => connections().length).toBe(0);
      expect(await f.panel.innerText()).not.toContain('child-b 自己的任务');
      await f.page.getByText('研究任务 B', { exact: true }).first().click();
      await expect
        .poll(() => f.page.locator('[data-native-subagent-id]').count())
        .toBe(0);
      expect(await f.page.locator('[data-child]').count()).toBe(0);
      expect(f.writes).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it.each([false, true])(
    'fills a cold history generation without changing Dock placement or background reads, floating=%s',
    async (floating) => {
      let releaseTrace!: () => void;
      const eventsDelay = new Promise<void>((resolve) => {
        releaseTrace = resolve;
      });
      const f = await fixture({
        disabled: true,
        nativeSubagents: nativeChildSummary(),
        nativeEvents: nativeChildCalls(),
        eventsDelay,
      });
      const connections = () =>
        [...subagentFeed.connections].filter(
          (connection) =>
            connection.fixture === f.nativeFixture && connection.childId,
        );
      const tabs = f.panel.locator(
        '[role="tab"]:has([data-native-subagent-tab])',
      );
      try {
        await openNativeChild(f);
        await openNativeChild(f, 'child-b');
        const float = async (tab: Locator, x: number, y: number) => {
          await settleWorkbenchMotion(f);
          const box = (await tab.boundingBox())!;
          await f.page.mouse.move(box.x + 12, box.y + box.height / 2);
          await f.page.mouse.down();
          await f.page.mouse.move(x, y, { steps: 10 });
          await f.page.mouse.up();
        };
        const dockPane = f.panel.locator(
          '[data-dockkit-pane]:not([data-dockkit-float]):has([data-dockkit-strip])',
        );
        const guide = dockPane
          .getByRole('tab')
          .filter({ hasText: /^(开始|交付成果)/ });
        const showGuide = async () => {
          expect(await dockPane.count()).toBe(1);
          if (!(await guide.count()))
            await dockPane.locator('[data-dockkit-add-tab]').click();
          await guide.click();
          return guide;
        };
        if (floating) {
          await float(tabs.last(), 120, 160);
          await expect
            .poll(() => f.panel.locator('[data-dockkit-float-grip]').count())
            .toBe(1);
          await float(await showGuide(), 280, 260);
          await expect
            .poll(() => f.panel.locator('[data-dockkit-float-grip]').count())
            .toBe(2);
          await showGuide();
        } else {
          await f.panel
            .getByRole('button', { name: '全屏查看', exact: true })
            .click();
          await f.panel
            .getByRole('button', { name: '并排查看', exact: true })
            .click();
          await expect
            .poll(() => f.panel.locator('[data-dockkit-strip]').count())
            .toBe(2);
        }
        expect(connections()).toEqual([]);
        expect(
          subagentFeed.calls.filter(
            (call) => call.fixture === f.nativeFixture && call.childId,
          ),
        ).toEqual([]);
        const backgroundReads = subagentFeed.calls.filter(
          (call) =>
            call.fixture === f.nativeFixture && call.childId === 'child-a',
        ).length;
        const placement = () =>
          f.panel.evaluate((panel) => ({
            panes: Object.fromEntries(
              [...panel.querySelectorAll<HTMLElement>('[data-dockkit-pane]')]
                .filter((pane) => pane.querySelector('[data-dockkit-strip]'))
                .map((pane) => {
                  const box = pane.getBoundingClientRect();
                  return [
                    pane.dataset.dockkitPane!,
                    {
                      column: pane.dataset.dockkitColumn,
                      rect: [box.x, box.y, box.width, box.height],
                      active: pane.querySelector(
                        '[role="tab"][aria-selected="true"]',
                      )?.textContent,
                      global: pane.hasAttribute('data-dockkit-pane-active'),
                    },
                  ] as const;
                }),
            ),
            floats: [
              ...panel.querySelectorAll<HTMLElement>('[data-dockkit-float]'),
            ]
              .filter((pane) => pane.querySelector('[data-dockkit-float-grip]'))
              .map((pane) => ({
                title: pane.querySelector('[data-dockkit-float-grip]')
                  ?.textContent,
                rect: [
                  pane.style.left,
                  pane.style.top,
                  pane.style.width,
                  pane.style.height,
                ],
                z: pane.style.zIndex || pane.parentElement?.style.order || '',
                global: pane.hasAttribute('data-dockkit-float-active'),
              }))
              .sort((left, right) => Number(left.z) - Number(right.z)),
          }));
        const before = await placement();
        await f.page.evaluate(() => {
          const panel = document.querySelector('#artifact-workbench')!;
          new MutationObserver(() => {
            if (
              !panel.isConnected ||
              panel.getAttribute('aria-hidden') === 'true'
            )
              document.documentElement.dataset.subagentPanelLost = 'true';
          }).observe(panel.parentElement!, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['aria-hidden'],
          });
        });
        releaseTrace();
        await f.page
          .locator('[data-step-id="tool:native-0"]')
          .waitFor({ state: 'attached' });
        await expect.poll(placement).toEqual(pixelGeometry(before));
        await expect
          .poll(() =>
            f.panel.locator('[data-native-subagent-id="child-b"]').innerText(),
          )
          .toContain('child-b 获授权的回复');
        expect(
          await f.panel.locator('[data-native-subagent-id="child-a"]').count(),
        ).toBe(0);
        expect(
          await f.page.evaluate(
            () => document.documentElement.dataset.subagentPanelLost,
          ),
        ).toBeUndefined();
        expect(
          subagentFeed.calls.filter(
            (call) =>
              call.fixture === f.nativeFixture && call.childId === 'child-a',
          ),
        ).toHaveLength(backgroundReads);
        expect(await tabs.count()).toBe(floating ? 1 : 2);
        await expect
          .poll(() => connections().map((connection) => connection.childId))
          .toEqual(['child-b']);
        if (!floating)
          await f.panel
            .getByRole('button', { name: '退出全屏', exact: true })
            .click();
        await openNativeChild(f, 'child-b');
        expect(await tabs.count()).toBe(floating ? 1 : 2);
        expect(await f.panel.locator('[data-dockkit-float-grip]').count()).toBe(
          floating ? 2 : 0,
        );
      } finally {
        releaseTrace();
        await f.close();
      }
    },
  );

  it('keeps delayed prepared history summary-only after its identity becomes canonical', async () => {
    let releaseTrace!: () => void;
    const eventsDelay = new Promise<void>((resolve) => {
      releaseTrace = resolve;
    });
    const value = nativeChildSummary();
    value.root.source = 'prepared';
    value.descendants = value.descendants.map((entry) =>
      entry.kind === 'child'
        ? {
            ...entry,
            running: null,
            observation: { source: 'prepared', cursor: 8 },
          }
        : entry,
    );
    const f = await fixture({
      disabled: true,
      nativeSubagents: value,
      nativeEvents: nativeChildCalls(),
      eventsDelay,
    });
    try {
      const view = await openNativeChild(f);
      expect(await view.innerText()).toContain('child-a 获授权的回复');
      expect(await view.getByText('状态未知', { exact: true }).count()).toBe(1);
      releaseTrace();
      await f.page
        .locator('[data-step-id="tool:native-0"]')
        .waitFor({ state: 'attached' });
      await openNativeChild(f);
      expect(await f.panel.locator('[data-native-subagent-tab]').count()).toBe(
        1,
      );
      expect(
        subagentFeed.calls.filter(
          (call) => call.fixture === f.nativeFixture && call.childId,
        ),
      ).toEqual([]);
    } finally {
      releaseTrace();
      await f.close();
    }
  });

  it.each([false, true])(
    'keeps a persisted canonical float when a cold summary merges, background=%s',
    async (background) => {
      const f = await fixture({
        disabled: true,
        nativeSubagents: nativeChildSummary(),
        nativeEvents: nativeChildCalls(),
      });
      const connections = () =>
        [...subagentFeed.connections].filter(
          (connection) =>
            connection.fixture === f.nativeFixture && connection.childId,
        );
      let releaseTrace = () => {};
      const float = async (tab: Locator, x: number, y: number) => {
        await settleWorkbenchMotion(f);
        const box = (await tab.boundingBox())!;
        await f.page.mouse.move(box.x + 12, box.y + box.height / 2);
        await f.page.mouse.down();
        await f.page.mouse.move(x, y, { steps: 10 });
        await f.page.mouse.up();
      };
      try {
        await f.page
          .locator('[data-step-id="tool:native-0"]')
          .waitFor({ state: 'attached' });
        await openNativeChild(f);
        const tab = f.panel.locator(
          '[role="tab"]:has([data-native-subagent-tab])',
        );
        const canonicalId = (await tab.getAttribute('data-dockkit-tab'))!;
        await float(tab, 120, 160);
        const canonical = f.panel.locator(
          `[data-dockkit-content="${canonicalId}"][data-dockkit-float]`,
        );
        await canonical.waitFor();
        const paneId = await canonical.getAttribute('data-dockkit-float');
        const rect = () =>
          canonical.evaluate((node) => [
            node.style.left,
            node.style.top,
            node.style.width,
            node.style.height,
          ]);
        const beforeRect = await rect();
        f.state.eventsDelay = new Promise<void>((resolve) => {
          releaseTrace = resolve;
        });
        await f.page.reload();
        await f.page.getByRole('textbox', { name: /^给 .+ 的消息$/ }).waitFor();
        await expect.poll(() => connections().length).toBe(0);
        const reads = subagentFeed.calls.filter(
          (call) => call.fixture === f.nativeFixture && call.childId,
        ).length;
        await openNativeChild(f);
        await float(
          f.panel.locator('[role="tab"]:has([data-native-subagent-tab])'),
          280,
          260,
        );
        await expect
          .poll(() => f.panel.locator('[data-dockkit-float-grip]').count())
          .toBe(2);
        if (background)
          await f.panel
            .locator('[data-dockkit-pane]:has([data-dockkit-strip])')
            .getByRole('tab')
            .filter({ hasText: /^(开始|交付成果)/ })
            .click();
        const selection = () =>
          f.panel
            .locator(
              '[data-dockkit-pane][data-dockkit-pane-active],[data-dockkit-float][data-dockkit-float-active]',
            )
            .evaluateAll((nodes) =>
              nodes.map(
                (node) =>
                  node.getAttribute('data-dockkit-float') ??
                  node.getAttribute('data-dockkit-pane'),
              ),
            );
        const beforeSelection = await selection();
        expect(connections()).toEqual([]);
        expect(
          subagentFeed.calls.filter(
            (call) => call.fixture === f.nativeFixture && call.childId,
          ),
        ).toHaveLength(reads);
        releaseTrace();
        await f.page
          .locator('[data-step-id="tool:native-0"]')
          .waitFor({ state: 'attached' });
        await expect
          .poll(() => f.panel.locator('[data-native-subagent-tab]').count())
          .toBe(1);
        expect(await canonical.getAttribute('data-dockkit-float')).toBe(paneId);
        expect(await rect()).toEqual(beforeRect);
        expect(await selection()).toEqual(
          background ? beforeSelection : [paneId],
        );
        expect(await f.panel.locator('[data-dockkit-float-grip]').count()).toBe(
          1,
        );
        await expect
          .poll(() => connections().map((connection) => connection.childId))
          .toEqual(['child-a']);
        const connection = connections()[0]!;
        const knownReads = subagentFeed.calls.filter(
          (call) => call.fixture === f.nativeFixture && call.childId,
        ).length;
        const prepared = f.state.nativeSubagents!;
        prepared.descendants = prepared.descendants.map((entry) =>
          entry.kind === 'child'
            ? {
                ...entry,
                running: null,
                observation: { source: 'prepared', cursor: 9 },
                lastReply: '当前canonical摘要',
              }
            : entry,
        );
        subagentFeed.push(
          f.nativeFixture!,
          { type: 'directory', summary: prepared },
          null,
          A,
        );
        await expect
          .poll(() => canonical.innerText())
          .toContain('当前canonical摘要');
        expect(subagentFeed.connections.has(connection)).toBe(true);
        expect(
          subagentFeed.calls.filter(
            (call) => call.fixture === f.nativeFixture && call.childId,
          ),
        ).toHaveLength(knownReads);
        expect(await rect()).toEqual(beforeRect);
        expect(f.writes).toEqual([]);
      } finally {
        releaseTrace();
        await f.close();
      }
    },
  );

  it('invalidates a known generation when the same Run emits a new native generation', async () => {
    const f = await fixture({
      disabled: true,
      running: true,
      controlledStream: true,
      nativeSubagents: nativeChildSummary(),
    });
    const emit = (event: ChatFlowEventEnvelope) =>
      f.page.evaluate(
        (body) =>
          window.dispatchEvent(
            new CustomEvent('allrice-test-stream', { detail: body }),
          ),
        `data: ${JSON.stringify(event)}\n\n`,
      );
    try {
      await f.page.waitForFunction(
        () => document.documentElement.dataset.streamReady === 'true',
      );
      await emit({
        ...nativeChildCalls()[0]!,
        type: 'harness.native',
        payload: {},
        sourceEvent: {
          id: 'native-ready',
          type: 'request/header',
          occurredAt: now,
          payload: {},
        },
      });
      await openNativeChild(f);
      await expect
        .poll(
          () =>
            [...subagentFeed.connections].filter(
              (connection) =>
                connection.fixture === f.nativeFixture && connection.childId,
            ).length,
        )
        .toBe(1);
      await emit({ ...nativeChildCalls()[1]!, generation: 1 });
      await expect
        .poll(() => f.page.locator('[data-native-subagent-id]').count())
        .toBe(0);
      await expect
        .poll(
          () =>
            [...subagentFeed.connections].filter(
              (connection) =>
                connection.fixture === f.nativeFixture && connection.childId,
            ).length,
        )
        .toBe(0);
    } finally {
      await f.close();
    }
  });

  for (const width of [1440, 1160, 1024, 390, 320])
    for (const appearance of ['light', 'dark'] as const)
      it(`shows the real read-only native Dock tab and return target at ${width}px ${appearance}`, async () => {
        const f = await fixture({
          width,
          appearance,
          touch: width <= 760,
          disabled: true,
          nativeSubagents: nativeChildSummary(),
          nativeEvents: nativeChildCalls(),
        });
        try {
          const view = await openNativeChild(f);
          await settleWorkbenchMotion(f);
          expect(await view.locator('input,textarea,footer').count()).toBe(0);
          expect(
            await view
              .getByRole('button', { name: /停止|发送|Queue|Steer|来源/ })
              .count(),
          ).toBe(0);
          expect(await view.innerText()).not.toContain('tokens');
          const back = f.panel.getByRole('button', {
            name: '返回主对话',
            exact: true,
          });
          expect(await back.count()).toBe(width <= 1100 ? 1 : 0);
          const close = f.panel.locator(
            '[role="tab"]:has([data-native-subagent-tab]) [data-dockkit-tab-close]',
          );
          const strip = (await f.panel
            .locator('[data-dockkit-strip]')
            .boundingBox())!;
          expect(strip.height).toEqual(pixelGeometry(56));
          const closeBox = await close.boundingBox();
          expect(closeBox!.width).toBeGreaterThanOrEqual(
            width <= 760 ? 44 : 32,
          );
          expect(closeBox!.height).toBeGreaterThanOrEqual(
            width <= 760 ? 44 : 32,
          );
          expect(
            Math.abs(
              closeBox!.y + closeBox!.height / 2 - (strip.y + strip.height / 2),
            ),
          ).toBeLessThanOrEqual(1);
          if (width <= 1100) {
            const target = await back.boundingBox();
            expect(target!.width).toEqual(pixelGeometry(44));
            expect(target!.height).toEqual(pixelGeometry(44));
            expect(target!.x).toBeGreaterThanOrEqual(strip.x);
            expect(target!.x + target!.width).toBeLessThanOrEqual(strip.x + 56);
            expect(target!.y).toBeGreaterThanOrEqual(strip.y);
            expect(target!.y + target!.height).toBeLessThanOrEqual(
              strip.y + strip.height,
            );
            expect(
              await back.evaluate((button) => {
                const box = button.getBoundingClientRect();
                return [box.y + box.height / 2, box.bottom - 1].every((y) => {
                  const hit = document.elementFromPoint(
                    box.x + box.width / 2,
                    y,
                  );
                  return hit === button || button.contains(hit);
                });
              }),
            ).toBe(true);
          }
          await mkdir(
            '.local/integration-collection/met245-process-b-screenshots',
            { recursive: true },
          );
          await f.page.screenshot({
            path: `.local/integration-collection/met245-process-b-screenshots/host-${width}-${appearance}.png`,
          });
          if (width <= 1100) {
            await expect
              .poll(
                () =>
                  [...subagentFeed.connections].filter(
                    (connection) =>
                      connection.fixture === f.nativeFixture &&
                      connection.childId,
                  ).length,
              )
              .toBe(1);
            const target = (await back.boundingBox())!;
            if (width <= 760)
              await f.page.touchscreen.tap(
                target.x + target.width / 2,
                target.y + target.height - 1,
              );
            else
              await f.page.mouse.click(
                target.x + target.width / 2,
                target.y + target.height - 1,
              );
            await expect
              .poll(
                () =>
                  [...subagentFeed.connections].filter(
                    (connection) =>
                      connection.fixture === f.nativeFixture &&
                      connection.childId,
                  ).length,
              )
              .toBe(0);
            await openNativeChild(f);
            await settleWorkbenchMotion(f);
            expect(
              await f.panel
                .locator('[role="tab"]:has([data-native-subagent-tab])')
                .count(),
            ).toBe(1);
          }
          if (width > 760) await close.hover();
          expect(
            await close.evaluate((button) => {
              const box = button.getBoundingClientRect();
              const target = document.elementFromPoint(
                box.x + box.width / 2,
                box.bottom - 1,
              );
              return target === button || button.contains(target);
            }),
          ).toBe(true);
          const edge = (await close.boundingBox())!;
          if (width <= 760)
            await f.page.touchscreen.tap(
              edge.x + edge.width / 2,
              edge.y + edge.height - 1,
            );
          else
            await f.page.mouse.click(
              edge.x + edge.width / 2,
              edge.y + edge.height - 1,
            );
          expect(await close.count()).toBe(0);
          await expect
            .poll(
              () =>
                [...subagentFeed.connections].filter(
                  (connection) =>
                    connection.fixture === f.nativeFixture &&
                    connection.childId,
                ).length,
            )
            .toBe(0);
          expect(f.writes).toEqual([]);
        } catch (error) {
          const path = `.local/integration-collection/met245-process-b-screenshots/host-failure-${width}-${appearance}`;
          await mkdir(dirname(path), { recursive: true })
            .then(async () => {
              await writeFile(`${path}.html`, await f.page.content());
              await f.page.screenshot({ path: `${path}.png` });
            })
            .catch((captureError) =>
              console.error('NATIVE_HOST_CAPTURE_FAILED', captureError),
            );
          throw error;
        } finally {
          await f.close();
        }
      });

  it('MET198 desktop start replaces itself with a module, plus follows native guide rules, and terminal stays in Start', async () => {
    const f = await fixture({ employeeDetails: true });
    try {
      const header = f.page.locator('main > section header');
      expect(await header.locator('h1').innerText()).toBe('研究任务 A');
      expect(
        await header
          .getByRole('button', { name: '与 Rice 工作', exact: true })
          .count(),
      ).toBe(0);
      await header
        .getByRole('button', { name: '展开工作台', exact: true })
        .click();
      await f.panel
        .getByRole('button', {
          name: /交付成果.*员工交付的文件和你在对话中上传的文件/,
        })
        .waitFor();
      expect(
        await f.panel
          .getByRole('button', { name: '新建标签页', exact: true })
          .count(),
      ).toBe(0);
      expect(
        await f.panel
          .getByRole('button', { name: '新建终端', exact: true })
          .count(),
      ).toBe(1);
      expect(await header.getByRole('button', { name: /终端/ }).count()).toBe(
        0,
      );
      await f.panel
        .getByRole('button', { name: '新建终端', exact: true })
        .click();
      await f.panel
        .getByRole('status')
        .filter({
          hasText: '安装并连接 AllRice 助手，授权文件夹后即可使用终端。',
        })
        .waitFor();
      await f.panel
        .getByRole('button', { name: '连接电脑', exact: true })
        .click();
      const settings = f.page.getByRole('dialog', {
        name: '设置',
        exact: true,
      });
      await settings
        .getByRole('heading', { name: '连接与管理电脑', exact: true })
        .waitFor();
      await settings
        .getByRole('button', { name: '关闭设置', exact: true })
        .click();
      await expect.poll(() => settings.count()).toBe(0);
      await f.panel
        .getByRole('button', {
          name: /交付成果.*员工交付的文件和你在对话中上传的文件/,
        })
        .click();
      await f.panel
        .getByRole('searchbox', { name: '查找文件', exact: true })
        .waitFor();
      expect(await f.panel.getByRole('tab', { name: /开始/ }).count()).toBe(0);
      expect(
        await f.panel
          .locator(
            '[data-dockkit-add-tab], [data-dockkit-split-button], [data-dockkit-strip-chrome] button',
          )
          .evaluateAll((buttons) =>
            buttons.map((button) => {
              const glyph = button.querySelector('svg')!;
              return {
                target: [
                  button.getBoundingClientRect().width,
                  button.getBoundingClientRect().height,
                ],
                glyph: [
                  glyph.getBoundingClientRect().width,
                  glyph.getBoundingClientRect().height,
                ],
                strokes: [...glyph.children].map(
                  (path) => getComputedStyle(path).strokeWidth,
                ),
              };
            }),
          ),
      ).toEqual(
        Array.from({ length: 4 }, () => ({
          target: pixelGeometry([32, 32]),
          glyph: pixelGeometry([20, 20]),
          strokes: expect.arrayContaining(['1.75px']),
        })),
      );
      await f.panel
        .getByRole('button', { name: '新建标签页', exact: true })
        .click();
      await f.panel.getByRole('tab', { name: /开始/ }).waitFor();
      expect(
        await f.panel
          .getByRole('button', { name: '新建标签页', exact: true })
          .count(),
      ).toBe(0);
      await f.panel.getByRole('tab', { name: /交付成果/ }).click();
      expect(
        await f.panel
          .getByRole('button', { name: '新建标签页', exact: true })
          .count(),
      ).toBe(0);
      await f.panel.getByRole('tab', { name: /交付成果/ }).hover();
      await f.panel
        .getByRole('tab', { name: /交付成果/ })
        .getByRole('button', { name: '关闭标签', exact: true })
        .click();
      await f.panel.getByRole('tab', { name: /开始/ }).waitFor();
      expect(f.errors).toEqual([]);
    } finally {
      await f.close();
    }
  }, 30000);
  it('personal deliverables removes upload, scope, sharing and reference management from the directory', async () => {
    const f = await fixture({ employeeDetails: true });
    try {
      await f.page
        .locator('header')
        .getByRole('button', { name: '交付成果', exact: true })
        .click();
      const directory = f.panel.getByRole('region', {
        name: '交付成果',
        exact: true,
      });
      await directory.getByRole('combobox', { name: '按员工筛选' }).waitFor();
      for (const name of ['上传', '刷新文件列表', '参考资料', '可见范围'])
        expect(
          await directory.getByRole('button', { name, exact: true }).count(),
        ).toBe(0);
      expect(
        await directory.getByRole('combobox', { name: '文件范围' }).count(),
      ).toBe(0);
      expect(
        await directory
          .getByRole('tablist', { name: '文件类型' })
          .getByRole('tab')
          .allTextContents(),
      ).toEqual(['全部', '员工交付', '我的上传', '我的收藏']);
      expect(f.state.workbenchMutations).toEqual([]);
    } finally {
      await f.close();
    }
  });

  async function openOwnerDetails(f: Awaited<ReturnType<typeof fixture>>) {
    const expand = f.page.getByRole('button', {
      name: '展开侧边栏',
      exact: true,
    });
    if (await expand.count()) await expand.click();
    await f.page
      .getByRole('button', { name: '查看Rice详情', exact: true })
      .click();
    const dialog = f.page.getByRole('dialog', {
      name: 'Rice员工详情',
      exact: true,
    });
    await dialog
      .getByRole('region', { name: '基础与人设', exact: true })
      .waitFor();
    return dialog;
  }
  async function expectRetiredTabs(dialog: Locator) {
    for (const name of ['执行要求', '执行流程', '参考资料', '经验积累'])
      expect(await dialog.getByRole('tab', { name, exact: true }).count()).toBe(
        0,
      );
    for (const name of ['AI新增工作场景', /^AI调整/])
      expect(await dialog.getByRole('button', { name }).count()).toBe(0);
    for (const name of [
      '本人 Workflow · 文件与修改记录',
      '本人 Workflow · 目录与读取记录',
    ])
      expect(await dialog.getByText(name, { exact: true }).count()).toBe(0);
  }
  it('MET198 file unread numbers remain scoped while current memory stays independent', async ({
    task,
  }) => {
    const observation: { fixture?: Awaited<ReturnType<typeof fixture>> } = {};
    const evidence: ReturnType<typeof createFailureEvidence> =
      createFailureEvidence({
        file: import.meta.url,
        test: 'MET198 file unread numbers remain scoped while current memory stays independent',
        collect: async () => {
          const f = observation.fixture;
          const snapshot = {
            updateReads: f?.state.updateReads,
            workbenchReads: f?.state.workbenchReads,
            files: f?.state.files,
            errors: f?.errors,
            writes: f?.writes,
            unexpected: f?.unexpected,
          };
          evidence.mark('failure-fixture-state', snapshot);
          return {
            fixture: snapshot,
            browserBaseline:
              f &&
              (await f.page.evaluate(() => ({
                localStorage: Object.fromEntries(
                  Object.keys(localStorage).map((key) => [
                    key,
                    localStorage.getItem(key),
                  ]),
                ),
                headerButtons: Array.from(
                  document.querySelectorAll('main > section header button'),
                ).map((button) => ({
                  text: button.textContent,
                  label: button.getAttribute('aria-label'),
                  pressed: button.getAttribute('aria-pressed'),
                  visible: button.getClientRects().length > 0,
                })),
              }))),
          };
        },
      });
    const cleanup = createFailureCleanup(evidence);
    unreadCleanups.set(task, cleanup);
    onTestFailed(async ({ task }) => {
      await evidence.capture(task.result?.errors);
    });
    evidence.mark('fixture-started');
    const f = await fixture({
      employeeDetails: true,
      failureEvidence: evidence,
      failureCleanup: cleanup,
    });
    cleanup.check();
    observation.fixture = f;
    evidence.mark('baseline-persisted-wait-started');
    // The route counter precedes response consumption and React's unread
    // effect. Refreshing before that effect commits can make the new file
    // become the first baseline instead of an unread addition.
    await expect
      .poll(() =>
        f.page.evaluate(
          (key) => localStorage.getItem(key),
          `allrice:workbench-read:v1:${org}/${workspace}/${user}/files`,
        ),
      )
      .toBe('[]');
    const baselineReads = f.state.updateReads;
    expect(baselineReads).toBeGreaterThan(0);
    evidence.mark('baseline-persisted-observed', {
      updateReads: baselineReads,
    });
    f.state.files.push({
      id: id(9901),
      fileName: '新增文件.txt',
      mediaType: 'text/plain',
      sizeBytes: 12,
      visibility: 'private',
      ownedByMe: true,
      category: 'uploads',
      deliverableVersion: null,
    });
    evidence.mark('fixture-files-mutated', {
      fileId: id(9901),
    });
    await f.page.evaluate(() =>
      window.dispatchEvent(new Event('allrice:workbench-files-changed')),
    );
    evidence.mark('files-changed-dispatched');
    const header = f.page.locator('main > section header');
    evidence.mark('file-unread-badge-wait-started');
    await header
      .getByRole('button', { name: '交付成果，1 项新增', exact: true })
      .waitFor();
    evidence.mark('file-unread-badge-visible');
    expect(f.state.updateReads).toBeGreaterThan(baselineReads);
    expect(
      await header.getByRole('button', { name: /记忆，.*项新增/ }).count(),
    ).toBe(0);
    await header.getByRole('button', { name: '记忆', exact: true }).click();
    await f.page
      .getByRole('region', { name: '个人记忆', exact: true })
      .waitFor();
    evidence.mark('memory-visible');
    expect(
      await header
        .getByRole('button', { name: '交付成果，1 项新增', exact: true })
        .count(),
    ).toBe(1);
    await header
      .getByRole('button', { name: '交付成果，1 项新增', exact: true })
      .click();
    await header
      .getByRole('button', { name: '交付成果', exact: true })
      .waitFor();
    expect(f.state.experienceReads).toBe(0);
    expect(f.writes).toEqual([]);
  }, 30000);

  it('compact workbench opens one session schedule in the existing right detail and tracks actual module selection', async () => {
    const f = await fixture({
      scheduledTasks: [
        recurringTask(9800, B),
        recurringTask(9801, A, 'paused'),
      ],
    });
    try {
      const header = f.page.locator('main > section header');
      await expect
        .poll(() =>
          f.state.scheduledReads.some(
            (r) => !r.sessionId && r.status === 'active',
          ),
        )
        .toBe(true);
      const scheduledRow = f.page.locator(`[data-row-key="session:${B}"]`);
      await scheduledRow
        .getByLabel('有启用中的自动化任务', { exact: true })
        .waitFor();
      expect(
        await header
          .getByRole('button', { name: '当前对话的自动化任务', exact: true })
          .count(),
      ).toBe(0);
      await scheduledRow.click();
      const clock = header.getByRole('button', {
        name: '当前对话的自动化任务',
        exact: true,
      });
      await clock.waitFor();
      await clock.click();
      const detail = f.panel.getByRole('region', {
        name: '自动化任务详情：定时工作 9800',
        exact: true,
      });
      await detail
        .getByRole('textbox', { name: '任务名称', exact: true })
        .waitFor();
      expect(await f.panel.getAttribute('role')).toBe('complementary');
      expect(await f.page.getByRole('dialog').count()).toBe(0);
      expect(await clock.getAttribute('aria-pressed')).toBe('true');
      await clock.click();
      expect(
        await f.panel.getByRole('tab', { name: /定时工作 9800/ }).count(),
      ).toBe(1);
      f.state.files = [
        {
          id: id(9810),
          fileName: '会话附件.md',
          mediaType: 'text/markdown',
          sizeBytes: 20,
          visibility: 'private',
          ownedByMe: true,
          category: 'uploads',
          deliverableVersion: null,
        },
      ];
      const files = header.getByRole('button', {
        name: '交付成果',
        exact: true,
      });
      await files.click();
      await expect.poll(() => files.getAttribute('aria-pressed')).toBe('true');
      expect(await clock.getAttribute('aria-pressed')).toBe('false');
      expect(
        await header
          .getByRole('button', { name: '展开工作台', exact: true })
          .count(),
      ).toBe(0);
      await f.panel
        .getByRole('button', { name: '会话附件.md', exact: true })
        .click();
      await f.panel
        .getByRole('heading', { name: '上传的文件', exact: true })
        .waitFor();
      await expect.poll(() => files.getAttribute('aria-pressed')).toBe('false');
      await f.panel
        .getByRole('button', { name: '关闭工作台', exact: true })
        .click();
      await header
        .getByRole('button', { name: '展开工作台', exact: true })
        .waitFor();
      expect(await clock.getAttribute('aria-pressed')).toBe('false');
      await f.page.locator(`[data-row-key="session:${A}"]`).click();
      await expect.poll(() => clock.count()).toBe(0);
      expect(f.state.workbenchMutations).toEqual([]);
    } finally {
      await f.close();
    }
  }, 30000);

  it('compact workbench scopes multiple active schedules to the current session and reuses its right editor', async () => {
    const f = await fixture({
      scheduledTasks: [
        recurringTask(9820),
        recurringTask(9821),
        recurringTask(9822, A, 'paused'),
        recurringTask(9823, B),
      ],
    });
    try {
      const clock = f.page
        .locator('main > section header')
        .getByRole('button', { name: '当前对话的自动化任务', exact: true });
      await clock.click();
      const tasks = f.panel.getByRole('region', {
        name: '当前对话的自动化任务',
        exact: true,
      });
      await tasks.getByRole('button', { name: /定时工作 9820/ }).waitFor();
      expect(
        await tasks.getByRole('button', { name: /定时工作 9821/ }).count(),
      ).toBe(1);
      expect(
        await tasks
          .getByRole('button', { name: /定时工作 9822|定时工作 9823/ })
          .count(),
      ).toBe(0);
      expect(
        await tasks
          .getByRole('combobox', { name: '筛选员工', exact: true })
          .count(),
      ).toBe(0);
      expect(
        await tasks
          .getByRole('button', { name: '已暂停 / 已结束', exact: true })
          .count(),
      ).toBe(0);
      expect(await f.page.getByRole('dialog').count()).toBe(0);
      expect(
        f.state.scheduledReads.some(
          (r) => r.sessionId === A && r.status === 'active',
        ),
      ).toBe(true);
      await clock.click();
      expect(
        await f.panel
          .getByRole('tab', { name: /^当前对话的自动化任务/ })
          .count(),
      ).toBe(1);
      await tasks.getByRole('button', { name: /定时工作 9821/ }).click();
      await f.panel
        .getByRole('region', {
          name: '自动化任务详情：定时工作 9821',
          exact: true,
        })
        .getByRole('textbox', { name: '工作内容', exact: true })
        .waitFor();
      expect(await f.panel.getAttribute('role')).toBe('complementary');
      expect(await f.page.getByRole('dialog').count()).toBe(0);
      expect(f.state.workbenchMutations).toEqual([]);
    } finally {
      await f.close();
    }
  }, 30000);

  it('compact workbench preserves native live-activity priority over the scheduled-session clock', async () => {
    const scheduledSession = id(600);
    const f = await fixture({
      employeeHistory: true,
      running: true,
      scheduledTasks: [recurringTask(9830, scheduledSession)],
    });
    try {
      const row = f.page.locator(
        `[data-row-key="session:${scheduledSession}"]`,
      );
      await expect.poll(() => f.state.scheduledReads.length).toBeGreaterThan(0);
      await row.waitFor();
      expect(
        await row.getByLabel('有启用中的自动化任务', { exact: true }).count(),
      ).toBe(0);
      expect(await row.innerText()).toContain('进行中');
      f.state.historyRunning = false;
      await f.page.reload();
      await row.getByLabel('有启用中的自动化任务', { exact: true }).waitFor();
      expect(await row.innerText()).not.toContain('进行中');
    } finally {
      await f.close();
    }
  }, 30000);

  it.each([
    ['general', true, 0],
    ['custom', false, 0],
  ] as const)(
    'MET194 hides the content workspace for %s registered=%s',
    async (kind, registered, catalogReads) => {
      const f = await fixture({ brandContent: { kind, registered } });
      try {
        if (catalogReads)
          await expect
            .poll(() => f.state.brandContentCatalogReads.length)
            .toBe(catalogReads);
        await f.page.evaluate(
          () =>
            new Promise<void>((done) =>
              requestAnimationFrame(() => requestAnimationFrame(() => done())),
            ),
        );
        expect(f.state.brandContentCatalogReads).toHaveLength(catalogReads);
        expect(
          await f.page
            .getByRole('button', { name: '内容工作台', exact: true })
            .count(),
        ).toBe(0);
        expect(f.state.brandContentBoardReads).toBe(0);
      } finally {
        await f.close();
      }
    },
    30000,
  );

  it('A6 opens the actual scene directory while retired brand UI stays absent and the draft is preserved', async () => {
    const f = await fixture({
      brandContent: { kind: 'custom', registered: true },
    });
    let confirmations = 0;
    try {
      const composer = f.page.getByRole('textbox', {
        name: '给 内容同事 的消息',
        exact: true,
      });
      await composer.fill('尚未发送的真实草稿应保留');
      f.page.on('dialog', async (dialog) => {
        confirmations++;
        await dialog.accept();
      });
      await f.page.getByRole('button', { name: '能力', exact: true }).click();
      const dialog = f.page.getByRole('region', {
        name: '内容同事 · 能力',
        exact: true,
      });
      await dialog
        .getByRole('heading', { name: '还没有场景', exact: true })
        .waitFor();
      expect(
        await f.page
          .getByRole('region', { name: '内容工作台', exact: true })
          .count(),
      ).toBe(0);
      expect(f.state.brandContentCatalogReads).toEqual([]);
      expect(f.state.brandContentBoardReads).toBe(0);
      expect(f.state.brandContentLaunches).toEqual([]);
      expect(confirmations).toBe(0);
      expect(f.state.messageInputs).toEqual([]);
      expect(f.writes).toEqual([]);
      expect(await composer.inputValue()).toBe('尚未发送的真实草稿应保留');
    } finally {
      await f.close();
    }
  }, 30000);

  it('MET194 hides the prior employee capability body on employee switch and ignores its delayed catalog', async () => {
    const f = await fixture({
      brandContent: { kind: 'custom', registered: true },
    });
    let release = () => {};
    try {
      await f.page
        .locator('[data-row-key="workspace:' + id(7) + '"]')
        .press('ArrowRight');
      const entry = f.page.getByRole('button', {
        name: '能力',
        exact: true,
      });
      await entry.click();
      const dialog = f.page.getByRole('region', {
        name: '内容同事 · 能力',
        exact: true,
      });
      await dialog
        .getByRole('heading', { name: '还没有场景', exact: true })
        .waitFor();
      await f.page
        .getByRole('treeitem', { name: /^研究任务 B/ })
        .dispatchEvent('click');
      await expect.poll(() => dialog.count()).toBe(0);
      const before = f.state.sceneCatalogReads.length;
      f.state.sceneCatalogDelay = new Promise((done) => {
        release = done;
      });
      await f.page.getByRole('treeitem', { name: /^研究任务 A/ }).click();
      await entry.click();
      await expect
        .poll(() => f.state.sceneCatalogReads.length)
        .toBe(before + 1);
      await f.page
        .getByRole('treeitem', { name: /^研究任务 B/ })
        .dispatchEvent('click');
      await expect.poll(() => dialog.count()).toBe(0);
      release();
      f.state.sceneCatalogDelay = null;
      await entry.click();
      const current = f.page.getByRole('region', {
        name: 'Rice · 能力',
        exact: true,
      });
      await current
        .getByRole('heading', { name: '还没有场景', exact: true })
        .waitFor();
      expect(await dialog.count()).toBe(0);
      expect(await current.textContent()).not.toContain('内容同事');
      expect(f.state.sceneCatalogReads.at(-1)!.instanceId).toBe(id(7));
      expect(f.state.brandContentCatalogReads).toEqual([]);
      expect(f.state.brandContentBoardReads).toBe(0);
      expect(f.state.messageInputs).toEqual([]);
    } finally {
      release();
      await f.close();
    }
  }, 30000);

  it('MET194 hides the prior viewer scene directory before accepting a newly authorized catalog', async () => {
    const f = await fixture({
      brandContent: { kind: 'custom', registered: true },
      running: true,
    });
    try {
      const entry = f.page.getByRole('button', {
        name: '能力',
        exact: true,
      });
      await entry.click();
      const dialog = f.page.getByRole('region', {
        name: '内容同事 · 能力',
        exact: true,
      });
      await dialog
        .getByRole('heading', { name: '还没有场景', exact: true })
        .waitFor();
      f.state.viewer = id(50);
      f.finishRun();
      await expect
        .poll(() =>
          dialog
            .getByRole('heading', { name: '还没有场景', exact: true })
            .count(),
        )
        .toBe(0);
      await entry.click();
      await dialog
        .getByRole('region', { name: '工作场景 Workflow', exact: true })
        .getByRole('alert')
        .waitFor();
      expect(
        await dialog
          .getByRole('heading', { name: '还没有场景', exact: true })
          .count(),
      ).toBe(0);
      expect(
        await dialog
          .getByRole('button', { name: '添加场景', exact: true })
          .count(),
      ).toBe(0);
      expect(f.state.sceneCatalogReads.some((r) => r.viewerId === id(50))).toBe(
        true,
      );
      expect(f.state.brandContentCatalogReads).toEqual([]);
      expect(f.state.brandContentBoardReads).toBe(0);
    } finally {
      await f.close();
    }
  }, 30000);

  it('keeps typing and upload clicks responsive with a large JSON preview and preserves its page on hide', async () => {
    const f = await fixture({ technicalArtifacts: true, artifacts: true });
    try {
      const text = JSON.stringify(
        Array.from({ length: 12_000 }, (_, index) => ({
          index,
          field: '合成字段',
        })),
        null,
        2,
      );
      f.state.officePreview = {
        kind: 'text',
        text,
        mediaType: 'application/json',
      };
      f.state.items.unshift({
        ...artifact(12),
        provenance: {
          ...artifact(12).provenance,
          kind: 'project_snapshot' as const,
        },
      });
      await f.reloadList();
      const code = f.panel.locator('code');
      await f.panel.getByRole('navigation', { name: '文本分页' }).waitFor();
      expect(await code.locator('*').count()).toBeLessThan(2500);
      expect((await code.textContent())!.length).toBeLessThan(16_001);
      await f.panel
        .getByRole('button', { name: '下一页', exact: true })
        .click();
      const secondPage = await code.textContent();
      // Detect accidental formatting of the large document during unrelated input.
      await f.page.evaluate((text) => {
        const parse = JSON.parse;
        Reflect.set(window, 'previewReformats', 0);
        JSON.parse = (...args) => {
          if (args[0] === text)
            Reflect.set(
              window,
              'previewReformats',
              Number(Reflect.get(window, 'previewReformats')) + 1,
            );
          return parse(...args);
        };
      }, text);
      const input = f.page.getByRole('textbox', { name: '给 Rice 的消息' });
      const ascii = 'AllRice typing 123, '.repeat(8);
      await input.pressSequentially(ascii);
      expect(await input.inputValue()).toBe(ascii);
      const cdp = await f.context.newCDPSession(f.page);
      await cdp.send('Input.insertText', {
        text: '中文输入测试，继续分析数据。',
      });
      await cdp.detach();
      const draft = ascii + '中文输入测试，继续分析数据。';
      expect(await input.inputValue()).toBe(draft);
      await input.dispatchEvent('compositionstart');
      await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
      await input.dispatchEvent('compositionend');
      expect(f.writes).toEqual([]);
      await f.page
        .getByRole('button', { name: '添加文件', exact: true })
        .click();
      await f.page.keyboard.press('Escape');
      expect(await input.inputValue()).toBe(draft);
      expect(await code.textContent()).toBe(secondPage);
      expect(
        await f.page.evaluate(() => Reflect.get(window, 'previewReformats')),
      ).toBe(0);
      await f.panel
        .getByRole('button', { name: '关闭工作台', exact: true })
        .click();
      expect(await f.page.locator('#artifact-workbench code').count()).toBe(0);
      await f.openWorkbench();
      await expect.poll(() => code.textContent()).toBe(secondPage);
      expect(await input.inputValue()).toBe(draft);
      expect(
        await f.panel.getByRole('link', { name: '下载', exact: true }).count(),
      ).toBeGreaterThan(0);
      let submitted: { text: string } | undefined;
      await f.page.route('**/api/v1/sessions/*/messages?*', (route) => {
        submitted = route.request().postDataJSON();
        return route.fulfill({
          status: 503,
          json: { error: 'temporary failure' },
        });
      });
      await f.page.getByRole('button', { name: '发送', exact: true }).click();
      await expect.poll(() => submitted?.text).toBe(draft.trim());
      await expect.poll(() => input.inputValue()).toBe(draft.trim());
      expect(await input.isEnabled()).toBe(true);
    } finally {
      await f.close();
    }
  }, 30_000);

  it.each(['failed', 'slow'] as const)(
    'workspace startup recovers from a %s request without an endless loading screen',
    async (startup) => {
      const f = await fixture({ startup });
      try {
        const retry = f.page.getByRole('button', {
          name: '重新连接',
          exact: true,
        });
        if (startup === 'failed') {
          await f.page
            .getByRole('alert')
            .filter({ hasText: '暂时无法进入工作区' })
            .waitFor();
          f.state.startupFailure = false;
          await retry.click();
        } else {
          expect(await retry.count()).toBe(0);
          await f.page.clock.runFor(15_000);
          await f.page
            .getByRole('status')
            .filter({ hasText: '连接用时较长' })
            .waitFor();
          expect(await retry.isVisible()).toBe(true);
          // A delayed response can still finish without a reload or duplicate task.
          f.releaseStartup();
        }
        await f.page.getByRole('textbox', { name: /^给 .+ 的消息$/ }).waitFor();
        expect(
          await f.page.getByRole('region', { name: '进入工作区' }).count(),
        ).toBe(0);
        expect(f.errors).toEqual([]);
        expect(f.writes).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );

  it.each([403, 409])(
    'opens personal Workflow audit from a historical sidebar instance when current details return %s',
    async (currentStatus) => {
      const f = await fixture({ employeeCount: 2, employeeHistory: true });
      const historicalId = id(6799),
        historicalSessionId = id(6750);
      const source = employeeDetailsFixture().profile.source;
      const archivedResponse = employeeHubErrorResponse(
        new EmployeeInstanceError('instance_archived'),
      );
      const archivedError = await archivedResponse.json();
      const historical = EmployeeInstanceSchema.parse({
        id: historicalId,
        assignmentId: id(99),
        organizationId: org,
        workspaceId: workspace,
        ownerId: user,
        kind: 'custom',
        revision: 2,
        profile: { name: '旧员工' },
        creationSource: source,
        source,
        createdAt: now,
        updatedAt: now,
        archivedAt: currentStatus === 409 ? now : null,
      });
      const reads: string[] = [];
      try {
        f.state.sessionEdits.set(historicalSessionId, {
          employeeInstanceId: historicalId,
        });
        await f.page.route(
          `**/api/v1/employee-instances/${historicalId}/content?*`,
          (route) =>
            route.fulfill({
              status: currentStatus,
              json:
                currentStatus === 409
                  ? archivedError
                  : { error: { message: 'Current details unavailable' } },
            }),
        );
        await f.page.route(
          `**/api/v1/employee-instances/${historicalId}?*`,
          (route) => route.fulfill({ json: { instance: historical } }),
        );
        await f.page.route(
          `**/api/v1/employee-instances/${historicalId}/scene-skills?*`,
          (route) =>
            route.fulfill({
              status: currentStatus,
              json:
                currentStatus === 409
                  ? archivedError
                  : { error: { message: 'Current content unavailable' } },
            }),
        );
        for (const catalog of ['skills', 'modules'] as const) {
          await f.page.route(
            `**/api/v1/employee-instances/${historicalId}/${catalog}?*`,
            (route) => {
              const request = route.request();
              if (request.method() !== 'GET') return route.fallback();
              const url = new URL(request.url());
              expect(url.pathname).toBe(
                `/api/v1/employee-instances/${historicalId}/${catalog}`,
              );
              expect([...url.searchParams.keys()]).toEqual(['workspaceId']);
              expect(url.searchParams.get('workspaceId')).toBe(workspace);
              expect(request.headers()['x-allrice-organization-id']).toBe(org);
              expect(request.headers()['x-allrice-workspace-id']).toBe(
                workspace,
              );
              expect(historical.ownerId).toBe(f.state.viewer);
              return route.fulfill({
                status: currentStatus,
                json:
                  currentStatus === 409
                    ? archivedError
                    : { error: { message: 'Current content unavailable' } },
              });
            },
          );
        }
        await f.page.route(
          `**/api/v1/employee-instances/${historicalId}/scene-skills/reads?*`,
          (route) => {
            reads.push(route.request().url());
            return route.fulfill({
              json: {
                instanceId: historicalId,
                runs: [
                  {
                    runId: id(6798),
                    sessionId: historicalSessionId,
                    messageId: id(6797),
                    createdAt: now,
                    status: 'failed',
                    error: {
                      code: 'EMPLOYEE_CONTENT_UNAVAILABLE',
                      message:
                        '工作要求或其引用资料已失效，请确认当前版本后重新发起任务。',
                    },
                    reads: [],
                  },
                ],
                nextCursor: null,
              },
            });
          },
        );
        await f.page.reload();
        const sidebar = f.page.locator('#chat-sidebar');
        await sidebar.getByText('旧员工（已撤回）', { exact: true }).waitFor();
        await sidebar
          .getByRole('button', {
            name: '查看旧员工（已撤回）详情',
            exact: true,
          })
          .click();
        const dialog = f.page.getByRole('dialog');
        await dialog
          .getByText('本人 Workflow · 目录与读取记录', { exact: true })
          .click();
        await dialog
          .getByText('这次工作没有已提交的 Workflow 读取记录。', {
            exact: true,
          })
          .waitFor();
        expect(reads).toHaveLength(1);
        expect(reads[0]).toContain(historicalId);
        expect(
          await dialog
            .getByRole('link', { name: '回到原工作记录', exact: true })
            .getAttribute('href'),
        ).toBe(`/chatflow?session=${historicalSessionId}#message-${id(6797)}`);
        expect(
          await dialog
            .getByText('本人 Workflow · 文件与修改记录', { exact: true })
            .count(),
        ).toBe(0);
        expect(
          await dialog
            .getByRole('button', { name: '编辑员工', exact: true })
            .count(),
        ).toBe(0);
        expect(f.writes).toEqual([]);
        expect(f.errors).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );

  it.each([
    { width: 1440, disabled: false },
    { width: 390, disabled: false },
    { width: 390, disabled: true },
  ])(
    'opens R4 source from the real conversation entry (%o)',
    async ({ width, disabled }) => {
      const checksum = `sha256:${'a'.repeat(64)}`;
      const citation: NonNullable<Message['content']['citations']>[number] = {
        type: 'reference',
        id: id(9651),
        label: '产品图/主图.png',
        referenceLabel: 'R1',
        reference: {
          sourceId: id(9652),
          revisionId: id(9653),
          revision: 1,
          fileName: '秋冬新品资料.zip',
          purpose: '',
          digest: checksum,
          checksum,
          ownership: { scope: 'company', organizationId: org },
        },
        locator: {
          kind: 'image',
          sourceChecksum: checksum,
          image: {
            attachmentId: checksum,
            mediaType: 'image/png',
            bytes: 100,
            width: 20,
            height: 20,
          },
          member: {
            entryId: `entry:${checksum}`,
            path: '产品图/主图.png',
            checksum,
            sizeBytes: 100,
            mediaType: 'image/png',
          },
        },
      };
      const f = await fixture({
        width,
        disabled,
        initialMessages: [
          {
            id: id(9654),
            role: 'assistant',
            runId: run,
            status: 'completed',
            createdAt: now,
            content: {
              text: '这张图的来源保留在这里。',
              citations: [citation],
            },
          },
        ],
      });
      const reads: string[] = [];
      try {
        f.page.on('request', (request) => {
          if (/\/api\/v1\/(references|files)\//.test(request.url()))
            reads.push(request.url());
        });
        await f.page
          .getByRole('button', { name: '[R1] 产品图/主图.png', exact: true })
          .click();
        const panel = f.page.getByRole('region', {
          name: '引用来源',
          exact: true,
        });
        await panel.waitFor();
        expect(await panel.textContent()).toContain('秋冬新品资料.zip');
        expect(await panel.textContent()).toContain('产品图/主图.png');
        expect(await panel.textContent()).toContain('ZIP 内文件 · 图片');
        expect(reads).toEqual([]);
        await f.page
          .getByRole('button', { name: '关闭工作台', exact: true })
          .click();
        await panel.waitFor({ state: 'hidden' });
        const [history] = await Promise.all([
          f.page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === `/api/v1/sessions/${B}`,
          ),
          f.page.goto(f.page.url().replace(A, B)),
        ]);
        await history.finished();
        await f.page.getByRole('textbox', { name: /^给 .+ 的消息$/ }).waitFor();
        expect(
          await f.page
            .getByRole('button', { name: '[R1] 产品图/主图.png', exact: true })
            .count(),
        ).toBe(0);
        expect(f.errors).toEqual([]);
      } finally {
        await f.close();
      }
    },
    30_000,
  );

  it.each([
    { width: 1440, appearance: 'light' as const },
    { width: 1440, appearance: 'dark' as const },
    { width: 390, appearance: 'light' as const },
    { width: 390, appearance: 'dark' as const },
  ])(
    'shows R4 read errors and retains historical sources after lost access (%o)',
    async ({ width, appearance }) => {
      const screenshots = '.local/integration-collection/r4c-read-errors';
      await mkdir(screenshots, { recursive: true });
      for (const scenario of referenceReadFailureFixtures) {
        const checksum = `sha256:${'a'.repeat(64)}`;
        const historical: Message = {
          id: id(9680),
          role: 'assistant',
          runId: null,
          status: 'completed',
          createdAt: now,
          content: {
            text: '此前已读取的目录仍保留在这段对话里。',
            citations: [
              {
                type: 'reference',
                id: id(9681),
                label: '秋冬新品资料.zip',
                referenceLabel: 'R1',
                reference: {
                  sourceId: id(9682),
                  revisionId: id(9683),
                  revision: 1,
                  fileName: '秋冬新品资料.zip',
                  purpose: '',
                  checksum,
                  digest: checksum,
                  ownership: { scope: 'company', organizationId: org },
                },
                locator: {
                  kind: 'archive_directory',
                  directoryChecksum: checksum,
                  pageChecksum: checksum,
                  startEntryIndex: 0,
                  endEntryIndex: 4,
                  totalEntries: 4,
                },
              },
            ],
          },
        };
        const callId = `r4-${scenario.scene}`;
        const events: ChatFlowEventEnvelope[] = (
          ['tool.started', 'tool.failed'] as const
        ).map((type, index) => ({
          schemaVersion: 3,
          eventId: id(9690 + index),
          organizationId: org,
          workspaceId: workspace,
          conversationId: A,
          runId: run,
          generation: 1,
          cursor: `${run}:${index + 1}`,
          sequence: index + 1,
          harness: 'dsh',
          type,
          occurredAt: now,
          sourceEvent: {
            id: `dsh:${index + 1}`,
            type: index ? 'tool/result' : 'tool/call',
            occurredAt: now,
            payload: {
              name: scenario.tool,
              callId,
              ...(index
                ? { referenceReadError: referenceReadErrorFixture(scenario) }
                : {}),
            },
          },
          payload: {
            name: scenario.tool,
            toolCallId: callId,
            ...(index ? { summary: '工具执行失败' } : {}),
          },
        }));
        const f = await fixture({
          width,
          appearance,
          nativeEvents: events,
          initialMessages: [
            ...(scenario.scene === 'unavailable' ? [historical] : []),
            {
              id: id(9684),
              role: 'user',
              runId: null,
              status: 'completed',
              createdAt: now,
              content: { text: '请读取这份资料。' },
            },
            {
              id: id(9685),
              role: 'assistant',
              runId: run,
              status: 'completed',
              createdAt: now,
              content: { text: '本次读取未取得新内容。' },
            },
          ],
        });
        const reads: string[] = [];
        f.page.on('request', (request) => {
          if (/\/api\/v1\/(references|files)\//.test(request.url()))
            reads.push(request.url());
        });
        try {
          const reply = f.page.locator(`#message-${id(9685)}`);
          const process = reply
            .getByRole('region', { name: '工作过程', exact: true })
            .getByRole('button')
            .first();
          if ((await process.getAttribute('aria-expanded')) !== 'true')
            await process.click();
          const step = reply.locator(`[data-step-id="tool:${callId}"]`);
          await step.getByText(scenario.expected, { exact: true }).waitFor();
          expect(await step.getAttribute('data-failed')).toBe('true');
          expect(
            await reply.locator('[aria-label="参考资料来源"]').count(),
          ).toBe(0);
          expect(await step.innerText()).not.toMatch(
            /REFERENCE_|archive_crc|image_pixels|自动重试/,
          );
          expect(
            await step.evaluate(
              (node) => node.scrollWidth <= node.clientWidth + 1,
            ),
          ).toBe(true);
          const composer = f.page.getByRole('textbox', {
            name: /^给 .+ 的消息$/,
          });
          expect(await composer.isEditable()).toBe(true);
          await f.page.screenshot({
            path: `${screenshots}/${width}-${appearance}-${scenario.scene}.png`,
          });
          if (scenario.scene === 'unavailable') {
            const oldSource = f.page.getByRole('button', {
              name: '[R1] 秋冬新品资料.zip',
              exact: true,
            });
            await oldSource.click();
            const source = f.page.getByRole('region', {
              name: '引用来源',
              exact: true,
            });
            await source.waitFor();
            expect(await source.innerText()).toContain(
              '目录第 1–4 项，共 4 项',
            );
            expect(await source.locator('img,a[download]').count()).toBe(0);
            await f.page
              .getByRole('button', { name: '关闭工作台', exact: true })
              .click();
            await composer.fill('请继续讨论刚才的结论。');
            await f.page
              .getByRole('button', { name: '发送', exact: true })
              .click();
            await expect.poll(() => f.state.messageInputs.length).toBe(1);
            expect(f.state.messageInputs[0]?.text).toBe(
              '请继续讨论刚才的结论。',
            );
            expect(
              f.state.messageInputs[0]?.referenceRevisionIds,
            ).toBeUndefined();
          }
          expect(reads).toEqual([]);
        } finally {
          await f.close();
        }
      }
    },
    90_000,
  );

  it('displays a live R4 failed call from SSE without creating a successful citation', async () => {
    const scenario = referenceReadFailureFixtures[2];
    const f = await fixture({ running: true, controlledStream: true });
    try {
      await expect
        .poll(() =>
          f.page.evaluate(() => document.documentElement.dataset.streamReady),
        )
        .toBe('true');
      const events: ChatFlowEventEnvelope[] = [
        {
          type: 'tool.started' as const,
          payload: { name: scenario.tool, toolCallId: 'live-r4' },
        },
        {
          type: 'tool.failed' as const,
          payload: {
            name: scenario.tool,
            toolCallId: 'live-r4',
            summary: '工具执行失败',
          },
        },
      ].map((row, index) => ({
        schemaVersion: 3,
        eventId: id(9695 + index),
        organizationId: org,
        workspaceId: workspace,
        conversationId: A,
        runId: run,
        generation: 1,
        cursor: `${run}:${index + 1}`,
        sequence: index + 1,
        harness: 'dsh',
        occurredAt: now,
        ...row,
        sourceEvent: {
          id: `dsh:${index + 1}`,
          type: index ? 'tool/result' : 'tool/call',
          occurredAt: now,
          payload: {
            name: scenario.tool,
            callId: 'live-r4',
            ...(index
              ? { referenceReadError: referenceReadErrorFixture(scenario) }
              : {}),
          },
        },
      }));
      await f.page.evaluate((events) => {
        for (const event of events)
          window.dispatchEvent(
            new CustomEvent('allrice-test-stream', {
              detail: `data: ${JSON.stringify(event)}\n\n`,
            }),
          );
      }, events);
      const process = f.page
        .getByRole('region', { name: '工作过程', exact: true })
        .getByRole('button')
        .first();
      if ((await process.getAttribute('aria-expanded')) !== 'true')
        await process.click();
      await f.page
        .locator('[data-step-id="tool:live-r4"]')
        .getByText(scenario.expected, { exact: true })
        .waitFor();
      expect(await f.page.locator('[aria-label="参考资料来源"]').count()).toBe(
        0,
      );
      expect(f.state.messageInputs).toEqual([]);
    } finally {
      await f.close();
    }
  }, 30_000);

  it.each([1440, 390])(
    'expands native work process downward from the clicked header at %ipx',
    async (width) => {
      const f = await fixture({
        width,
        touch: width < 760,
        streamingOutput: true,
      });
      const operations = Array.from({ length: 4 }, (_, index) => ({
        nativeCallId: `lookup-${index}`,
        snapshot: {
          status: 'succeeded',
          binding: {
            action: 'cloud.mcp.call',
            task: operationTask(),
            attempt: { operationId: id(8950 + index), generation: 1 },
          },
        },
        enabled: true,
        mcpAuthorization: { available: true, reason: 'available' },
        proposal: {
          kind: 'mcp',
          endpoint: 'https://example.test/mcp',
          tool: 'mcp__app__list_pull_requests',
          arguments: {},
          risk: 'read',
        },
        approval: null,
        result: null,
      }));
      try {
        f.state.preferences[user]!.transcriptView = 'standard';
        f.state.messages = navigationHistory(2);
        f.state.messages.at(-1)!.runId = run;
        f.state.messages.at(-1)!.content.text = '核对完成。';
        f.state.events = operations.map((operation, index) => ({
          schemaVersion: 3,
          eventId: id(8960 + index),
          organizationId: org,
          workspaceId: workspace,
          conversationId: A,
          runId: run,
          generation: 1,
          sequence: index + 1,
          cursor: `${run}:${index + 1}`,
          harness: 'dsh',
          occurredAt: now,
          sourceEvent: null,
          type: 'tool.completed',
          payload: {
            toolCallId: operation.nativeCallId,
            name: 'cloud.mcp.call',
          },
        }));
        await f.page.route('**/api/v1/runtime/cloud-operations?**', (route) =>
          route.fulfill({
            json: {
              operations:
                new URL(route.request().url()).searchParams.get('runId') === run
                  ? operations
                  : [],
            },
          }),
        );
        await f.page.route('**/api/v1/runs/*/events?**', (route) =>
          route.fulfill({
            json: {
              events:
                new URL(route.request().url()).pathname.split('/').at(-2) ===
                run
                  ? f.state.events
                  : [],
            },
          }),
        );
        await f.page.reload();
        if (width < 760) {
          const hide = f.page.getByRole('button', {
            name: '收起侧边栏',
            exact: true,
          });
          if (await hide.isVisible()) await hide.click();
        }
        const owner = f.page.locator(`#message-${id(2003)}`);
        const process = owner.getByRole('region', {
          name: '工作过程',
          exact: true,
        });
        const header = process.getByRole('button', {
          name: '已完成',
          exact: true,
        });
        const processBody = process.locator('..');
        const steps = processBody.locator('[data-step-id^="tool:lookup-"]');
        const tools = processBody.getByRole('button', { name: '已调用工具' });
        const scroll = f.page.locator('[data-conversation-scroll]');
        await header.waitFor();
        expect(await header.getAttribute('aria-expanded')).toBe('false');
        const settle = () =>
          f.page.evaluate(
            () =>
              new Promise<void>((resolve) =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => resolve()),
                ),
              ),
          );
        const geometry = async () => ({
          top: (await header.boundingBox())!.y,
          scroll: await scroll.evaluate((node) => node.scrollTop),
        });
        for (const input of ['pointer', 'keyboard'] as const) {
          await scroll.evaluate((node) => {
            node.scrollTop = node.scrollHeight;
            node.dispatchEvent(new Event('scroll'));
          });
          await settle();
          if (input === 'keyboard')
            await header.evaluate((node) =>
              node.focus({ preventScroll: true }),
            );
          const before = await geometry();
          if (input === 'keyboard') await header.press('Enter');
          else if (width < 760)
            await header.getByText('已完成', { exact: true }).tap();
          else await header.getByText('已完成', { exact: true }).click();
          await tools.waitFor();
          await settle();
          const after = await geometry();
          expect(Math.abs(after.top - before.top)).toBeLessThan(2);
          expect(Math.abs(after.scroll - before.scroll)).toBeLessThan(2);
          expect((await tools.boundingBox())!.y).toBeGreaterThan(after.top);
          expect(await process.locator('[data-work-reply]').count()).toBe(0);
          const toolsTop = (await tools.boundingBox())!.y;
          await tools.click();
          await processBody.getByRole('list', { name: '工作步骤' }).waitFor();
          expect(await steps.count()).toBe(4);
          for (const operation of operations) {
            expect(
              await processBody
                .locator(`[data-step-id="tool:${operation.nativeCallId}"]`)
                .count(),
            ).toBe(1);
            expect(
              await processBody
                .locator(
                  `[data-step-id="operation:cloud:${operation.snapshot.binding.attempt.operationId}"]`,
                )
                .count(),
            ).toBe(0);
          }
          expect(
            (await processBody.locator('[data-work-reply]').boundingBox())!.y,
          ).toBeGreaterThan((await steps.last().boundingBox())!.y);
          expect(await processBody.locator('[id^="operation-"]').count()).toBe(
            0,
          );
          await settle();
          expect(
            Math.abs((await tools.boundingBox())!.y - toolsTop),
          ).toBeLessThan(2);
          await tools.click();
          await header.press('Space');
          await settle();
          expect(Math.abs((await geometry()).top - before.top)).toBeLessThan(2);
        }
        expect(f.errors).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );

  it.each([1440, 390])(
    'expands tool details downward without moving the clicked header at %ipx',
    async (width) => {
      let diagnostics:
        Awaited<ReturnType<typeof observeScrollDiagnostics>> | undefined;
      const observed: { fixture?: Awaited<ReturnType<typeof fixture>> } = {};
      let phase = 'fixture',
        inputPhase = 'setup',
        lastTrace: unknown;
      let originalFailure: unknown;
      const measurements: unknown[] = [];
      const readTrace = async () => {
        if (observed.fixture && !observed.fixture.page.isClosed())
          lastTrace = await observed.fixture.page.evaluate(() =>
            Reflect.get(window, '__allriceToolHeaderDiagnostic')?.dump(),
          );
        return lastTrace;
      };
      const evidence = createFailureEvidence({
        file: import.meta.url,
        test: `tool header position at ${width}px`,
        // Live reads stay inside the helper's existing 2000ms best-effort capture.
        collect: async () => ({
          width,
          phase,
          inputPhase,
          trace: await readTrace(),
          scrollDiagnostics: await diagnostics?.read(),
        }),
      });
      const saveTrace = async (stage: string) => {
        try {
          const directory = resolve('.local/quality');
          // Persist local evidence before the helper's bounded live capture.
          // A stalled renderer must not block this write or fixture cleanup.
          await mkdir(directory, { recursive: true });
          await writeFile(
            join(directory, `tool-header-diagnostic-${width}.json`),
            JSON.stringify(
              {
                width,
                stage,
                phase,
                inputPhase,
                trace: lastTrace,
                measurements,
                originalFailure:
                  originalFailure instanceof Error
                    ? {
                        message: originalFailure.message,
                        stack: originalFailure.stack,
                      }
                    : originalFailure,
                resultAuthority:
                  'Original Vitest/native reporter; this record does not override a result',
              },
              null,
              2,
            ),
          );
        } catch (error) {
          console.error('TOOL_HEADER_DIAGNOSTIC_WRITE_FAILED', error);
        }
      };
      onTestFailed(async ({ task }) => {
        originalFailure ??= task.result?.errors;
        await saveTrace('failed-hook');
        await evidence.capture(task.result?.errors);
      });
      const f = await fixture({
        width,
        touch: width < 760,
        streamingOutput: false,
        failureEvidence: evidence,
      });
      observed.fixture = f;
      const operations = Array.from({ length: 5 }, (_, index) => ({
        snapshot: {
          status: 'succeeded',
          binding: {
            action: 'cloud.mcp.call',
            task: operationTask(),
            attempt: { operationId: id(8900 + index) },
          },
        },
        enabled: true,
        mcpAuthorization: { available: true, reason: 'available' },
        proposal: {
          kind: 'mcp',
          endpoint: 'https://example.test/mcp',
          tool: 'mcp__app__list_pull_requests',
          arguments: { query: 'Existing work' },
          risk: 'read',
        },
        approval: null,
        result: {
          code: 'completed',
          output: 'Existing tool result\n'.repeat(100),
          trusted: false,
        },
      }));
      try {
        f.state.messages = navigationHistory(2);
        f.state.messages.at(-1)!.runId = run;
        f.state.messages.at(-1)!.content.text = '查询完成。';
        await f.page.route('**/api/v1/runtime/cloud-operations?**', (route) =>
          route.fulfill({
            json: {
              operations:
                new URL(route.request().url()).searchParams.get('runId') === run
                  ? operations
                  : [],
            },
          }),
        );
        await f.page.reload();
        if (width < 760) {
          const hide = f.page.getByRole('button', {
            name: '收起侧边栏',
            exact: true,
          });
          if (await hide.isVisible()) await hide.click();
        }
        const scroll = f.page.locator('[data-conversation-scroll]');
        const process = f.page
          .getByRole('region', { name: '工作过程', exact: true })
          .last();
        await process.locator('[data-disclosure-row]').first().click();
        const card = f.page.locator(
          `[data-step-id="operation:cloud:${id(8900)}"]`,
        );
        const next = f.page.locator(
          `[data-step-id="operation:cloud:${id(8901)}"]`,
        );
        const header = card.locator('[data-disclosure-header]');
        const toggle = header.getByRole('button');
        await toggle.waitFor();
        diagnostics = await observeScrollDiagnostics(header);
        // Finish the frame's layout motion before recording the reading baseline.
        await f.page.locator('main').evaluate(async (frame) => {
          await Promise.all(
            frame.getAnimations().map((animation) => animation.finished),
          );
        });
        await scroll.evaluate(
          (node, ids) => {
            // Read-only observers: no extra frame, scroll, focus or input action.
            const rows: unknown[] = [];
            let dropped = 0,
              phase = 'installed',
              input = 'setup';
            const first = node.querySelector<HTMLElement>(
              `[data-step-id="${ids.first}"]`,
            );
            const next = node.querySelector<HTMLElement>(
              `[data-step-id="${ids.next}"]`,
            );
            const header = first?.querySelector<HTMLElement>(
              '[data-disclosure-header]',
            );
            const ports = [
              node,
              ...node.querySelectorAll<HTMLElement>(
                '[data-process-scrollport]',
              ),
            ];
            const rect = (element: Element | null | undefined) =>
              element?.getBoundingClientRect().toJSON();
            const identity = (element: EventTarget | null) =>
              element instanceof Element
                ? {
                    tag: element.tagName,
                    id: element.id,
                    step: element
                      .closest('[data-step-id]')
                      ?.getAttribute('data-step-id'),
                    disclosure: element.hasAttribute('data-disclosure-row'),
                  }
                : String(element);
            const record = (kind: string, event?: Event) => {
              if (rows.length === 512) {
                rows.shift();
                dropped++;
              }
              rows.push({
                time: performance.now(),
                kind,
                phase,
                input,
                target: identity(event?.target ?? null),
                active: identity(document.activeElement),
                key: event instanceof KeyboardEvent ? event.key : undefined,
                header: rect(header),
                card: rect(first),
                next: rect(next),
                windowScrollY: window.scrollY,
                fonts: document.fonts.status,
                ports: ports.map((port) => ({
                  rect: rect(port),
                  scrollTop: port.scrollTop,
                  clientHeight: port.clientHeight,
                  scrollHeight: port.scrollHeight,
                  overflowY: getComputedStyle(port).overflowY,
                })),
              });
            };
            for (const type of [
              'pointerdown',
              'click',
              'keydown',
              'focusin',
              'focusout',
              'scroll',
            ])
              for (const capture of [true, false])
                document.addEventListener(
                  type,
                  (event) => {
                    if (
                      event.target === document ||
                      (event.target instanceof Node &&
                        node.contains(event.target))
                    )
                      record(
                        `${type}:${capture ? 'capture' : 'bubble'}`,
                        event,
                      );
                  },
                  { capture, passive: true },
                );
            const observer = new ResizeObserver(() =>
              record('resize-observer'),
            );
            for (const target of [...ports, first, next, header])
              if (target) observer.observe(target);
            Reflect.set(window, '__allriceToolHeaderDiagnostic', {
              mark: (marker: { phase: string; input: string }) => {
                phase = marker.phase;
                input = marker.input;
                record('checkpoint');
              },
              dump: () => ({
                rows,
                dropped,
                viewport: { width: innerWidth, height: innerHeight },
                devicePixelRatio,
              }),
            });
            record('installed');
            node.scrollTop = node.scrollHeight;
            node.dispatchEvent(new Event('scroll'));
          },
          {
            first: `operation:cloud:${id(8900)}`,
            next: `operation:cloud:${id(8901)}`,
          },
        );
        const settle = () =>
          f.page.evaluate(
            () =>
              new Promise<void>((resolve) =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => resolve()),
                ),
              ),
          );
        const geometry = async (stage = 'geometry') => {
          phase = stage;
          const value = {
            top: (await header.boundingBox())!.y,
            next: (await next.boundingBox())!.y,
            height: (await card.boundingBox())!.height,
            scroll: await scroll.evaluate(
              (node, marker) => {
                Reflect.get(window, '__allriceToolHeaderDiagnostic')?.mark(
                  marker,
                );
                return node.scrollTop;
              },
              { phase, input: inputPhase },
            ),
          };
          measurements.push({
            phase: stage,
            input: inputPhase,
            geometry: value,
          });
          evidence.mark(stage, { input: inputPhase, geometry: value });
          return value;
        };
        await settle();
        // Starting at the bottom reproduces the resize-follow jump in a finished reply.
        await expect
          .poll(() =>
            scroll.evaluate(
              (node) => node.scrollHeight - node.clientHeight - node.scrollTop,
            ),
          )
          .toBeLessThan(2);
        for (const input of ['pointer', 'keyboard'] as const) {
          inputPhase = input;
          await scroll.evaluate((node) => {
            node.scrollTop = node.scrollHeight;
            node.dispatchEvent(new Event('scroll'));
          });
          await settle();
          if (input === 'keyboard')
            await toggle.evaluate((node) =>
              node.focus({ preventScroll: true }),
            );
          const before = await geometry('before-toggle');
          await diagnostics.mark(`${input}-before-expand`, before);
          if (input === 'keyboard') await toggle.press('Enter');
          else if (width < 760) await toggle.tap();
          else await toggle.click();
          await settle();
          const after = await geometry('after-toggle');
          const detailHeight = await card
            .locator(
              `[data-process-content="step:operation:cloud:${id(8900)}:details"]`,
            )
            .evaluate((node) => {
              const style = getComputedStyle(node);
              return (
                node.getBoundingClientRect().height +
                parseFloat(style.marginTop) +
                parseFloat(style.marginBottom)
              );
            });
          measurements.push({
            phase: 'expansion-measurement',
            input,
            before,
            after,
            detailHeight,
          });
          evidence.mark('expansion-measurement', {
            input,
            before,
            after,
            detailHeight,
          });
          await diagnostics.mark(`${input}-after-expand`, {
            before,
            after,
            detailHeight,
            headerDelta: after.top - before.top,
            outerScrollDelta: after.scroll - before.scroll,
          });
          expect(after.height - before.height).toEqual(
            pixelGeometry(detailHeight),
          );
          expect(detailHeight).toBeGreaterThan(100);
          expect(Math.abs(after.top - before.top)).toBeLessThan(2);
          expect(Math.abs(after.scroll - before.scroll)).toBeLessThan(2);
          expect(
            Math.abs(after.next - before.next - (after.height - before.height)),
          ).toBeLessThan(2);
          await diagnostics.mark(`${input}-before-collapse`);
          await toggle.press('Space');
          await settle();
          await diagnostics.mark(`${input}-after-collapse`, await geometry());
          expect(
            Math.abs((await geometry('after-interaction')).top - before.top),
          ).toBeLessThan(2);
        }
        // Reading older content must also keep its position on expansion.
        inputPhase = 'older-pointer';
        await scroll.evaluate((node) => {
          node.scrollTop -= 100;
        });
        await settle();
        const before = await geometry('before-toggle');
        await diagnostics.mark('older-content-before-expand', before);
        await toggle.click();
        await settle();
        await diagnostics.mark('older-content-after-expand', await geometry());
        expect(
          Math.abs((await geometry('after-interaction')).top - before.top),
        ).toBeLessThan(2);
        await f.page
          .getByRole('button', { name: '回到底部', exact: true })
          .click();
        await expect
          .poll(() =>
            scroll.evaluate(
              (node) => node.scrollHeight - node.clientHeight - node.scrollTop,
            ),
          )
          .toBeLessThan(2);
        // Inline parameters and the complete long result share one disclosure.
        inputPhase = 'material-pointer';
        const last = f.page.locator(
          `[data-step-id="operation:cloud:${id(8904)}"]`,
        );
        const result = last.locator('[data-disclosure-row]');
        await result.scrollIntoViewIfNeeded();
        await settle();
        const resultTop = (await result.boundingBox())!.y;
        const lastHeight = (await last.boundingBox())!.height;
        const scrollTop = await scroll.evaluate((node) => node.scrollTop);
        await result.click();
        await settle();
        expect((await last.boundingBox())!.height).toBeGreaterThan(
          lastHeight + 100,
        );
        expect(
          Math.abs((await result.boundingBox())!.y - resultTop),
        ).toBeLessThan(2);
        expect(
          Math.abs(
            (await scroll.evaluate((node) => node.scrollTop)) - scrollTop,
          ),
        ).toBeLessThan(2);
        const material = last.locator(
          `[data-process-material="cloud:${id(8904)}"]`,
        );
        expect(
          await material
            .locator('[data-process-content="result"]')
            .textContent(),
        ).toBe(operations[4]!.result.output);
        expect(
          JSON.parse(
            (await material
              .locator('[data-process-content="input"]')
              .textContent())!,
          ).arguments,
        ).toEqual(operations[4]!.proposal.arguments);
        expect(await material.getByRole('button').count()).toBe(0);
        for (const operation of operations) {
          expect('nativeCallId' in operation).toBe(false);
          expect(
            await f.page
              .locator(
                `[data-step-id="operation:cloud:${operation.snapshot.binding.attempt.operationId}"]`,
              )
              .count(),
          ).toBe(1);
        }
        // Retain successful observations in the original complete-file log too;
        // one passing run cannot explain the earlier 34px displacement.
        console.info(
          'MET247_DISCLOSURE_GEOMETRY',
          JSON.stringify({ width, observations: await diagnostics.summary() }),
        );
      } catch (error) {
        originalFailure = error;
        evidence.mark('assertion-threw', { phase, input: inputPhase, error });
        await saveTrace('assertion-failed');
        await evidence.capture(error);
        throw error;
      } finally {
        await saveTrace('finally');
        evidence.dispose();
        await f.close();
      }
    },
  );

  it.each(
    [1440, 390].flatMap((width) =>
      [false, true].flatMap((streamingOutput) =>
        ['script', 'python-project', 'node-project', 'mcp'].map((kind) => ({
          width,
          streamingOutput,
          kind,
        })),
      ),
    ),
  )(
    'keeps $kind receipts compact at $width px streaming=$streamingOutput',
    async ({ width, streamingOutput, kind }) => {
      const f = await fixture({ width, streamingOutput, touch: width < 760 });
      const project = kind === 'python-project' || kind === 'node-project';
      const mcp = kind === 'mcp';
      const operations = ['failed', 'succeeded'].map((status, index) => ({
        nativeCallId: `compact-${index}`,
        snapshot: {
          status,
          binding: {
            action: mcp ? 'cloud.mcp.call' : 'cloud.process.execute',
            task: operationTask(),
            attempt: { operationId: id(8870 + index), generation: 1 },
          },
        },
        enabled: true,
        mcpAuthorization: { available: true, reason: 'available' },
        proposal: {
          kind: mcp ? 'mcp' : project ? 'project' : 'cloud',
          endpoint: 'https://example.test/mcp',
          tool: 'mcp__app__list_pull_requests',
          arguments: { query: 'existing' },
          risk: 'read',
          language: 'python',
          script: 'print("compact result")',
          inputs: [],
          files: [],
          project: { projectId: 'compact-project', snapshot: { version: '1' } },
          sourceDigest: 'sha256:' + 'a'.repeat(64),
          executable:
            kind === 'python-project'
              ? '/usr/bin/python3'
              : '/usr/local/bin/node',
          args: ['verify'],
          path: '.',
          preparation: { manager: kind === 'python-project' ? 'uv' : 'pnpm' },
          limits: {
            timeoutMs: 30000,
            memoryMiB: 256,
            cpuMillis: 500,
            pids: 64,
          },
          outputs: [
            { path: 'result.json', fileName: 'result.json', format: 'json' },
          ],
        },
        approval: { response: { decision: 'approved' } },
        result: {
          code: index ? 'OK' : 'EXECUTION_FAILED',
          output: 'compact result',
          trusted: false,
        },
      }));
      try {
        f.state.messages = navigationHistory(2);
        f.state.messages.at(-1)!.runId = run;
        f.state.messages.at(-1)!.content.text = '核对完成。';
        f.state.events = operations.map((operation, index) => ({
          schemaVersion: 3,
          eventId: id(8880 + index),
          organizationId: org,
          workspaceId: workspace,
          conversationId: A,
          runId: run,
          generation: 1,
          sequence: index + 1,
          cursor: `${run}:${index + 1}`,
          harness: 'dsh',
          occurredAt: now,
          sourceEvent: null,
          type: 'tool.completed',
          payload: {
            toolCallId: operation.nativeCallId,
            name: project ? 'cloud.project.run' : 'cloud.compute',
          },
        }));
        await f.page.route('**/api/v1/runtime/cloud-operations?**', (route) =>
          route.fulfill({
            json: {
              operations:
                new URL(route.request().url()).searchParams.get('runId') === run
                  ? operations
                  : [],
            },
          }),
        );
        await f.page.route('**/api/v1/runs/*/events?**', (route) =>
          route.fulfill({
            json: {
              events:
                new URL(route.request().url()).pathname.split('/').at(-2) ===
                run
                  ? f.state.events
                  : [],
            },
          }),
        );
        await f.page.reload();
        if (width < 760) {
          const collapse = f.page.getByRole('button', {
            name: '收起侧边栏',
            exact: true,
          });
          if (await collapse.isVisible()) await collapse.click();
        }
        const owner = f.page.locator(`#message-${id(2003)}`);
        const previousOwner = f.page.locator(`#message-${id(2001)}`);
        const process = owner.getByRole('region', {
          name: '工作过程',
          exact: true,
        });
        await process
          .getByRole('button', { name: '已完成', exact: true })
          .click();
        const first = owner.locator('[data-step-id="tool:compact-0"]');
        const second = owner.locator('[data-step-id="tool:compact-1"]');
        await first.waitFor();
        expect(await owner.count()).toBe(1);
        expect(await previousOwner.count()).toBe(1);
        expect(
          await previousOwner
            .getByText('第 1 项答复', { exact: true })
            .isVisible(),
        ).toBe(true);
        const measure = () =>
          owner.evaluate((node) => {
            const one = node
              .querySelector('[data-step-id="tool:compact-0"]')!
              .getBoundingClientRect();
            const two = node
              .querySelector('[data-step-id="tool:compact-1"]')!
              .getBoundingClientRect();
            return {
              height: one.height,
              secondHeight: two.height,
              gap: two.top - one.bottom,
              distance: two.top - one.top,
            };
          });
        const before = await measure();
        expect(before).toMatchObject(
          pixelGeometry({ height: 24, secondHeight: 24, gap: 6 }),
        );
        expect(
          await first
            .locator('[data-disclosure-row]')
            .getAttribute('aria-expanded'),
        ).toBe('false');
        await first.locator('[data-disclosure-row]').click();
        const material = first.locator(
          `[data-process-material="cloud:${id(8870)}"]`,
        );
        await material.waitFor();
        const after = await measure();
        const detailHeight = await first
          .locator('[data-process-content="step:tool:compact-0:details"]')
          .evaluate((node) => {
            const style = getComputedStyle(node);
            return (
              node.getBoundingClientRect().height +
              parseFloat(style.marginTop) +
              parseFloat(style.marginBottom)
            );
          });
        expect(after.height - before.height).toEqual(
          pixelGeometry(detailHeight),
        );
        expect(after.secondHeight).toEqual(pixelGeometry(before.secondHeight));
        expect(after.gap).toEqual(pixelGeometry(before.gap));
        expect(after.distance - before.distance).toEqual(
          pixelGeometry(detailHeight),
        );
        expect(
          await second
            .locator('[data-disclosure-row]')
            .getAttribute('aria-expanded'),
        ).toBe('false');
        expect(
          await material.locator(':scope > dl > dt').allTextContents(),
        ).toEqual(['状态', '位置', '输入', '结果']);
        const { kind: proposalKind, ...input } = operations[0]!.proposal;
        expect(proposalKind).toBe(mcp ? 'mcp' : project ? 'project' : 'cloud');
        expect(
          JSON.parse(
            (await material
              .locator('[data-process-content="input"]')
              .textContent())!,
          ),
        ).toEqual(input);
        expect(
          await material
            .locator('[data-process-content="result"]')
            .textContent(),
        ).toBe(operations[0]!.result.output);
        expect(
          await material
            .getByText('EXECUTION_FAILED', { exact: true })
            .isVisible(),
        ).toBe(true);
        expect(
          await material.getByText('未完成', { exact: true }).isVisible(),
        ).toBe(true);
        expect(
          await material
            .getByText('你已允许这一步', { exact: true })
            .isVisible(),
        ).toBe(true);
        expect(await material.getByRole('button').count()).toBe(0);
        expect(
          await process
            .locator('..')
            .getByRole('button', {
              name: '技术详情',
              exact: true,
            })
            .count(),
        ).toBe(0);
        expect(await material.locator('[data-process-artifact]').count()).toBe(
          0,
        );
        if (!mcp)
          expect(input.outputs).toEqual([
            { path: 'result.json', fileName: 'result.json', format: 'json' },
          ]);
        await second.locator('[data-disclosure-row]').click();
        const completed = second.locator(
          `[data-process-material="cloud:${id(8871)}"]`,
        );
        expect(
          await completed.getByText('OK', { exact: true }).isVisible(),
        ).toBe(true);
        expect(
          await completed.getByText('已完成', { exact: true }).isVisible(),
        ).toBe(true);
        expect(
          await completed
            .locator('[data-process-content="result"]')
            .textContent(),
        ).toBe(operations[1]!.result.output);
        for (const operation of operations) {
          expect(
            await f.page
              .locator(`[data-step-id="tool:${operation.nativeCallId}"]`)
              .count(),
          ).toBe(1);
          expect(
            await previousOwner
              .locator(
                `[data-step-id="tool:${operation.nativeCallId}"], [data-process-material="cloud:${operation.snapshot.binding.attempt.operationId}"]`,
              )
              .count(),
          ).toBe(0);
          expect(
            await f.page
              .locator(
                `[data-process-material="cloud:${operation.snapshot.binding.attempt.operationId}"]`,
              )
              .count(),
          ).toBe(1);
        }
        expect(
          await f.page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
        expect(f.writes).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );

  it.each([1440, 390])(
    'MET231 saves and clears subagent preferences without changing other preferences at %ipx',
    async (width) => {
      const saved: UserPreferences = {
        ...defaultUserPreferences,
        appearance: 'dark',
        fontSize: 18,
        streamingOutput: false,
        questionWait: { mode: 'timed', seconds: 300 },
      };
      const f = await fixture({
        width,
        touch: width < 600,
        preferences: { [user]: saved },
        brandContent: { kind: 'custom', registered: true },
      });
      const patches: unknown[] = [];
      f.page.on('request', (request) => {
        if (
          request.url().endsWith('/api/v1/me/preferences') &&
          request.method() === 'PATCH'
        )
          patches.push(request.postDataJSON());
      });
      try {
        const dialog = await openSettings(f);
        const depth = dialog.getByRole('spinbutton', {
          name: '子智能体最大递归深度',
          exact: true,
        });
        const active = dialog.getByRole('spinbutton', {
          name: '子智能体并行数量上限',
          exact: true,
        });
        await expect.poll(() => depth.isEnabled()).toBe(true);
        expect(await depth.inputValue()).toBe('');
        expect(await depth.getAttribute('placeholder')).toBe('默认（1）');
        expect(await active.inputValue()).toBe('');
        expect(await active.getAttribute('placeholder')).toBe('默认（8）');
        expect(await dialog.getByText(/下一次任务生效/).count()).toBe(2);
        await depth.focus();
        await depth.press('Enter');
        expect(patches).toEqual([]);

        const save = async (input: Locator, value: string) => {
          await input.fill(value);
          await input.press('Enter');
          await expect.poll(() => input.isEnabled()).toBe(true);
          await expect.poll(() => input.inputValue()).toBe(value);
        };
        await save(depth, '0');
        expect(f.state.preferences[user]!.subagents).toEqual({
          maxDepth: 0,
          maxActive: null,
        });
        await save(active, '16');
        await save(depth, '');
        expect(patches.at(-1)).toEqual({
          subagents: { maxDepth: null, maxActive: 16 },
        });
        await save(active, '');
        expect(patches.at(-1)).toEqual({
          subagents: { maxDepth: null, maxActive: null },
        });
        expect(f.state.preferences[user]).toEqual({ ...saved, updatedAt: now });

        f.state.preferenceError = true;
        await depth.fill('2');
        await depth.press('Enter');
        await dialog.getByRole('alert').getByText('保存失败，请重试').waitFor();
        await expect.poll(() => depth.inputValue()).toBe('');
        expect(f.state.preferences[user]!.subagents.maxDepth).toBeNull();
        f.state.preferenceError = false;
        await dialog.getByRole('button', { name: '重新读取' }).click();
        await expect.poll(() => depth.isEnabled()).toBe(true);
        await f.page.reload();
        await openSettings(f);
        await expect.poll(() => depth.isEnabled()).toBe(true);
        expect(await depth.inputValue()).toBe('');
        expect(await active.inputValue()).toBe('');
        expect(f.state.preferences[user]).toEqual({ ...saved, updatedAt: now });
        expect(
          await dialog.evaluate(
            (node) => node.scrollWidth <= node.clientWidth + 1,
          ),
        ).toBe(true);
        await active.scrollIntoViewIfNeeded();
        await f.page.screenshot({
          path: `.local/feedback/met231-subagent-preferences-${width}.png`,
        });
      } finally {
        await f.close();
      }
    },
    30_000,
  );

  it.each([
    [1440, 'maxDepth', '-'],
    [390, 'maxDepth', '-'],
    [1440, 'maxActive', '1e'],
    [390, 'maxActive', '1e'],
  ] as const)(
    'MET231 preserves saved limits for an incomplete number at %ipx (%s %s)',
    async (width, field, text) => {
      const saved: UserPreferences = {
        ...defaultUserPreferences,
        appearance: 'dark',
        fontSize: 18,
        streamingOutput: false,
        questionWait: { mode: 'timed', seconds: 300 },
        subagents: { maxDepth: 0, maxActive: 1 },
      };
      const f = await fixture({
        width,
        touch: width < 600,
        preferences: { [user]: saved },
        brandContent: { kind: 'custom', registered: true },
      });
      const patches: unknown[] = [];
      f.page.on('request', (request) => {
        if (
          request.url().endsWith('/api/v1/me/preferences') &&
          request.method() === 'PATCH'
        )
          patches.push(request.postDataJSON());
      });
      try {
        const dialog = await openSettings(f);
        const input = dialog.getByRole('spinbutton', {
          name:
            field === 'maxDepth'
              ? '子智能体最大递归深度'
              : '子智能体并行数量上限',
          exact: true,
        });
        await expect.poll(() => input.isEnabled()).toBe(true);
        await input.fill('');
        await input.pressSequentially(text);
        expect(
          await input.evaluate((node: HTMLInputElement) => ({
            value: node.value,
            badInput: node.validity.badInput,
          })),
        ).toEqual({ value: '', badInput: true });
        await input.press('Enter');
        await f.page.waitForLoadState('networkidle');
        expect(patches).toEqual([]);
        expect(f.state.preferences[user]).toEqual(saved);
        await expect
          .poll(() => input.inputValue())
          .toBe(String(saved.subagents[field]));

        await input.fill('');
        expect(
          await input.evaluate(
            (node: HTMLInputElement) => node.validity.badInput,
          ),
        ).toBe(false);
        await input.press('Enter');
        const cleared = { ...saved.subagents, [field]: null };
        await expect
          .poll(() => f.state.preferences[user]!.subagents)
          .toEqual(cleared);
        await expect.poll(() => input.isEnabled()).toBe(true);
        expect(patches).toEqual([{ subagents: cleared }]);
        expect(f.state.preferences[user]).toEqual({
          ...saved,
          subagents: cleared,
          updatedAt: now,
        });

        await input.fill(String(saved.subagents[field]));
        await input.press('Enter');
        await expect
          .poll(() => f.state.preferences[user]!.subagents)
          .toEqual(saved.subagents);
        await expect.poll(() => input.isEnabled()).toBe(true);
        expect(patches).toEqual([
          { subagents: cleared },
          { subagents: saved.subagents },
        ]);
        expect(f.state.preferences[user]).toEqual({ ...saved, updatedAt: now });
      } finally {
        await f.close();
      }
    },
    30_000,
  );

  it.each(
    [1440, 390, 320].flatMap((width) => [
      { width, contract: 'layout and keyboard disclosure', layout: true },
      {
        width,
        contract: 'cancellation run-scoped until acknowledged',
        layout: false,
      },
    ]),
  )('keeps compact cloud $contract at $width px', async ({ width, layout }) => {
    const f = await fixture({ width, running: true, touch: width < 760 });
    const operation = {
      snapshot: {
        status: 'running',
        binding: {
          action: 'cloud.mcp.call',
          task: operationTask(),
          attempt: { operationId: id(8801) },
        },
      },
      enabled: true,
      mcpAuthorization: { available: true, reason: 'available' },
      proposal: {
        kind: 'mcp',
        endpoint: 'https://example.test/mcp',
        tool: 'mcp__app__list_pull_requests',
        arguments: {},
        risk: 'read',
      },
      approval: null,
      result: null,
    } as unknown as CloudOperationView;
    const requests: unknown[] = [];
    const selectedRun = run;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await f.page.route(
        '**/api/v1/runtime/cloud-operations?**',
        async (route) => {
          const request = route.request();
          const runId = new URL(request.url()).searchParams.get('runId')!;
          if (request.method() === 'POST') {
            requests.push(request.postDataJSON());
            if (requests.length === 1)
              return route.fulfill({ status: 503, json: {} });
            await pending;
            return route.fulfill({ json: {} });
          }
          return route.fulfill({
            json: { operations: runId === selectedRun ? [operation] : [] },
          });
        },
      );
      // Layout keeps native rAF/ResizeObserver ordering. Only the separate
      // state contract drives the real 1.5s poll with a virtual clock.
      if (!layout) await f.page.clock.install();
      await f.page.reload();
      if (width < 760) {
        const collapse = f.page.getByRole('button', {
          name: '收起侧边栏',
          exact: true,
        });
        if (await collapse.isVisible()) await collapse.click();
      }
      const card = f.page.locator(`#operation-${id(8801)}`);
      const stop = card.getByRole('button', {
        name: '请求停止本轮全部操作',
        exact: true,
      });
      const history = f.page.locator(
        `[data-step-id="operation:cloud:${id(8801)}"]`,
      );
      const toggle = history.locator('[data-disclosure-row]');
      const material = history.locator(
        `[data-process-material="cloud:${id(8801)}"]`,
      );
      await toggle.waitFor();
      if (layout) {
        const runningHeight = (await card.boundingBox())!.height;
        const label = card
          .locator('header')
          .getByText('应用工具', { exact: true });
        const labelBox = (await label.boundingBox())!;
        expect(
          await card.locator('header').getByRole('status').innerText(),
        ).toBe('进行中');
        expect(
          await card
            .locator('header')
            .getByRole('status')
            .evaluate((node) => getComputedStyle(node).fontSize),
        ).toBe(width === 1440 ? '12px' : '11px');
        const cardBox = (await card.boundingBox())!;
        const stopBox = (await stop.boundingBox())!;
        expect(stopBox.x + stopBox.width).toBeLessThan(
          cardBox.x + cardBox.width,
        );
        expect(
          await card.getByRole('button', { name: '查看详情' }).count(),
        ).toBe(0);
        // The current control card never toggles historical input or result.
        await label.click();
        expect(await toggle.getAttribute('aria-expanded')).toBe('false');
        const gapX = cardBox.x + 8;
        const gapY = labelBox.y + labelBox.height / 2;
        await f.page.mouse.move(gapX, gapY);
        expect(
          await f.page.evaluate(
            ({ x, y }) =>
              document.elementFromPoint(x, y)?.closest('button, summary') !==
              null,
            { x: gapX, y: gapY },
          ),
        ).toBe(false);
        await f.page.mouse.click(gapX, gapY);
        expect(await material.count()).toBe(0);
        await toggle.hover();
        expect(
          await toggle.evaluate((node) => {
            const box = node.getBoundingClientRect();
            return node.contains(
              document.elementFromPoint(
                box.x + box.width / 2,
                box.y + box.height / 2,
              ),
            );
          }),
        ).toBe(true);
        await toggle.focus();
        const headerTop = (await toggle.boundingBox())!.y;
        const scroll = f.page.locator('[data-conversation-scroll]');
        const scrollTop = await scroll.evaluate((node) => node.scrollTop);
        await toggle.press('Enter');
        await f.page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() => resolve()),
              ),
            ),
        );
        expect(
          Math.abs((await toggle.boundingBox())!.y - headerTop),
        ).toBeLessThan(2);
        expect(
          Math.abs(
            (await scroll.evaluate((node) => node.scrollTop)) - scrollTop,
          ),
        ).toBeLessThan(2);
        expect(await toggle.getAttribute('aria-expanded')).toBe('true');
        expect(await material.isVisible()).toBe(true);
        const input = JSON.parse(
          (await material
            .locator('[data-process-content="input"]')
            .textContent())!,
        );
        expect(input.tool).toBe('mcp__app__list_pull_requests');
        expect(input.arguments).toEqual({});
        expect(await material.getByRole('button').count()).toBe(0);
        await toggle.press('Space');
        expect(await toggle.getAttribute('aria-expanded')).toBe('false');
        expect(await material.count()).toBe(0);
        expect((await card.boundingBox())!.height).toEqual(
          pixelGeometry(runningHeight),
        );
        return;
      }
      await toggle.click();
      await stop.click();
      await expect.poll(() => requests.length).toBe(1);
      await expect.poll(() => stop.isEnabled()).toBe(true);
      await stop.click();
      const stopping = card.getByRole('button', {
        name: '正在停止本轮全部操作',
        exact: true,
      });
      await stopping.waitFor();
      expect(await stopping.isDisabled()).toBe(true);
      release();
      await expect.poll(() => requests.length).toBe(2);
      expect(requests).toEqual([
        { runId: selectedRun, action: 'cancel' },
        { runId: selectedRun, action: 'cancel' },
      ]);
      // The write acknowledgment alone must not claim that a remote service stopped.
      expect(await stopping.isDisabled()).toBe(true);
      expect(await card.locator('header').getByRole('status').innerText()).toBe(
        '进行中',
      );
      operation.snapshot.status = 'cancel_requested';
      await f.page.clock.fastForward(1500);
      await card
        .locator('header')
        .getByRole('status', {
          name: '正在停止',
          exact: true,
        })
        .waitFor();
      expect(await stopping.isDisabled()).toBe(true);
      // Completion can race with a stop request; display the real result.
      operation.snapshot.status = 'succeeded';
      operation.result = {
        code: 'completed',
        output: 'Done',
        trusted: false,
      };
      await f.page.clock.fastForward(1500);
      await expect
        .poll(() => history.getAttribute('data-status'), { timeout: 5_000 })
        .toBe('已完成');
      expect(
        await history
          .locator('[data-disclosure-header]')
          .getByText('已完成', { exact: true })
          .count(),
      ).toBe(0);
      expect(await history.getAttribute('data-status')).toBe('已完成');
      expect(await stopping.count()).toBe(0);
      expect(await card.count()).toBe(0);
      expect(
        await material.locator('[data-process-content="result"]').textContent(),
      ).toBe('Done');
      operation.snapshot.status = 'failed';
      operation.result = {
        code: 'MCP_REQUEST_FAILED',
        output: 'network request failed',
        trusted: false,
      };
      await f.page.clock.fastForward(1500);
      await expect
        .poll(() => history.getAttribute('data-status'), { timeout: 5_000 })
        .toBe('未完成');
      expect(await history.getAttribute('data-failed')).not.toBeNull();
      expect(await history.getAttribute('data-status')).toBe('未完成');
      expect(await card.count()).toBe(0);
      expect(
        await material.locator('[data-process-content="result"]').textContent(),
      ).toBe('network request failed');
      expect(
        JSON.parse(
          (await material
            .locator('[data-process-content="input"]')
            .textContent())!,
        ).tool,
      ).toBe('mcp__app__list_pull_requests');
      await toggle.press('Space');
      operation.snapshot.status = 'unknown';
      await f.page.clock.fastForward(1500);
      await card
        .locator('header')
        .getByRole('status', {
          name: '结果待确认',
          exact: true,
        })
        .waitFor();
      expect(
        await card
          .locator('header')
          .getByRole('status', {
            name: '未完成',
            exact: true,
          })
          .count(),
      ).toBe(0);
      expect('nativeCallId' in operation).toBe(false);
      expect(requests).toHaveLength(2);
    } finally {
      release();
      await f.close();
    }
  });

  for (const width of [1440, 390]) {
    it(`returns OAuth to the settings modal, keeps the conversation without local MCP setup at ${width}px`, async () => {
      const f = await fixture({
        width,
        settingsEntry: 'apps',
        tenantAdmin: true,
      });
      try {
        const dialog = f.page.getByRole('dialog', {
          name: '设置',
          exact: true,
        });
        await dialog
          .getByRole('heading', { name: '已链接应用', exact: true })
          .waitFor();
        expect(new URL(f.page.url()).searchParams.get('session')).toBe(A);
        expect(new URL(f.page.url()).searchParams.has('settings')).toBe(false);
        const advanced = dialog.locator('details').filter({
          has: f.page.locator('summary', { hasText: '本地应用高级设置' }),
        });
        expect(await advanced.count()).toBe(0);
        expect(
          await dialog.getByRole('region', { name: '本地 MCP 连接' }).count(),
        ).toBe(0);
        await selectSettings(dialog, '我的电脑');
        await dialog
          .getByRole('button', { name: '连接与管理电脑', exact: true })
          .waitFor();
        expect(
          await f.page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
        await dialog.getByRole('button', { name: '关闭设置' }).click();
        expect(await dialog.count()).toBe(0);
        await f.page.reload();
        await f.page.getByRole('textbox', { name: /^给 .+ 的消息$/ }).waitFor();
        expect(await dialog.count()).toBe(0);
        expect(new URL(f.page.url()).searchParams.get('session')).toBe(A);
        expect(f.errors).toEqual([]);
        expect(f.unexpected).toEqual([]);
        expect(f.writes).toEqual([]);
      } finally {
        await f.context.close();
      }
    });
  }

  it('native turn navigation previews, jumps and tracks reading position, and hides when the conversation narrows', async () => {
    const f = await fixture();
    try {
      expect(
        await f.page.getByRole('navigation', { name: '轮次导航' }).count(),
      ).toBe(0);
      f.state.messages = navigationHistory(12);
      await f.page.reload();
      const rail = f.page.getByRole('navigation', { name: '轮次导航' });
      await rail.waitFor();
      const first = rail.getByRole('button', {
        name: '跳转到第 1 轮',
        exact: true,
      });
      const scroller = f.page.locator('[data-conversation-scroll]');
      await expect
        .poll(() =>
          rail.locator('[aria-current="true"]').getAttribute('aria-label'),
        )
        .toBe('跳转到第 12 轮');
      await first.hover();
      const tooltip = rail.getByRole('tooltip');
      await tooltip
        .getByText('第 1 项工作：分析文档', { exact: true })
        .waitFor();
      expect(await tooltip.innerText()).toContain('第 1 项答复');
      expect(
        await tooltip.evaluate((node) => getComputedStyle(node).boxShadow),
      ).not.toBe('none');
      expect(
        await tooltip
          .locator('> div')
          .first()
          .evaluate((node) => getComputedStyle(node).fontSize),
      ).toBe('13px');
      await first.click();
      await expect.poll(() => first.getAttribute('aria-current')).toBe('true');
      const targetTop = () =>
        f.page
          .locator(`#message-${id(2000)}`)
          .evaluate(
            (node) =>
              node.getBoundingClientRect().top -
              document
                .querySelector('[data-conversation-scroll]')!
                .getBoundingClientRect().top,
          );
      await expect.poll(targetTop).toBeGreaterThanOrEqual(15);
      expect(await targetTop()).toBeLessThan(18);
      const second = rail.getByRole('button', {
        name: '跳转到第 2 轮',
        exact: true,
      });
      await second.focus();
      await tooltip
        .getByText('第 2 项工作：分析文档', { exact: true })
        .waitFor();
      await second.press('Enter');
      await expect.poll(() => second.getAttribute('aria-current')).toBe('true');
      await scroller.evaluate(
        (scroll, targetId) => {
          scroll.scrollTop +=
            document.getElementById(targetId)!.getBoundingClientRect().top -
            scroll.getBoundingClientRect().top;
        },
        `message-${id(2012)}`,
      );
      await expect
        .poll(() =>
          rail.locator('[aria-current="true"]').getAttribute('aria-label'),
        )
        .toBe('跳转到第 7 轮');
      await f.page
        .getByRole('button', { name: '交付成果', exact: true })
        .click();
      await expect.poll(() => rail.isVisible()).toBe(false);
      await f.page.setViewportSize({ width: 2200, height: 950 });
      await rail.waitFor();
      await f.page.emulateMedia({ reducedMotion: 'reduce' });
      await first.hover();
      expect(
        await tooltip.evaluate((node) => getComputedStyle(node).animationName),
      ).toBe('none');
      await f.page.setViewportSize({ width: 390, height: 844 });
      await expect.poll(() => rail.isVisible()).toBe(false);
      expect(
        await f.page
          .locator('body')
          .evaluate((body) => body.scrollWidth <= innerWidth),
      ).toBe(true);
    } finally {
      await f.close();
    }
  }, 30_000);

  it('native turn rail virtualizes long history and clears previews on session change', async () => {
    const f = await fixture();
    try {
      f.state.messages = navigationHistory(100, 2);
      await f.page.reload();
      const rail = f.page.getByRole('navigation', { name: '轮次导航' });
      const last = rail.getByRole('button', {
        name: '跳转到第 100 轮',
        exact: true,
      });
      await last.waitFor({ timeout: 15_000 });
      expect(await rail.getByRole('button').count()).toBeLessThan(55);
      await rail
        .locator('> div')
        .first()
        .evaluate((node) => {
          node.scrollTop = 0;
        });
      const first = rail.getByRole('button', {
        name: '跳转到第 1 轮',
        exact: true,
      });
      await first.hover();
      await rail.getByRole('tooltip').waitFor();
      await first.click();
      await expect.poll(() => first.getAttribute('aria-current')).toBe('true');
      await f.page.getByRole('treeitem', { name: /研究任务 B/ }).click();
      await expect.poll(() => rail.count()).toBe(0);
      expect(await f.page.getByRole('tooltip').count()).toBe(0);
    } finally {
      await f.close();
    }
  }, 30_000);

  it('the exception probe preserves caught errors when reload invalidates a pause', async ({
    onTestFinished,
  }) => {
    const context = await browser.newContext();
    let probe: ReturnType<typeof observeCdpExceptions> | undefined = undefined;
    onTestFinished(async () => {
      const pending = probe?.stop();
      try {
        await context.close();
      } finally {
        await pending;
      }
    });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    const exceptions: string[] = [];
    const failures: unknown[] = [];
    let reload: Promise<unknown> | undefined;
    probe = observeCdpExceptions(
      cdp,
      (error) => {
        exceptions.push(error);
        // Queue reload before the probe's resume, reproducing the navigation
        // race without delays, retries, React changes or a live model.
        reload = cdp.send('Page.reload');
      },
      (cause) => failures.push(cause),
    );
    await cdp.send('Runtime.enable');
    await cdp.send('Debugger.enable');
    await cdp.send('Debugger.setPauseOnExceptions', { state: 'all' });
    const cleared = new Promise<void>((resolve) => {
      cdp.once('Runtime.executionContextsCleared', () => resolve());
    });
    await page.evaluate(() => {
      setTimeout(() => {
        try {
          throw new Error('Maximum update depth exceeded: probe sentinel');
        } catch {
          // Deliberately swallowed: pageerror cannot observe this exception.
        }
      }, 0);
    });
    await expect.poll(() => exceptions.length).toBe(1);
    await reload;
    await cleared;
    await probe.drain();
    expect(exceptions[0]).toContain(
      'Maximum update depth exceeded: probe sentinel',
    );
    expect(failures).toEqual([]);
  });

  it('restores long history without caught React update errors before switching sessions', async ({
    onTestFinished,
  }) => {
    const f = await fixture();
    let probe: ReturnType<typeof observeCdpExceptions> | undefined = undefined;
    onTestFinished(async () => {
      const pending = probe?.stop();
      // Closing the context also detaches CDP, even after a test timeout.
      try {
        await f.close();
      } finally {
        await pending;
      }
    });
    const cdp = await f.context.newCDPSession(f.page);
    const internalErrors: string[] = [];
    const traces = new Set<string>();
    const expectedTraces = new Set(
      Array.from({ length: 100 }, (_, i) => id(3000 + i)),
    );
    // pageerror alone misses exceptions consumed by a successful fetch's catch.
    // Observe real exceptions without changing React, its scheduler or the store.
    probe = observeCdpExceptions(
      cdp,
      (error) => {
        if (/Maximum update depth exceeded/.test(error)) {
          internalErrors.push(error);
        }
      },
      (cause) => internalErrors.push(String(cause)),
    );
    f.page.on('console', (message) => {
      if (/Maximum update depth exceeded/.test(message.text())) {
        internalErrors.push(message.text());
      }
    });
    f.page.on('requestfinished', (request) => {
      const url = new URL(request.url());
      const match = url.pathname.match(/^\/api\/v1\/runs\/([^/]+)\/events$/);
      if (
        match &&
        expectedTraces.has(match[1]!) &&
        url.searchParams.get('format') === 'json'
      )
        traces.add(match[1]!);
    });
    await cdp.send('Runtime.enable');
    await cdp.send('Debugger.enable');
    await cdp.send('Debugger.setPauseOnExceptions', { state: 'all' });
    f.state.messages = navigationHistory(100, 2);
    await f.page.reload();
    const rail = f.page.getByRole('navigation', { name: '轮次导航' });
    await rail
      .getByRole('button', { name: '跳转到第 100 轮', exact: true })
      .waitFor({ timeout: 15_000 });
    await expect
      .poll(
        async () =>
          internalErrors.length > 0 ||
          (traces.size === 100 &&
            (await f.page.getByText('加载过程…', { exact: true }).count()) ===
              0),
        { timeout: 5000 },
      )
      .toBe(true);
    await probe.drain();
    expect(internalErrors).toEqual([]);
    await expect
      .poll(() => [...traces].sort())
      .toEqual([...expectedTraces].sort());
    await expect
      .poll(() => f.page.getByText('加载过程…', { exact: true }).count())
      .toBe(0);
    await probe.drain();
    expect(internalErrors).toEqual([]);
    expect(await f.page.getByText(/过程加载失败/).count()).toBe(0);
    expect(await rail.getByRole('button').count()).toBeLessThan(55);
    await rail
      .locator('> div')
      .first()
      .evaluate((node) => {
        node.scrollTop = 0;
      });
    const first = rail.getByRole('button', {
      name: '跳转到第 1 轮',
      exact: true,
    });
    await first.hover();
    await rail.getByRole('tooltip').waitFor();
    await first.click();
    await expect.poll(() => first.getAttribute('aria-current')).toBe('true');
    await f.page.getByRole('treeitem', { name: /研究任务 B/ }).click();
    await expect.poll(() => rail.count()).toBe(0);
    expect(await f.page.getByRole('tooltip').count()).toBe(0);
    await probe.drain();
    expect(internalErrors).toEqual([]);
  }, 30_000);

  it('returning to an old turn holds the reading position when an in-flight answer finishes', async () => {
    const f = await fixture({ running: true });
    try {
      f.state.messages = navigationHistory(5);
      const pending = f.state.messages.at(-1)!;
      pending.runId = run;
      pending.status = 'pending';
      pending.content.text = '';
      f.state.messages.at(-2)!.runId = run;
      await f.page.reload();
      const rail = f.page.getByRole('navigation', { name: '轮次导航' });
      const first = rail.getByRole('button', {
        name: '跳转到第 1 轮',
        exact: true,
      });
      await first.click();
      await expect.poll(() => first.getAttribute('aria-current')).toBe('true');
      const scroller = f.page.locator('[data-conversation-scroll]');
      const before = await scroller.evaluate((node) => node.scrollTop);
      pending.status = 'completed';
      pending.content.text = report;
      f.finishRun();
      f.state.items = [];
      await f.page.getByRole('heading', { name: /COIN/ }).waitFor();
      await expect.poll(() => first.getAttribute('aria-current')).toBe('true');
      expect(
        Math.abs((await scroller.evaluate((node) => node.scrollTop)) - before),
      ).toBeLessThan(2);
      await f.page
        .getByRole('button', { name: '回到底部', exact: true })
        .click();
      await expect
        .poll(() =>
          rail.locator('[aria-current="true"]').getAttribute('aria-label'),
        )
        .toBe('跳转到第 5 轮');
    } finally {
      await f.close();
    }
  }, 30_000);

  it.each([1440, 390, 320])(
    'shows five ordered settings pages, defaults to personal preferences and keeps merged status groups collapsed at %ipx',
    async (width) => {
      const f = await fixture({
        width,
        touch: width < 600,
        personalSkills: true,
      });
      try {
        const dialog = await openSettings(f);
        await dialog
          .getByRole('heading', { name: '个人偏好', exact: true })
          .waitFor();
        const streaming = dialog.getByRole('switch', {
          name: '流式输出',
          exact: true,
        });
        await expect.poll(() => streaming.isEnabled()).toBe(true);
        expect(await streaming.getAttribute('aria-checked')).toBe('true');
        await streaming.click();
        await expect
          .poll(() => streaming.getAttribute('aria-checked'))
          .toBe('false');
        await expect.poll(() => streaming.isEnabled()).toBe(true);
        expect(f.state.preferences[user]!.streamingOutput).toBe(false);
        await f.page.reload();
        await openSettings(f);
        await expect.poll(() => streaming.isEnabled()).toBe(true);
        expect(await streaming.getAttribute('aria-checked')).toBe('false');
        const labels = [
          '个人偏好',
          '我的电脑',
          '工作方式',
          '已链接应用',
          '账号与用量',
        ];
        const mobile = dialog.getByRole('combobox', { name: '设置页面' });
        expect(
          await (
            (await mobile.isVisible())
              ? mobile.locator('option')
              : dialog.locator('nav button')
          ).allTextContents(),
        ).toEqual(labels);
        const assertFits = async () => {
          const box = (await dialog.boundingBox())!;
          expect(box.x).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width).toBeLessThanOrEqual(width);
          expect(
            await dialog.evaluate(
              (node) => node.scrollWidth <= node.clientWidth + 1,
            ),
          ).toBe(true);
          expect(
            await f.page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
          ).toBe(true);
        };
        await assertFits();
        expect(
          await dialog.getByText('private-checklist', { exact: false }).count(),
        ).toBe(0);
        expect(
          await dialog
            .getByRole('button', { name: '刷新技能', exact: true })
            .count(),
        ).toBe(0);
        expect(f.state.personalSkillWrites).toEqual([]);

        await selectSettings(dialog, '工作方式');
        for (const label of ['云端自动工作', '电脑自动工作'])
          await expect
            .poll(() =>
              dialog
                .getByRole('switch', { name: label, exact: true })
                .isEnabled(),
            )
            .toBe(true);
        const work = dialog.locator('[data-capability-scope="work"]');
        await work.waitFor();
        expect(
          await work.locator(':scope > details').getAttribute('open'),
        ).toBeNull();
        expect(
          await work
            .locator('[data-capability]')
            .evaluateAll((cards) =>
              cards.map((card) => card.getAttribute('data-capability')),
            ),
        ).toEqual([
          'report',
          'cloud_command',
          'cloud_browser',
          'boost',
          'teamwork',
        ]);
        expect(
          await dialog
            .getByRole('link', { name: '文件夹自动处理', exact: true })
            .count(),
        ).toBe(0);
        await assertFits();

        if (settingsReviewDir && (width === 1440 || width === 390)) {
          await f.page.evaluate(() => document.fonts.ready);
          await f.page.screenshot({
            path: `${settingsReviewDir}/work-${width}.png`,
          });
        }

        await selectSettings(dialog, '我的电脑');
        const computer = dialog.locator('[data-capability-scope="computer"]');
        await computer.waitFor();
        expect(
          await computer.locator(':scope > details').getAttribute('open'),
        ).toBeNull();
        expect(
          await computer
            .locator('[data-capability]')
            .evaluateAll((cards) =>
              cards.map((card) => card.getAttribute('data-capability')),
            ),
        ).toEqual([
          'local_files',
          'changeset',
          'local_command',
          'local_browser',
        ]);
        expect(
          await dialog
            .getByRole('textbox', { name: '业务站点地址', exact: true })
            .count(),
        ).toBe(0);
        expect(
          await dialog.getByText('业务站点', { exact: true }).count(),
        ).toBe(0);
        await assertFits();
        expect(f.writes).toEqual([]);
        expect(f.errors).toEqual([]);
        expect(f.unexpected).toEqual([]);
      } finally {
        await f.close();
      }
    },
    30_000,
  );

  it.each([
    ['capabilities', '工作方式'],
    ['skills', '个人偏好'],
  ] as const)(
    'maps legacy settings=%s to %s without exposing personal skill management',
    async (settingsEntry, label) => {
      const f = await fixture({ settingsEntry, personalSkills: true });
      try {
        const dialog = f.page.getByRole('dialog', {
          name: '设置',
          exact: true,
        });
        await dialog
          .getByRole('heading', { name: label, exact: true })
          .waitFor();
        expect(new URL(f.page.url()).searchParams.get('session')).toBe(A);
        expect(new URL(f.page.url()).searchParams.has('settings')).toBe(false);
        expect(
          await dialog.getByText('private-checklist', { exact: false }).count(),
        ).toBe(0);
        expect(
          await dialog
            .getByRole('button', { name: '卸载个人技能', exact: true })
            .count(),
        ).toBe(0);
        expect(f.state.personalSkillWrites).toEqual([]);
        expect(f.writes).toEqual([]);
        expect(f.errors).toEqual([]);
        expect(f.unexpected).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );

  async function openSettings(f: Awaited<ReturnType<typeof fixture>>) {
    await f.page
      .getByRole('textbox', { name: /^给 .+ 的消息$/ })
      .or(f.page.getByRole('region', { name: 'AI 员工空态', exact: true }))
      .first()
      .waitFor();
    const settings = f.page.getByRole('button', { name: '设置', exact: true });
    if (!(await settings.isVisible()))
      await f.page
        .getByRole('button', { name: '展开侧边栏', exact: true })
        .click();
    await settings.click();
    return f.page.getByRole('dialog', { name: '设置', exact: true });
  }

  async function openCapabilities(
    f: Awaited<ReturnType<typeof fixture>>,
    scope: 'work' | 'computer' = 'work',
  ) {
    const dialog = await openSettings(f);
    await selectSettings(dialog, scope === 'work' ? '工作方式' : '我的电脑');
    const panel = dialog.locator(`[data-capability-scope="${scope}"]`);
    // Expand through the same controls as a user before exercising each action.
    const group = panel.locator(':scope > details');
    if ((await group.getAttribute('open')) === null)
      await group.locator(':scope > summary').click();
    for (const card of await panel.locator('[data-capability]').all()) {
      if ((await card.getAttribute('open')) === null)
        await card.locator(':scope > summary').click();
    }
    return panel;
  }

  it('native Markdown receives the global heading, table and code typography tokens', async () => {
    const f = await fixture();
    try {
      f.state.reply =
        '# 样式验收\n\n正文与**加粗正文**。\n\n| 项目 | 金额 |\n| --- | --- |\n| 合成数据 | 123 |\n\n```javascript\nconst total = 123;\n```';
      await f.page.reload();
      const row = f.page.locator(`#message-${id(20)}`);
      const heading = row.getByRole('heading', { name: '样式验收' });
      await heading.waitFor();
      expect(
        await heading.evaluate((node) => ({
          size: getComputedStyle(node).fontSize,
          weight: getComputedStyle(node).fontWeight,
        })),
      ).toEqual({ size: '21px', weight: '700' });
      expect(
        await row
          .locator('td')
          .first()
          .evaluate((node) => getComputedStyle(node).fontSize),
      ).toBe('13px');
      expect(
        await row
          .locator('p')
          .first()
          .evaluate((node) => getComputedStyle(node).fontSize),
      ).toBe('14px');
      expect(
        await row
          .locator('strong')
          .first()
          .evaluate((node) => getComputedStyle(node).fontSize),
      ).toBe('14px');
      expect(
        await f.page
          .getByRole('textbox', { name: '给 Rice 的消息' })
          .evaluate((node) => getComputedStyle(node).fontSize),
      ).toBe('14px');
      const code = row.locator('pre code').first();
      await code.waitFor();
      expect(
        await code.evaluate((node) => getComputedStyle(node).fontSize),
      ).toBe('11px');
      expect(f.errors).toEqual([]);
    } finally {
      await f.close();
    }
  }, 30_000);

  it('native feedback hover, copy, rating dialog, retry, withdrawal and platform follow-up work together', async () => {
    const f = await fixture();
    try {
      const row = f.page.locator(`#message-${id(20)}`);
      const copy = row.getByRole('button', { name: '复制', exact: true });
      await f.page.mouse.move(20, 20);
      await expect
        .poll(() =>
          copy.locator('..').evaluate((n) => getComputedStyle(n).opacity),
        )
        .toBe('0');
      await row.hover();
      await copy.click();
      await row.getByRole('button', { name: '已复制', exact: true }).waitFor();
      expect(await row.getByRole('button', { name: /分支/ }).count()).toBe(0);
      await row
        .getByRole('button', { name: '有问题的回答', exact: true })
        .click();
      const dialog = f.page.getByRole('dialog', {
        name: '提交反馈',
        exact: true,
      });
      await dialog.waitFor();
      expect(
        await dialog.evaluate((node) => getComputedStyle(node).borderRadius),
      ).toBe('28px');
      const category = dialog.getByRole('button', {
        name: '任务结果',
        exact: true,
      });
      await f.page.keyboard.press('Tab');
      await category.focus();
      expect(
        await category.evaluate((node) => ({
          radius: getComputedStyle(node).borderRadius,
          outlineWidth: getComputedStyle(node).outlineWidth,
          outlineStyle: getComputedStyle(node).outlineStyle,
        })),
      ).toEqual({ radius: '8px', outlineWidth: '2px', outlineStyle: 'solid' });
      await category.click();
      await dialog
        .getByRole('textbox', { name: '反馈详情' })
        .fill('请补充数据来源');
      if (process.env.ALLRICE_FEEDBACK_SCREENSHOT)
        await f.page.screenshot({
          path: process.env.ALLRICE_FEEDBACK_SCREENSHOT + '-dialog.png',
        });
      f.state.feedbackError = true;
      await dialog
        .getByRole('button', { name: '提交反馈', exact: true })
        .click();
      await f.page.getByText('反馈保存失败', { exact: true }).waitFor();
      expect(
        await dialog.getByRole('textbox', { name: '反馈详情' }).inputValue(),
      ).toBe('请补充数据来源');
      f.state.feedbackError = false;
      await dialog
        .getByRole('button', { name: '提交反馈', exact: true })
        .click();
      await dialog.waitFor({ state: 'hidden' });
      expect(f.state.messageFeedback[0]).toMatchObject({
        rating: 'negative',
        category: 'task-result',
        note: '请补充数据来源',
      });
      await f.page.mouse.move(20, 20);
      await expect
        .poll(() =>
          copy.locator('..').evaluate((n) => getComputedStyle(n).opacity),
        )
        .toBe('1');
      await row.getByRole('button', { name: '取消标记', exact: true }).click();
      await expect.poll(() => f.state.messageFeedback.length).toBe(0);
      await row.getByRole('button', { name: '好的回答', exact: true }).click();
      await dialog
        .getByRole('button', { name: '提交反馈', exact: true })
        .click();
      await dialog.waitFor({ state: 'hidden' });
      await f.page.goto(`${origin}/?feedback-inbox=1`);
      await f.page.getByRole('button', { name: /测试租户 · 测试用户/ }).click();
      await f.page.getByRole('heading', { name: '对应问题' }).waitFor();
      await f.page.getByText('制作一份报告', { exact: true }).waitFor();
      await f.page
        .getByRole('combobox', { name: '反馈处理状态', exact: true })
        .selectOption('resolved');
      await f.page
        .getByRole('textbox', { name: '处理备注' })
        .fill('已补充来源规则');
      await f.page.getByRole('button', { name: '保存处理记录' }).click();
      await expect
        .poll(() => f.state.feedbackReview)
        .toEqual({ status: 'resolved', note: '已补充来源规则' });
      if (process.env.ALLRICE_FEEDBACK_SCREENSHOT)
        await f.page.screenshot({
          path: process.env.ALLRICE_FEEDBACK_SCREENSHOT + '-inbox.png',
        });
      expect(f.state.messageInputs).toHaveLength(0);
      expect(f.errors).toEqual([]);
    } finally {
      await f.close();
    }
  }, 30000);

  it.each([1440, 390])(
    'file copy toolbar seals the top of the reader while scrolling at width %s',
    async (width) => {
      const f = await fixture({ width });
      try {
        f.state.files = [
          {
            id: id(901),
            fileName: '工具记录.txt',
            mediaType: 'text/plain',
            sizeBytes: 18000,
            visibility: 'private',
            ownedByMe: true,
            category: 'uploads',
            deliverableVersion: null,
          },
        ];
        f.state.filePreview = {
          kind: 'text',
          mediaType: 'text/plain',
          text: Array.from(
            { length: 300 },
            (_, n) =>
              `记录 ${n}: timestamp=1781007600, adjustedClose=4.535999774932861`,
          ).join('\n'),
        };
        await f.page
          .getByRole('button', { name: '交付成果', exact: true })
          .click();
        const tree = f.panel.getByRole('region', {
          name: '交付成果',
          exact: true,
        });
        await tree
          .getByRole('button', { name: '工具记录.txt', exact: true })
          .click();
        const text = f.panel.getByRole('region', {
          name: '文件正文',
          exact: true,
        });
        await text.waitFor();
        const scrollport = f.panel.locator(
          '[class*="deliveryReadingArea"]:visible',
        );
        await scrollport.evaluate((e) => {
          e.scrollTop = 450;
        });
        expect(await scrollport.evaluate((e) => e.scrollTop)).toBeGreaterThan(
          0,
        );
        const banner = text.locator('.md-code-block > :first-child');
        await expect
          .poll(async () => {
            const [b, s] = await Promise.all([
              banner.boundingBox(),
              scrollport.boundingBox(),
            ]);
            return Math.abs(b!.y - s!.y);
          })
          .toBeLessThanOrEqual(1);
        const toolbar = f.panel.locator('[aria-label="文件操作"]');
        const top = await toolbar.boundingBox(),
          b = await banner.boundingBox();
        expect(b!.y).toBeGreaterThanOrEqual(top!.y + top!.height - 1);
        expect(
          await banner.evaluate((e) => {
            const r = e.getBoundingClientRect();
            return [1, r.width / 2, r.width - 1].every((x) =>
              e.contains(document.elementFromPoint(r.x + x, r.y + 1)),
            );
          }),
        ).toBe(true);
        await f.page.screenshot({
          path: `.local/reader/copy-toolbar-${width}.png`,
          animations: 'disabled',
        });
        await f.page
          .context()
          .grantPermissions(['clipboard-read', 'clipboard-write']);
        const displayedPage = await text.locator('code').textContent();
        expect(displayedPage).not.toBe(f.state.filePreview.text);
        await banner
          .getByRole('button', { name: '复制本页', exact: true })
          .click();
        await expect
          .poll(() => f.page.evaluate(() => navigator.clipboard.readText()))
          .toBe(displayedPage);
        expect(f.errors).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );

  it('personal deliverables lists both objects of a series and business cards open the same exact original', async () => {
    const f = await fixture();
    try {
      const older = artifact(10),
        latest = artifact(11);
      older.version.fileName = latest.version.fileName = '经营简报.md';
      latest.version.seriesId = older.version.seriesId;
      latest.version.version = 2;
      latest.version.parentVersionId = older.id;
      latest.version.parentObjectId = older.object.id;
      older.stale = true;
      older.latestVersionId = latest.id;
      older.provenance.runId = id(9592);
      f.state.items = [latest, older];
      f.state.messages = [
        {
          id: id(9590),
          role: 'assistant',
          runId: older.provenance.runId,
          status: 'completed',
          content: { text: '此前完成的经营简报。' },
          createdAt: older.version.createdAt,
        },
        {
          id: id(20),
          role: 'assistant',
          runId: latest.provenance.runId,
          status: 'completed',
          content: { text: '当前完成的经营简报。' },
          createdAt: latest.version.createdAt,
        },
      ];
      f.state.artifactTexts[older.id] =
        '# 旧稿固定正文\n\n只属于第一份的内容。';
      f.state.artifactTexts[latest.id] =
        '# 新稿固定正文\n\n只属于第二份的内容。';
      await f.page.reload();
      await f.page
        .locator('header')
        .getByRole('button', { name: '交付成果', exact: true })
        .click();
      const files = f.panel.getByRole('region', {
        name: '交付成果',
        exact: true,
      });
      await files.locator(`[data-file-id="${older.object.id}"]`).waitFor();
      expect(
        await files
          .getByRole('button', { name: '经营简报.md', exact: true })
          .count(),
      ).toBe(2);
      expect(await files.innerText()).not.toMatch(/·\s*v\d/);
      for (const [item, title] of [
        [latest, '新稿固定正文'],
        [older, '旧稿固定正文'],
      ] as const) {
        await files
          .locator(`[data-file-id="${item.object.id}"]`)
          .getByRole('button', { name: '经营简报.md', exact: true })
          .click();
        await f.panel
          .getByRole('heading', { name: title, exact: true })
          .waitFor();
        expect(
          await f.panel
            .getByRole('link', { name: '下载', exact: true })
            .getAttribute('href'),
        ).toContain(item.object.id);
        for (const name of [
          '历史版本',
          '查看最新版本',
          '刷新文件',
          '可见范围',
          '设为参考资料',
        ])
          expect(
            await f.panel.getByRole('button', { name, exact: true }).count(),
          ).toBe(0);
        await f.panel
          .getByRole('button', { name: '‹ 交付成果', exact: true })
          .click();
      }
      await f.panel
        .getByRole('button', { name: '关闭工作台', exact: true })
        .click();
      await f.page
        .locator(`#message-${id(9590)}`)
        .getByRole('button', { name: '侧栏预览 经营简报.md', exact: true })
        .click();
      await f.panel
        .getByRole('heading', { name: '旧稿固定正文', exact: true })
        .waitFor();
      expect(
        await f.panel
          .getByRole('link', { name: '下载', exact: true })
          .getAttribute('href'),
      ).toContain(older.object.id);
      expect(
        await f.panel
          .getByRole('button', { name: '刷新文件', exact: true })
          .count(),
      ).toBe(0);
      expect(await f.panel.locator('dl:visible dt').allTextContents()).toEqual([
        '员工交付',
        '来自对话',
      ]);
      expect(f.state.messageInputs).toEqual([]);
    } finally {
      await f.close();
    }
  }, 20000);

  it('document reader keeps mobile actions visible, uses native menus and preserves exact version downloads', async () => {
    const older = artifact(10),
      latest = artifact(11);
    latest.version.seriesId = older.version.seriesId;
    latest.version.version = 2;
    latest.version.parentVersionId = older.id;
    latest.version.parentObjectId = older.object.id;
    older.stale = true;
    older.latestVersionId = latest.id;
    older.provenance.runId = id(9592);
    const f = await fixture({
      technicalArtifacts: true,
      width: 390,
      initialArtifacts: [latest, older],
      initialMessages: [
        {
          id: id(9590),
          role: 'assistant',
          runId: older.provenance.runId,
          status: 'completed',
          content: { text: '此前完成的报告。' },
          createdAt: older.version.createdAt,
        },
        {
          id: id(20),
          role: 'assistant',
          runId: latest.provenance.runId,
          status: 'completed',
          content: { text: '当前完成的报告。' },
          createdAt: latest.version.createdAt,
        },
      ],
      initialFiles: [latest, older].map((item) => ({
        id: item.object.id,
        fileName: item.version.fileName,
        mediaType: item.object.mediaType,
        sizeBytes: item.object.sizeBytes,
        visibility: 'private',
        ownedByMe: true,
        category: 'exports',
        deliverableVersion: item.version.version,
      })),
    });
    try {
      await f.openWorkbench();
      await f.panel.getByRole('heading', { name: /COIN/ }).waitFor();
      const download = f.panel.getByRole('link', { name: '下载', exact: true });
      expect(await download.getAttribute('href')).toContain(latest.object.id);
      expect((await download.boundingBox())!.height).toBeGreaterThanOrEqual(32);
      expect(
        await f.panel
          .getByText(/版本与基线标识|历史执行位置|SaaS 文件库|查看原文/)
          .count(),
      ).toBe(0);
      // Dock retains hidden previews; measure the selected version's toolbar.
      // Native Dock adds a 1px divider and a 1px pane border.
      await expect
        .poll(async () => {
          const r = await f.panel
            .locator(
              `[data-document-id="${latest.id}"] [aria-label="文件操作"]`,
            )
            .boundingBox();
          return !!r && r.x >= 0 && r.x <= 2 && r.x + r.width <= 391;
        })
        .toBe(true);
      await f.page.screenshot({
        path: '.local/reader/mobile.png',
        animations: 'disabled',
      });
      await f.panel
        .getByRole('region', { name: '文件正文', exact: true })
        .evaluate((n) => {
          n.parentElement!.scrollTop = 400;
        });
      expect(await download.isVisible()).toBe(true);
      await f.fileAction('查看源文本');
      await f.panel
        .getByRole('region', { name: '源文本', exact: true })
        .waitFor();
      await f.panel
        .getByRole('button', { name: '更多文件操作', exact: true })
        .click();
      await f.page
        .getByRole('menuitem', { name: '查看预览', exact: true })
        .focus();
      await f.page.keyboard.press('Escape');
      expect(await f.panel.isVisible()).toBe(true);
      expect(
        await f.panel
          .getByRole('button', { name: '历史版本', exact: true })
          .count(),
      ).toBe(0);
      await f.panel
        .getByRole('button', { name: '关闭工作台', exact: true })
        .click();
      await f.page
        .getByRole('button', { name: '交付成果', exact: true })
        .click();
      const list = f.panel.getByRole('region', {
        name: '交付成果',
        exact: true,
      });
      await list.getByRole('heading', { name: '还没有交付成果' }).waitFor();
      expect(
        await list
          .getByRole('button', { name: latest.version.fileName, exact: true })
          .count(),
      ).toBe(0);
      expect(
        await list
          .getByRole('button', { name: older.version.fileName, exact: true })
          .count(),
      ).toBe(0);
      expect(await list.innerText()).not.toMatch(/·\s*v\d/);
      await f.panel
        .getByRole('button', { name: '关闭工作台', exact: true })
        .click();
      await f.page
        .locator(`#message-${id(9590)}`)
        .getByRole('button', {
          name: `侧栏预览 ${older.version.fileName}`,
          exact: true,
        })
        .click();
      await expect
        .poll(() =>
          f.panel
            .getByRole('link', { name: '下载', exact: true })
            .getAttribute('href'),
        )
        .toContain(older.object.id);
      expect(
        await f.panel
          .getByRole('button', { name: '查看最新版本', exact: true })
          .count(),
      ).toBe(0);
      expect(
        await f.page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await f.page.setViewportSize({ width: 1440, height: 950 });
      await f.panel.getByRole('heading', { name: /COIN/ }).waitFor();
      await f.page.screenshot({
        path: '.local/reader/desktop.png',
        animations: 'disabled',
      });
    } finally {
      await f.close();
    }
  }, 20_000);

  it.each([1440, 390])(
    'tool search intermediate records stay out of all personal delivery categories at %ipx',
    async (width) => {
      const raw = artifact(10);
      raw.version.fileName = `tool-result-web-search-${raw.object.id}.txt`;
      raw.version.changeSummary = `Tool result web.search; Run ${run}; call call-1`;
      raw.provenance.kind = 'legacy_deliverable';
      const f = await fixture({
        width,
        initialArtifacts: [raw],
        initialFiles: [
          {
            id: raw.object.id,
            fileName: raw.version.fileName,
            mediaType: 'text/plain',
            sizeBytes: 120,
            visibility: 'private',
            ownedByMe: true,
            category: 'exports',
            deliverableVersion: 1,
          },
        ],
      });
      try {
        await f.page
          .locator('header')
          .getByRole('button', { name: '交付成果', exact: true })
          .click();
        const directory = f.panel.getByRole('region', {
          name: '交付成果',
          exact: true,
        });
        for (const category of ['全部', '员工交付', '我的上传']) {
          await directory
            .getByRole('tab', { name: category, exact: true })
            .click();
          await directory
            .getByText('还没有交付成果', { exact: true })
            .waitFor();
          expect(await directory.locator('article').count()).toBe(0);
          expect(
            await directory
              .getByText(raw.version.fileName, { exact: true })
              .count(),
          ).toBe(0);
        }
      } finally {
        await f.close();
      }
    },
  );

  it.each([390, 1440])(
    'keeps retired sharing and reference controls absent through parent refresh at %ipx',
    async (width) => {
      const f = await fixture({
        technicalArtifacts: true,
        width,
        artifacts: true,
      });
      try {
        const saved: unknown[] = [];
        await f.page.route('**/api/v1/references/artifacts*', async (route) => {
          saved.push(route.request().method());
          await route.fulfill({ status: 404 });
        });
        await f.openWorkbench();
        await f.panel.getByRole('heading', { name: /COIN/ }).waitFor();
        for (const name of ['可见范围', '设为参考资料', '保存为参考资料'])
          expect(
            await f.panel.getByRole('button', { name, exact: true }).count(),
          ).toBe(0);
        await Promise.all([
          f.page.waitForResponse('**/api/v1/workspace/monthly-quota?*'),
          f.page.evaluate(() => window.dispatchEvent(new Event('focus'))),
        ]);
        expect(
          await f.page
            .getByRole('dialog', { name: '保存为参考资料', exact: true })
            .count(),
        ).toBe(0);
        for (const name of ['可见范围', '设为参考资料', '保存为参考资料'])
          expect(
            await f.panel.getByRole('button', { name, exact: true }).count(),
          ).toBe(0);
        expect(saved).toEqual([]);
        expect(f.errors).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );
  it.each([
    'active',
    'archived',
    'denied',
    'history-denied',
    'history-unavailable',
  ] as const)(
    'does not revive retired reference writes through lifecycle refresh: %s',
    async (outcome) => {
      const f = await fixture({ technicalArtifacts: true, artifacts: true });
      let release = () => {};
      try {
        const saved: unknown[] = [];
        await f.page.route('**/api/v1/references/artifacts*', async (route) => {
          saved.push(route.request().method());
          await route.fulfill({ status: 404 });
        });
        await f.openWorkbench();
        await f.panel.getByRole('heading', { name: /COIN/ }).waitFor();
        const absent = async () => {
          for (const name of ['可见范围', '设为参考资料', '保存为参考资料'])
            expect(
              await f.page.getByRole('button', { name, exact: true }).count(),
            ).toBe(0);
          expect(
            await f.page
              .getByRole('dialog', { name: '保存为参考资料', exact: true })
              .count(),
          ).toBe(0);
        };
        await absent();
        f.state.employeeInstanceDelay = new Promise<void>((done) => {
          release = done;
        });
        const historyOutcome =
          outcome === 'history-denied' || outcome === 'history-unavailable';
        if (historyOutcome)
          f.state.employeeHistoryDelay = f.state.employeeInstanceDelay;
        const selectedPath = `/api/v1/employee-instances/${id(7)}`;
        const isSelected = (url: string) =>
          new URL(url).pathname === selectedPath;
        const began = f.page.waitForRequest(
          (request) => request.method() === 'GET' && isSelected(request.url()),
        );
        await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await began;
        await absent();
        f.state.employeeInstanceArchived = outcome === 'archived';
        f.state.employeeInstanceStatus =
          outcome === 'denied' ? 403 : outcome === 'history-denied' ? 503 : 200;
        f.state.employeeHistoryStatus =
          outcome === 'history-denied'
            ? 403
            : outcome === 'history-unavailable'
              ? 503
              : 200;
        const listCompleted = historyOutcome
          ? f.page.waitForResponse(
              (response) =>
                new URL(response.url()).pathname ===
                '/api/v1/employee-instances',
            )
          : undefined;
        const completed = f.page.waitForResponse(
          (response) =>
            response.request().method() === 'GET' && isSelected(response.url()),
        );
        release();
        f.state.employeeInstanceDelay = null;
        await completed;
        if (listCompleted) await listCompleted;
        f.state.employeeHistoryDelay = null;
        if (outcome !== 'active' && outcome !== 'history-unavailable')
          await f.page
            .getByText(
              outcome === 'archived'
                ? 'AI 员工已归档，可以查看历史；恢复后才能继续工作。'
                : outcome === 'denied'
                  ? '没有权限，如需使用请联系管理员'
                  : '归档列表读取失败，请重试。',
              { exact: true },
            )
            .waitFor();
        await absent();
        if (outcome === 'history-denied') {
          f.state.employeeInstanceStatus = 200;
          f.state.employeeHistoryStatus = 200;
          const recovered = f.page.waitForResponse(
            (response) =>
              response.request().method() === 'GET' &&
              isSelected(response.url()),
          );
          await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
          await recovered;
          await absent();
        }
        expect(saved).toEqual([]);
        expect(f.errors).toEqual([]);
      } finally {
        release();
        f.state.employeeInstanceDelay = null;
        f.state.employeeHistoryDelay = null;
        await f.close();
      }
    },
  );

  it('isolates an employee scope denial and aborts its pending reads when workspace identity changes', async () => {
    const f = await fixture({ running: true });
    const startedAt = Date.now();
    const timeline: {
      ms: number;
      event: string;
      url?: string;
      status?: number;
      error?: string;
    }[] = [];
    let dropped = 0;
    const trace = (
      event: string,
      request?: Request,
      status?: number,
      error = request?.failure()?.errorText,
    ) => {
      if (timeline.length < 64)
        timeline.push({
          ms: Date.now() - startedAt,
          event,
          url: request?.url(),
          status,
          error,
        });
      else dropped++;
    };
    const oldWorkspace = f.state.workspace;
    const paths = [
      '/api/v1/employee-instances',
      `/api/v1/employee-instances/${id(7)}`,
    ];
    const held: Request[] = [],
      responses = new Set<Request>(),
      settled = new Map<Request, string>();
    let holdOldReads = false,
      oldRepliesFinished = 0,
      release = () => {};
    const oldReplies = new Promise<void>((done) => {
      release = done;
    });
    const relevant = (request: Request) =>
      request.method() === 'GET' &&
      paths.includes(new URL(request.url()).pathname);
    f.page.on('response', (response) => {
      if (!relevant(response.request())) return;
      responses.add(response.request());
      trace('response', response.request(), response.status());
    });
    f.page.on('requestfailed', (request) => {
      if (!relevant(request)) return;
      settled.set(request, 'failed');
      trace('requestfailed', request);
    });
    f.page.on('requestfinished', (request) => {
      if (!relevant(request)) return;
      settled.set(request, 'finished');
      trace('requestfinished', request);
    });
    try {
      await expect.poll(() => f.state.streamRequests).toBeGreaterThan(0);
      const input = f.page.getByRole('textbox', { name: /^给 .+ 的消息$/ });
      await input.waitFor();
      await f.page.route('**/api/v1/employee-instances**', async (route) => {
        const request = route.request(),
          url = new URL(request.url());
        if (
          !relevant(request) ||
          url.searchParams.get('workspaceId') !== oldWorkspace
        )
          return route.fallback();
        const heldOldRead = holdOldReads;
        if (heldOldRead) {
          held.push(request);
          trace('hold-entered', request);
          await oldReplies;
        }
        const status = heldOldRead || url.pathname === paths[0] ? 403 : 503;
        trace('old-reply', request, status);
        try {
          await route.fulfill({
            status,
            contentType: 'application/json',
            body: JSON.stringify({ error: { message: 'No access' } }),
          });
        } catch (cause) {
          if (!heldOldRead) throw cause;
          trace('cancelled-old-reply', request, status, String(cause));
        } finally {
          if (heldOldRead) oldRepliesFinished++;
        }
      });
      await Promise.all([
        f.page.waitForResponse((response) => {
          const url = new URL(response.url());
          return (
            url.pathname === paths[1] &&
            url.searchParams.get('workspaceId') === oldWorkspace &&
            response.status() === 503
          );
        }),
        f.page.evaluate(() => window.dispatchEvent(new Event('focus'))),
      ]);
      const denied = f.page.getByText('归档列表读取失败，请重试。', {
        exact: true,
      });
      await denied.waitFor();
      expect(await input.count()).toBe(0);
      holdOldReads = true;
      await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
      // An issued request is not yet proof that its route entered the hold.
      await expect.poll(() => held.length, { timeout: 5000 }).toBe(2);
      expect(
        held.map((request) => new URL(request.url()).pathname).sort(),
      ).toEqual([...paths].sort());
      for (const request of held) {
        expect(request.failure()).toBeNull();
        expect(responses.has(request)).toBe(false);
        expect(settled.has(request)).toBe(false);
        trace('pending-before-scope-change', request);
      }
      const newReads = Promise.all(
        paths.map((path) =>
          f.page.waitForResponse((response) => {
            const url = new URL(response.url());
            return (
              url.pathname === path &&
              url.searchParams.get('workspaceId') === id(51) &&
              response.status() === 200
            );
          }),
        ),
      );
      f.state.viewer = id(50);
      f.state.workspace = id(51);
      trace('scope-change');
      f.finishRun();
      await Promise.all([
        newReads,
        expect
          .poll(() => held.map((request) => settled.get(request)), {
            timeout: 5000,
          })
          .toEqual(['failed', 'failed']),
      ]);
      for (const request of held) {
        expect(request.failure()?.errorText).toContain('ERR_ABORTED');
        expect(await request.response()).toBeNull();
      }
      await input.waitFor();
      expect(await input.isEditable()).toBe(true);
      trace('new-scope-editable');
      release();
      await expect.poll(() => oldRepliesFinished, { timeout: 5000 }).toBe(2);
      await f.page.evaluate(
        () =>
          new Promise<void>((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done())),
          ),
      );
      expect(await input.isEditable()).toBe(true);
      expect(await denied.count()).toBe(0);
      expect(f.state.messageInputs).toEqual([]);
      expect(f.errors).toEqual([]);
      trace('late-denials-isolated');
    } finally {
      release();
      trace('finally');
      console.info(
        'MET249_SCOPE_TRACE',
        JSON.stringify({ startedAt, dropped, timeline }),
      );
      await f.close();
    }
  });

  it.each([390, 1440])(
    'keeps one shared reference surface across parent refreshes, closes it and quotes the exact revision at %ipx',
    async (width) => {
      const f = await fixture({ width, disabled: true });
      try {
        const shared = {
          ...fileReference(
            8440,
            catalogFile(8442, { fileName: '公司参考口径.txt' }),
          ),
          ownership: { scope: 'company' as const, organizationId: org },
          canMaintain: false,
        };
        const input = f.page.getByRole('textbox', { name: /给 .* 的消息/ });
        await input.fill('参考资料打开期间保留这段草稿');
        await f.page.route('**/api/v1/references?*', (route) =>
          route.fulfill({
            contentType: 'application/json',
            body: JSON.stringify({
              references: [shared],
              options: {
                workspaceId: workspace,
                platformMaintainer: false,
                maintenanceLevel: 'personal',
                writable: true,
                departmentId: null,
                departments: [],
              },
            }),
          }),
        );
        const dialog = f.page.getByRole('dialog', {
          name: '参考资料',
          exact: true,
        });
        for (let cycle = 0; cycle < 2; cycle++) {
          await f.page
            .getByRole('button', { name: '参考资料', exact: true })
            .click();
          await dialog
            .getByRole('textbox', { name: '查找参考资料', exact: true })
            .waitFor();
          await dialog
            .getByRole('button', { name: shared.fileName, exact: true })
            .waitFor();
          // The regular quota refresh rerenders ChatFlowClient while its
          // reference portal and the company-template sibling stay mounted.
          for (let refresh = 0; refresh < 3; refresh++) {
            await Promise.all([
              f.page.waitForResponse('**/api/v1/workspace/monthly-quota?*'),
              f.page.evaluate(() => window.dispatchEvent(new Event('focus'))),
            ]);
            await f.page.evaluate(
              () =>
                new Promise((done) =>
                  requestAnimationFrame(() => requestAnimationFrame(done)),
                ),
            );
            expect(await dialog.count()).toBe(1);
          }
          await dialog
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          await expect.poll(() => dialog.count()).toBe(0);
          expect(
            await f.page.evaluate(() => document.body.style.overflow),
          ).not.toBe('hidden');
        }
        await f.page
          .getByRole('button', { name: '参考资料', exact: true })
          .click();
        await dialog
          .getByRole('button', { name: '引用 v1', exact: true })
          .click();
        await dialog.waitFor({ state: 'hidden' });
        await f.page
          .getByRole('button', {
            name: `移除资料 ${shared.fileName} v1`,
            exact: true,
          })
          .waitFor();
        expect(await input.inputValue()).toBe('参考资料打开期间保留这段草稿');
        expect(f.state.messageInputs).toEqual([]);
        await input.press('Enter');
        await expect.poll(() => f.state.messageInputs.length).toBe(1);
        expect(f.state.messageInputs[0]!.referenceRevisionIds).toEqual([
          shared.revisionId,
        ]);
        expect(f.errors).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );

  it.each([
    { width: 1440, recommended: false },
    { width: 640, recommended: false },
    { width: 1440, recommended: true },
    { width: 640, recommended: true },
  ])(
    'prepares exact company template parameters without submitting, then preserves them in the original send at $width px (recommended=$recommended)',
    async ({ width, recommended }) => {
      const f = await fixture({
        width,
        taskSuggestions: recommended,
        disabled: !recommended,
      });
      const revisionId = id(8401),
        assetId = id(8402);
      const asset = CompanyAssetSchema.parse({
        id: assetId,
        organizationId: org,
        ownerId: id(8403),
        ownerName: '范本作者',
        kind: 'template',
        state: 'published',
        revision: 2,
        publishedRevisionId: revisionId,
        canEdit: false,
        pinned: true,
        latest: {
          id: revisionId,
          number: 1,
          digest: `sha256:${'c'.repeat(64)}`,
          createdAt: now,
          content: {
            kind: 'template',
            title: '季度经营简报',
            body: '填写本期数据并核对。',
            category: '运营',
            appliesToEmployeeIds: [],
            taskKeywords: [],
            sourceVersionId: id(8404),
            slots: [
              {
                key: 'period',
                label: '本期业务数据',
                required: true,
                multiline: true,
              },
            ],
          },
          file: {
            objectId: id(8405),
            checksum: `sha256:${'d'.repeat(64)}`,
            sizeBytes: 1000,
            fileName: '旧简报.txt',
            mediaType: 'text/plain',
            format: 'text',
          },
        },
      });
      const templateFile = catalogFile(8405, {
        fileName: asset.latest.file!.fileName,
        checksum: asset.latest.file!.checksum,
        sizeBytes: asset.latest.file!.sizeBytes,
        ownedByMe: false,
        canMaintain: false,
        sharing: { scope: 'company', departmentIds: [], departmentNames: [] },
        category: 'reference',
        isReference: true,
      });
      const templateReference = {
        ...fileReference(8406, templateFile),
        ownership: { scope: 'company' as const, organizationId: org },
        canMaintain: false,
        companyTemplate: { assetId, revisionId, digest: asset.latest.digest },
      };
      templateFile.reference = templateReference;
      f.state.workbenchFiles.push(templateFile);
      await f.page.route('**/api/v1/references?*', (route) =>
        route.fulfill({
          json: {
            references: [templateReference],
            options: {
              workspaceId: workspace,
              platformMaintainer: false,
              maintenanceLevel: 'personal',
              writable: true,
              departmentId: null,
              departments: [],
            },
          },
        }),
      );
      const ownDraft = {
        ...asset,
        id: id(8408),
        state: 'draft',
        publishedRevisionId: null,
        pinned: false,
        canEdit: true,
        latest: {
          ...asset.latest,
          id: id(8409),
          content: { ...asset.latest.content, title: '本人未发布范本草稿' },
        },
      };
      const directoryQueries: Record<string, string>[] = [];
      let withdrawn = false,
        deniedWrites = 0;
      await f.page.route('**/api/v1/company-assets*', async (route) => {
        if (route.request().method() !== 'GET') {
          deniedWrites++;
          return route.fulfill({ status: 403 });
        }
        const url = new URL(route.request().url());
        const value = {
          ...asset,
          state: withdrawn ? 'withdrawn' : 'published',
        };
        if (
          !url.searchParams.has('history') &&
          !url.searchParams.has('preview')
        )
          directoryQueries.push(Object.fromEntries(url.searchParams));
        const result = url.searchParams.get('history')
          ? {
              asset: value,
              revisions: [asset.latest],
              publishedRevisionIds: [revisionId],
            }
          : url.searchParams.get('preview')
            ? f.state.filePreview
            : {
                assets: url.searchParams.has('after') ? [ownDraft] : [value],
                nextCursor:
                  !url.searchParams.has('recommendations') &&
                  !url.searchParams.has('after')
                    ? assetId
                    : null,
                ruleBudget: {
                  maximumBytes: 16000,
                  maximumRules: 32,
                  publishedBytes: 0,
                },
              };
        return route.fulfill({ json: result });
      });
      try {
        const input = f.page.getByRole('textbox', { name: /给 .* 的消息/ });
        const openQuickDirectory = async () => {
          await f.page
            .getByRole('button', { name: '常用任务', exact: true })
            .click();
          if (width === 640)
            await f.page
              .getByRole('dialog', { name: '常用任务', exact: true })
              .getByRole('button', { name: '参考资料', exact: true })
              .click();
          else
            await f.page
              .getByRole('menuitem', { name: '参考资料', exact: true })
              .click();
        };
        const finalDraft = recommended
          ? '请汇总这一周的工作回顾'
          : '保留原有草稿';
        await input.fill(recommended ? '请整理本周周报' : finalDraft);
        if (recommended) await openQuickDirectory();
        else {
          await f.page
            .getByRole('button', { name: '参考资料', exact: true })
            .click();
        }
        if (!recommended)
          await f.page
            .getByRole('dialog', { name: '参考资料', exact: true })
            .getByRole('button', { name: '历史资料与草稿', exact: true })
            .click();
        const dialog = f.page.getByRole('dialog', {
          name: !recommended ? '历史资料与草稿' : '参考资料',
          exact: true,
        });
        if (recommended) {
          await expect
            .poll(() =>
              dialog.getByText('公司置顶', { exact: true }).isVisible(),
            )
            .toBe(true);
          expect(
            await dialog
              .getByRole('button', { name: '适用范本快览', exact: true })
              .getAttribute('aria-pressed'),
          ).toBe('true');
          expect(await dialog.textContent()).toContain(
            '最多 6 项，公司置顶优先',
          );
          const titles = dialog.locator(
            '[aria-label="公司范本目录"] article > strong',
          );
          const firstOrder = await titles.allTextContents();
          expect(firstOrder).toEqual(['季度经营简报']);
          expect(f.state.messageInputs).toHaveLength(0);
          expect(
            await f.page
              .getByRole('button', { name: '移除范本 季度经营简报' })
              .count(),
          ).toBe(0);
          await dialog
            .getByRole('button', { name: '全部范本与本人草稿', exact: true })
            .click();
          await dialog
            .getByRole('button', { name: '更多公司资料', exact: true })
            .click();
          await dialog
            .getByText('本人未发布范本草稿', { exact: true })
            .waitFor();
          expect(await titles.allTextContents()).toEqual([
            '季度经营简报',
            '本人未发布范本草稿',
          ]);
          expect(directoryQueries.at(-1)).toMatchObject({
            workspaceId: workspace,
            after: assetId,
          });
          await dialog
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          await dialog
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          await expect.poll(() => dialog.count()).toBe(0);
          await input.fill(finalDraft);
          await openQuickDirectory();
          await expect.poll(() => titles.allTextContents()).toEqual(firstOrder);
          const quickQueries = directoryQueries.filter(
            (query) => query.recommendations === '1',
          );
          expect(quickQueries).toHaveLength(2);
          expect(quickQueries[1]).toEqual(quickQueries[0]);
          expect(quickQueries[0]).toMatchObject({
            workspaceId: workspace,
            employeeId: expect.any(String),
          });
          for (const query of directoryQueries) {
            expect(query).not.toHaveProperty('task');
            expect(query).not.toHaveProperty('taskText');
          }
          expect(f.state.messageInputs).toHaveLength(0);
          expect(
            await f.page
              .getByRole('button', { name: '移除范本 季度经营简报' })
              .count(),
          ).toBe(0);
          await dialog
            .getByRole('combobox', { name: '范本分类', exact: true })
            .selectOption('运营');
          await dialog
            .getByRole('textbox', { name: '查找范本', exact: true })
            .fill('不存在的标题');
          await expect
            .poll(() =>
              dialog
                .getByRole('button', { name: '填写使用', exact: true })
                .count(),
            )
            .toBe(0);
          await dialog
            .getByRole('textbox', { name: '查找范本', exact: true })
            .fill('季度经营');
          await dialog
            .getByRole('button', { name: '填写使用', exact: true })
            .click();
        } else {
          await dialog
            .getByRole('button', { name: '查看范本', exact: true })
            .click();
          await dialog
            .getByRole('heading', { name: '上传的文件', exact: true })
            .waitFor();
          expect(
            await dialog
              .getByRole('combobox', { name: '公司资料修订', exact: true })
              .inputValue(),
          ).toBe(revisionId);
          expect(
            await dialog
              .getByRole('button', { name: '编辑范本草稿', exact: true })
              .count(),
          ).toBe(0);
          await dialog
            .getByRole('button', { name: '选用此修订', exact: true })
            .click();
        }
        await dialog
          .getByRole('textbox', { name: '本期业务数据', exact: true })
          .fill('十月：收入 120，成本 45\n实际数据');
        withdrawn = true;
        await dialog
          .getByRole('button', { name: '加入消息草稿', exact: true })
          .click();
        await expect
          .poll(() =>
            dialog
              .getByRole('alert')
              .filter({ hasText: '范本已变化' })
              .isVisible(),
          )
          .toBe(true);
        expect(f.state.messageInputs).toHaveLength(0);
        withdrawn = false;
        await dialog
          .getByRole('button', { name: '加入消息草稿', exact: true })
          .click();
        await expect.poll(() => dialog.count()).toBe(0);
        expect(await input.inputValue()).toContain(finalDraft);
        await expect
          .poll(() =>
            f.page
              .getByRole('button', { name: '移除范本 季度经营简报' })
              .isVisible(),
          )
          .toBe(true);
        expect(f.state.messageInputs).toHaveLength(0);
        expect(deniedWrites).toBe(0);
        await input.press('Enter');
        await expect.poll(() => f.state.messageInputs.length).toBe(1);
        expect(f.state.messageInputs[0]).toMatchObject({
          deliveryMode: 'follow_up',
          companyTemplates: [
            {
              assetId,
              revisionId,
              digest: asset.latest.digest,
              parameters: { period: '十月：收入 120，成本 45\n实际数据' },
            },
          ],
        });
        expect(f.errors).toEqual([]);
      } finally {
        await f.close();
      }
    },
    30_000,
  );

  it('artifact previews keep file actions and use the chat composer for revision requests', async () => {
    const f = await fixture({ artifacts: true });
    try {
      await f.panel.getByRole('heading', { name: /COIN/ }).waitFor();
      expect(
        await f.panel
          .getByRole('link', { name: '下载', exact: true })
          .isVisible(),
      ).toBe(true);
      expect(await f.panel.getByRole('textbox').count()).toBe(0);
      expect(await f.panel.getByText(/修改记录|让Rice修改/).count()).toBe(0);
      const input = f.page.getByRole('textbox', { name: '给 Rice 的消息' });
      await input.fill('请把 report-10.md 的结论放在开头');
      await f.panel
        .getByRole('button', { name: '关闭工作台', exact: true })
        .click();
      expect(await input.inputValue()).toBe('请把 report-10.md 的结论放在开头');
      await input.press('Enter');
      await expect.poll(() => f.state.messageInputs.length).toBe(1);
      expect(f.state.messageInputs[0]?.text).toBe(
        '请把 report-10.md 的结论放在开头',
      );
      expect(f.errors).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it.each([1440, 390, 320])(
    'compact dialogs preserve selection, connection and folder actions at width %s',
    async (width) => {
      const f = await fixture({
        width,
        touch: width < 600,
        employeeCount: 2,
        employeeHistory: true,
      });
      try {
        if (width < 600)
          await f.page
            .getByRole('button', { name: '展开侧边栏', exact: true })
            .click();
        await f.page
          .getByRole('button', { name: '创建员工', exact: true })
          .click();
        const picker = f.page.getByRole('dialog', {
          name: '创建 AI 员工',
          exact: true,
        });
        await picker.waitFor();
        const assertFits = async (selector: typeof picker) => {
          const box = await selector.boundingBox();
          expect(box!.x).toBeGreaterThanOrEqual(0);
          expect(box!.x + box!.width).toBeLessThanOrEqual(width);
          expect(
            await selector.evaluate((node) =>
              [...node.querySelectorAll('*')]
                .filter(
                  (child) =>
                    child.checkVisibility() &&
                    child.scrollWidth > child.clientWidth + 1 &&
                    getComputedStyle(child).display !== 'inline',
                )
                .map((child) => ({
                  tag: child.tagName,
                  className: child.className,
                  scrollWidth: child.scrollWidth,
                  clientWidth: child.clientWidth,
                })),
            ),
          ).toEqual([]);
        };
        await assertFits(picker);
        if (process.env.ALLRICE_DIALOG_SCREENSHOT)
          await f.page.screenshot({
            path: `${process.env.ALLRICE_DIALOG_SCREENSHOT}-create-${width}.png`,
          });
        await f.page.keyboard.press('Escape');
        expect(await picker.count()).toBe(0);
        if (width < 600)
          await f.page
            .getByRole('button', { name: '收起侧边栏', exact: true })
            .click();
        f.state.bridgeDevices = [
          {
            id: id(901),
            name: 'M5-Max.local · AllRice 助手',
            platform: 'macos-arm64',
            status: 'online',
            clientVersion: '0.6.0-dev.7',
            lastSeenAt: now,
            folderGrants: [],
            readiness: (
              [
                'local.fs.read',
                'local.fs.write',
                'local.git.status',
                'local.browser',
                'local.process',
                'local.development',
                'local.preview',
                'local.mcp',
                'local.office',
              ] as const
            ).map((capability) => ({
              capability,
              state:
                capability === 'local.mcp' || capability === 'local.office'
                  ? ('unsupported' as const)
                  : ('ready' as const),
              reason:
                capability === 'local.mcp'
                  ? 'local_mcp_disabled'
                  : capability === 'local.office'
                    ? 'office_not_implemented'
                    : 'ready',
              missing: [],
              versions: { bridge: '0.6.0-dev.7' },
              observedAt: now,
            })),
          },
        ];
        await f.page
          .getByRole('button', {
            name: '电脑未连接，点击查看如何连接',
            exact: true,
          })
          .click();
        const settings = f.page.getByRole('dialog', {
          name: '设置',
          exact: true,
        });
        const computer = settings.locator('[data-bridge-settings]');
        await computer.getByText('未连接文件夹', { exact: true }).waitFor();
        expect(await f.page.getByRole('dialog').count()).toBe(1);
        await settings
          .getByRole('heading', { name: '连接与管理电脑', exact: true })
          .waitFor();
        const connect = computer.getByRole('button', {
          name: '连接文件夹',
          exact: true,
        });
        expect(
          await connect.evaluate((button) => getComputedStyle(button).fontSize),
        ).toBe('13px');
        expect((await connect.boundingBox())!.height).toEqual(
          pixelGeometry(width < 600 ? 44 : 32),
        );
        expect(
          (await computer
            .getByRole('button', { name: '刷新状态', exact: true })
            .boundingBox())!.y,
        ).toBeLessThan(
          (await computer.locator('[data-bridge-folder]').boundingBox())!.y,
        );
        await settings
          .getByRole('button', { name: '返回我的电脑', exact: true })
          .click();
        const management = settings.getByRole('button', {
          name: '连接与管理电脑',
          exact: true,
        });
        await management.waitFor();
        expect(await management.innerText()).toContain('电脑\n已连接');
        expect(await management.innerText()).toContain('文件夹\n未连接');
        expect(
          await management
            .locator('[data-ready]')
            .evaluateAll((nodes) =>
              nodes.map((node) => getComputedStyle(node).fontSize),
            ),
        ).toEqual(['13px', '13px']);
        await management.click();
        await connect.waitFor();
        expect(
          await computer.getByText('已连接', { exact: true }).isVisible(),
        ).toBe(true);
        expect(
          await computer
            .getByRole('button', { name: '生成配对码', exact: true })
            .isVisible(),
        ).toBe(false);
        const capabilities = computer.locator('[data-bridge-capabilities]');
        expect(await capabilities.getAttribute('open')).toBeNull();
        expect(
          await capabilities.locator(':scope > summary').innerText(),
        ).toContain('7 项可用 · 1 项未就绪');
        expect(
          await capabilities
            .locator('strong')
            .filter({ hasText: /^文件读取$/ })
            .isVisible(),
        ).toBe(false);
        await capabilities.locator(':scope > summary').click();
        await capabilities
          .locator('strong')
          .filter({ hasText: /^文件读取$/ })
          .waitFor();
        expect(
          await capabilities.getByText('本机应用', { exact: true }).count(),
        ).toBe(0);
        expect(await capabilities.locator('strong').count()).toBe(8);
        expect(f.state.bridgeDevices[0]!.readiness).toHaveLength(9);
        await capabilities.locator(':scope > summary').click();
        await assertFits(computer);
        if (process.env.ALLRICE_DIALOG_SCREENSHOT)
          await f.page.screenshot({
            path: `${process.env.ALLRICE_DIALOG_SCREENSHOT}-empty-${width}.png`,
          });
        await computer
          .getByRole('button', { name: '连接文件夹', exact: true })
          .click();
        await expect
          .poll(() => f.state.bridgeSelections)
          .toEqual([`/api/v1/bridge/devices/${id(901)}/workspace-selection`]);
        f.state.bridgeDevices[0]!.folderGrants = [
          { id: id(902), label: 'AI-what' },
        ];
        await computer
          .getByRole('button', { name: '刷新状态', exact: true })
          .click();
        await computer.getByText('AI-what', { exact: true }).waitFor();
        await settings
          .getByRole('button', { name: '返回我的电脑', exact: true })
          .click();
        expect(await management.innerText()).toContain('文件夹\n已连接');
        await management.click();
        await computer.getByText('AI-what', { exact: true }).waitFor();
        if (process.env.ALLRICE_DIALOG_SCREENSHOT)
          await f.page.screenshot({
            path: `${process.env.ALLRICE_DIALOG_SCREENSHOT}-connected-${width}.png`,
          });
        if (width === 1440 && process.env.ALLRICE_DIALOG_SCREENSHOT) {
          await f.page.evaluate(() =>
            document.body.setAttribute('data-ds-dark-theme', ''),
          );
          await f.page.screenshot({
            path: `${process.env.ALLRICE_DIALOG_SCREENSHOT}-connected-dark.png`,
          });
          await f.page.evaluate(() =>
            document.body.removeAttribute('data-ds-dark-theme'),
          );
        }
        f.state.bridgeError = true;
        await computer
          .getByRole('button', { name: '刷新状态', exact: true })
          .click();
        await computer
          .locator('[data-bridge-connection]')
          .getByText('待确认', { exact: true })
          .waitFor();
        expect(
          await computer.getByText('AI-what', { exact: true }).count(),
        ).toBe(0);
        expect(
          await computer
            .getByRole('button', { name: '连接文件夹', exact: true })
            .count(),
        ).toBe(0);
        expect(
          await computer
            .getByRole('button', { name: '断开连接', exact: true })
            .count(),
        ).toBe(0);
        f.state.bridgeError = false;
        await computer
          .getByRole('button', { name: '刷新状态', exact: true })
          .click();
        await computer.getByText('AI-what', { exact: true }).waitFor();
        await computer
          .getByRole('button', { name: '断开连接', exact: true })
          .click();
        expect(f.state.bridgeDevices[0]!.folderGrants).toHaveLength(1);
        await computer
          .getByRole('button', { name: '取消', exact: true })
          .click();
        expect(f.state.bridgeDevices[0]!.folderGrants).toHaveLength(1);
        await computer
          .getByRole('button', { name: '断开连接', exact: true })
          .click();
        await computer
          .getByRole('button', { name: '确认断开', exact: true })
          .click();
        await computer.getByText('未连接文件夹', { exact: true }).waitFor();
        expect(f.state.bridgeDevices[0]!.folderGrants).toEqual([]);
        expect(f.state.bridgeDevices[0]!.status).toBe('online');
        await computer.getByText('下载与安装', { exact: true }).click();
        await computer
          .getByRole('link', {
            name: '下载 AllRice 助手（Apple 芯片） · v0.6.0-dev.7',
            exact: true,
          })
          .waitFor();
        expect(
          await computer.getByRole('link', { name: /Intel/ }).count(),
        ).toBe(0);
        await computer
          .getByRole('button', { name: '生成配对码', exact: true })
          .click();
        await computer.getByText('ABCD1234', { exact: true }).waitFor();
        await assertFits(computer);
        if (width === 1440) {
          await f.context.grantPermissions([
            'clipboard-read',
            'clipboard-write',
          ]);
          await computer
            .getByRole('button', { name: '复制配对码', exact: true })
            .click();
          expect(
            await f.page.evaluate(() => navigator.clipboard.readText()),
          ).toBe('ABCD1234');
        }
        f.state.bridgeDevices[0]!.status = 'offline';
        await computer
          .getByRole('button', { name: '刷新状态', exact: true })
          .click();
        await computer
          .locator('[data-bridge-connection]')
          .getByText('未连接', { exact: true })
          .waitFor();
        expect(
          await computer.getByText('已是最新版', { exact: true }).count(),
        ).toBe(0);
        expect(
          await computer
            .getByRole('button', { name: '连接文件夹', exact: true })
            .count(),
        ).toBe(0);
        if (process.env.ALLRICE_DIALOG_SCREENSHOT)
          await f.page.screenshot({
            path: `${process.env.ALLRICE_DIALOG_SCREENSHOT}-offline-${width}.png`,
          });
        await settings
          .getByRole('button', { name: '返回我的电脑', exact: true })
          .click();
        expect(await management.innerText()).toContain('电脑\n未连接');
        expect(await management.innerText()).toContain('文件夹\n未连接');
        await f.page.keyboard.press('Escape');
        expect(await computer.count()).toBe(0);
        expect(f.errors).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );

  it.each<[number, number, string]>([
    [1440, 1, '财务助手'],
    [390, 1, '财务助手'],
    [1440, 2, '🤖文案专家'],
  ])(
    'creates a named colored employee with one idempotent request at width %s with %s assigned employees: %s',
    async (width, employeeCount, employeeName) => {
      const f = await fixture({
        width,
        touch: width < 600,
        employeeCount,
        appearance: 'light',
      });
      const created = EmployeeInstanceSchema.parse({
        id: id(8100),
        assignmentId: id(7),
        organizationId: org,
        workspaceId: workspace,
        ownerId: user,
        kind: 'custom',
        revision: 1,
        profile: {
          name: employeeName,
          mission: '理解目标，推进工作，交付清晰、可用的结果。',
          workStyle:
            '先确认目标和资料，再分步执行；信息不足时及时说明，交付时列出待确认事项。',
          expressionStyle: 'structured',
          appearance: {
            avatarType: 'initials',
            avatarValue: Array.from(employeeName)[0]!,
            accentColor: 'coral',
          },
        },
        creationSource: { kind: 'tenant_version', employeeVersionId: id(8) },
        source: { kind: 'tenant_version', employeeVersionId: id(8) },
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
      });
      const requests: Record<string, unknown>[] = [],
        sessions: Record<string, unknown>[] = [];
      try {
        await f.page.route('**/api/v1/employee-instances', async (route) => {
          requests.push(route.request().postDataJSON());
          f.state.createdEmployeeInstances = [created]; // First write succeeds but its response is lost.
          await route.fulfill({
            status: requests.length === 1 ? 503 : 201,
            contentType: 'application/json',
            body: JSON.stringify(
              requests.length === 1
                ? { error: { message: '创建结果暂时无法读取，请重试。' } }
                : { instance: created },
            ),
          });
        });
        await f.page.route('**/api/v1/sessions', async (route) => {
          if (route.request().method() !== 'POST') return route.fallback();
          sessions.push(route.request().postDataJSON());
          await route.fulfill({
            status: 201,
            contentType: 'application/json',
            body: JSON.stringify({
              session: { ...session(A), employeeInstanceId: created.id },
            }),
          });
        });
        if (width < 600)
          await f.page
            .getByRole('button', { name: '展开侧边栏', exact: true })
            .click();
        expect(
          await f.page
            .getByRole('button', { name: '定制小白', exact: true })
            .count(),
        ).toBe(0);
        await f.page
          .getByRole('button', { name: '创建员工', exact: true })
          .click();
        expect(
          await f.page.getByRole('dialog', { name: '选择 AI 员工' }).count(),
        ).toBe(0);
        const picker = f.page.getByRole('dialog', {
          name: '创建 AI 员工',
        });
        await picker.getByRole('combobox', { name: '表达偏好' }).waitFor();
        expect(
          await picker.getByRole('combobox', { name: '表达偏好' }).count(),
        ).toBe(1);
        expect(
          await picker.getByText('基础员工', { exact: true }).count(),
        ).toBe(0);
        expect(
          await picker.getByRole('radio', { name: '科技蓝' }).isChecked(),
        ).toBe(true);
        expect(await picker.getByRole('radio').count()).toBe(10);
        const nameInput = picker.getByRole('textbox', { name: '员工名字' });
        const createGeometry = await measureFixedDialog(picker);
        const createLayout = await picker.evaluate((node) => {
          const header = node.querySelector('h2')!,
            name = node.querySelector('input[data-employee-name]')!,
            identity = name.closest('section')!;
          return {
            titleSize: getComputedStyle(header).fontSize,
            titleLineHeight: getComputedStyle(header).lineHeight,
            titleWeight: getComputedStyle(header).fontWeight,
            identityPadding: getComputedStyle(identity).padding,
            identityBackground: getComputedStyle(identity).backgroundColor,
            personaPadding: getComputedStyle(identity.parentElement!).padding,
            personaBorder: getComputedStyle(identity.parentElement!)
              .borderTopWidth,
          };
        });
        expect(createLayout.titleSize).toBe('20px');
        expect(createLayout.titleLineHeight).toBe('28px');
        expect(createLayout.titleWeight).toBe('600');
        expect(createLayout.identityPadding).toBe('0px');
        expect(createLayout.identityBackground).toBe('rgba(0, 0, 0, 0)');
        expect(createLayout.personaPadding).toBe('0px');
        expect(createLayout.personaBorder).toBe('0px');
        expect(createGeometry.width).toEqual(
          pixelGeometry(width < 600 ? createGeometry.viewportWidth - 32 : 560),
        );
        expect(createGeometry.left).toEqual(
          pixelGeometry(
            (createGeometry.viewportWidth - createGeometry.width) / 2,
          ),
        );
        for (const field of ['员工名字', '使命', '工作方式'])
          expect(
            await picker
              .getByRole('textbox', { name: field, exact: true })
              .evaluate((node) => getComputedStyle(node).fontSize),
          ).toBe(width < 600 ? '16px' : '14px');
        expect(
          await picker
            .getByRole('textbox', { name: '使命', exact: true })
            .inputValue(),
        ).toBe(created.profile.mission);
        expect(
          await picker
            .getByRole('textbox', { name: '工作方式', exact: true })
            .inputValue(),
        ).toBe(created.profile.workStyle);
        expect(await nameInput.getAttribute('placeholder')).toBe(
          '例如： 文案专家、财务专员、商务分析师',
        );
        await nameInput.fill(employeeName);
        await picker.getByRole('radio', { name: '珊瑚红' }).check();
        await picker
          .getByRole('button', { name: '确认创建', exact: true })
          .click();
        await picker.getByRole('alert').waitFor();
        await picker
          .getByRole('button', { name: '确认创建', exact: true })
          .click();
        await expect.poll(() => picker.count()).toBe(0);
        await expect
          .poll(() =>
            f.page
              .locator('main > section')
              .getAttribute('data-employee-accent'),
          )
          .toBe('coral');
        expect(requests).toHaveLength(2);
        expect(requests[1]).toEqual(requests[0]);
        expect(requests[0]).toMatchObject({
          assignmentId: id(7),
          workspaceId: workspace,
          profile: created.profile,
        });
        expect(requests[0]).not.toHaveProperty('ownerId');
        const input = f.page.getByRole('textbox', {
          name: `给 ${employeeName} 的消息`,
        });
        await input.fill('请把你的名字改为小禾。以后回答保持简洁。');
        await input.press('Enter');
        await expect.poll(() => sessions.length).toBe(1);
        expect(sessions[0]).toMatchObject({
          employeeAssignmentId: id(7),
          employeeInstanceId: created.id,
        });
        await expect.poll(() => f.state.messageInputs.length).toBe(1);
        expect(f.state.createdEmployeeInstances).toHaveLength(1);
        expect(f.errors).toEqual([]);
      } finally {
        await f.close();
      }
    },
    30_000,
  );

  // Capture the approved seven states from mounted product DOM. The four
  // native instances retain the 40 preview names and add four desktop seams.
  for (const [device, width, height] of [
    ['desktop', 1440, 1000],
    ['mobile', 390, 844],
  ] as const)
    for (const appearance of ['light', 'dark'] as const)
      it(`MET249 approved create-employee states mount Chatflow at ${width}px ${appearance}`, async ({
        task,
      }) => {
        const f = await fixture({
          width,
          touch: device === 'mobile',
          employeeCount: 2,
          employeeHistory: true,
          employeeHistoryCount: 3,
          officeHistoryCount: 0,
          appearance,
        });
        const evidence = resolve('.local/met249-create-employee');
        const screenshots = join(evidence, 'screenshots');
        const captures: Array<Record<string, unknown>> = [];
        const creationRequests: Array<
          ReturnType<typeof CreateEmployeeInstanceInputSchema.parse>
        > = [];
        const sessionCreates: unknown[] = [];
        let completed = false;
        let firstFailure: unknown;
        const cleanupErrors: unknown[] = [];
        let seams: Awaited<ReturnType<typeof fixture>> | undefined;
        let nativeIcon: Awaited<ReturnType<typeof fixture>> | undefined;
        let nativeCleanup: ReturnType<typeof createFailureCleanup> | undefined;
        let failurePage: Page | undefined = f.page;
        const seamWrites: Array<{ method: string; path: string }> = [];
        const tree = () =>
          f.page.getByRole('tree', { name: '员工与工作', exact: true });
        const group = (name: string) =>
          tree().getByRole('region', { name, exact: true });
        const pending = () =>
          tree().getByRole('treeitem').filter({ hasText: '新会话' });
        const expectPendingTime = async () => {
          const label = pending().getByText('新会话', { exact: true });
          const time = pending().getByText('现在', { exact: true });
          await time.waitFor();
          const [labelBox, timeBox, rowBox] = await Promise.all([
            label.boundingBox(),
            time.boundingBox(),
            pending().boundingBox(),
          ]);
          expect(labelBox).not.toBeNull();
          expect(timeBox).not.toBeNull();
          expect(rowBox).not.toBeNull();
          expect(timeBox!.x).toBeGreaterThan(labelBox!.x + labelBox!.width);
          expect(timeBox!.x + timeBox!.width).toBeLessThanOrEqual(
            rowBox!.x + rowBox!.width,
          );
          expect(timeBox!.y).toEqual(pixelGeometry(labelBox!.y));
        };
        const expectCreatedIdentity = async (created: Locator) => {
          const createdName = created.getByText('财务专员', { exact: true });
          expect(
            await createdName.evaluate(
              (node) => node.scrollWidth <= node.clientWidth,
            ),
            'a four-character employee name remains readable in the sidebar',
          ).toBe(true);
          expect(
            await createdName.evaluate(
              (node) => node.scrollHeight <= node.clientHeight,
            ),
          ).toBe(true);
          const nameBox = (await createdName.boundingBox())!;
          const headerBox = (await created
            .getByRole('treeitem')
            .first()
            .locator('..')
            .boundingBox())!;
          const count = created.getByText('0 个工作', { exact: true });
          expect(
            await count.evaluate(
              (node) =>
                node.parentElement!.scrollWidth <=
                node.parentElement!.clientWidth,
            ),
          ).toBe(true);
          const countBox = (await count.boundingBox())!;
          const actionBoxes = await Promise.all(
            [
              created.getByRole('button', { name: '和 财务专员 开新会话' }),
              created.getByRole('button', { name: '查看财务专员详情' }),
            ].map(async (button) => (await button.boundingBox())!),
          );
          expect(actionBoxes[0]!.x + actionBoxes[0]!.width).toBeLessThanOrEqual(
            actionBoxes[1]!.x,
          );
          for (const action of actionBoxes) {
            expect(
              Math.abs(
                action.y +
                  action.height / 2 -
                  (headerBox.y + headerBox.height / 2),
              ),
              'employee actions stay vertically centered at the card right',
            ).toBeLessThanOrEqual(1);
            expect(action.x).toBeGreaterThanOrEqual(nameBox.x + nameBox.width);
            if (device === 'mobile') {
              expect(action.width).toBeGreaterThanOrEqual(44);
              expect(action.height).toBeGreaterThanOrEqual(44);
            }
            for (const text of [nameBox, countBox]) {
              const overlaps =
                text.x < action.x + action.width &&
                text.x + text.width > action.x &&
                text.y < action.y + action.height &&
                text.y + text.height > action.y;
              expect(overlaps, 'employee actions do not cover identity').toBe(
                false,
              );
            }
          }
          return actionBoxes;
        };
        const expectCreatedHero = async () => {
          const heading = f.page.getByRole('heading', {
            name: '财务专员已创建，开始第一项工作吧',
            exact: true,
          });
          const text = await heading.evaluate((node) => {
            const range = document.createRange();
            range.selectNodeContents(node);
            const box = node.getBoundingClientRect();
            const rects = [...range.getClientRects()];
            return {
              fontSize: getComputedStyle(node).fontSize,
              complete:
                rects.length > 0 &&
                rects.every(
                  (rect) => rect.left >= box.left && rect.right <= box.right,
                ),
              lines: new Set(rects.map((rect) => Math.round(rect.top))).size,
            };
          });
          expect(text.fontSize).toBe(device === 'mobile' ? '20px' : '24px');
          expect(
            text.complete,
            'the complete success title stays readable',
          ).toBe(true);
          const viewportWidth = f.page.viewportSize()!.width;
          if (viewportWidth >= 390)
            expect(text.lines).toBe(
              device === 'mobile' && viewportWidth === 390 ? 2 : 1,
            );
          const mark = heading.locator('..').locator(':scope > span');
          expect(
            await mark.evaluate((node) => {
              const css = getComputedStyle(node);
              const box = node.getBoundingClientRect();
              return [box.width, box.height, css.backgroundColor, css.color];
            }),
          ).toEqual(
            pixelGeometry([56, 56, 'rgb(59, 130, 246)', 'rgb(9, 13, 22)']),
          );
        };
        const expectMobileHeader = async () => {
          const title = f.page.locator('header h1');
          expect(await title.textContent()).toBe('新的工作');
          expect(
            await title.evaluate((node) => {
              const range = document.createRange();
              range.selectNodeContents(node);
              const text = range.getBoundingClientRect();
              const box = node.getBoundingClientRect();
              return (
                text.width > 0 &&
                text.left >= box.left &&
                text.right <= box.right
              );
            }),
            'the complete conversation title remains readable beside the tools',
          ).toBe(true);
          const archive = f.page.getByRole('button', {
            name: '查看归档',
            exact: true,
          });
          const actions = archive.locator('..');
          const bounds = (await actions.boundingBox())!;
          expect(bounds.width).toBeGreaterThan(0);
          expect(
            await actions.evaluate((node) => getComputedStyle(node).overflowX),
          ).toBe('auto');
          const overflow = await actions.evaluate((node) => {
            const overflowing = node.scrollWidth > node.clientWidth;
            node.scrollLeft = node.scrollWidth;
            const reachedEnd = !overflowing || node.scrollLeft > 0;
            node.scrollLeft = 0;
            return { overflowing, reachedEnd };
          });
          expect(overflow.reachedEnd).toBe(true);
          // Main's native icon entries can fit at 390px; the 300px case must
          // still exercise horizontal overflow without sacrificing the title.
          if (f.page.viewportSize()!.width === 300)
            expect(overflow.overflowing).toBe(true);
          for (const name of [
            '查看归档',
            '子智能体',
            /^交付成果(?:，\d+ 项新增)?$/,
            '企业资料',
            '记忆',
            '能力',
            '展开工作台',
          ]) {
            expect(
              await actions.getByRole('button', { name, exact: true }).count(),
            ).toBe(1);
          }
          // Check every currently rendered native header control, including
          // the panel entry, rather than retaining the retired text buttons.
          const buttons = actions.getByRole('button');
          expect(await buttons.count()).toBe(7);
          for (const button of await buttons.all()) {
            await button.focus();
            await button.click({ trial: true });
            const box = (await button.boundingBox())!;
            expect(box.x).toBeGreaterThanOrEqual(bounds.x - 1);
            expect(box.x + box.width).toBeLessThanOrEqual(
              bounds.x + bounds.width + 1,
            );
          }
          await archive.focus();
        };
        const sidebar = async () => {
          const expand = f.page.getByRole('button', {
            name: '展开侧边栏',
            exact: true,
          });
          if (await expand.isVisible()) await expand.click();
          await expect
            .poll(() =>
              f.page
                .locator('#chat-sidebar')
                .evaluate((node) =>
                  Math.round(node.getBoundingClientRect().left),
                ),
            )
            .toBe(0);
        };
        const capture = async (
          state: string,
          suffix = '',
          details: Record<string, unknown> = {},
          page = f.page,
        ) => {
          expect(page.viewportSize()).toEqual({ width, height });
          await expect
            .poll(() => page.locator('html').getAttribute('data-theme'))
            .toBe(appearance);
          expect(
            await page
              .locator('body')
              .evaluate((node) => node.hasAttribute('data-ds-dark-theme')),
          ).toBe(appearance === 'dark');
          await page.evaluate(() => document.fonts.ready);
          expect(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
          ).toBe(true);
          const file = `${device}-${appearance}-${state}${suffix}.png`;
          const bytes = await page.screenshot({
            path: join(screenshots, file),
            animations: 'disabled',
          });
          captures.push({
            runRelativePath: `.local/met249-create-employee/screenshots/${file}`,
            sourceInstanceId: task.id,
            sourceInstanceName: task.name,
            viewportWidth: width,
            viewportHeight: height,
            host: 'ChatFlowClient',
            theme: appearance,
            state,
            sha256: createHash('sha256').update(bytes).digest('hex'),
            bytes: bytes.length,
            ...details,
          });
        };
        const expectGlobalEmpty = async (
          page = f.page,
          workbenchState: 'closed' | 'open' = 'closed',
        ) => {
          const empty = page.getByRole('region', {
            name: 'AI 员工空态',
            exact: true,
          });
          await empty
            .getByRole('heading', { name: 'AI 员工', exact: true })
            .waitFor();
          await empty
            .getByText('点卡片上的加号开始', { exact: true })
            .waitFor();
          expect(
            await page.getByRole('textbox', { name: /^给 .+ 的消息$/ }).count(),
          ).toBe(0);
          expect(new URL(page.url()).searchParams.get('session')).toBeNull();
          expect(
            await page
              .getByRole('tree', { name: '员工与工作' })
              .getByRole('treeitem')
              .filter({ hasText: '新会话' })
              .count(),
          ).toBe(0);
          const header = page.locator('header').filter({
            has: page.getByRole('heading', { name: 'AI 员工', exact: true }),
          });
          expect(
            await header.evaluate(
              (node) => node.getBoundingClientRect().height,
            ),
          ).toEqual(pixelGeometry(72));
          expect(
            await header
              .getByRole('button', { name: /^交付成果(?:，\d+ 项新增)?$/ })
              .count(),
          ).toBe(1);
          expect(
            await header
              .getByRole('button', { name: /^(?:展开|收起)工作台$/ })
              .count(),
          ).toBe(workbenchState === 'open' ? 0 : 1);
          const mark = empty.locator('span[aria-hidden="true"]');
          expect(
            await empty
              .getByRole('heading', { name: 'AI 员工', exact: true })
              .evaluate((node) => {
                const css = getComputedStyle(node);
                return [css.fontSize, css.lineHeight, css.fontWeight];
              }),
          ).toEqual(['24px', '32px', '600']);
          expect(
            await mark.evaluate((node) => {
              const box = node.getBoundingClientRect();
              return [box.width, box.height];
            }),
          ).toEqual(pixelGeometry([56, 56]));
          expect(await mark.locator('svg').getAttribute('viewBox')).toBe(
            '0 0 24 24',
          );
          expect(await mark.locator('path').getAttribute('d')).toBe(
            'M8 7V4h8v3M4 12h16m-10 0v3h4v-3',
          );
        };
        const scrollForm = async (dialog: Locator, bottom: boolean) => {
          const dimensions = await dialog.evaluate((root, bottom) => {
            const candidates = [root, ...root.querySelectorAll('*')].filter(
              (node) =>
                node instanceof HTMLElement &&
                node.scrollHeight > node.clientHeight + 1 &&
                ['auto', 'scroll'].includes(getComputedStyle(node).overflowY),
            ) as HTMLElement[];
            const target = candidates.sort(
              (a, b) => b.clientHeight - a.clientHeight,
            )[0];
            if (!target) return null;
            target.scrollTop = bottom ? target.scrollHeight : 0;
            return {
              scrollHeight: target.scrollHeight,
              clientHeight: target.clientHeight,
              scrollTop: target.scrollTop,
              bottom: target.getBoundingClientRect().bottom,
            };
          }, bottom);
          const footer = dialog.locator('footer');
          const box = (await footer.boundingBox())!;
          expect(box.y).toBeGreaterThanOrEqual(0);
          expect(box.y + box.height).toBeLessThanOrEqual(height);
          if (dimensions) {
            if (bottom) expect(dimensions.scrollTop).toBeGreaterThan(0);
            else expect(dimensions.scrollTop).toEqual(pixelGeometry(0));
            expect(box.y).toBeGreaterThanOrEqual(dimensions.bottom - 1);
          } else {
            const expression = (await dialog
              .getByRole('combobox', { name: '表达偏好' })
              .boundingBox())!;
            expect(expression.y + expression.height).toBeLessThanOrEqual(box.y);
          }
          const dialogBox = (await dialog.boundingBox())!;
          const modalInset = await dialog.evaluate((node) => {
            const style = getComputedStyle(node);
            return (
              parseFloat(style.paddingBottom) +
              parseFloat(style.borderBottomWidth)
            );
          });
          expect(modalInset).toBe(1);
          expect(
            Math.abs(
              box.y +
                box.height -
                (dialogBox.y + dialogBox.height - modalInset),
            ),
            'the creation footer reaches the dialog content edge without a form margin',
          ).toBeLessThanOrEqual(1);
          return dimensions;
        };
        try {
          await mkdir(screenshots, { recursive: true });
          await f.page.setViewportSize({ width, height });
          await f.page.emulateMedia({ reducedMotion: 'reduce' });
          // The supported employee deep link opens a blank view while the
          // real sidebar still loads the saved-session count and previews.
          await f.page.goto(`${origin}/?employee=${id(9)}&theme=1`);
          if (device === 'desktop') await expectGlobalEmpty();
          else
            await f.page
              .getByRole('textbox', { name: '给 Rice 的消息', exact: true })
              .waitFor();
          await expect
            .poll(() => f.page.locator('html').getAttribute('data-theme'))
            .toBe(appearance);
          await f.page.route('**/api/v1/employee-instances', async (route) => {
            if (route.request().method() !== 'POST') return route.fallback();
            const body = CreateEmployeeInstanceInputSchema.parse(
              route.request().postDataJSON(),
            );
            expect(route.request().headers()['x-allrice-workspace-id']).toBe(
              workspace,
            );
            expect(route.request().headers()['x-allrice-organization-id']).toBe(
              org,
            );
            creationRequests.push(body);
            const instance = EmployeeInstanceSchema.parse({
              id: id(8100),
              assignmentId: body.assignmentId,
              organizationId: org,
              workspaceId: workspace,
              ownerId: user,
              kind: 'custom',
              revision: 1,
              profile: body.profile,
              creationSource: {
                kind: 'tenant_version',
                employeeVersionId: id(8),
              },
              source: { kind: 'tenant_version', employeeVersionId: id(8) },
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
            });
            f.state.createdEmployeeInstances = [instance];
            await route.fulfill({ status: 201, json: { instance } });
          });
          await f.page.route('**/api/v1/sessions', async (route) => {
            if (route.request().method() !== 'POST') return route.fallback();
            sessionCreates.push(route.request().postDataJSON());
            await route.fulfill({
              status: 500,
              json: { error: 'No session may be created before a message' },
            });
          });
          await sidebar();
          expect(await tree().getByText('默认', { exact: true }).count()).toBe(
            0,
          );
          expect(
            await tree().getByText('研究助理', { exact: false }).count(),
          ).toBe(0);
          await group('Rice').getByText('3 个工作', { exact: true }).waitFor();
          const riceRow = tree().locator(`[data-row-key="workspace:${id(7)}"]`);
          if ((await riceRow.getAttribute('aria-expanded')) === 'true')
            await riceRow.click();
          await riceRow.focus();
          for (const name of ['Office 文档助手', 'Rice', '旧员工（已撤回）'])
            expect(
              await group(name)
                .getByText(name, { exact: true })
                .evaluate(
                  (node) =>
                    node.scrollWidth <= node.clientWidth &&
                    node.scrollHeight <= node.clientHeight,
                ),
              `${name} remains complete in the employee card`,
            ).toBe(true);
          expect(
            await riceRow
              .getByText('Rice', { exact: true })
              .evaluate((node) => node.scrollWidth <= node.clientWidth),
          ).toBe(true);
          expect(
            await riceRow
              .getByText('3 个工作', { exact: true })
              .evaluate(
                (node) =>
                  node.parentElement!.scrollWidth <=
                  node.parentElement!.clientWidth,
              ),
          ).toBe(true);
          await f.page.mouse.move(width - 1, 1);
          await capture('normal');

          const emptyRow = tree().locator(
            `[data-row-key="workspace:${id(17)}"]`,
          );
          if (device === 'desktop') {
            if ((await emptyRow.getAttribute('aria-expanded')) !== 'true')
              await emptyRow.click();
            await group('Office 文档助手')
              .getByText('点卡片上的加号开始', { exact: true })
              .waitFor();
            await expectGlobalEmpty();
            await capture('empty-employee');
            await emptyRow.click();
          }

          const plus = group('Rice').getByRole('button', {
            name: '和 Rice 开新会话',
            exact: true,
          });
          const newChatTooltip = f.page
            .getByRole('tooltip')
            .filter({ hasText: '和 Rice 开新会话' });
          // Match the approved hover state through the existing card control.
          await riceRow.click();
          for (let index = 1; index <= 3; index++)
            await group('Rice')
              .getByRole('treeitem')
              .filter({ hasText: `历史工作 ${index}` })
              .waitFor();
          await plus.hover();
          await newChatTooltip.waitFor();
          // This fixture has no doctype. Qualify :hover so quirks mode does
          // not restrict the selector to links (WHATWG Quirks Mode 4.1).
          expect(
            await plus.evaluate((node) => node.matches('button:hover')),
          ).toBe(true);
          await capture('hover');
          await riceRow.click();
          await expect
            .poll(() => riceRow.getAttribute('aria-expanded'))
            .toBe('false');
          if (device === 'mobile') {
            await f.page.mouse.move(width - 1, 1);
            await newChatTooltip.waitFor({ state: 'hidden' });
            await riceRow.focus();
            await f.page.keyboard.press('Tab');
            expect(
              await plus.evaluate((node) => node === document.activeElement),
            ).toBe(true);
            await newChatTooltip.waitFor();
            await plus.tap();
          } else await plus.press('Enter');
          await f.page
            .getByRole('textbox', { name: '给 Rice 的消息', exact: true })
            .waitFor();
          await f.page
            .getByRole('heading', { name: '和Rice开始新的工作', exact: true })
            .waitFor();
          expect(new URL(f.page.url()).searchParams.get('session')).toBeNull();
          if (device === 'mobile')
            await f.page
              .getByRole('button', { name: '展开侧边栏', exact: true })
              .waitFor();
          await f.page.mouse.move(width - 1, 1);
          await f.page
            .getByRole('tooltip')
            .filter({ hasText: '和 Rice 开新会话' })
            .waitFor({ state: 'hidden' });
          await capture('blank');
          await sidebar();
          expect(await pending().count()).toBe(1);
          expect(await pending().getAttribute('aria-selected')).toBe('true');
          expect(await pending().getAttribute('data-row-key')).toBeNull();
          await expectPendingTime();
          expect(
            await group('Rice').getByText('3 个工作', { exact: true }).count(),
          ).toBe(1);
          expect(sessionCreates).toEqual([]);
          if (device === 'mobile')
            await capture('blank', '-sidebar', { sidebar: 'open' });
          await group('Rice')
            .getByRole('treeitem')
            .filter({ hasText: '历史工作 1' })
            .click();
          await sidebar();
          expect(await pending().count()).toBe(0);
          expect(
            await group('Rice').getByText('3 个工作', { exact: true }).count(),
          ).toBe(1);
          expect(new URL(f.page.url()).searchParams.get('session')).toBe(
            id(600),
          );
          if ((await emptyRow.getAttribute('aria-expanded')) !== 'true')
            await emptyRow.click();
          await group('Office 文档助手')
            .getByText('点卡片上的加号开始', { exact: true })
            .waitFor();
          if (device === 'mobile') await capture('empty-employee');

          const createTrigger = f.page.getByRole('button', {
            name: '创建员工',
            exact: true,
          });
          await createTrigger.click();
          const dialog = f.page.getByRole('dialog', {
            name: '创建 AI 员工',
            exact: true,
          });
          const name = dialog.getByRole('textbox', {
            name: '员工名字',
            exact: true,
          });
          const mission = dialog.getByRole('textbox', {
            name: '使命',
            exact: true,
          });
          const workStyle = dialog.getByRole('textbox', {
            name: '工作方式',
            exact: true,
          });
          const create = dialog.getByRole('button', {
            name: '确认创建',
            exact: true,
          });
          await name.waitFor();
          expect(
            await f.page.getByRole('dialog', { name: '选择 AI 员工' }).count(),
          ).toBe(0);
          expect(await name.inputValue()).toBe('');
          expect(await create.isDisabled()).toBe(true);
          expect(await mission.inputValue()).toBe(
            '理解目标，推进工作，交付清晰、可用的结果。',
          );
          expect(await workStyle.inputValue()).toBe(
            '先确认目标和资料，再分步执行；信息不足时及时说明，交付时列出待确认事项。',
          );
          expect(await name.getAttribute('required')).not.toBeNull();
          expect(await mission.getAttribute('required')).not.toBeNull();
          expect(await workStyle.getAttribute('required')).toBeNull();
          expect(await name.getAttribute('maxlength')).toBe('120');
          expect(await mission.getAttribute('maxlength')).toBe('500');
          expect(await workStyle.getAttribute('maxlength')).toBe('1000');
          expect(await dialog.getByRole('radio').count()).toBe(10);
          for (const { label } of Object.values(employeeColorPalette))
            expect(
              await dialog
                .getByRole('radio', { name: label, exact: true })
                .count(),
            ).toBe(1);
          expect(
            await dialog
              .getByRole('radio', { name: '科技蓝', exact: true })
              .isChecked(),
          ).toBe(true);
          expect(
            await dialog
              .getByRole('combobox', { name: '表达偏好', exact: true })
              .inputValue(),
          ).toBe('structured');
          expect(await dialog.locator('input[type="file"]').count()).toBe(0);
          for (const title of [
            '人设',
            '创建后在“详情”里添加',
            '技能 Skills',
            '工作场景 Workflow',
            '插件 Plugins',
            '记忆 Memory',
          ]) {
            expect(
              await dialog
                .getByRole('heading', { name: title, exact: true })
                .count(),
            ).toBe(0);
          }
          expect(
            await dialog.getByText('员', { exact: true }).evaluate((node) => {
              const css = getComputedStyle(node);
              return [
                css.color,
                css.fontWeight,
                css.fontSize,
                css.width,
                css.height,
                css.borderTopLeftRadius,
              ];
            }),
          ).toEqual([
            'rgb(255, 255, 255)',
            '600',
            '16px',
            '44px',
            '44px',
            '10px',
          ]);
          await capture('create-empty');
          const emptyScroll = await scrollForm(dialog, true);
          await capture('create-empty', '-bottom', {
            scroll: 'bottom',
            ...emptyScroll,
          });
          await scrollForm(dialog, false);
          await name.fill('财务专员');
          expect(await create.isEnabled()).toBe(true);
          await capture('create-filled');
          const filledScroll = await scrollForm(dialog, true);
          await capture('create-filled', '-bottom', {
            scroll: 'bottom',
            ...filledScroll,
          });
          await f.page.keyboard.press('Escape');
          await dialog.waitFor({ state: 'detached' });
          expect(
            await createTrigger.evaluate(
              (node) => node === document.activeElement,
            ),
          ).toBe(true);
          await createTrigger.click();
          await name.fill('财务专员');
          await mission.fill('   ');
          expect(await create.isDisabled()).toBe(true);
          await mission.fill('理解目标，推进工作，交付清晰、可用的结果。');
          await workStyle.fill('   ');
          expect(await create.isEnabled()).toBe(true);
          await create.click();
          await dialog.waitFor({ state: 'detached' });
          const input = f.page.getByRole('textbox', {
            name: '给 财务专员 的消息',
            exact: true,
          });
          await input.waitFor();
          await f.page
            .getByRole('heading', {
              name: '财务专员已创建，开始第一项工作吧',
              exact: true,
            })
            .waitFor();
          await f.page
            .getByText('技能、工作场景可以在“详情”里添加', { exact: true })
            .waitFor();
          expect(await input.inputValue()).toBe('');
          expect(new URL(f.page.url()).searchParams.get('session')).toBeNull();
          expect(creationRequests).toHaveLength(1);
          expect(creationRequests[0]).toMatchObject({
            workspaceId: workspace,
            assignmentId: id(7),
            profile: {
              name: '财务专员',
              mission: '理解目标，推进工作，交付清晰、可用的结果。',
              expressionStyle: 'structured',
            },
          });
          expect(creationRequests[0]!.profile).not.toHaveProperty('workStyle');
          expect(creationRequests[0]).not.toHaveProperty('ownerId');
          expect(sessionCreates).toEqual([]);
          if (device === 'mobile') {
            await expectMobileHeader();
            await input.focus();
          }
          await expectCreatedHero();
          await f.page.mouse.move(width - 1, 1);
          await capture('created');
          await sidebar();
          const created = group('财务专员');
          await created.getByText('0 个工作', { exact: true }).waitFor();
          await expectCreatedIdentity(created);
          expect(
            await created
              .getByRole('treeitem')
              .filter({ hasText: '新会话' })
              .count(),
          ).toBe(1);
          expect(await pending().count()).toBe(1);
          await expectPendingTime();
          if (device === 'mobile')
            await capture('created', '-sidebar', { sidebar: 'open' });
          expect(captures).toHaveLength(device === 'mobile' ? 11 : 9);
          if (device === 'mobile') {
            // Also exercise the narrow touch card without changing the
            // approved 390px screenshot matrix or the existing timeout.
            await f.page.setViewportSize({ width: 300, height });
            expect(
              await f.page.evaluate(
                () => matchMedia('(pointer: coarse)').matches,
              ),
            ).toBe(true);
            const touchActions = await expectCreatedIdentity(created);
            for (const action of touchActions) {
              expect(action.width).toBeGreaterThanOrEqual(44);
              expect(action.height).toBeGreaterThanOrEqual(44);
            }
            await f.page
              .getByRole('button', { name: '收起侧边栏', exact: true })
              .click();
            await expectMobileHeader();
            await expectCreatedHero();
            await f.page.setViewportSize({ width, height });
          }
          expect(f.state.messageInputs).toEqual([]);
          expect(f.errors).toEqual([]);
          if (device === 'desktop') {
            // Separate product mount: retain the original forty-state journey
            // and reach both new seams through public links and user actions.
            seams = await fixture({
              width,
              appearance,
              employeeCount: 2,
              employeeHistory: true,
              employeeHistoryCount: 3,
              officeHistoryCount: 0,
            });
            failurePage = seams.page;
            await seams.page.setViewportSize({ width, height });
            seams.page.on('request', (request) => {
              if (request.method() !== 'GET')
                seamWrites.push({
                  method: request.method(),
                  path: new URL(request.url()).pathname,
                });
            });
            const file = catalogFile(9588, {
              fileName: '无会话参考原件.txt',
              sessionIds: [],
            });
            seams.state.workbenchFiles.push(file);
            await seams.page.goto(
              `${origin}/?employee=${id(9)}&file=${file.objectId}&workspaceId=${workspace}&theme=1`,
            );
            await seams.panel
              .locator('header[aria-label="文件操作"]')
              .getByText(file.fileName, { exact: true })
              .waitFor();
            await expectGlobalEmpty(seams.page, 'open');
            expect(
              seams.state.deliverableRequests.some(
                (request) => request.objectId === file.objectId,
              ),
            ).toBe(true);
            expect(seamWrites).toEqual([]);
            expect(seams.writes).toEqual([]);
            await capture(
              'global-file',
              '',
              { fileObjectId: file.objectId, activeSessionId: null },
              seams.page,
            );
            // Finish the file-link scenario before exercising list-only
            // reference actions in the later draft scenarios.
            await seams.panel
              .getByRole('button', { name: '‹ 交付成果', exact: true })
              .click();
            expect(new URL(seams.page.url()).searchParams.has('file')).toBe(
              false,
            );
            await seams.panel
              .getByRole('button', { name: '关闭工作台', exact: true })
              .click();
            await expectGlobalEmpty(seams.page);

            const input = seams.page.getByRole('textbox', {
              name: '给 Rice 的消息',
              exact: true,
            });
            const global = seams.page.getByRole('region', {
              name: 'AI 员工空态',
              exact: true,
            });
            const prepare = async () => {
              await openCapabilities(seams!);
              await seams!.page
                .getByRole('dialog', { name: '设置', exact: true })
                .getByRole('button', {
                  name: '准备报告与文件交付任务',
                  exact: true,
                })
                .click();
              await expect
                .poll(() => input.inputValue())
                .toContain('保存为正式交付的 Markdown 文件');
            };
            // Text alone keeps the existing draft workspace and focus.
            await prepare();
            expect(await global.count()).toBe(0);
            expect(await input.isEditable()).toBe(true);
            await expect
              .poll(() =>
                input.evaluate((node) => node === document.activeElement),
              )
              .toBe(true);
            await input.fill('   ');
            expect(await input.inputValue()).toBe('   ');
            expect(await global.count()).toBe(0);
            await input.fill('');
            await expectGlobalEmpty(seams.page);

            const quote = async () => {
              await seams!.page
                .locator('header')
                .getByRole('button', { name: /^交付成果(?:，\d+ 项新增)?$/ })
                .click();
              await seams!.panel
                .getByRole('button', {
                  name: `引用到对话 ${file.fileName}`,
                  exact: true,
                })
                .click();
              await seams!.panel
                .getByRole('button', { name: '关闭工作台', exact: true })
                .click();
              await seams!.page
                .getByRole('button', {
                  name: `移除资料 ${file.fileName} v1`,
                  exact: true,
                })
                .waitFor();
            };
            // A reference alone also keeps the composer; removing the last
            // item returns to the clean global view without making a Session.
            await quote();
            expect(await input.inputValue()).toBe('');
            expect(await global.count()).toBe(0);
            await seams.page
              .getByRole('button', {
                name: `移除资料 ${file.fileName} v1`,
                exact: true,
              })
              .click();
            await expectGlobalEmpty(seams.page);

            const transfer = await seams.page.evaluateHandle(() => {
              const data = new DataTransfer();
              data.items.add(
                new File(['Synthetic unsent attachment'], '未发送附件.txt', {
                  type: 'text/plain',
                }),
              );
              return data;
            });
            try {
              await seams.page
                .locator('main')
                .dispatchEvent('drop', { dataTransfer: transfer });
            } finally {
              await transfer.dispose();
            }
            // Frame drop is a real existing entry even when no composer was
            // mounted. The attachment alone must make its controls visible.
            await seams.page
              .getByRole('group', { name: '待发送附件', exact: true })
              .getByText('未发送附件.txt', { exact: true })
              .waitFor();
            expect(await input.inputValue()).toBe('');
            expect(await global.count()).toBe(0);
            expect(
              await seams.page
                .getByRole('button', {
                  name: '移除 未发送附件.txt',
                  exact: true,
                })
                .isEnabled(),
            ).toBe(true);
            await quote();
            await prepare();
            await seams.page
              .getByRole('button', {
                name: `移除资料 ${file.fileName} v1`,
                exact: true,
              })
              .waitFor();
            await seams.page
              .getByRole('group', { name: '待发送附件', exact: true })
              .getByText('未发送附件.txt', { exact: true })
              .waitFor();
            expect(
              new URL(seams.page.url()).searchParams.get('session'),
            ).toBeNull();
            expect(
              await seams.page
                .getByRole('tree', { name: '员工与工作' })
                .getByRole('treeitem')
                .filter({ hasText: '新会话' })
                .count(),
            ).toBe(0);
            expect(seamWrites).toEqual([
              {
                method: 'POST',
                path: `/api/v1/workbench/files/${file.objectId}/reference`,
              },
              {
                method: 'POST',
                path: `/api/v1/workbench/files/${file.objectId}/reference`,
              },
            ]);
            expect(seams.writes).toEqual([]);
            expect(seams.state.messageInputs).toEqual([]);
            expect(seams.state.workbenchReferenceUses).toEqual([
              file.objectId,
              file.objectId,
            ]);
            expect(seams.errors).toEqual([]);
            await capture(
              'global-draft',
              '',
              {
                draft: 'capability-report',
                referenceObjectId: file.objectId,
                attachment: '未发送附件.txt',
                activeSessionId: null,
              },
              seams.page,
            );
            // A separate existing-session mount opens the real native child
            // tab without changing the original forty-four-state journey.
            const nativeEvidence = createFailureEvidence({
              file: import.meta.url,
              test: task.name,
            });
            nativeCleanup = createFailureCleanup(nativeEvidence);
            unreadCleanups.set(task, nativeCleanup);
            onTestFailed(async ({ task }) => {
              await nativeEvidence.capture(task.result?.errors);
            });
            failurePage = undefined;
            nativeIcon = await fixture({
              width,
              appearance,
              nativeSubagents: nativeChildSummary(),
              nativeEvents: nativeChildCalls(),
              scheduledTasks: [recurringTask(9840), recurringTask(9841)],
              failureEvidence: {
                ...nativeEvidence,
                observePage(page) {
                  failurePage = page;
                  nativeEvidence.observePage(page);
                },
              },
              failureCleanup: nativeCleanup,
            });
            nativeCleanup.check();
            failurePage = nativeIcon.page;
            await nativeIcon.page.setViewportSize({ width, height });
            const scheduleClock = nativeIcon.page
              .locator('header')
              .getByRole('button', {
                name: '当前对话的自动化任务',
                exact: true,
              });
            await scheduleClock.waitFor();
            const expectScheduleClock = async (scheduleTab: Locator) => {
              const tabGlyph = scheduleTab.locator('svg').first();
              const topGlyph = scheduleClock.locator('svg').first();
              const topColor = await topGlyph.evaluate(
                (node) => getComputedStyle(node).color,
              );
              expect(topColor).toBe(
                appearance === 'light'
                  ? 'rgb(87, 148, 148)'
                  : 'rgb(140, 201, 201)',
              );
              expect(
                await tabGlyph.evaluate((node) => getComputedStyle(node).color),
              ).toBe(topColor);
              expect(await tabGlyph.getAttribute('viewBox')).toBe(
                await topGlyph.getAttribute('viewBox'),
              );
              expect(await tabGlyph.innerHTML()).toBe(
                await topGlyph.innerHTML(),
              );
              const tabBox = (await tabGlyph.boundingBox())!;
              const topBox = (await topGlyph.boundingBox())!;
              expect(Math.abs(tabBox.width - 17)).toBeLessThan(0.01);
              expect(Math.abs(tabBox.height - 17)).toBeLessThan(0.01);
              expect(Math.abs(topBox.width - 20)).toBeLessThan(0.01);
              expect(Math.abs(topBox.height - 20)).toBeLessThan(0.01);
            };
            await scheduleClock.click();
            const sessionSchedules = nativeIcon.panel.getByRole('region', {
              name: '当前对话的自动化任务',
              exact: true,
            });
            const scheduledTask = sessionSchedules.getByRole('button', {
              name: /定时工作 9840/,
            });
            await scheduledTask.waitFor();
            await expectScheduleClock(
              nativeIcon.panel.getByRole('tab', {
                name: /^当前对话的自动化任务/,
              }),
            );
            await scheduledTask.click();
            await nativeIcon.panel
              .getByRole('region', {
                name: '自动化任务详情：定时工作 9840',
                exact: true,
              })
              .getByRole('textbox', { name: '任务名称', exact: true })
              .waitFor();
            await expectScheduleClock(
              nativeIcon.panel.getByRole('tab', { name: /定时工作 9840/ }),
            );
            const child = await openNativeChild(nativeIcon);
            await nativeIcon.page
              .getByRole('tree', { name: '子智能体目录', exact: true })
              .waitFor({ state: 'hidden' });
            await expect
              .poll(() => child.innerText())
              .toContain('child-a 获授权的回复');
            const tab = nativeIcon.panel.locator(
              '[role="tab"]:has([data-native-subagent-tab])',
            );
            expect(await tab.count()).toBe(1);
            expect(await tab.getAttribute('aria-selected')).toBe('true');
            const tabGlyph = tab.locator('[data-native-subagent-tab] > svg');
            const topGlyph = nativeIcon.page
              .locator('header')
              .getByRole('button', { name: /2 个子智能体/ })
              .locator('svg')
              .first();
            const token = await topGlyph.evaluate((node) =>
              getComputedStyle(node).getPropertyValue('--ar-link').trim(),
            );
            const topColor = await topGlyph.evaluate(
              (node) => getComputedStyle(node).color,
            );
            const tabColor = await tabGlyph.evaluate(
              (node) => getComputedStyle(node).color,
            );
            expect(topColor).toBe(token);
            expect(tabColor).toBe(topColor);
            expect(await tabGlyph.getAttribute('viewBox')).toBe(
              await topGlyph.getAttribute('viewBox'),
            );
            expect(await tabGlyph.innerHTML()).toBe(await topGlyph.innerHTML());
            const tabBox = (await tabGlyph.boundingBox())!;
            const topBox = (await topGlyph.boundingBox())!;
            expect(Math.abs(tabBox.width - 17)).toBeLessThan(0.01);
            expect(Math.abs(tabBox.height - 17)).toBeLessThan(0.01);
            expect(Math.abs(topBox.width - 20)).toBeLessThan(0.01);
            expect(Math.abs(topBox.height - 20)).toBeLessThan(0.01);
            expect(nativeIcon.state.messageInputs).toEqual([]);
            expect(nativeIcon.writes).toEqual([]);
            expect(nativeIcon.errors).toEqual([]);
            await nativeIcon.page.mouse.move(width - 1, 1);
            await capture(
              'subagent-tab',
              '',
              {
                childId: 'child-a',
                colorToken: '--ar-link',
                tabIconColor: tabColor,
                headerIconColor: topColor,
              },
              nativeIcon.page,
            );
          }
          expect(captures).toHaveLength(device === 'mobile' ? 11 : 12);
          completed = true;
        } catch (error) {
          firstFailure = error;
          if (failurePage)
            await failurePage
              .screenshot({
                path: join(
                  evidence,
                  `FIRST-FAILURE-${device}-${appearance}.png`,
                ),
              })
              .catch(() => {});
        } finally {
          try {
            await writeFile(
              join(evidence, `CAPTURES-${device}-${appearance}.json`),
              `${JSON.stringify(
                {
                  completed,
                  sourceInstanceId: task.id,
                  sourceInstanceName: task.name,
                  approvedPreviewSHA256:
                    '476ac7ba9073996833b8361d5fe33b409b77ee171e8005e4441ac15a00d40392',
                  host: 'ChatFlowClient',
                  captures,
                  creationRequests,
                  sessionCreates,
                  errors: f.errors,
                  globalSeamEvidence: seams
                    ? {
                        writes: seamWrites,
                        unexpectedWrites: seams.writes,
                        messageInputs: seams.state.messageInputs,
                        referenceUses: seams.state.workbenchReferenceUses,
                        errors: seams.errors,
                      }
                    : null,
                  nativeSubagentIconEvidence: nativeIcon
                    ? {
                        unexpectedWrites: nativeIcon.writes,
                        messageInputs: nativeIcon.state.messageInputs,
                        errors: nativeIcon.errors,
                      }
                    : null,
                  firstFailure:
                    firstFailure instanceof Error
                      ? firstFailure.stack
                      : firstFailure,
                },
                null,
                2,
              )}\n`,
            );
          } catch (error) {
            cleanupErrors.push(error);
          }
          if (nativeCleanup) {
            try {
              await nativeCleanup.finish({
                state: completed ? 'pass' : 'fail',
                errors: firstFailure,
              });
            } catch (error) {
              cleanupErrors.push(error);
            }
          }
          if (seams) {
            try {
              await seams.close();
            } catch (error) {
              cleanupErrors.push(error);
            }
          }
          try {
            await f.close();
          } catch (error) {
            cleanupErrors.push(error);
          }
        }
        if (cleanupErrors.length)
          throw new AggregateError(
            completed ? cleanupErrors : [firstFailure, ...cleanupErrors],
            'Create-employee evidence or fixture cleanup failed.',
            firstFailure === undefined ? undefined : { cause: firstFailure },
          );
        if (!completed) throw firstFailure;
      }, 30_000);

  it.each([1440, 390])(
    'employee details use the approved root shell and keep close visible after long persona scrolling at %ipx',
    async (width) => {
      const f = await fixture({
        width,
        touch: width < 600,
        employeeCount: 2,
        employeeHistory: true,
        employeeDetails: true,
      });
      let release = () => {};
      try {
        f.state.employeeDetails.profile.identity.mission =
          '完整展示使命和事实依据。'.repeat(50).slice(0, 500);
        f.state.employeeDetails.profile.identity.workStyle =
          '完整展示工作方式及需要确认的事项。'.repeat(80).slice(0, 1000);
        f.state.employeeDetailDelay = new Promise((done) => {
          release = done;
        });
        if (width < 600)
          await f.page
            .getByRole('button', { name: '展开侧边栏', exact: true })
            .click();
        await f.page
          .getByRole('button', { name: '查看Rice详情', exact: true })
          .click();
        const loading = f.page.getByRole('dialog', {
          name: 'AI 员工详情',
          exact: true,
        });
        await loading
          .getByRole('status', { name: '正在加载员工详情', exact: true })
          .waitFor();
        const modalWidth = width < 700 ? width - 32 : 640;
        expect((await loading.boundingBox())!.width).toEqual(
          pixelGeometry(modalWidth),
        );
        release();
        const details = f.page.getByRole('dialog', {
          name: 'Rice员工详情',
          exact: true,
        });
        await details
          .getByText(f.state.employeeDetails.profile.identity.workStyle, {
            exact: true,
          })
          .waitFor();
        const rect = (await details.boundingBox())!;
        expect(rect.width).toEqual(pixelGeometry(modalWidth));
        expect(rect.height).toBeLessThanOrEqual(
          f.page.viewportSize()!.height - (width < 700 ? 32 : 48),
        );
        const heading = await details
          .getByRole('heading', { name: 'AI 员工详情', exact: true })
          .evaluate((node) => {
            const s = getComputedStyle(node);
            return {
              font: s.fontFamily,
              size: s.fontSize,
              line: s.lineHeight,
              color: s.color,
            };
          });
        expect(heading.size).toBe('20px');
        expect(heading.line).toBe('28px');
        const close = details.getByRole('button', {
          name: '关闭',
          exact: true,
        });
        const initial = await close.boundingBox();
        const body = details.locator(':scope > div').filter({
          hasText: f.state.employeeDetails.profile.identity.workStyle,
        });
        expect(
          await body.evaluate((node) => {
            node.scrollTop = node.scrollHeight;
            return node.scrollTop;
          }),
        ).toBeGreaterThan(100);
        expect(await close.boundingBox()).toEqual(pixelGeometry(initial));
        expect(await close.isVisible()).toBe(true);
        expect(
          await details.evaluate(
            (node) => node.scrollWidth <= node.clientWidth,
          ),
        ).toBe(true);
        await expectRetiredTabs(details);
        await close.click();
        expect(await details.count()).toBe(0);
        await f.page.getByRole('button', { name: '设置', exact: true }).click();
        const settings = f.page.getByRole('dialog', {
          name: '设置',
          exact: true,
        });
        const original = await settings
          .locator('nav > div:first-child')
          .evaluate((node) => {
            const s = getComputedStyle(node);
            return {
              font: s.fontFamily,
              size: s.fontSize,
              line: s.lineHeight,
              color: s.color,
            };
          });
        expect(heading.font.split(',')[0]).toBe('-apple-system');
        expect(original.font.split(',')[0]).toBe('Inter');
        expect(original.color).toBe(heading.color);
        expect(original.size).toBe('17px');
        expect(original.line).toBe('24px');
        expect(f.writes).toEqual([]);
        expect(f.state.messageInputs).toEqual([]);
        expect(f.errors).toEqual([]);
      } finally {
        release();
        await f.close();
      }
    },
    30000,
  );

  it('uses the published employee color across sidebar, picker, conversation and profile', async () => {
    const f = await fixture({
      employeeCount: 2,
      employeeHistory: true,
      employeeDetails: true,
      employeeColor: 'violet',
    });
    try {
      const conversation = f.page.locator('[data-employee-accent="violet"]');
      await conversation.waitFor();
      expect(
        await conversation.evaluate((node) =>
          getComputedStyle(node).getPropertyValue('--employee-end').trim(),
        ),
      ).toBe('#8B5CF6');
      expect(await f.page.locator('[data-accent="violet"]').count()).toBe(1);
      expect(
        await f.page
          .locator('[data-accent="violet"]')
          .getByText('R', { exact: true })
          .evaluate((node) => getComputedStyle(node).backgroundColor),
      ).toBe('rgb(139, 92, 246)');
      await f.page
        .getByRole('button', { name: '查看Rice详情', exact: true })
        .click();
      const details = f.page.getByRole('dialog', {
        name: 'Rice员工详情',
        exact: true,
      });
      await details.locator('[data-employee-accent="violet"]').waitFor();
      expect(
        await details.locator('[data-employee-accent="violet"]').count(),
      ).toBe(1);
      await details
        .getByRole('button', { name: /^关闭(?:员工详情)?$/, exact: true })
        .click();
      await startEmployeeWork(f.page);
      expect(
        await f.page
          .locator('main > section')
          .getAttribute('data-employee-accent'),
      ).toBe('violet');
      const rice = f.page
        .getByRole('tree', { name: '员工与工作', exact: true })
        .getByRole('region', { name: 'Rice', exact: true });
      expect(
        await rice
          .getByText('R', { exact: true })
          .evaluate((node) => getComputedStyle(node).backgroundColor),
      ).toBe('rgb(139, 92, 246)');
      await f.page
        .getByRole('button', { name: '收起侧边栏', exact: true })
        .click();
      expect(
        await f.page
          .getByRole('button', { name: 'Rice', exact: true })
          .getAttribute('data-accent'),
      ).toBe('violet');
      expect(f.errors).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it.each([1440, 390])(
    'expanded employee sessions scroll in both directions without moving sidebar controls at width %s',
    async (width) => {
      const f = await fixture({
        width,
        touch: width === 390,
        employeeCount: 2,
        employeeHistory: true,
        employeeHistoryCount: 30,
      });
      try {
        await f.page.setViewportSize({ width, height: 620 });
        if (width === 390)
          await f.page
            .getByRole('button', { name: '展开侧边栏', exact: true })
            .click();
        const sidebar = f.page.locator('#chat-sidebar');
        const tree = sidebar.getByRole('tree', {
          name: '员工与工作',
          exact: true,
        });
        const rice = tree.locator('[data-row-key="workspace:' + id(7) + '"]');
        if ((await rice.getAttribute('aria-expanded')) !== 'true')
          await rice.click();
        await sidebar
          .getByRole('region', { name: 'Rice', exact: true })
          .getByRole('button', { name: /展开其余/ })
          .click();
        const office = sidebar.locator(
          '[data-row-key="workspace:' + id(17) + '"]',
        );
        if ((await office.getAttribute('aria-expanded')) !== 'true')
          await office.click();
        await sidebar.getByText('研究任务 B', { exact: true }).waitFor();
        const historical = sidebar.locator(
          '[data-row-key="workspace:' + id(99) + '"]',
        );
        if ((await historical.getAttribute('aria-expanded')) !== 'true')
          await historical.click();
        await sidebar.getByText('已撤回员工的工作', { exact: true }).waitFor();
        const top = sidebar.getByRole('button', {
          name: '创建员工',
          exact: true,
        });
        const settings = sidebar.getByRole('button', {
          name: '设置',
          exact: true,
        });
        const before = {
          top: await top.boundingBox(),
          settings: await settings.boundingBox(),
        };
        // Wait for the mobile drawer to finish entering before choosing touch coordinates.
        await expect
          .poll(() => sidebar.evaluate((n) => n.getBoundingClientRect().left))
          .toEqual(pixelGeometry(0));
        const box = (await tree.boundingBox())!;
        await tree.evaluate((n) => {
          n.scrollTop = 0;
        });
        const initialScroll = await tree.evaluate((n) => n.scrollTop);
        const touchDistance = Math.min(250, box.height * 0.4);
        const x = box.x + box.width / 2,
          y = box.y + box.height * 0.65;
        const cdp =
          width === 390 ? await f.page.context().newCDPSession(f.page) : null;
        const scroll = async (down: boolean) => {
          if (cdp) {
            // Stay inside the tree even when filters shorten a mobile drawer.
            const startY = down ? y : y - touchDistance;
            // Chrome does not turn synthetic touch moves into exactly equal
            // scrolls: the slop is dropped and now and then one move is not
            // scrolled. The way back swipes half again as far, so the list
            // has to reach its top whichever moves were lost.
            const steps = down ? 10 : 15;
            await cdp.send('Input.dispatchTouchEvent', {
              type: 'touchStart',
              touchPoints: [{ x, y: startY }],
            });
            for (let step = 1; step <= steps; step++) {
              await cdp.send('Input.dispatchTouchEvent', {
                type: 'touchMove',
                touchPoints: [
                  {
                    x,
                    y: startY + ((down ? -1 : 1) * step * touchDistance) / 10,
                  },
                ],
              });
              await f.page.evaluate(() => new Promise(requestAnimationFrame));
            }
            // Pause the finger before lifting so the assertion does not race a fling.
            await f.page.waitForTimeout(150);
            await cdp.send('Input.dispatchTouchEvent', {
              type: 'touchEnd',
              touchPoints: [],
            });
          } else {
            await f.page.mouse.move(x, y);
            await f.page.mouse.wheel(0, down ? 350 : -350);
          }
        };
        await scroll(true);
        await expect
          .poll(() => tree.evaluate((n) => n.scrollTop))
          .toBeGreaterThan(initialScroll + touchDistance * 0.5);
        await scroll(false);
        await expect
          .poll(() => tree.evaluate((n) => n.scrollTop))
          .toBeLessThan(initialScroll + 5);
        await sidebar
          .getByText('历史工作 30', { exact: true })
          .scrollIntoViewIfNeeded();
        const last = (await sidebar
          .getByText('历史工作 30', { exact: true })
          .boundingBox())!;
        expect(last.y).toBeGreaterThanOrEqual(box.y);
        expect(last.y + last.height).toBeLessThanOrEqual(
          box.y + box.height + 1,
        );
        expect(await top.boundingBox()).toEqual(pixelGeometry(before.top));
        expect(await settings.boundingBox()).toEqual(
          pixelGeometry(before.settings),
        );
        await sidebar
          .getByRole('button', { name: '收起更多会话', exact: true })
          .click();
        expect(
          await sidebar.getByText('历史工作 30', { exact: true }).count(),
        ).toBe(0);
        await cdp?.detach();
      } finally {
        await f.close();
      }
    },
  );

  it('employee card hover preserves initials and position while highlighting the card', async () => {
    const f = await fixture({ employeeCount: 2, employeeHistory: true });
    try {
      const selected = f.page.locator(
        '[data-row-key^="session:"][aria-selected="true"]',
      );
      const other = f.page
        .locator('[data-row-key^="session:"][aria-selected="false"]')
        .first();
      await selected.waitFor();
      await other.hover();
      // DSH uses the same native interactive fill for hover and selection.
      await expect
        .poll(() =>
          other.evaluate((node) => getComputedStyle(node).backgroundColor),
        )
        .toBe('rgba(38, 49, 72, 0.06)');
      expect(
        await selected.evaluate(
          (node) => getComputedStyle(node).backgroundColor,
        ),
      ).toBe('rgba(38, 49, 72, 0.06)');
      await selected.hover();
      await expect
        .poll(() =>
          selected.evaluate((node) => getComputedStyle(node).backgroundColor),
        )
        .toBe('rgba(38, 49, 72, 0.06)');
      await f.page.mouse.move(1000, 900);
      if (process.env.ALLRICE_EMPLOYEE_SCREENSHOT) {
        await f.page.locator('#chat-sidebar').screenshot({
          path: `${process.env.ALLRICE_EMPLOYEE_SCREENSHOT}.png`,
        });
        await f.page.evaluate(() =>
          document.body.setAttribute('data-ds-dark-theme', ''),
        );
        await f.page.locator('#chat-sidebar').screenshot({
          path: `${process.env.ALLRICE_EMPLOYEE_SCREENSHOT}-dark.png`,
        });
        await f.page.evaluate(() =>
          document.body.removeAttribute('data-ds-dark-theme'),
        );
      }
      for (const [employeeId, initial] of [
        [id(7), 'R'],
        [id(17), 'O'],
      ] as const) {
        const row = f.page.locator(`[data-row-key="workspace:${employeeId}"]`);
        const letter = row.getByText(initial, { exact: true });
        const card = row.locator('..').locator('..');
        const active = employeeId === id(7);
        expect(await card.getAttribute('data-active')).toBe(
          active ? 'true' : null,
        );
        await f.page.mouse.move(1000, 900);
        await expect.poll(() => letter.isVisible()).toBe(true);
        const before = await letter.boundingBox();
        await expect
          .poll(() => card.evaluate((e) => getComputedStyle(e).backgroundColor))
          .toBe(active ? 'rgb(225, 230, 237)' : 'rgb(235, 238, 242)');
        await row.hover();
        expect(await letter.isVisible()).toBe(true);
        expect(await letter.boundingBox()).toEqual(pixelGeometry(before));
        await expect
          .poll(() => card.evaluate((e) => getComputedStyle(e).backgroundColor))
          .toBe(active ? 'rgb(225, 230, 237)' : 'rgb(233, 236, 241)');
        expect(await card.evaluate((e) => getComputedStyle(e).boxShadow)).toBe(
          'none',
        );
        const expanded = await row.getAttribute('aria-expanded');
        await row.click();
        await expect
          .poll(() => row.getAttribute('aria-expanded'))
          .toBe(expanded === 'true' ? 'false' : 'true');
        expect(await letter.isVisible()).toBe(true);
      }
      expect(f.errors).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it.each([1440, 390])(
    'custom scene source replaces retired AI adjustment entries without consuming drafts or writing at %ipx',
    async (width) => {
      const f = await fixture({
        width,
        touch: width < 600,
        employeeCount: 2,
        employeeHistory: true,
        employeeDetails: true,
      });
      try {
        f.state.employeeDetails.profile.kind = 'custom';
        const composer = f.page.getByRole('textbox', {
          name: '给 Rice 的消息',
          exact: true,
        });
        await composer.fill('保留这份已有草稿，不要自动发送。');
        let dialog = await openOwnerDetails(f);
        await expectRetiredTabs(dialog);
        await dialog
          .getByRole('button', { name: '添加场景', exact: true })
          .click();
        const form = f.page.getByRole('dialog', {
          name: '添加场景',
          exact: true,
        });
        await form
          .getByRole('heading', { name: '文件要求', exact: true })
          .waitFor();
        expect(
          await form
            .getByRole('textbox', { name: '仓库链接', exact: true })
            .inputValue(),
        ).toBe('');
        await form.getByRole('button', { name: '取消', exact: true }).click();
        await dialog.waitFor();
        expect(
          await f.page
            .getByRole('textbox', {
              name: '给 Rice 的消息',
              exact: true,
              includeHidden: true,
            })
            .inputValue(),
        ).toBe('保留这份已有草稿，不要自动发送。');
        expect(f.state.messageInputs).toEqual([]);
        expect(f.writes).toEqual([]);
        await dialog.getByRole('button', { name: '关闭', exact: true }).click();
        f.state.employeeDetails.profile.canMaintainPersonal = false;
        dialog = await openOwnerDetails(f);
        for (const name of ['编辑员工', '添加场景'])
          expect(
            await dialog.getByRole('button', { name, exact: true }).count(),
          ).toBe(0);
        await expectRetiredTabs(dialog);
        expect(f.errors).toEqual([]);
      } finally {
        await f.close();
      }
    },
    30000,
  );

  it.each([1440, 390])(
    'custom employee editing preserves unsaved values on failure and reloads saved identity and persona at %ipx',
    async (width) => {
      const f = await fixture({
        width,
        touch: width < 600,
        employeeCount: 2,
        employeeHistory: true,
        employeeDetails: true,
      });
      let instance = EmployeeInstanceSchema.parse({
        id: id(7),
        assignmentId: id(7),
        organizationId: org,
        workspaceId: workspace,
        ownerId: user,
        kind: 'custom',
        revision: 2,
        profile: {
          name: 'Rice',
          description: '保留未由表单修改的个人简介',
          role: '保留未由表单修改的个人角色',
          mission: '帮助完成研究',
          workStyle: '按步骤交付',
          expressionStyle: 'concise',
          appearance: {
            avatarType: 'initials',
            avatarValue: 'R',
            accentColor: 'violet',
          },
        },
        creationSource: structuredClone(f.state.employeeDetails.profile.source),
        source: structuredClone(f.state.employeeDetails.profile.source),
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
      });
      const writes: Array<Record<string, unknown>> = [];
      let failSave = true;
      const openDetails = async (name: string) => {
        const entry = f.page.getByRole('button', {
          name: `查看${name}详情`,
          exact: true,
        });
        if (!(await entry.isVisible()))
          await f.page
            .getByRole('button', { name: '展开侧边栏', exact: true })
            .click();
        await entry.click();
        const details = f.page.getByRole('dialog', {
          name: `${name}员工详情`,
          exact: true,
        });
        await details
          .getByRole('button', { name: '编辑员工', exact: true })
          .waitFor();
        return details;
      };
      try {
        f.state.createdEmployeeInstances = [instance];
        f.state.employeeDetails.profile.kind = 'custom';
        f.state.employeeDetails.profile.editableFields =
          EmployeeInstanceProfileSchema.keyof().options;
        await f.page.route(
          `**/api/v1/employee-instances/${id(7)}*`,
          async (route) => {
            if (
              new URL(route.request().url()).pathname !==
              `/api/v1/employee-instances/${id(7)}`
            )
              return route.fallback();
            if (route.request().method() === 'GET')
              return route.fulfill({
                contentType: 'application/json',
                body: JSON.stringify({ instance }),
              });
            expect(route.request().method()).toBe('PATCH');
            const body = route.request().postDataJSON();
            writes.push(body);
            if (failSave)
              return route.fulfill({
                status: 503,
                contentType: 'application/json',
                body: JSON.stringify({ error: { message: '保存暂时失败。' } }),
              });
            instance = EmployeeInstanceSchema.parse({
              ...instance,
              revision: instance.revision + 1,
              profile: body.profile,
            });
            f.state.createdEmployeeInstances = [instance];
            const profile = f.state.employeeDetails.profile;
            profile.name = instance.profile.name!;
            profile.revision = instance.revision;
            const appearance = instance.profile.appearance;
            if (
              appearance === undefined ||
              appearance.avatarType === undefined ||
              appearance.avatarValue === undefined
            ) {
              throw Error(
                'This editing fixture requires a complete saved appearance',
              );
            }
            profile.appearance = {
              avatarType: appearance.avatarType,
              avatarValue: appearance.avatarValue,
              ...(appearance.accentColor === undefined
                ? {}
                : { accentColor: appearance.accentColor }),
            };
            profile.identity.mission = instance.profile.mission!;
            profile.identity.workStyle = instance.profile.workStyle!;
            profile.expressionStyle = instance.profile.expressionStyle;
            return route.fulfill({
              contentType: 'application/json',
              body: JSON.stringify({ instance }),
            });
          },
        );
        await f.page.reload();
        await f.page.getByRole('textbox', { name: '给 Rice 的消息' }).waitFor();
        let details = await openDetails('Rice');
        if (process.env.ALLRICE_EMPLOYEE_SCREENSHOT)
          await f.page.screenshot({
            path: `${process.env.ALLRICE_EMPLOYEE_SCREENSHOT}-details-${width}.png`,
            fullPage: true,
          });
        await details
          .getByRole('button', { name: '编辑员工', exact: true })
          .click();
        const editor = f.page.getByRole('dialog', {
          name: '编辑人设',
          exact: true,
        });
        const field = (name: string) =>
          editor.getByRole('textbox', { name, exact: true });
        await expect.poll(() => field('名字').inputValue()).toBe('Rice');
        expect(await field('使命').inputValue()).toBe('帮助完成研究');
        expect(await field('工作方式').inputValue()).toBe('按步骤交付');
        expect(
          await editor.getByRole('radio', { name: '鸢尾紫' }).isChecked(),
        ).toBe(true);
        expect(await editor.getByRole('radio').count()).toBe(10);
        await field('名字').fill('财务伙伴');
        await field('使命').fill('核对企业报表，交付可追溯结果。');
        await field('工作方式').fill('先核对凭据，再按月汇总。');
        await editor
          .getByRole('combobox', { name: '表达偏好' })
          .selectOption('structured');
        await editor.getByRole('radio', { name: '活力橙' }).check();
        if (process.env.ALLRICE_EMPLOYEE_SCREENSHOT)
          await f.page.screenshot({
            path: `${process.env.ALLRICE_EMPLOYEE_SCREENSHOT}-edit-${width}.png`,
            fullPage: true,
          });
        await editor.getByRole('button', { name: '保存', exact: true }).click();
        await editor.getByRole('alert').waitFor();
        expect(await field('名字').inputValue()).toBe('财务伙伴');
        expect(await field('使命').inputValue()).toBe(
          '核对企业报表，交付可追溯结果。',
        );
        expect(instance.revision).toBe(2);
        expect(writes).toHaveLength(1);
        failSave = false;
        await editor.getByRole('button', { name: '保存', exact: true }).click();
        await expect.poll(() => editor.count()).toBe(0);
        expect(writes).toHaveLength(2);
        for (const write of writes) {
          expect(write).toMatchObject({
            workspaceId: workspace,
            expectedRevision: 2,
            profile: {
              name: '财务伙伴',
              description: '保留未由表单修改的个人简介',
              role: '保留未由表单修改的个人角色',
              mission: '核对企业报表，交付可追溯结果。',
              workStyle: '先核对凭据，再按月汇总。',
              expressionStyle: 'structured',
              appearance: {
                avatarType: 'initials',
                avatarValue: '财',
                accentColor: 'orange',
              },
            },
          });
          expect(write).not.toHaveProperty('ownerId');
        }
        await expect
          .poll(() =>
            f.page
              .locator('main > section')
              .getAttribute('data-employee-accent'),
          )
          .toBe('orange');
        details = f.page.getByRole('dialog', {
          name: '财务伙伴员工详情',
          exact: true,
        });
        await details
          .getByText('核对企业报表，交付可追溯结果。', { exact: true })
          .waitFor();
        await details
          .getByText('先核对凭据，再按月汇总。', { exact: true })
          .waitFor();
        await details
          .getByRole('button', { name: /^关闭(?:员工详情)?$/, exact: true })
          .click();
        details = await openDetails('财务伙伴');
        await details
          .getByRole('button', { name: '编辑员工', exact: true })
          .click();
        await expect.poll(() => field('名字').inputValue()).toBe('财务伙伴');
        expect(await field('使命').inputValue()).toBe(
          '核对企业报表，交付可追溯结果。',
        );
        expect(await field('工作方式').inputValue()).toBe(
          '先核对凭据，再按月汇总。',
        );
        expect(
          await editor.getByRole('radio', { name: '活力橙' }).isChecked(),
        ).toBe(true);
        await field('名字').fill('取消的临时名字');
        await editor.getByRole('button', { name: '取消', exact: true }).click();
        await details
          .getByRole('button', { name: '编辑员工', exact: true })
          .waitFor();
        expect(writes).toHaveLength(2);
        expect(instance.profile.name).toBe('财务伙伴');
        expect(
          await details.getByText('取消的临时名字', { exact: true }).count(),
        ).toBe(0);
        expect(f.state.messageInputs).toEqual([]);
        expect(f.writes).toEqual([]);
        expect(f.errors).toEqual([]);
      } finally {
        await f.close();
      }
    },
    45_000,
  );

  it.each([403, 404])(
    'custom employee raw editor denial %s clears private details after cancel or Escape',
    async (status) => {
      const f = await fixture({
        employeeCount: 2,
        employeeHistory: true,
        employeeDetails: true,
      });
      let rawReads = 0;
      let denyRaw = false;
      try {
        f.state.employeeDetails.profile.kind = 'custom';
        f.state.employeeDetails.profile.editableFields =
          EmployeeInstanceProfileSchema.keyof().options;
        await f.page.route(
          `**/api/v1/employee-instances/${id(7)}*`,
          async (route) => {
            if (
              new URL(route.request().url()).pathname !==
              `/api/v1/employee-instances/${id(7)}`
            )
              return route.fallback();
            expect(route.request().method()).toBe('GET');
            if (!denyRaw) return route.fallback();
            rawReads++;
            return route.fulfill({
              status,
              contentType: 'application/json',
              body: JSON.stringify({ error: { message: 'No access' } }),
            });
          },
        );
        await f.page
          .getByRole('button', { name: '查看Rice详情', exact: true })
          .click();
        const details = f.page.getByRole('dialog', {
          name: 'Rice员工详情',
          exact: true,
        });
        await details.getByText('帮助完成研究', { exact: true }).waitFor();
        denyRaw = true;
        await details
          .getByRole('button', { name: '编辑员工', exact: true })
          .click();
        const editor = f.page.getByRole('dialog', {
          name: '编辑人设',
          exact: true,
        });
        await editor.getByRole('alert').waitFor();
        expect(await editor.getByRole('textbox').count()).toBe(0);
        if (status === 403) await f.page.keyboard.press('Escape');
        else
          await editor
            .getByRole('button', { name: '返回员工详情', exact: true })
            .click();
        const denied = f.page.getByRole('dialog', {
          name: 'AI 员工详情',
          exact: true,
        });
        await denied.getByRole('alert').waitFor();
        for (const text of ['个人输出偏好正文', '帮助完成研究', '按步骤交付'])
          expect(await denied.getByText(text, { exact: true }).count()).toBe(0);
        for (const name of ['编辑员工', 'AI新增工作场景', /^AI调整/])
          expect(await denied.getByRole('button', { name }).count()).toBe(0);
        expect(rawReads).toBe(1);
        expect(f.writes).toEqual([]);
        expect(f.errors).toEqual([]);
      } finally {
        await f.close();
      }
    },
    20_000,
  );

  it('reopening employee details reads the current persisted preference and hides models', async () => {
    const f = await fixture({
      employeeCount: 2,
      employeeHistory: true,
      employeeDetails: true,
    });
    try {
      const open = f.page.getByRole('button', {
        name: '查看Rice详情',
        exact: true,
      });
      await open.click();
      const dialog = f.page.getByRole('dialog', {
        name: 'Rice员工详情',
        exact: true,
      });
      await dialog.getByText('简洁，结论优先', { exact: true }).waitFor();
      await dialog
        .getByRole('button', { name: /^关闭(?:员工详情)?$/, exact: true })
        .click();
      f.state.employeeDetails.profile.expressionStyle = 'exploratory';
      f.state.employeeDetails.profile.revision++;
      await open.click();
      await dialog.getByText('比较方案与取舍', { exact: true }).waitFor();
      expect(
        await dialog.getByText('简洁，结论优先', { exact: true }).count(),
      ).toBe(0);
      expect(
        await dialog.getByText('configured-model', { exact: true }).count(),
      ).toBe(0);
      expect(f.state.employeeDetailReads).toBe(2);
      expect(f.writes).toEqual([]);
      expect(f.errors).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it.each([1440, 390])(
    'MET182 owner detail uses the scoped scene catalog and does not expose retired source or reference controls at %ipx',
    async (width) => {
      const f = await fixture({
        width,
        touch: width < 600,
        employeeHistory: true,
        employeeDetails: true,
      });
      let referenceReads = 0;
      try {
        await f.page.route('**/api/v1/references/revisions/**', (route) => {
          referenceReads++;
          return route.fulfill({
            status: 403,
            json: { error: { message: 'Denied' } },
          });
        });
        const dialog = await openOwnerDetails(f);
        await expectRetiredTabs(dialog);
        await dialog
          .getByRole('heading', { name: '还没有场景', exact: true })
          .waitFor();
        expect(await dialog.getByRole('combobox').count()).toBe(0);
        expect(
          await dialog
            .getByRole('button', { name: '核对样例.md', exact: true })
            .count(),
        ).toBe(0);
        for (const text of [
          '未启用草稿不能显示',
          '撤权后不应看到的标题',
          'configured-model',
          '公司核对标准正文',
          '每周核对正文',
          '月度审计正文',
        ])
          expect(await dialog.getByText(text, { exact: false }).count()).toBe(
            0,
          );
        expect(
          await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth),
        ).toBe(true);
        expect(f.state.sceneCatalogReads).toEqual([
          { instanceId: id(7), viewerId: user },
        ]);
        expect(referenceReads).toBe(0);
        expect(f.state.experienceReads).toBe(0);
        expect(f.writes).toEqual([]);
        expect(f.errors).toEqual([]);
      } finally {
        await f.close();
      }
    },
    30000,
  );

  it('MET182 owner detail clears current private profile after revocation', async () => {
    const f = await fixture({ employeeHistory: true, employeeDetails: true });
    try {
      let dialog = await openOwnerDetails(f);
      await expectRetiredTabs(dialog);
      expect(f.state.experienceReads).toBe(0);
      await dialog.getByRole('button', { name: '关闭', exact: true }).click();
      f.state.employeeDetails.profile.expressionStyle = 'exploratory';
      dialog = await openOwnerDetails(f);
      await dialog.getByText('比较方案与取舍', { exact: true }).waitFor();
      await expectRetiredTabs(dialog);
      await dialog.getByRole('button', { name: '关闭', exact: true }).click();
      f.state.employeeDetailStatus = 403;
      await f.page
        .getByRole('button', { name: '查看Rice详情', exact: true })
        .click();
      const denied = f.page.getByRole('dialog', {
        name: 'AI 员工详情',
        exact: true,
      });
      await denied.getByRole('alert').waitFor();
      for (const text of ['PRIVATE_CURRENT', '比较方案与取舍'])
        expect(await denied.getByText(text, { exact: true }).count()).toBe(0);
      expect(
        await denied.getByRole('region', { name: '经验整理概况' }).count(),
      ).toBe(0);
      expect(f.state.experienceReads).toBe(0);
      expect(f.writes).toEqual([]);
      expect(f.errors).toEqual([]);
    } finally {
      await f.close();
    }
  }, 30000);

  it('MET182 retired owner reference entry exposes no private page, name or download before or after revocation', async () => {
    const f = await fixture({ employeeHistory: true, employeeDetails: true });
    let reads = 0;
    try {
      await f.page.route('**/api/v1/references/revisions/**', (route) => {
        reads++;
        return route.fulfill({
          status: 403,
          json: { error: { message: 'Denied' } },
        });
      });
      const dialog = await openOwnerDetails(f);
      await expectRetiredTabs(dialog);
      expect(
        await dialog.getByText('PRIVATE_FIRST_PAGE', { exact: true }).count(),
      ).toBe(0);
      expect(
        await dialog
          .getByRole('button', { name: '核对样例.md', exact: true })
          .count(),
      ).toBe(0);
      expect(
        await dialog.getByRole('link', { name: '下载', exact: true }).count(),
      ).toBe(0);
      await dialog.getByRole('button', { name: '关闭', exact: true }).click();
      f.state.employeeDetailStatus = 403;
      await f.page
        .getByRole('button', { name: '查看Rice详情', exact: true })
        .click();
      await f.page
        .getByRole('dialog', { name: 'AI 员工详情', exact: true })
        .getByRole('alert')
        .waitFor();
      expect(reads).toBe(0);
      expect(f.writes).toEqual([]);
    } finally {
      await f.close();
    }
  }, 15000);

  it('MET182 late detail responses cannot replace a reopened read and revoked access clears old content', async () => {
    const f = await fixture({
      employeeCount: 2,
      employeeHistory: true,
      employeeDetails: true,
    });
    let release!: () => void;
    try {
      f.state.employeeDetailDelay = new Promise<void>((resolve) => {
        release = resolve;
      });
      const open = f.page.getByRole('button', {
        name: '查看Rice详情',
        exact: true,
      });
      await open.click();
      await expect.poll(() => f.state.employeeDetailReads).toBe(1);
      await f.page
        .getByRole('dialog')
        .getByRole('button', { name: /^关闭(?:员工详情)?$/, exact: true })
        .click();
      f.state.employeeDetailDelay = null;
      f.state.employeeDetails.profile.expressionStyle = 'exploratory';
      await open.click();
      const dialog = f.page.getByRole('dialog', {
        name: 'Rice员工详情',
        exact: true,
      });
      await dialog.getByText('比较方案与取舍', { exact: true }).waitFor();
      release();
      await expect.poll(() => f.state.employeeDetailReads).toBe(2);
      expect(
        await dialog.getByText('简洁，结论优先', { exact: true }).count(),
      ).toBe(0);
      await dialog
        .getByRole('button', { name: /^关闭(?:员工详情)?$/, exact: true })
        .click();
      f.state.employeeDetailStatus = 403;
      await open.click();
      const denied = f.page.getByRole('dialog', {
        name: 'AI 员工详情',
        exact: true,
      });
      await denied.getByRole('alert').waitFor();
      expect(
        await denied.getByText('公司核对标准正文', { exact: true }).count(),
      ).toBe(0);
      expect(
        await denied.getByText('比较方案与取舍', { exact: true }).count(),
      ).toBe(0);
    } finally {
      release?.();
      await f.close();
    }
  });

  it('MET160 employee hierarchy keeps historical ownership, supports direct creation, employee sessions and rail', async () => {
    const f = await fixture({
      employeeCount: 2,
      employeeHistory: true,
      employeeDetails: true,
    });
    try {
      const rice = f.page.locator('[data-row-key="workspace:' + id(7) + '"]');
      await f.page
        .getByRole('button', { name: '查看Rice详情', exact: true })
        .click();
      const intro = f.page.getByRole('dialog', {
        name: 'Rice员工详情',
        exact: true,
      });
      await intro.getByText('帮助完成研究', { exact: true }).waitFor();
      await intro
        .getByRole('heading', { name: '工作场景 Workflow', exact: true })
        .waitFor();
      expect(await intro.getByText('Office', { exact: true }).count()).toBe(0);
      await intro
        .getByRole('button', { name: /^关闭(?:员工详情)?$/, exact: true })
        .click();

      if ((await rice.getAttribute('aria-expanded')) !== 'true')
        await rice.click();
      await f.page.getByRole('button', { name: /展开其余/ }).click();
      expect(
        await f.page.getByText('历史工作 7', { exact: true }).isVisible(),
      ).toBe(true);
      expect(
        await f.page.getByRole('region', { name: '旧员工（已撤回）' }).count(),
      ).toBe(1);
      await f.page
        .getByRole('button', { name: '创建员工', exact: true })
        .click();
      const create = f.page.getByRole('dialog', { name: '创建 AI 员工' });
      await create.waitFor();
      const nameInput = create.getByRole('textbox', {
        name: '员工名字',
        exact: true,
      });
      await expect
        .poll(() =>
          nameInput.evaluate((element) => element === document.activeElement),
        )
        .toBe(true);
      if (globalThis.process.env.ALLRICE_EMPLOYEE_SCREENSHOT)
        await f.page.screenshot({
          path: `${globalThis.process.env.ALLRICE_EMPLOYEE_SCREENSHOT}-create.png`,
        });
      await f.page.keyboard.press('1');
      await f.page.keyboard.press('2');
      expect(await nameInput.inputValue()).toBe('12');
      expect(await create.isVisible()).toBe(true);
      expect(await create.getByText('快选', { exact: false }).count()).toBe(0);
      await create.getByRole('button', { name: '取消', exact: true }).click();
      expect(await create.count()).toBe(0);
      await startEmployeeWork(f.page, 'Office 文档助手');
      expect(
        await f.page
          .getByRole('button', { name: '与 Office 文档助手 工作', exact: true })
          .count(),
      ).toBe(0);
      expect(await f.page.locator('header h1').innerText()).toBe('新的工作');
      const officeInput = f.page.getByRole('textbox', {
        name: '给 Office 文档助手 的消息',
      });
      await officeInput.waitFor();
      expect(await officeInput.getAttribute('placeholder')).toBe(
        '告诉 Office 文档助手 你想完成什么工作',
      );
      expect(
        await f.page
          .getByRole('heading', {
            name: '和Office 文档助手开始新的工作',
            exact: true,
          })
          .count(),
      ).toBe(1);
      expect(
        await f.page
          .getByText('阅读文档并制作报告、表格与演示文稿。', { exact: true })
          .count(),
      ).toBe(0);
      expect(
        await f.page
          .locator('[data-employee-accent]')
          .getAttribute('data-employee-accent'),
      ).toBe('orange');
      expect(
        await f.page.getByRole('textbox', { name: '给 Rice 的消息' }).count(),
      ).toBe(0);
      if (globalThis.process.env.ALLRICE_EMPLOYEE_SCREENSHOT)
        await f.page.screenshot({
          path: `${globalThis.process.env.ALLRICE_EMPLOYEE_SCREENSHOT}-office-welcome.png`,
        });
      await rice.hover();
      expect(
        await f.page
          .getByRole('button', { name: '与 Rice 新建工作', exact: true })
          .count(),
      ).toBe(0);
      await startEmployeeWork(f.page);
      expect(
        await f.page.getByRole('dialog', { name: '选择 AI 员工' }).count(),
      ).toBe(0);
      expect(
        await f.page
          .getByRole('button', { name: '与 Rice 工作', exact: true })
          .count(),
      ).toBe(0);
      await f.page.getByRole('textbox', { name: '给 Rice 的消息' }).waitFor();
      expect(
        await f.page
          .locator('[data-employee-accent]')
          .getAttribute('data-employee-accent'),
      ).toBe('blue');
      await f.page
        .getByRole('button', { name: '收起侧边栏', exact: true })
        .click();
      await f.page
        .getByRole('button', { name: 'Office 文档助手', exact: true })
        .click();
      expect(
        await f.page
          .getByRole('group', { name: 'Office 文档助手的工作' })
          .isVisible(),
      ).toBe(true);
      expect(
        await f.page
          .getByRole('button', { name: '＋ 新建工作', exact: true })
          .count(),
      ).toBe(0);
      if (globalThis.process.env.ALLRICE_EMPLOYEE_SCREENSHOT)
        await f.page.screenshot({
          path: `${globalThis.process.env.ALLRICE_EMPLOYEE_SCREENSHOT}-rail.png`,
        });
      expect(f.errors).toEqual([]);
    } finally {
      await f.close();
    }
  }, 20_000);
  it('MET160 zero and single employee creation entry never uses an invalid assignment', async () => {
    for (const employeeCount of [0, 1]) {
      const f = await fixture({ employeeCount, noSession: true });
      try {
        await f.page
          .getByRole('region', { name: 'AI 员工空态', exact: true })
          .getByRole('heading', { name: 'AI 员工', exact: true })
          .waitFor();
        await f.page
          .getByRole('button', { name: '创建员工', exact: true })
          .click();
        if (employeeCount)
          await f.page.getByRole('dialog', { name: '创建 AI 员工' }).waitFor();
        expect(
          await f.page.getByRole('dialog', { name: '创建 AI 员工' }).count(),
        ).toBe(employeeCount ? 1 : 0);
        if (!employeeCount)
          expect(
            await f.page
              .getByText('当前没有可用员工，请先派驻员工。', { exact: true })
              .isVisible(),
          ).toBe(true);
        expect(f.writes).toEqual([]);
        expect(f.errors).toEqual([]);
        expect(
          await f.page
            .getByRole('textbox', {
              name: employeeCount ? '给 Rice 的消息' : '给 AI 员工 的消息',
            })
            .count(),
        ).toBe(employeeCount ? 0 : 1);
      } finally {
        await f.close();
      }
    }
  }, 20_000);

  it.each([390, 1440])(
    'running composer offers queue-send for a draft and stop for empty input at width %i',
    async (width) => {
      const f = await fixture({ running: true, queue: true, width });
      try {
        const input = f.page.getByRole('textbox', { name: '给 Rice 的消息' });
        const stop = f.page.getByRole('button', {
          name: '停止生成',
          exact: true,
        });
        const send = f.page.getByRole('button', {
          name: '排队发送',
          exact: true,
        });
        await expect.poll(() => f.state.streamRequests).toBe(1);
        expect(await stop.isVisible()).toBe(true);

        await input.fill('新的任务');
        await send.waitFor({ timeout: 5000 });
        expect(await stop.count()).toBe(0);
        expect(await send.getAttribute('title')).toBe('当前任务结束后发送');
        if (process.env.ALLRICE_QUEUE_SEND_SCREENSHOT)
          await f.page.screenshot({
            path: `${process.env.ALLRICE_QUEUE_SEND_SCREENSHOT}-${width}-draft.png`,
          });
        await send.click();
        await expect.poll(() => f.state.messageInputs.length).toBe(1);
        expect(f.state.messageInputs[0]).toMatchObject({
          text: '新的任务',
          deliveryMode: 'follow_up',
        });
        await expect.poll(() => input.isEnabled()).toBe(true);
        await f.page
          .locator('[data-queue-dock]')
          .getByText('新的任务')
          .waitFor();
        expect(await stop.isVisible()).toBe(true);

        await input.fill('   ');
        expect(await stop.isVisible()).toBe(true);
        expect(await send.count()).toBe(0);
        await input.fill('再补充一项');
        await input.press('Enter');
        await expect.poll(() => f.state.messageInputs.length).toBe(2);
        expect(f.state.queue.map((m) => m.text)).toEqual([
          '新的任务',
          '再补充一项',
        ]);
        expect(f.state.streamRequests).toBe(1);
        expect(
          f.writes.filter((request) => request.includes('/cancel')),
        ).toEqual([]);
        if (process.env.ALLRICE_QUEUE_SEND_SCREENSHOT)
          await f.page.screenshot({
            path: `${process.env.ALLRICE_QUEUE_SEND_SCREENSHOT}-${width}-queued.png`,
          });
        const cancellations: unknown[] = [];
        await f.page.route(
          (url) => url.pathname === `/api/v1/runs/${run}/cancel`,
          async (route) => {
            expect(route.request().method()).toBe('POST');
            cancellations.push(route.request().postDataJSON());
            await route.fulfill({ json: { ok: true }, status: 202 });
          },
        );
        await stop.click();
        await expect.poll(() => cancellations.length).toBe(1);
        expect(cancellations).toEqual([{ reason: 'user_requested' }]);
        expect(
          await f.page.getByRole('button', { name: '正在停止' }).isDisabled(),
        ).toBe(true);
        expect(f.errors).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );
  it.each([390, 1440])(
    'QueueDock persists two sends outside transcript, edits with attachments and revokes on the server at width %i',
    async (width) => {
      const f = await fixture({ running: true, queue: true, width });
      try {
        const input = f.page.getByRole('textbox', { name: '给 Rice 的消息' });
        await expect.poll(() => f.state.streamRequests).toBe(1);
        expect(
          await f.page
            .getByRole('combobox', { name: '运行中输入意图' })
            .count(),
        ).toBe(0);
        for (const text of ['queued one', 'queued two']) {
          await input.fill(text);
          await input.press('Enter');
          await expect.poll(() => input.isEnabled()).toBe(true);
        }
        await f.page.getByRole('button', { name: /排队消息 · 2/ }).click();
        const dock = f.page.locator('[data-queue-dock]');
        expect(await dock.locator('li').count()).toBe(2);
        if (process.env.ALLRICE_QUEUE_SCREENSHOT)
          await f.page.screenshot({
            path: `${process.env.ALLRICE_QUEUE_SCREENSHOT}-${width}.png`,
          });
        const box = await dock.boundingBox();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(width);
        expect(
          await f.page
            .locator('[id^="message-"]')
            .filter({ hasText: 'queued one' })
            .count(),
        ).toBe(0);
        expect(f.state.streamRequests).toBe(1); // No SSE for pending queue Runs.
        f.state.queue[0]!.attachments = [
          {
            id: id(800),
            fileName: 'inputs.txt',
            mediaType: 'text/plain',
            sizeBytes: 10,
          },
        ];
        await f.page.reload();
        await f.page.getByRole('button', { name: /排队消息 · 2/ }).click();
        await dock.getByText(/inputs.txt/).waitFor();
        expect(
          await dock
            .getByRole('button', { name: '立即引导' })
            .first()
            .isDisabled(),
        ).toBe(true);
        await dock.getByRole('button', { name: '重新编辑' }).first().click();
        await expect.poll(() => input.inputValue()).toBe('queued one');
        await expect.poll(() => input.isEnabled()).toBe(true);
        expect(f.state.queue.map((m) => m.text)).toEqual(['queued two']);
        expect(
          await dock.getByRole('button', { name: '重新编辑' }).isDisabled(),
        ).toBe(true); // preserve current draft
        await input.fill('edited with attachment');
        await input.press('Enter');
        await expect.poll(() => f.state.messageInputs.length).toBe(3);
        expect(f.state.messageInputs[2]!.attachmentIds).toEqual([id(800)]);
        await expect.poll(() => input.isEnabled()).toBe(true);
        const header = dock.getByRole('button', { name: /排队消息 · 2/ });
        if ((await header.getAttribute('aria-expanded')) === 'false')
          await header.click();
        await dock.getByRole('button', { name: '撤回消息' }).first().click();
        await expect.poll(() => f.state.queue.length).toBe(1);
        expect(f.state.queue[0]!.text).toBe('edited with attachment');
        expect(f.state.queueActions.map((a) => a.action)).toEqual([
          'edit',
          'remove',
        ]);
      } finally {
        await f.close();
      }
    },
  );
  it('QueueDock preserves rejected actions and steers once at the exact current turn', async () => {
    const f = await fixture({ running: true, queue: true });
    try {
      const input = f.page.getByRole('textbox', { name: '给 Rice 的消息' });
      await input.fill('correct current task');
      await input.press('Enter');
      const dock = f.page.locator('[data-queue-dock]');
      await dock.getByText('correct current task').waitFor();
      f.state.queueError = true;
      await dock.getByRole('button', { name: '撤回消息' }).click();
      await dock.getByRole('alert').waitFor();
      expect(f.state.queue).toHaveLength(1);
      f.state.queueError = false;
      await dock.getByRole('button', { name: '立即引导' }).click();
      await expect.poll(() => f.state.queue.length).toBe(0);
      expect(f.state.queueActions[1]).toEqual({
        action: 'steer',
        expectedTurnId: 'native-turn:1',
        expectedGeneration: 3,
      });
      expect(f.state.messageInputs).toHaveLength(1);
    } finally {
      await f.close();
    }
  });
  it('QueueDock follows worker FIFO without sending again and cannot restore an edited draft into another session', async () => {
    const f = await fixture({ running: true, queue: true });
    try {
      const input = f.page.getByRole('textbox', { name: '给 Rice 的消息' });
      await input.fill('next real turn');
      await input.press('Enter');
      await f.page
        .locator('[data-queue-dock]')
        .getByText('next real turn')
        .waitFor();
      // The dock renders optimistically before the server accepts the message.
      // Simulate the worker only after the queued send has been acknowledged.
      await expect
        .poll(() => f.state.queue.map((message) => message.text))
        .toEqual(['next real turn']);
      await expect.poll(() => input.isEnabled()).toBe(true);
      const item = f.state.queue.shift()!;
      f.state.queuedStarted.push({
        id: item.id,
        role: 'user',
        content: { text: item.text },
        status: 'completed',
        runId: null,
        createdAt: now,
      });
      await expect
        .poll(() => f.page.locator('[data-queue-dock]').count(), {
          timeout: 5000,
        })
        .toBe(0);
      expect(f.state.messageInputs).toHaveLength(1);
      await input.fill('edit delayed');
      await input.press('Enter');
      await f.page
        .locator('[data-queue-dock]')
        .getByText('edit delayed')
        .waitFor();
      let finish!: () => void;
      f.state.queueDelay = new Promise<void>((resolve) => {
        finish = resolve;
      });
      await f.page.getByRole('button', { name: '重新编辑' }).click();
      await f.page.getByText('研究任务 B', { exact: true }).click();
      finish();
      await expect.poll(() => f.state.queue.length).toBe(0);
      expect(await input.inputValue()).toBe('');
      expect(await input.isEnabled()).toBe(true);
    } finally {
      await f.close();
    }
  });

  it.each([320, 390, 1440])(
    'keeps the simplified composer aligned without mode or common tasks at width %i',
    async (width) => {
      const f = await fixture({ width, touch: width < 760 });
      try {
        const input = f.page.getByRole('textbox', { name: '给 Rice 的消息' });
        const mode = f.page.getByRole('combobox', {
          name: '工作模式',
          exact: true,
        });
        expect(await mode.count()).toBe(0);
        expect(
          await f.page
            .getByRole('button', { name: '常用任务', exact: true })
            .count(),
        ).toBe(0);
        expect(
          await f.page.getByText('本次不使用助手', { exact: true }).count(),
        ).toBe(0);
        expect(await f.page.locator('fieldset').count()).toBe(0);
        expect(
          await input.evaluate((element) => element.previousElementSibling),
        ).toBeNull();
        const add = await f.page
          .getByRole('button', { name: '添加文件', exact: true })
          .boundingBox();
        expect(
          await f.page
            .getByRole('combobox', { name: '上传文件可见范围' })
            .count(),
        ).toBe(0);
        const textarea = await input.boundingBox();
        const send = await f.page
          .getByRole('button', { name: '发送', exact: true })
          .boundingBox();
        expect(add!.x + add!.width).toBeLessThan(send!.x);
        expect(
          Math.abs(send!.y + send!.height / 2 - add!.y - add!.height / 2),
        ).toBeLessThan(2);
        expect(add!.y).toBeGreaterThanOrEqual(textarea!.y + textarea!.height);
        await input.fill('保留问题和键盘操作');
        await f.page
          .getByRole('button', { name: '添加文件', exact: true })
          .click();
        await f.page.keyboard.press('Escape');
        expect(await input.inputValue()).toBe('保留问题和键盘操作');
        expect(
          await f.page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
      } finally {
        await f.close();
      }
    },
  );

  it.each([false, true])(
    'reuses native rows for chronological Chinese steps, retains failures and uses the employee identity streaming=%s',
    async (streamingOutput) => {
      const f = await fixture({ streamingOutput });
      try {
        f.state.employeeName = 'Office 文档助手';
        f.state.events = Array.from({ length: 10 }, (_, i) => ({
          schemaVersion: 3,
          eventId: id(700 + i),
          organizationId: org,
          workspaceId: workspace,
          conversationId: A,
          runId: run,
          generation: 1,
          sequence: i + 1,
          cursor: `${run}:${i + 1}`,
          harness: 'dsh',
          occurredAt: now,
          sourceEvent: null,
          type: i === 8 ? 'tool.failed' : 'tool.completed',
          payload: {
            toolCallId: `call-${i}`,
            name: i === 9 ? 'workspace.export.create' : 'market.quote',
            ...(i === 8
              ? { summary: '行情服务超时' }
              : {
                  summary:
                    i === 9
                      ? '已生成财报摘要.docx'
                      : `已查询第 ${i + 1} 个标的的行情`,
                }),
          },
        }));
        await f.page.reload();
        const process = f.page.getByRole('region', {
          name: '工作过程',
          exact: true,
        });
        const processBody = process.locator('..');
        const toggle = process.getByRole('button', { name: /^已完成/ });
        await expect.poll(() => toggle.innerText()).toContain('1 次未成功');
        expect(await toggle.innerText()).toContain('1 次未成功');
        expect(await toggle.getAttribute('aria-expanded')).toBe('false');
        expect(await processBody.getByRole('list').count()).toBe(0);
        await toggle.focus();
        await f.page.keyboard.press('Enter');
        const groups = processBody.getByRole('list', { name: '工作步骤' });
        expect(await groups.getByRole('listitem').count()).toBe(10);
        expect(
          await groups
            .locator('[data-step-id]')
            .evaluateAll((nodes) =>
              nodes.map((node) => node.getAttribute('data-step-id')),
            ),
        ).toEqual(Array.from({ length: 10 }, (_, i) => `tool:call-${i}`));
        await groups
          .locator('[data-step-id="tool:call-0"]')
          .getByRole('button', { name: '查询实时行情', exact: true })
          .click();
        await groups
          .locator('[data-step-id="tool:call-9"]')
          .getByRole('button', { name: '生成交付成果', exact: true })
          .click();
        expect(await groups.innerText()).toContain('已查询第 1 个标的的行情');
        expect(await groups.innerText()).toContain('已生成财报摘要.docx');
        expect(await groups.getByRole('button').count()).toBe(10);
        expect(
          await groups.locator('li').evaluateAll((rows) =>
            rows.map((row) => {
              const header = row.querySelector('[data-disclosure-row]')!;
              const leading = header.firstElementChild!;
              return [
                row.getAttribute('data-category'),
                header.querySelectorAll(':scope > [class*="leading"]').length,
                leading.querySelectorAll('[class*="iconIdle"] svg').length,
                leading.querySelectorAll('svg[class*="chevronHover"]').length,
                leading.querySelectorAll(
                  ':scope > svg:not([class*="chevronHover"])',
                ).length,
              ];
            }),
          ),
        ).toEqual(
          Array.from({ length: 10 }, (_, i) => [
            i === 9 ? 'write' : 'market',
            1,
            [0, 8, 9].includes(i) ? 0 : 1,
            [0, 8, 9].includes(i) ? 0 : 1,
            [0, 8, 9].includes(i) ? 1 : 0,
          ]),
        );
        expect(await groups.locator('[data-status="已完成"]').count()).toBe(9);
        expect(await groups.locator('[data-status="未成功"]').count()).toBe(1);
        expect(await groups.innerText()).not.toMatch(/累计|次操作/);
        expect(await groups.innerText()).toContain('行情服务超时');
        expect(
          await groups.evaluate(
            (el) => getComputedStyle(el.parentElement!).maxHeight,
          ),
        ).toBe('none');
        expect(
          await groups.evaluate((el) => {
            const frame = el.parentElement!;
            return frame.scrollHeight <= frame.clientHeight;
          }),
        ).toBe(true);
        expect(
          await f.page.getByLabel('子智能体任务', { exact: true }).count(),
        ).toBe(0);
        expect(
          await f.page.locator('[id^="message-"]').last().innerText(),
        ).toContain('Office 文档助手');
        expect(
          await f.page
            .getByRole('textbox', { name: '给 Office 文档助手 的消息' })
            .getAttribute('placeholder'),
        ).toBe('继续和 Office 文档助手 工作…');
        expect(
          await f.page
            .locator('[data-employee-accent]')
            .getAttribute('data-employee-accent'),
        ).toBe('orange');
        if (globalThis.process.env.ALLRICE_EMPLOYEE_SCREENSHOT)
          await f.page.screenshot({
            path: `${globalThis.process.env.ALLRICE_EMPLOYEE_SCREENSHOT}-process.png`,
          });
        await toggle.focus();
        await f.page.keyboard.press(' ');
        expect(await toggle.getAttribute('aria-expanded')).toBe('false');
      } finally {
        await f.close();
      }
    },
  );

  it.each([1440, 1280, 390, 320])(
    'lets an ordinary member control three Bridge capabilities in native settings without flashing the panel at %ipx',
    async (width) => {
      const f = await fixture({ width, touch: width < 600 });
      const device = {
        id: id(950),
        organizationId: org,
        workspaceId: workspace,
        ownerId: user,
        name: 'Synthetic Mac',
        platform: 'macos-arm64',
        protocolVersion: 2,
        capabilities: ['local.fs.list'],
        status: 'online',
        lastSeenAt: now,
        createdAt: now,
        revokedAt: null,
        folderGrants: [],
      };
      let networkRequests = 0;
      const settings = {
        localCommand: true,
        localBrowser: true,
        development: true,
      };
      let revision = 0,
        pending = false,
        reads = 0;
      const writes: string[] = [];
      const login = {
        grantId: id(951),
        deviceId: device.id,
        enabled: true,
        persistLogin: width !== 320,
        profile: { network: 'public_https', origins: [] },
      };
      const loginWrites: boolean[] = [];
      let loginReads = 0;
      let failLoginReadAfterClear = width === 320;
      try {
        await f.page.route('**/api/v1/admin/local-browser**', (route) => {
          if (route.request().method() === 'PATCH') {
            expect(route.request().postDataJSON()).toEqual({
              workspaceId: workspace,
              action: 'login_preferences',
              grantId: login.grantId,
              rememberLogin: true,
            });
            login.persistLogin = route.request().postDataJSON().rememberLogin;
            loginWrites.push(login.persistLogin);
            login.grantId = id(951 + loginWrites.length);
            return route.fulfill({
              json: {
                grantId: login.grantId,
                grantRevision: 1,
                logicalProfileId: id(960 + loginWrites.length),
                deviceId: device.id,
                profile: {
                  version: 1,
                  network: 'public_https',
                  origins: [],
                  allowHumanCredentials: true,
                  allowDownloads: true,
                  allowUploads: false,
                },
                persistLogin: login.persistLogin,
              },
            });
          }
          loginReads++;
          if (loginWrites.length === 1 && failLoginReadAfterClear) {
            failLoginReadAfterClear = false;
            return route.fulfill({ status: 503, json: {} });
          }
          return route.fulfill({ json: { grants: [login] } });
        });
        await f.page.route('**/api/v1/bridge/devices**', async (route) => {
          const request = route.request(),
            url = new URL(request.url());
          if (url.pathname === '/api/v1/bridge/devices')
            return route.fulfill({ json: { devices: [device] } });
          if (url.pathname.endsWith('/sandbox-network')) {
            networkRequests++;
            return route.fulfill({ status: 404, json: {} });
          }
          if (request.method() === 'PATCH') {
            const change = request.postDataJSON() as {
              capability: keyof typeof settings;
              enabled: boolean;
            };
            writes.push(change.capability);
            settings[change.capability] = change.enabled;
            revision++;
            pending = true;
            reads = 0;
          } else if (pending && ++reads >= 1) pending = false;
          return route.fulfill({
            json: {
              device,
              settings,
              revision,
              pending,
              supported: true,
              environment: {
                version: 1,
                clientVersion: '0.6.0-dev.8',
                browserDefaultsVersion: 1,
                paused: false,
                browser: settings.localBrowser ? 'ready' : 'paused',
                sandbox: settings.localCommand ? 'ready' : 'paused',
                preview: 'ready',
                development: settings.development ? 'ready' : 'paused',
                settings,
                settingsRevision: pending ? revision - 1 : revision,
              },
            },
          });
        });
        if (width < 600)
          await f.page
            .getByRole('button', { name: '展开侧边栏', exact: true })
            .click();
        await f.page.getByRole('button', { name: '设置', exact: true }).click();
        const dialog = f.page.getByRole('dialog', {
          name: '设置',
          exact: true,
        });
        await selectSettings(dialog, '我的电脑');
        const browserSwitch = dialog.getByRole('switch', {
          name: '本地独立浏览器',
          exact: true,
        });
        await browserSwitch.waitFor();
        await dialog
          .getByRole('button', { name: '连接与管理电脑', exact: true })
          .getByText('已连接', { exact: true })
          .waitFor();
        expect(
          await dialog
            .getByRole('switch', {
              name: '保留浏览器登录',
              exact: true,
            })
            .count(),
        ).toBe(0);
        await dialog
          .getByText(
            width === 320
              ? '当前浏览器使用临时登录资料。'
              : '网站登录保存在这台电脑，供后续任务使用。',
            { exact: true },
          )
          .waitFor();
        expect(
          await dialog.getByText('业务站点', { exact: true }).count(),
        ).toBe(0);
        expect(
          await dialog
            .getByRole('textbox', {
              name: '业务站点地址',
              exact: true,
            })
            .count(),
        ).toBe(0);
        if (settingsReviewDir && (width === 1440 || width === 390)) {
          await f.page.evaluate(() => document.fonts.ready);
          await f.page.screenshot({
            path: `${settingsReviewDir}/computer-${width}.png`,
          });
        }
        expect(loginWrites).toEqual([]);
        const clearLogin = dialog.getByRole('button', {
          name: '清除登录',
          exact: true,
        });
        expect(
          await clearLogin.evaluate((button) => {
            const bounds = button.getBoundingClientRect();
            const textNodes = document.createTreeWalker(
              button,
              NodeFilter.SHOW_TEXT,
            );
            const rects: DOMRect[] = [];
            while (textNodes.nextNode()) {
              if (!textNodes.currentNode.textContent?.trim()) continue;
              const range = document.createRange();
              range.selectNodeContents(textNodes.currentNode);
              rects.push(...range.getClientRects());
            }
            return {
              lines: new Set(rects.map((rect) => Math.round(rect.top))).size,
              fits: rects.every(
                (rect) =>
                  rect.left >= bounds.left - 1 &&
                  rect.right <= bounds.right + 1 &&
                  rect.top >= bounds.top - 1 &&
                  rect.bottom <= bounds.bottom + 1,
              ),
            };
          }),
        ).toEqual({ lines: 1, fits: true });
        const confirmation = dialog.getByRole('group', {
          name: '清除浏览器登录确认',
          exact: true,
        });
        await clearLogin.click();
        await confirmation.waitFor();
        expect(loginWrites).toEqual([]);
        await confirmation
          .getByRole('button', { name: '取消', exact: true })
          .click();
        await confirmation.waitFor({ state: 'hidden' });
        expect(loginWrites).toEqual([]);
        const readsBeforeClear = loginReads;
        await clearLogin.click();
        await confirmation
          .getByRole('button', { name: '确认清除', exact: true })
          .click();
        await expect.poll(() => loginWrites).toEqual([true]);
        await expect.poll(() => loginReads).toBeGreaterThan(readsBeforeClear);
        await confirmation.waitFor({ state: 'hidden' });
        await dialog
          .getByText('网站登录保存在这台电脑，供后续任务使用。', {
            exact: true,
          })
          .waitFor();
        if (width === 320) {
          // Rotation succeeded even though the following GET failed. A second
          // explicit clear must use the replacement, never the revoked grant.
          await dialog.getByRole('alert').waitFor();
          await clearLogin.click();
          await confirmation
            .getByRole('button', { name: '确认清除', exact: true })
            .click();
          await expect.poll(() => loginWrites).toEqual([true, true]);
          await confirmation.waitFor({ state: 'hidden' });
          await dialog.getByRole('alert').waitFor({ state: 'hidden' });
        }
        expect(await dialog.getByRole('switch').count()).toBe(3);
        for (const label of ['本地沙箱命令', '本地独立浏览器', '受控开发协作'])
          expect(
            await dialog
              .getByRole('switch', { name: label, exact: true })
              .getAttribute('aria-checked'),
          ).toBe('true');
        await browserSwitch.evaluate((el) =>
          el.setAttribute('data-retained', 'yes'),
        );
        await browserSwitch.click();
        await dialog.getByText('正在同步到电脑…', { exact: true }).waitFor();
        await expect
          .poll(() => browserSwitch.getAttribute('aria-checked'))
          .toBe('false');
        await dialog
          .getByText('正在同步到电脑…', { exact: true })
          .waitFor({ state: 'hidden' });
        expect(await browserSwitch.getAttribute('data-retained')).toBe('yes');
        const development = dialog.getByRole('switch', {
          name: '受控开发协作',
          exact: true,
        });
        await development.click();
        await expect
          .poll(() => development.getAttribute('aria-checked'))
          .toBe('false');
        expect(
          await dialog
            .getByRole('switch', { name: '本地沙箱命令', exact: true })
            .getAttribute('aria-checked'),
        ).toBe('true');
        await dialog
          .getByText('正在同步到电脑…', { exact: true })
          .waitFor({ state: 'hidden' });
        await f.page.screenshot({
          path: '/tmp/allrice-bridge-three-switches.png',
        });
        expect(
          await dialog.getByText('沙箱联网', { exact: true }).count(),
        ).toBe(0);
        expect(
          await dialog
            .getByRole('textbox', { name: '允许的 HTTPS 地址' })
            .count(),
        ).toBe(0);
        expect(networkRequests).toBe(0);
        expect(writes).toEqual(['localBrowser', 'development']);
        expect(loginWrites).toEqual(width === 320 ? [true, true] : [true]);
      } finally {
        await f.close();
      }
    },
    15000,
  );

  it('shows the current member monthly balance inside native settings', async () => {
    const f = await fixture();
    try {
      const settings = f.page.getByRole('button', {
        name: '设置',
        exact: true,
      });
      expect(
        await f.page.locator('summary[aria-label="账号月额度"]').count(),
      ).toBe(0);
      await settings.click();
      await selectSettings(
        f.page.getByRole('dialog', { name: '设置', exact: true }),
        '账号与用量',
      );
      const quota = f.page.getByRole('region', { name: '账号月额度' });
      await f.page.getByText('Synthetic member', { exact: true }).waitFor();
      await quota.getByText(/43%/).waitFor();
      for (const word of ['Token', 'Codex', 'DSH', '模型服务'])
        expect(await quota.innerText()).not.toContain(word);
      await quota.getByText('2,824,029', { exact: false }).waitFor();
      expect(await quota.innerText()).toContain('5,000,000');
      await f.page
        .getByText('工作区已用 2.00 GiB；未设置额外存储配额。', { exact: true })
        .waitFor();
      await f.page.reload();
      await settings.click();
      await selectSettings(
        f.page.getByRole('dialog', { name: '设置', exact: true }),
        '账号与用量',
      );
      await quota.getByText(/43%/).waitFor();
    } finally {
      await f.close();
    }
  });

  it('signs out from account settings only after the logout request succeeds', async () => {
    const f = await fixture();
    let requests = 0;
    try {
      await f.page.route('**/api/v1/auth/logout', async (route) => {
        expect(route.request().method()).toBe('POST');
        requests++;
        await route.fulfill({ status: requests === 1 ? 503 : 204 });
      });
      await f.page.getByRole('button', { name: '设置', exact: true }).click();
      const settings = f.page.getByRole('dialog', {
        name: '设置',
        exact: true,
      });
      await selectSettings(settings, '账号与用量');
      const logout = settings.getByRole('button', {
        name: '退出登录',
        exact: true,
      });
      const originalUrl = f.page.url();
      await logout.click();
      await settings
        .getByRole('alert')
        .filter({ hasText: '退出登录失败，请重试。' })
        .waitFor();
      expect(f.page.url()).toBe(originalUrl);
      await logout.click();
      await f.page.waitForURL('**/login');
      expect(requests).toBe(2);
    } finally {
      await f.close();
    }
  });

  it.each([
    { width: 390, tenantAdmin: false },
    { width: 1440, tenantAdmin: false },
    { width: 1440, tenantAdmin: true },
  ])(
    'MET159 native settings works without admin configuration, preserves drafts and restores focus (%o)',
    async ({ width, tenantAdmin }) => {
      const f = await fixture({ width, tenantAdmin });
      f.state.connections = [
        McpConnectionSchema.parse({
          id: id(70),
          definitionId: id(71),
          workspaceId: workspace,
          name: '工作资料',
          endpoint: 'https://mcp.example.test/mcp',
          enabled: true,
          revision: 1,
          credentialConfigured: false,
          credentialReference: 'synthetic',
          managed: true,
          shared: false,
          discoveryState: 'error',
          discoveryCode: 'MCP_AUTH_REQUIRED',
          checkedAt: null,
          tools: [],
        }),
      ];
      try {
        const composer = f.page.getByRole('textbox', { name: '消息' });
        await composer.fill('保留聊天草稿');
        if (width < 600)
          await f.page
            .getByRole('button', { name: '展开侧边栏', exact: true })
            .click();
        const trigger = f.page.getByRole('button', {
          name: '设置',
          exact: true,
        });
        expect(
          await f.page.getByRole('link', { name: 'MCP 连接管理' }).count(),
        ).toBe(0);
        await trigger.click();
        const dialog = f.page.getByRole('dialog', {
          name: '设置',
          exact: true,
        });
        await selectSettings(dialog, '账号与用量');
        await dialog.getByText('Synthetic member', { exact: true }).waitFor();
        expect(
          await dialog.getByText('平台管理', { exact: true }).count(),
        ).toBe(0);
        expect(
          await dialog.getByRole('link', { name: '打开平台管理' }).count(),
        ).toBe(0);
        await f.page.screenshot({
          path: `/tmp/met160-settings-account-${width}.png`,
        });
        await selectSettings(dialog, '已链接应用');
        await dialog.getByText('需要登录', { exact: true }).waitFor();
        await dialog.getByText('管理连接', { exact: true }).click();
        await dialog.getByRole('button', { name: '填写连接凭据' }).click();
        const credential = dialog.getByLabel('应用访问令牌');
        await credential.fill('synthetic-unsaved-token');
        await selectSettings(dialog, '账号与用量');
        await selectSettings(dialog, '我的电脑');
        await dialog.getByRole('button', { name: '连接与管理电脑' }).waitFor();
        expect(
          await dialog
            .getByRole('button', { name: '云端浏览器', exact: true })
            .count(),
        ).toBe(0);
        expect(
          await dialog
            .getByRole('button', { name: '本地浏览器', exact: true })
            .count(),
        ).toBe(0);
        await selectSettings(dialog, '已链接应用');
        expect(await credential.inputValue()).toBe('synthetic-unsaved-token');
        const reads = f.state.connectionReads;
        await f.page.clock.install();
        await f.page.clock.runFor(31_000);
        expect(f.state.connectionReads).toBe(reads);
        await dialog
          .getByRole('button', { name: '断开连接', exact: true })
          .click();
        await dialog.getByText('已断开', { exact: true }).waitFor();
        expect(await credential.count()).toBe(0);
        await dialog
          .getByRole('button', { name: '重新连接', exact: true })
          .click();
        await dialog
          .getByRole('button', { name: '删除连接', exact: true })
          .click();
        await dialog.getByText('还没有连接应用。', { exact: false }).waitFor();
        expect(f.state.connectionActions).toEqual([
          'disconnect',
          'reconnect',
          'delete',
        ]);
        expect(
          await f.page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
        await f.page.screenshot({
          path: `/tmp/met160-settings-connections-${width}.png`,
        });
        const focusables = dialog.locator(
          'button:not(:disabled):visible,input:not(:disabled):visible',
        );
        await focusables.last().focus();
        await f.page.keyboard.press('Tab');
        expect(
          await dialog.evaluate((e) => e.contains(document.activeElement)),
        ).toBe(true);
        await f.page.keyboard.press('Escape');
        expect(await dialog.count()).toBe(0);
        expect(
          await trigger.evaluate((e) => e === document.activeElement),
        ).toBe(true);
        if (width < 600) {
          expect(
            await f.page.getByRole('dialog', { name: '任务与历史' }).count(),
          ).toBe(1);
          await f.page.keyboard.press('Escape');
        }
        expect(await composer.inputValue()).toBe('保留聊天草稿');
        if (width >= 600)
          await f.page
            .getByRole('button', { name: '收起侧边栏', exact: true })
            .click();
        await f.page.getByRole('button', { name: '设置', exact: true }).click();
        await dialog.waitFor();
      } finally {
        await f.close();
      }
    },
  );

  it('MET159 closes personal settings and discards credential drafts when a refreshed workspace changes viewer', async () => {
    const f = await fixture({ running: true });
    try {
      await expect.poll(() => f.state.streamRequests).toBeGreaterThan(0);
      f.state.connections = [
        McpConnectionSchema.parse({
          id: id(70),
          definitionId: id(71),
          workspaceId: workspace,
          name: '上一位用户的应用',
          endpoint: 'https://mcp.example.test/mcp',
          enabled: true,
          revision: 1,
          credentialConfigured: false,
          credentialReference: 'synthetic',
          managed: true,
          shared: false,
          discoveryState: 'error',
          discoveryCode: 'MCP_AUTH_REQUIRED',
          checkedAt: null,
          tools: [],
        }),
      ];
      await f.page.getByRole('button', { name: '设置', exact: true }).click();
      const settings = f.page.getByRole('dialog', {
        name: '设置',
        exact: true,
      });
      await selectSettings(settings, '已链接应用');
      await settings.getByText('管理连接', { exact: true }).click();
      await settings.getByRole('button', { name: '填写连接凭据' }).click();
      await settings.getByLabel('应用访问令牌').fill('synthetic-private-draft');
      f.state.viewer = id(50);
      f.state.workspace = id(51);
      f.state.connections = [];
      f.finishRun();
      await expect.poll(() => settings.count()).toBe(0);
      await f.page.getByRole('button', { name: '设置', exact: true }).click();
      await selectSettings(settings, '已链接应用');
      await settings.getByText('还没有连接应用。', { exact: false }).waitFor();
      expect(await settings.getByLabel('应用访问令牌').count()).toBe(0);
      expect(await settings.getByText('上一位用户的应用').count()).toBe(0);
      expect(f.state.connectionActions).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it.each([
    [1440, true],
    [390, true],
    [1440, false],
    [390, false],
  ] as const)(
    'keeps settled reply and scroll positions while restoring native process at %ipx streaming=%s',
    async (width, streamingOutput) => {
      const f = await fixture({ width, streamingOutput });
      let releaseTrace!: () => void;
      try {
        const reply = '111+222=333，111×222=24642。';
        f.state.reply = reply;
        f.state.events = [
          {
            schemaVersion: 3,
            eventId: id(8901),
            organizationId: org,
            workspaceId: workspace,
            conversationId: A,
            runId: run,
            generation: 1,
            sequence: 1,
            cursor: `${run}:1`,
            harness: 'dsh',
            occurredAt: now,
            sourceEvent: null,
            type: 'tool.completed',
            payload: { toolCallId: 'calculate', name: 'calculate' },
          },
          {
            schemaVersion: 3,
            eventId: id(8902),
            organizationId: org,
            workspaceId: workspace,
            conversationId: A,
            runId: run,
            generation: 1,
            sequence: 2,
            cursor: `${run}:2`,
            harness: 'dsh',
            occurredAt: now,
            sourceEvent: null,
            type: 'assistant.text.completed',
            payload: { replyId: 'final', text: reply },
          },
        ];
        f.state.eventsDelay = new Promise<void>((resolve) => {
          releaseTrace = resolve;
        });
        await f.page.reload();
        const process = f.page.getByRole('region', {
          name: '工作过程',
          exact: true,
        });
        await process.getByText('加载过程…', { exact: true }).waitFor();
        const text = f.page.getByText(reply, { exact: true });
        await text.waitFor();
        await f.page.evaluate(() => document.fonts.ready);
        await f.page.waitForTimeout(100);
        const measure = () =>
          text.evaluate((node) => {
            const scroll = document.querySelector(
              '[data-conversation-scroll]',
            )!;
            const bounds = node.getBoundingClientRect();
            return {
              top: bounds.top,
              height: bounds.height,
              scrollTop: scroll.scrollTop,
              scrollHeight: scroll.scrollHeight,
            };
          });
        const before = await measure();
        const handle = await text.elementHandle();
        releaseTrace();
        await expect
          .poll(() => process.getByText('加载过程…', { exact: true }).count())
          .toBe(0);
        await f.page.waitForTimeout(100);
        expect(await measure()).toEqual(pixelGeometry(before));
        // Restoring native reply IDs must preserve the displayed Markdown node.
        expect(
          await text.evaluate((node, previous) => node === previous, handle),
        ).toBe(true);
      } finally {
        releaseTrace?.();
        await f.close();
      }
    },
  );

  // The page's theme right now, and what it was before the app loaded.
  const themeState = (page: Page) =>
    page.evaluate(() => ({
      firstPaint: (window as unknown as { firstPaint?: object }).firstPaint,
      theme: document.documentElement.getAttribute('data-theme'),
      dark: document.body.hasAttribute('data-ds-dark-theme'),
    }));
  const appearanceSelect = async (f: Awaited<ReturnType<typeof fixture>>) => {
    const dialog = await openSettings(f);
    await selectSettings(dialog, '个人偏好');
    const select = dialog.getByRole('combobox', { name: '外观', exact: true });
    await expect.poll(() => select.isEnabled()).toBe(true);
    return { dialog, select };
  };

  it.each([
    [1440, 'light'],
    [1440, 'dark'],
    [390, 'light'],
    [390, 'dark'],
  ] as const)(
    'MET214 paints the saved appearance from the first frame at %ipx (%s)',
    async (width, appearance) => {
      const f = await fixture({ width, touch: width < 760, appearance });
      try {
        const dark = appearance === 'dark';
        expect(await themeState(f.page)).toEqual({
          firstPaint: { theme: appearance, dark },
          theme: appearance,
          dark,
        });
        const { dialog, select } = await appearanceSelect(f);
        expect(await select.inputValue()).toBe(appearance);
        expect(await select.locator('option').allTextContents()).toEqual([
          '浅色',
          '深色',
          '跟随系统',
        ]);
        // The new row reads like its neighbours in either palette.
        const label = dialog.getByText('外观', { exact: true });
        const readable = await label.evaluate((node) => {
          const channel = (value: string) =>
            value
              .match(/[\d.]+/g)!
              .slice(0, 3)
              .map((v) => {
                const c = Number(v) / 255;
                return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
              });
          const luminance = (value: string) => {
            const [r, g, b] = channel(value);
            return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
          };
          let painted: Element | null = node;
          while (
            painted &&
            getComputedStyle(painted).backgroundColor === 'rgba(0, 0, 0, 0)'
          )
            painted = painted.parentElement;
          const [x, y] = [
            luminance(getComputedStyle(node).color),
            luminance(getComputedStyle(painted!).backgroundColor),
          ].sort((m, n) => n - m);
          return {
            contrast: (x! + 0.05) / (y! + 0.05),
            overflow:
              document.documentElement.scrollWidth >
              document.documentElement.clientWidth,
          };
        });
        expect(readable.contrast).toBeGreaterThanOrEqual(4.5);
        expect(readable.overflow).toBe(false);
        await f.page.screenshot({
          path: `.local/feedback/met214-appearance-${width}-${appearance}.png`,
        });
      } finally {
        await f.close();
      }
    },
  );

  it.each([1440, 390])(
    'MET214 an employee picks dark in personal preferences and gets it after a reload and in another browser at %ipx',
    async (width) => {
      const preferences: Record<string, UserPreferences> = {
        [user]: { ...defaultUserPreferences },
      };
      const f = await fixture({ width, touch: width < 760, preferences });
      try {
        expect(await themeState(f.page)).toMatchObject({
          firstPaint: { theme: 'light', dark: false },
          dark: false,
        });
        const { select } = await appearanceSelect(f);
        // Hold the save: the page switches at once, and the row waits.
        let release!: () => void;
        f.state.preferenceDelay = new Promise<void>((done) => {
          release = done;
        });
        await select.selectOption({ label: '深色' });
        await expect
          .poll(() => themeState(f.page))
          .toMatchObject({ theme: 'dark', dark: true });
        await expect.poll(() => select.isDisabled()).toBe(true);
        release();
        f.state.preferenceDelay = null;
        await expect.poll(() => select.isEnabled()).toBe(true);
        expect(preferences[user]!.appearance).toBe('dark');
        await f.page.reload();
        await f.page.getByRole('textbox', { name: /^给 .+ 的消息$/ }).waitFor();
        expect(await themeState(f.page)).toEqual({
          firstPaint: { theme: 'dark', dark: true },
          theme: 'dark',
          dark: true,
        });
      } finally {
        await f.close();
      }
      // A fresh browser context: nothing kept in this browser, same account.
      const g = await fixture({ width, touch: width < 760, preferences });
      try {
        expect(await themeState(g.page)).toEqual({
          firstPaint: { theme: 'dark', dark: true },
          theme: 'dark',
          dark: true,
        });
        expect(await (await appearanceSelect(g)).select.inputValue()).toBe(
          'dark',
        );
      } finally {
        await g.close();
      }
    },
  );

  it('MET214 follows the system, restores the saved value when a save fails and re-reads it on return to the page', async () => {
    const f = await fixture({ appearance: 'light' });
    try {
      await f.page.emulateMedia({ colorScheme: 'dark' });
      // Media query changes are reported before the next animation frame.
      await f.page.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(done)),
          ),
      );
      // A light choice ignores a dark system.
      expect(await themeState(f.page)).toMatchObject({ dark: false });
      const { dialog, select } = await appearanceSelect(f);
      await select.selectOption({ label: '跟随系统' });
      await expect.poll(() => themeState(f.page)).toMatchObject({ dark: true });
      await expect.poll(() => select.isEnabled()).toBe(true);
      expect(f.state.preferences[user]!.appearance).toBe('system');
      await f.page.emulateMedia({ colorScheme: 'light' });
      await expect
        .poll(() => themeState(f.page))
        .toMatchObject({ theme: 'light', dark: false });
      await f.page.emulateMedia({ colorScheme: 'dark' });
      await expect
        .poll(() => themeState(f.page))
        .toMatchObject({ theme: 'dark', dark: true });

      // Another device saved dark; this page's save of light fails. The page
      // ends on what the server holds, not on the value before the click.
      f.state.preferences[user]!.appearance = 'dark';
      await f.page.emulateMedia({ colorScheme: 'light' });
      await expect
        .poll(() => themeState(f.page))
        .toMatchObject({ theme: 'light', dark: false });
      await f.page.route('**/api/v1/me/preferences', (route) =>
        route.request().method() === 'PATCH'
          ? route.fulfill({
              status: 503,
              contentType: 'application/json',
              body: JSON.stringify({ error: { message: '保存失败，请重试' } }),
            })
          : route.fallback(),
      );
      await select.selectOption({ label: '浅色' });
      await dialog.getByRole('alert').getByText('保存失败，请重试').waitFor();
      await expect
        .poll(() => themeState(f.page))
        .toMatchObject({ theme: 'dark', dark: true });
      await expect.poll(() => select.inputValue()).toBe('dark');
      expect(f.state.preferences[user]!.appearance).toBe('dark');
      await f.page.unroute('**/api/v1/me/preferences');

      // Changed on another device; this page re-reads it when it comes back.
      f.state.preferences[user]!.appearance = 'light';
      expect(await themeState(f.page)).toMatchObject({ dark: true });
      await f.page.evaluate(() =>
        document.dispatchEvent(new Event('visibilitychange')),
      );
      await expect
        .poll(() => themeState(f.page))
        .toMatchObject({ theme: 'light', dark: false });
      await expect.poll(() => select.inputValue()).toBe('light');
    } finally {
      await f.close();
    }
  });

  it('MET214 a slow read from before a save cannot undo the saved choice', async () => {
    const f = await fixture({ appearance: 'light' });
    try {
      const { select } = await appearanceSelect(f);
      // Coming back to the page reads light, but the answer is slow.
      let release!: () => void, read!: () => void;
      const held = new Promise<void>((done) => {
        release = done;
      });
      const readLight = new Promise<void>((done) => {
        read = done;
      });
      await f.page.route('**/api/v1/me/preferences', async (route) => {
        if (route.request().method() !== 'GET') return route.fallback();
        const body = JSON.stringify({
          viewerId: user,
          preferences: { ...f.state.preferences[user] },
        });
        read();
        await held;
        return route.fulfill({ contentType: 'application/json', body });
      });
      const slowRead = f.page.waitForResponse(
        (response) =>
          response.url().endsWith('/api/v1/me/preferences') &&
          response.request().method() === 'GET',
      );
      await f.page.evaluate(() =>
        document.dispatchEvent(new Event('visibilitychange')),
      );
      await readLight;
      await select.selectOption({ label: '深色' });
      await expect.poll(() => select.isEnabled()).toBe(true);
      expect(f.state.preferences[user]!.appearance).toBe('dark');
      release();
      await slowRead;
      await f.page.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(done)),
          ),
      );
      expect(await themeState(f.page)).toMatchObject({
        theme: 'dark',
        dark: true,
      });
      expect(await select.inputValue()).toBe('dark');
    } finally {
      await f.close();
    }
  });

  it.each([1440, 390, 320])(
    'MET199 saves the unified personal display list at %ipx, sizes actual body text and keeps code fixed',
    async (width) => {
      const f = await fixture({ width, touch: width < 760 });
      try {
        f.state.messages = navigationHistory(1);
        f.state.messages.at(-1)!.runId = run;
        f.state.messages.at(-1)!.content.text =
          '正文大小样例\n\n```js\nconst fixedCodeSize = 1;\n```';
        await f.page.reload();
        const body = f.page.getByText('正文大小样例', { exact: true });
        const code = f.page.locator('pre code').first();
        await body.waitFor();
        await expect
          .poll(() => code.evaluate((el) => getComputedStyle(el).fontSize))
          .toBe('11px');
        expect(await body.evaluate((el) => getComputedStyle(el).fontSize)).toBe(
          '14px',
        );
        const userBubble = f.page.getByText(f.state.messages[0]!.content.text, {
          exact: true,
        });
        expect(
          await userBubble.evaluate((el) => getComputedStyle(el).fontSize),
        ).toBe('14px');
        const settings = f.page.getByRole('dialog', {
          name: '设置',
          exact: true,
        });
        const open = async () => {
          await f.page
            .getByRole('button', { name: '设置', exact: true })
            .click();
          await selectSettings(settings, '个人偏好');
          await expect
            .poll(() =>
              settings
                .getByRole('spinbutton', { name: '字号大小' })
                .isEnabled(),
            )
            .toBe(true);
        };
        await open();
        expect(
          await settings
            .getByRole('button', { name: '经验记录', exact: true })
            .count(),
        ).toBe(0);
        const mobileMenu = settings.getByRole('combobox', { name: '设置页面' });
        if (await mobileMenu.count())
          expect(
            await mobileMenu.locator('option').allTextContents(),
          ).not.toContain('经验记录');
        const font = settings.getByRole('spinbutton', { name: '字号大小' });
        expect(await font.inputValue()).toBe('14');
        await font.fill('18');
        await font.press('Enter');
        await expect.poll(() => font.isEnabled()).toBe(true);
        expect(f.state.preferences[user]!.fontSize).toBe(18);
        const view = settings.getByRole('combobox', {
          name: '工作步骤展示',
          exact: true,
        });
        const timing = settings.getByRole('combobox', {
          name: '工作步骤收起时机',
          exact: true,
        });
        expect(await view.locator('option').allTextContents()).toEqual([
          '简洁',
          '标准',
          '详细',
          '完全展开',
        ]);
        await timing.selectOption('next-input');
        await expect.poll(() => view.isEnabled()).toBe(true);
        await view.selectOption('verbose');
        await expect.poll(() => timing.isDisabled()).toBe(true);
        expect(await timing.inputValue()).toBe('next-input');
        await expect.poll(() => view.isEnabled()).toBe(true);
        await view.selectOption('standard');
        await expect.poll(() => timing.isEnabled()).toBe(true);
        expect(await timing.inputValue()).toBe('next-input');
        await f.page.screenshot({
          path: `.local/feedback/met199-preferences-${width}.png`,
        });
        await settings.getByRole('button', { name: '关闭设置' }).click();
        expect(await body.evaluate((el) => getComputedStyle(el).fontSize)).toBe(
          '18px',
        );
        expect(
          await userBubble.evaluate((el) => getComputedStyle(el).fontSize),
        ).toBe('18px');
        await expect
          .poll(() => code.evaluate((el) => getComputedStyle(el).fontSize))
          .toBe('11px');
        await f.page.reload();
        await body.waitFor();
        expect(await body.evaluate((el) => getComputedStyle(el).fontSize)).toBe(
          '18px',
        );
        await open();
        expect(await font.inputValue()).toBe('18');
        expect(await view.inputValue()).toBe('standard');
        expect(await timing.inputValue()).toBe('next-input');
        expect(
          await f.page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
        await settings.getByRole('button', { name: '关闭设置' }).click();
        f.state.viewer = id(975);
        await f.page.reload();
        await body.waitFor();
        expect(await body.evaluate((el) => getComputedStyle(el).fontSize)).toBe(
          '14px',
        );
        await open();
        expect(await font.inputValue()).toBe('14');
        expect(await view.inputValue()).toBe('detailed');
        expect(await timing.inputValue()).toBe('completion');
      } finally {
        await f.close();
      }
    },
  );

  it('saves the native streaming switch per account, respects an explicit off preference and never reveals live text while off', async () => {
    const f = await fixture({ running: true, streamingOutput: false });
    try {
      const event = (
        sequence: number,
        type: ChatFlowEventEnvelope['type'],
        payload: Record<string, unknown>,
      ): ChatFlowEventEnvelope => ({
        schemaVersion: 3,
        eventId: id(850 + sequence),
        organizationId: org,
        workspaceId: workspace,
        conversationId: A,
        runId: run,
        generation: 1,
        sequence,
        cursor: `${run}:${sequence}`,
        harness: 'dsh',
        occurredAt: now,
        sourceEvent: null,
        type,
        payload,
      });
      f.state.events = [
        event(1, 'assistant.text.delta', {
          replyId: 'first',
          text: '正在核对本次数据。',
        }),
        event(2, 'tool.started', {
          toolCallId: 'read',
          name: 'read',
          summary: '读取本次资料',
        }),
        event(3, 'assistant.text.delta', {
          replyId: 'final',
          text: '本次核对结果正确。',
        }),
      ];
      f.state.streamEvents = f.state.events;
      f.releaseStream();
      const process = f.page.getByRole('region', {
        name: '工作过程',
        exact: true,
      });
      await process.waitFor();
      expect(
        await f.page.getByText('正在核对本次数据。', { exact: true }).count(),
      ).toBe(0);
      expect(
        await f.page.getByText('本次核对结果正确。', { exact: true }).count(),
      ).toBe(0);
      const settings = f.page.getByRole('dialog', {
        name: '设置',
        exact: true,
      });
      const openPreferences = async () => {
        await f.page.getByRole('button', { name: '设置', exact: true }).click();
        await selectSettings(settings, '个人偏好');
        await expect
          .poll(() =>
            settings.getByRole('switch', { name: '流式输出' }).isEnabled(),
          )
          .toBe(true);
      };
      await openPreferences();
      const toggle = settings.getByRole('switch', { name: '流式输出' });
      expect(await toggle.getAttribute('aria-checked')).toBe('false');
      await f.page.screenshot({
        path: '.local/feedback/personal-preferences.png',
      });
      f.state.preferenceError = true;
      await toggle.click();
      await settings.getByRole('alert').waitFor();
      expect(await toggle.getAttribute('aria-checked')).toBe('false');
      f.state.preferenceError = false;
      await toggle.click();
      await expect.poll(() => toggle.getAttribute('aria-checked')).toBe('true');
      await settings.getByRole('button', { name: '关闭设置' }).click();
      await process
        .locator('..')
        .getByText('正在核对本次数据。', { exact: true })
        .waitFor();
      await f.page.reload();
      await process
        .locator('..')
        .getByText('正在核对本次数据。', { exact: true })
        .waitFor();
      await openPreferences();
      expect(await toggle.getAttribute('aria-checked')).toBe('true');
      await toggle.click();
      await expect
        .poll(() => toggle.getAttribute('aria-checked'))
        .toBe('false');
      await settings.getByRole('button', { name: '关闭设置' }).click();
      expect(
        await f.page.getByText('正在核对本次数据。', { exact: true }).count(),
      ).toBe(0);
      f.state.events.push(
        event(4, 'assistant.text.completed', {
          replyId: 'final',
          text: '本次核对结果正确。',
        }),
      );
      f.state.messageStatus = 'completed';
      await f.page.reload();
      await f.page.getByText('本次核对结果正确。', { exact: true }).waitFor();
      await process.getByRole('button').click();
      expect(
        await f.page.getByText('正在核对本次数据。', { exact: true }).count(),
      ).toBe(0);
      await openPreferences();
      await toggle.click();
      await expect.poll(() => toggle.getAttribute('aria-checked')).toBe('true');
      f.state.viewer = id(975);
      await f.page.reload();
      await openPreferences();
      expect(await toggle.getAttribute('aria-checked')).toBe('true');
    } finally {
      await f.close();
    }
  });

  it.each([
    [1440, false],
    [1440, true],
    [390, false],
    [390, true],
  ] as const)(
    'shows persisted work methods after %ipx streaming=%s completion and reload',
    async (width, streamingOutput) => {
      const f = await fixture({
        width,
        touch: width === 390,
        running: true,
        streamingOutput,
      });
      try {
        const methods = f.page.getByRole('group', {
          name: '工作方式',
          exact: true,
        });
        expect(await methods.count()).toBe(0);
        f.state.workMethods = [
          'cloud_search',
          'bridge_files',
          'cloud_compute',
          'bridge_browser',
          'cloud_search',
        ];
        f.finishRun();
        await methods.waitFor();
        const reply = f.page.locator(`#message-${id(20)}`);
        await reply.hover();
        expect(
          await methods.getByText('云端-检索', { exact: true }).count(),
        ).toBe(1);
        expect(
          await methods.getByText('电脑-文件', { exact: true }).isVisible(),
        ).toBe(true);
        expect(
          await methods.getByText('云端-计算', { exact: true }).count(),
        ).toBe(0);
        const more = methods.getByRole('button', {
          name: '查看全部 4 种工作方式',
        });
        expect(await more.innerText()).toBe('+2');
        if (width === 1440) {
          await more.hover();
          await f.page
            .getByRole('tooltip')
            .getByText(/电脑-浏览器/)
            .waitFor();
        }
        await more.click();
        expect(
          await methods.getByText('云端-计算', { exact: true }).isVisible(),
        ).toBe(true);
        expect(
          await methods.getByText('电脑-浏览器', { exact: true }).isVisible(),
        ).toBe(true);
        await reply.locator('[data-message-actions]').screenshot({
          path: `/tmp/allrice-work-methods-${width}-${streamingOutput}.png`,
        });
        await f.page
          .context()
          .grantPermissions(['clipboard-read', 'clipboard-write']);
        await reply.getByRole('button', { name: '复制', exact: true }).click();
        expect(
          await f.page.evaluate(() => navigator.clipboard.readText()),
        ).toBe(f.state.reply);
        expect(
          await reply.evaluate((e) => e.scrollWidth <= e.clientWidth + 1),
        ).toBe(true);
        expect(
          await f.page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth + 1,
          ),
        ).toBe(true);
        await methods
          .getByRole('button', { name: '收起工作方式' })
          .press('Escape');
        expect(await more.getAttribute('aria-expanded')).toBe('false');
        await more.focus();
        await more.press('Enter');
        expect(
          await methods.getByText('电脑-浏览器', { exact: true }).isVisible(),
        ).toBe(true);
        await f.page.reload();
        await methods.waitFor();
        expect(
          await methods.getByText('云端-检索', { exact: true }).count(),
        ).toBe(1);
        expect(await more.getAttribute('aria-expanded')).toBe('false');
        f.state.workMethods = [];
        await f.page.reload();
        await reply.locator('[data-message-actions]').waitFor();
        expect(await methods.count()).toBe(0);
        expect(f.errors).toEqual([]);
        expect(f.unexpected).toEqual([]);
      } finally {
        await f.close();
      }
    },
    30000,
  );

  it('MET199 applies all four native display modes and folds only on the next accepted exchange', async () => {
    const f = await fixture({ running: true, streamingOutput: true });
    try {
      const event = (
        sequence: number,
        type: ChatFlowEventEnvelope['type'],
        payload: Record<string, unknown>,
      ): ChatFlowEventEnvelope => ({
        schemaVersion: 3,
        eventId: id(14000 + sequence),
        organizationId: org,
        workspaceId: workspace,
        conversationId: A,
        runId: run,
        generation: 1,
        sequence,
        cursor: `${run}:${sequence}`,
        harness: 'dsh',
        occurredAt: now,
        sourceEvent: null,
        type,
        payload,
      });
      f.state.messages = navigationHistory(1);
      const assistant = f.state.messages.at(-1)!;
      assistant.runId = run;
      assistant.status = 'pending';
      assistant.content.text = '';
      f.state.events = [
        event(1, 'assistant.text.delta', {
          replyId: 'start',
          text: '我先核对本次资料。',
        }),
        event(2, 'tool.started', {
          toolCallId: 'read',
          name: 'read',
          summary: '核对客户名单',
        }),
      ];
      f.state.streamEvents = f.state.events;
      f.releaseStream();
      await f.page.reload();
      const process = f.page
        .locator(`#message-${assistant.id}`)
        .getByRole('region', { name: '工作过程', exact: true });
      const processBody = process.locator('..');
      const read = processBody
        .locator('[data-step-id="tool:read"]')
        .getByRole('button', { name: /^读取文件\s*运行中$/ });
      const detail = processBody
        .locator('[data-step-id="tool:read"]')
        .getByText('核对客户名单', { exact: true });
      await read.click();
      await detail.waitFor();
      const settings = f.page.getByRole('dialog', {
        name: '设置',
        exact: true,
      });
      const set = async (field: string, value: string) => {
        await f.page.getByRole('button', { name: '设置', exact: true }).click();
        await selectSettings(settings, '个人偏好');
        const input = settings.getByRole('combobox', {
          name: field,
          exact: true,
        });
        await expect.poll(() => input.isEnabled()).toBe(true);
        await input.selectOption(value);
        await expect
          .poll(() =>
            settings
              .getByRole('combobox', { name: '工作步骤展示', exact: true })
              .isEnabled(),
          )
          .toBe(true);
        await settings.getByRole('button', { name: '关闭设置' }).click();
      };
      await set('工作步骤展示', 'compact');
      expect(
        await processBody
          .getByRole('region', { name: '工作步骤', exact: true })
          .count(),
      ).toBe(1);
      expect(await detail.isVisible()).toBe(false);
      await set('工作步骤展示', 'standard');
      const group = processBody.getByRole('button', { name: '正在读取文件' });
      await group.click();
      if ((await read.getAttribute('aria-expanded')) !== 'true')
        await read.click();
      await detail.waitFor();
      expect(
        await processBody
          .getByRole('region', { name: '工作步骤', exact: true })
          .count(),
      ).toBe(1);
      await set('工作步骤展示', 'detailed');
      await detail.waitFor();
      expect(
        await processBody.getByRole('button', { name: '正在读取文件' }).count(),
      ).toBe(0);
      await set('工作步骤展示', 'verbose');
      expect(
        await processBody.getByRole('button', { name: '正在读取文件' }).count(),
      ).toBe(0);
      f.state.events.push(
        event(3, 'tool.completed', {
          toolCallId: 'read',
          name: 'read',
          summary: '核对客户名单',
        }),
        event(4, 'assistant.text.completed', {
          replyId: 'answer',
          text: '本次核对完成。',
        }),
      );
      f.state.messageStatus = 'completed';
      assistant.status = 'completed';
      assistant.content.text = '本次核对完成。';
      await f.page.reload();
      await processBody.getByText('本次核对完成。', { exact: true }).waitFor();
      await processBody
        .getByText('我先核对本次资料。', { exact: true })
        .waitFor();
      await set('工作步骤展示', 'detailed');
      expect(
        await processBody
          .getByText('我先核对本次资料。', { exact: true })
          .isVisible(),
      ).toBe(false);
      await set('工作步骤收起时机', 'next-input');
      await processBody
        .getByText('我先核对本次资料。', { exact: true })
        .waitFor();
      // Queue records have not entered the transcript and must not close it.
      f.state.queue.push({
        id: id(14100),
        runId: id(14101),
        text: '排队补充',
        attachments: [],
        createdAt: now,
      });
      await f.page.reload();
      await processBody
        .getByText('我先核对本次资料。', { exact: true })
        .waitFor();
      f.state.messages.push({
        id: id(14102),
        role: 'user',
        runId: null,
        status: 'completed',
        content: { text: '下一轮正式工作' },
        createdAt: now,
      });
      await f.page.reload();
      await processBody.getByText('本次核对完成。', { exact: true }).waitFor();
      expect(
        await processBody
          .getByText('我先核对本次资料。', { exact: true })
          .isVisible(),
      ).toBe(false);
    } finally {
      await f.close();
    }
  });

  it('interleaves live public replies with tool steps and restores the same process after reload', async () => {
    const f = await fixture({ running: true, streamingOutput: true });
    try {
      // This regression exercises grouped steps; native detailed now leaves
      // the current exchange ungrouped, while standard retains these groups.
      f.state.preferences[user]!.transcriptView = 'standard';
      const event = (
        sequence: number,
        type: ChatFlowEventEnvelope['type'],
        payload: Record<string, unknown>,
      ): ChatFlowEventEnvelope => ({
        schemaVersion: 3,
        eventId: id(700 + sequence),
        organizationId: org,
        workspaceId: workspace,
        conversationId: A,
        runId: run,
        generation: 1,
        sequence,
        cursor: `${run}:${sequence}`,
        harness: 'dsh',
        occurredAt: now,
        sourceEvent: null,
        type,
        payload,
      });
      f.state.events = [
        event(1, 'assistant.text.delta', {
          replyId: 'first',
          text: '我先检查项目目录。',
        }),
        event(2, 'assistant.text.delta', {
          replyId: 'first',
          text: '我先检查项目目录。',
          textMode: 'replace',
        }),
        event(3, 'tool.started', {
          toolCallId: 'read',
          name: 'read',
          summary: '读取入口文件',
        }),
        event(4, 'tool.completed', {
          toolCallId: 'read',
          name: 'read',
          summary: '已读取入口文件',
        }),
        event(5, 'assistant.text.delta', {
          replyId: 'last',
          text: '入口文件已确认。',
        }),
      ];
      f.state.runTimings = [
        {
          runId: run,
          timing: {
            activeMs: 53000,
            waitingMs: 0,
            wallMs: 53000,
            timeoutMs: 3600000,
            remainingMs: 3547000,
            sources: [],
            calls: null,
            phase: 'active',
          },
        },
      ];
      f.state.streamEvents = f.state.events;
      f.releaseStream();
      await f.page.reload();
      const process = f.page.getByRole('region', {
        name: '工作过程',
        exact: true,
      });
      const processBody = process.locator('..');
      await processBody
        .getByText('入口文件已确认。', { exact: true })
        .waitFor();
      expect(
        await f.page.getByText('我先检查项目目录。', { exact: true }).count(),
      ).toBe(1);
      const steps = processBody.getByRole('region', {
        name: '工作步骤',
        exact: true,
      });
      const group = steps.getByRole('button', {
        name: '已读取文件',
        exact: true,
      });
      await group.click();
      await steps
        .locator('[data-step-id="tool:read"]')
        .getByRole('button', { name: '读取文件', exact: true })
        .click();
      const text = await processBody.innerText();
      expect(text.indexOf('已读取入口文件')).toBeGreaterThanOrEqual(0);
      expect(text.indexOf('我先检查项目目录。')).toBeLessThan(
        text.indexOf('已读取入口文件'),
      );
      expect(text.indexOf('已读取入口文件')).toBeLessThan(
        text.indexOf('入口文件已确认。'),
      );
      expect(await group.count()).toBe(1);
      expect(await process.getByText('回复中…', { exact: true }).count()).toBe(
        1,
      );
      const timer = process.getByLabel('本轮运行时间');
      await timer.waitFor();
      const inlineTiming = await timer.evaluate((el) => {
        const row = el.closest('[data-disclosure-row]')!;
        const title = row.querySelector('[class*="processTitle"]')!;
        const titleBox = title.getBoundingClientRect();
        const timerBox = el.getBoundingClientRect();
        const rowBox = row.getBoundingClientRect();
        return {
          sameContent: el.parentElement === title.parentElement,
          sameLine: timerBox.top === titleBox.top,
          followsTitle: timerBox.left >= titleBox.right,
          insideRow: timerBox.right <= rowBox.right,
        };
      });
      expect(inlineTiming).toEqual({
        sameContent: true,
        sameLine: true,
        followsTitle: true,
        insideRow: true,
      });
      // Same partial reply followed by native compaction: one status, never a
      // second turn header inside the streamed body or a stale "replying".
      f.state.events.push(
        event(6, 'harness.native', {
          presentation: 'compaction',
          status: 'started',
          label: '正在整理上下文',
        }),
      );
      await f.page.reload();
      await process.getByText('正在整理对话…', { exact: true }).waitFor();
      expect(
        await f.page.getByText('正在整理对话…', { exact: true }).count(),
      ).toBe(1);
      expect(await process.getByText('回复中…', { exact: true }).count()).toBe(
        0,
      );
      await f.page.screenshot({
        path: '/tmp/allrice-native-status-compaction.png',
      });
      f.state.events.pop();
      f.state.events.push(
        event(6, 'assistant.text.completed', {
          replyId: 'last',
          text: '入口文件已确认。',
        }),
      );
      f.state.messageStatus = 'completed';
      f.state.runTimings[0]!.timing.phase = 'terminal';
      await f.page.reload();
      await f.page.getByText('入口文件已确认。', { exact: true }).waitFor();
      expect(
        await processBody
          .getByText('我先检查项目目录。', { exact: true })
          .isVisible(),
      ).toBe(false);
      await process.getByRole('button', { name: /^已完成/ }).click();
      await processBody
        .getByText('我先检查项目目录。', { exact: true })
        .waitFor();
      await group.click();
      expect(
        await processBody
          .getByText('我先检查项目目录。', { exact: true })
          .isVisible(),
      ).toBe(true);
      expect(
        await processBody
          .getByText('入口文件已确认。', { exact: true })
          .isVisible(),
      ).toBe(true);
      expect(
        await f.page.getByText('入口文件已确认。', { exact: true }).count(),
      ).toBe(1);
      expect(
        await processBody.getByRole('list', { name: '工作步骤' }).count(),
      ).toBe(1);
    } finally {
      await f.close();
    }
  }, 30000);

  it('composer status follows native compaction without exposing context usage', async () => {
    const f = await fixture({
      running: true,
      controlledStream: true,
      width: 390,
      touch: true,
    });
    try {
      await f.page.evaluate(() =>
        document.body.setAttribute('data-ds-dark-theme', ''),
      );
      await f.page.waitForFunction(
        () => document.documentElement.dataset.streamReady === 'true',
      );
      const computer = f.page.getByRole('button', {
        name: '电脑未连接，点击查看如何连接',
        exact: true,
      });
      const status = computer.locator('xpath=../..');
      const tidying = status.getByRole('status');
      const draft = f.page.getByRole('textbox', { name: '给 Rice 的消息' });
      await draft.fill('整理完后，请继续刚才的工作');
      const emit = async (
        sourceType: string,
        payload: ChatFlowEventEnvelope['payload'],
        sourcePayload: Record<string, unknown>,
        type: ChatFlowEventEnvelope['type'] = 'harness.native',
      ) => {
        const sequence = f.state.events.length + 1;
        const event: ChatFlowEventEnvelope = {
          schemaVersion: 3,
          eventId: id(9900 + sequence),
          organizationId: org,
          workspaceId: workspace,
          conversationId: A,
          runId: run,
          generation: 1,
          cursor: `${run}:${sequence}`,
          sequence,
          harness: 'dsh',
          occurredAt: now,
          type,
          sourceEvent: {
            id: `dsh:${sequence}`,
            type: sourceType,
            occurredAt: now,
            payload: sourcePayload,
          },
          payload,
        };
        f.state.events.push(event);
        await f.page.evaluate(
          (body) =>
            window.dispatchEvent(
              new CustomEvent('allrice-test-stream', { detail: body }),
            ),
          `data: ${JSON.stringify(event)}\n\n`,
        );
      };
      await emit(
        'session/projection',
        { presentation: 'context', status: 'info', label: '上下文占用' },
        { projectedTokens: 164000, contextWindow: 200000, asOfSeq: 1 },
      );
      for (const terminal of ['completed', 'failed'] as const) {
        const compactionId = `compact-${terminal}`;
        await emit(
          'compaction/start',
          {
            presentation: 'compaction',
            status: 'started',
            label: '正在整理上下文',
          },
          { compactionId },
        );
        await expect
          .poll(() => tidying.innerText())
          .toBe('正在整理对话，完成后继续');
        expect(await tidying.locator('svg').getAttribute('aria-hidden')).toBe(
          'true',
        );
        expect(await status.innerText()).not.toMatch(
          /Bridge|上下文占用|DSH|tokens|%/i,
        );
        expect(await draft.inputValue()).toBe('整理完后，请继续刚才的工作');
        expect(await computer.isEnabled()).toBe(true);
        expect(
          await f.page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
        await emit(
          'compaction/end',
          {
            presentation: 'compaction',
            status: terminal,
            label: '上下文整理结束',
          },
          { compactionId },
        );
        // The live region stays mounted and empties, so the next notice is read.
        await expect.poll(() => tidying.textContent()).toBe('');
      }
      f.state.messageStatus = 'completed';
      await emit('run/succeeded', {}, {}, 'run.succeeded');
      await f.page.getByRole('button', { name: '发送', exact: true }).waitFor();
      expect(await status.innerText()).toBe('电脑未连接');
      expect(await draft.inputValue()).toBe('整理完后，请继续刚才的工作');
      expect(f.errors).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it('native task plan streams, restores, clears and stays scoped without animating stopped work', async () => {
    const f = await fixture({ running: true, controlledStream: true });
    try {
      const ready = () =>
        f.page.waitForFunction(
          () => document.documentElement.dataset.streamReady === 'true',
        );
      const emit = async (event: ChatFlowEventEnvelope) => {
        await ready();
        await f.page.evaluate(
          (body) =>
            window.dispatchEvent(
              new CustomEvent('allrice-test-stream', { detail: body }),
            ),
          `data: ${JSON.stringify(event)}\n\n`,
        );
      };
      const push = async (
        todos: unknown,
        type: ChatFlowEventEnvelope['type'] = 'harness.native',
      ) => {
        const sequence = f.state.events.length + 1;
        const event: ChatFlowEventEnvelope = {
          schemaVersion: 3,
          eventId: id(8800 + sequence),
          organizationId: org,
          workspaceId: workspace,
          conversationId: A,
          runId: run,
          generation: 1,
          cursor: `${run}:${sequence}`,
          sequence,
          harness: 'dsh',
          occurredAt: now,
          type,
          sourceEvent: {
            id: `dsh:${sequence}`,
            type: 'todo/write',
            occurredAt: now,
            payload: { todos },
          },
          payload: {
            generation: 1,
            attempt: 1,
            presentation: 'todo',
            label: '任务计划已更新',
          },
        };
        f.state.events.push(event);
        await emit(event);
      };
      const panel = f.page.getByTestId('todo-panel');
      expect(await panel.count()).toBe(0);
      const todos = [
        { content: '核对资料', status: 'completed' },
        { content: '生成演示文件', status: 'in_progress' },
        { content: '检查交付文件', status: 'pending' },
      ];
      await push(todos);
      await panel.waitFor();
      expect(await panel.innerText()).toContain('1 已完成');
      expect(await panel.innerText()).toContain('1 进行中');
      expect(
        await panel.getByRole('button').getAttribute('aria-expanded'),
      ).toBe('false');
      await panel.getByRole('button').click();
      expect(await panel.getByRole('listitem').count()).toBe(3);
      expect(await panel.locator('[data-state="ongoing"]').count()).toBe(1);
      const draft = f.page.getByRole('textbox', { name: /^给 .+ 的消息$/ });
      await draft.fill('保留未发送草稿');
      await push([
        ...todos.slice(0, 2),
        { content: '检查新版文件', status: 'pending' },
      ]);
      await panel.getByText('检查新版文件', { exact: true }).waitFor();
      expect(await draft.inputValue()).toBe('保留未发送草稿');
      expect(
        await draft.evaluate((node) => document.activeElement === node),
      ).toBe(true);
      // Replayed snapshots do not collapse the native panel or duplicate its rows.
      await emit(f.state.events[0]!);
      expect(await panel.getByRole('listitem').count()).toBe(3);
      expect(
        await panel.getByRole('button').getAttribute('aria-expanded'),
      ).toBe('true');
      await f.page.setViewportSize({ width: 390, height: 844 });
      expect(
        await f.page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      expect((await panel.boundingBox())!.width).toBeGreaterThan(200);
      await f.page.screenshot({ path: '.local/task-plan/mobile.png' });
      await f.page.setViewportSize({ width: 1440, height: 950 });
      f.state.runTimings = [
        {
          runId: run,
          timing: {
            activeMs: 2000,
            waitingMs: 1000,
            wallMs: 3000,
            timeoutMs: 3600000,
            remainingMs: 3598000,
            phase: 'waiting',
            sources: [],
            calls: null,
          },
        },
      ];
      await f.page.reload();
      for (const event of f.state.events) await emit(event);
      await panel.getByRole('button').click();
      await expect.poll(() => panel.innerText()).toContain('等待继续');
      expect(await panel.locator('[data-state="ongoing"]').count()).toBe(0);
      // The authoritative clock can settle before the final SSE receipt arrives.
      f.state.runTimings[0]!.timing.phase = 'terminal';
      await expect
        .poll(() => panel.innerText(), { timeout: 10_000 })
        .toContain('未完成');
      f.state.messageStatus = 'failed';
      await push(undefined, 'run.failed');
      await expect.poll(() => panel.innerText()).toContain('未完成');
      expect(await panel.locator('[data-state="ongoing"]').count()).toBe(0);
      await f.page.reload();
      await panel.getByRole('button').click();
      await panel.getByText('检查新版文件', { exact: true }).waitFor();
      expect(await panel.innerText()).toContain('未完成');
      await f.page.screenshot({ path: '.local/task-plan/stopped.png' });
      await f.page.getByRole('treeitem', { name: /^研究任务 B/ }).click();
      await expect.poll(() => panel.count()).toBe(0);
      await f.page.getByRole('treeitem', { name: /^研究任务 A/ }).click();
      await panel.waitFor();
      // Explicit clearing survives a full history read.
      const last = f.state.events[0]!;
      f.state.events.push({
        ...last,
        eventId: id(8999),
        sequence: 999,
        sourceEvent: { ...last.sourceEvent!, payload: { todos: [] } },
      });
      await f.page.reload();
      await expect.poll(() => panel.count()).toBe(0);
    } finally {
      await f.close();
    }
  });

  it.each(['compact', 'detailed'] as const)(
    'shows the actual profile receipt beside the settled reply without opening process details in %s mode',
    async (transcriptView) => {
      const f = await fixture({ streamingOutput: true });
      const receipt =
        '已保存默认表达方式：简洁。下个任务起生效，你可以再说一句改回去。';
      try {
        f.state.preferences[user]!.transcriptView = transcriptView;
        f.state.reply = '好的。';
        const event = (
          sequence: number,
          type: ChatFlowEventEnvelope['type'],
          payload: Record<string, unknown>,
          confirmed = false,
        ): ChatFlowEventEnvelope => ({
          schemaVersion: 3,
          eventId: id(9130 + sequence),
          organizationId: org,
          workspaceId: workspace,
          conversationId: A,
          runId: run,
          generation: 1,
          sequence,
          cursor: `${run}:${sequence}`,
          harness: 'dsh',
          occurredAt: now,
          sourceEvent: confirmed
            ? {
                id: `dsh:${sequence}`,
                type: 'tool/result',
                occurredAt: now,
                payload: { employeeProfileReceipt: true },
              }
            : null,
          type,
          payload,
        });
        f.state.events = [
          event(
            1,
            'tool.completed',
            {
              toolCallId: 'profile-save',
              name: 'workspace.employee.profile.update',
              summary: receipt,
            },
            true,
          ),
          event(2, 'tool.failed', {
            toolCallId: 'profile-unknown',
            name: 'workspace.employee.profile.update',
            summary: '未确认的保存结果',
          }),
          event(3, 'tool.completed', {
            toolCallId: 'other-tool',
            name: 'web.search',
            summary: '别的工具结果',
          }),
          event(4, 'assistant.text.completed', {
            replyId: 'final',
            text: f.state.reply,
          }),
        ];
        await f.page.reload();
        const saved = f.page.getByRole('status', { name: '个人设置保存回执' });
        await saved.waitFor({ state: 'visible' });
        expect(await saved.count()).toBe(1);
        expect(await saved.innerText()).toBe(receipt);
        expect(
          await saved.evaluate(
            (node) => node.closest('[data-process-open]') === null,
          ),
        ).toBe(true);
        expect(
          await f.page
            .getByRole('region', { name: '工作过程', exact: true })
            .getAttribute('data-process-open'),
        ).toBe('false');
        await f.page
          .getByText('好的。', { exact: true })
          .waitFor({ state: 'visible' });
      } finally {
        await f.close();
      }
    },
  );

  it('keeps native tool summaries and receipt details in reply order without duplicate pending text', async () => {
    const f = await fixture({
      running: true,
      streamingOutput: true,
      controlledStream: true,
    });
    f.state.preferences[user]!.transcriptView = 'standard';
    const operations = ['first', 'second'].map((nativeCallId, index) => ({
      nativeCallId,
      createdAt: now,
      snapshot: {
        status: index === 0 ? 'succeeded' : 'running',
        binding: {
          action: 'cloud.mcp.call',
          task: operationTask(),
          attempt: { operationId: id(8990 + index), generation: 1 },
        },
      },
      enabled: true,
      mcpAuthorization: { available: true, reason: 'available' },
      proposal: {
        kind: 'mcp',
        endpoint: 'https://example.test/mcp',
        tool: 'mcp__app__list_pull_requests',
        arguments: { page: index + 1 },
        risk: 'read',
      },
      approval: null,
      result: null,
    }));
    try {
      await f.page.route('**/api/v1/runtime/cloud-operations?**', (route) =>
        route.fulfill({ json: { operations } }),
      );
      await f.page.reload();
      await f.page.waitForFunction(
        () => document.documentElement.dataset.streamReady === 'true',
      );
      const push = async (
        type: ChatFlowEventEnvelope['type'],
        payload: Record<string, unknown>,
      ) => {
        const sequence = f.state.events.length + 1;
        const event: ChatFlowEventEnvelope = {
          schemaVersion: 3,
          eventId: id(9100 + sequence),
          organizationId: org,
          workspaceId: workspace,
          conversationId: A,
          runId: run,
          generation: 1,
          sequence,
          cursor: `${run}:${sequence}`,
          harness: 'dsh',
          occurredAt: now,
          sourceEvent: null,
          type,
          payload,
        };
        f.state.events.push(event);
        await f.page.evaluate(
          (body) =>
            window.dispatchEvent(
              new CustomEvent('allrice-test-stream', { detail: body }),
            ),
          `data: ${JSON.stringify(event)}\n\n`,
        );
      };
      await push('assistant.text.delta', {
        replyId: 'intro',
        text: '先核对两页记录。',
      });
      await push('tool.completed', {
        toolCallId: 'first',
        name: 'cloud.mcp.call',
        summary: '第一次读取完成',
      });
      await push('assistant.text.delta', {
        replyId: 'middle',
        text: '第一页已核对，再读取第二页。',
      });
      await push('tool.started', {
        toolCallId: 'second',
        name: 'cloud.mcp.call',
      });
      const first = f.page.locator(
          `[data-process-material="cloud:${id(8990)}"]`,
        ),
        second = f.page.locator(`[data-process-material="cloud:${id(8991)}"]`);
      const groups = f.page.locator('section[aria-label="工作步骤"]');
      const readHistory = async (secondRunning = false) => {
        expect(await groups.count()).toBe(2);
        for (const [index, group] of (await groups.all()).entries()) {
          const title =
            secondRunning && index === 1 ? '正在调用工具' : '已调用工具';
          const summary = group.getByRole('button').filter({
            has: f.page.getByText(title, { exact: true }),
          });
          if ((await summary.getAttribute('aria-expanded')) === 'false')
            await summary.click();
          const steps = group.getByRole('list', { name: '工作步骤' });
          await steps.waitFor();
          expect(await steps.locator('li').count()).toBe(1);
          expect(
            await steps
              .locator('[data-disclosure-header]')
              .getByText('进行中', { exact: true })
              .count(),
          ).toBe(0);
        }
        for (const call of ['first', 'second']) {
          const step = f.page.locator(`[data-step-id="tool:${call}"]`);
          expect(await step.count()).toBe(1);
          const toggle = step.locator('[data-disclosure-row]');
          if ((await toggle.getAttribute('aria-expanded')) === 'false')
            await toggle.click();
        }
      };
      await readHistory(true);
      await second.waitFor();
      await push('assistant.text.delta', {
        replyId: 'final',
        text: '两页记录核对结束，最终结论在这里。',
      });
      const final = f.page.locator('[data-work-reply="reply:final"]');
      await final.waitFor();
      const middle = f.page.locator('[data-work-reply="reply:middle"]');
      expect((await first.boundingBox())!.y).toBeLessThan(
        (await middle.boundingBox())!.y,
      );
      expect((await middle.boundingBox())!.y).toBeLessThan(
        (await second.boundingBox())!.y,
      );
      expect((await second.boundingBox())!.y).toBeLessThan(
        (await final.boundingBox())!.y,
      );
      // One running operation fact; the native title keeps its own status.
      const inProgress = f.page
        .getByRole('region', { name: '工作过程', exact: true })
        .locator('..')
        .getByText('进行中', { exact: true })
        .filter({ visible: true });
      expect(await inProgress.count()).toBe(1);
      expect(
        await f.page
          .locator('[data-step-id="tool:second"]')
          .getAttribute('data-status'),
      ).toBe('运行中');
      expect(await groups.last().innerText()).toContain('使用已连接的服务');
      expect(
        JSON.parse(
          (await first
            .locator('[data-process-content="input"]')
            .textContent())!,
        ).arguments,
      ).toEqual({ page: 1 });
      expect(
        JSON.parse(
          (await second
            .locator('[data-process-content="input"]')
            .textContent())!,
        ).arguments,
      ).toEqual({ page: 2 });
      expect(await second.getByRole('button').count()).toBe(0);
      operations[1]!.snapshot.status = 'succeeded';
      await push('tool.completed', {
        toolCallId: 'second',
        name: 'cloud.mcp.call',
      });
      f.state.messageStatus = 'completed';
      f.state.reply = '两页记录核对结束，最终结论在这里。';
      await push('assistant.text.completed', {
        replyId: 'final',
        text: f.state.reply,
      });
      await push('run.succeeded', {});
      await f.page.getByRole('button', { name: /^已完成/ }).click();
      await readHistory();
      await second.waitFor();
      expect((await second.boundingBox())!.y).toBeLessThan(
        (await final.boundingBox())!.y,
      );
      expect(
        await final.evaluate(
          (node) => node.closest('[aria-label="工作过程"]') === null,
        ),
      ).toBe(true);
      await f.page.screenshot({ path: '/tmp/allrice-timeline-order.png' });
      await f.page.reload();
      await final.waitFor();
      await f.page.getByRole('button', { name: /^已完成/ }).click();
      await readHistory();
      await second.waitFor();
      expect(await first.count()).toBe(1);
      expect(await second.count()).toBe(1);
      expect(await groups.count()).toBe(2);
      expect(
        await groups.last().getByRole('list', { name: '工作步骤' }).isVisible(),
      ).toBe(true);
      expect((await first.boundingBox())!.y).toBeLessThan(
        (await middle.boundingBox())!.y,
      );
      expect((await middle.boundingBox())!.y).toBeLessThan(
        (await second.boundingBox())!.y,
      );
      expect((await second.boundingBox())!.y).toBeLessThan(
        (await final.boundingBox())!.y,
      );
    } finally {
      await f.close();
    }
  });

  it.each([1440, 1024, 390])(
    'keeps the pending reply above the composer immediately after sending at %ipx',
    async (width) => {
      const f = await fixture({ width, controlledStream: true });
      let admit!: () => void;
      const admission = new Promise<void>((resolve) => {
        admit = resolve;
      });
      try {
        if (width === 1024)
          await f.page.setViewportSize({ width, height: 600 });
        f.state.messages = [];
        await f.page.reload();
        await f.page.route(
          '**/api/v1/sessions/*/messages?**',
          async (route) => {
            if (route.request().method() !== 'POST') return route.fallback();
            await admission;
            const body = route.request().postDataJSON();
            f.state.messages = [
              {
                id: id(300),
                role: 'user',
                content: { text: body.text },
                status: 'completed',
                runId: run,
                createdAt: now,
              },
              {
                id: id(500),
                role: 'assistant',
                content: { text: '' },
                status: 'pending',
                runId: run,
                createdAt: now,
              },
            ];
            f.state.historyRunning = true;
            return route.fallback();
          },
        );
        const input = f.page.getByRole('textbox', { name: '给 Rice 的消息' });
        await input.fill(
          '我准备写一个 AllRice 的对外介绍，请给我一个 10 页左右的 PPT 大纲。\n' +
            Array.from(
              { length: 12 },
              (_, n) => `第 ${n + 1} 项：说明产品、使用场景和交付方式。`,
            ).join('\n'),
        );
        await input.press('Enter');
        const pending = f.page.locator('[id^="message-optimistic-assistant:"]');
        await pending.waitFor();
        await f.page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() => resolve()),
              ),
            ),
        );
        const geometry = await f.page.evaluate(() => {
          const scroll = document.querySelector('[data-conversation-scroll]')!;
          const reply = document.querySelector(
            '[id^="message-optimistic-assistant:"]',
          )!;
          const composer = document.querySelector('[data-composer-seat]')!;
          return {
            distance:
              scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop,
            replyTop: reply.getBoundingClientRect().top,
            replyBottom: reply.getBoundingClientRect().bottom,
            composerTop: composer.getBoundingClientRect().top,
          };
        });
        const evidence = process.env.ALLRICE_SCROLL_QA_EVIDENCE_DIR;
        if (evidence) {
          await f.page.screenshot({ path: `${evidence}/pending-${width}.png` });
          await writeFile(
            `${evidence}/pending-${width}.json`,
            JSON.stringify(geometry, null, 2),
          );
        }
        expect(geometry.distance).toBeLessThan(2);
        expect(geometry.replyBottom).toBeLessThanOrEqual(
          geometry.composerTop + 1,
        );
        admit();
        const accepted = f.page.locator(`#message-${id(500)}`);
        await accepted.waitFor();
        await f.page.waitForFunction(
          () => document.documentElement.dataset.streamReady === 'true',
        );
        await expect
          .poll(async () => {
            const reply = (await accepted.boundingBox())!;
            const seat = (await f.page
              .locator('[data-composer-seat]')
              .boundingBox())!;
            return reply.y + reply.height - seat.y;
          })
          .toBeLessThanOrEqual(1);
        if (evidence)
          await f.page.screenshot({
            path: `${evidence}/accepted-${width}.png`,
          });
      } finally {
        admit();
        await f.close();
      }
    },
    30_000,
  );

  it('native streaming preserves settled paragraphs and reading position across deltas and completion', async () => {
    const f = await fixture({
      running: true,
      streamingOutput: true,
      controlledStream: true,
    });
    try {
      await f.page.waitForFunction(
        () => document.documentElement.dataset.streamReady === 'true',
      );
      const push = async (
        type: ChatFlowEventEnvelope['type'],
        payload: Record<string, unknown>,
      ) => {
        const sequence = f.state.events.length + 1;
        const event: ChatFlowEventEnvelope = {
          schemaVersion: 3,
          eventId: id(800 + sequence),
          organizationId: org,
          workspaceId: workspace,
          conversationId: A,
          runId: run,
          generation: 1,
          sequence,
          cursor: `${run}:${sequence}`,
          harness: 'dsh',
          occurredAt: now,
          sourceEvent: null,
          type,
          payload,
        };
        f.state.events.push(event);
        await f.page.evaluate(
          (body) =>
            window.dispatchEvent(
              new CustomEvent('allrice-test-stream', { detail: body }),
            ),
          `data: ${JSON.stringify(event)}\n\n`,
        );
      };
      await push('assistant.text.delta', {
        replyId: 'first',
        text: '我先读取资料。',
      });
      const preamble = f.page.getByText('我先读取资料。', { exact: true });
      await preamble.waitFor();
      const preambleNode = await preamble.elementHandle();
      await push('tool.completed', {
        toolCallId: 'read',
        name: 'read',
        summary: '已读取报告',
      });
      await f.page.locator('[data-step-id="tool:read"]').waitFor();
      expect(await preambleNode!.evaluate((node) => node.isConnected)).toBe(
        true,
      );
      let text =
        '固定首段。\n\n' +
        Array.from({ length: 24 }, (_, i) => `第 ${i + 1} 段分析。`).join(
          '\n\n',
        ) +
        '\n\n正在汇总';
      await push('assistant.text.delta', { replyId: 'last', text });
      const reply = f.page.locator('[data-work-reply="reply:last"]');
      await reply.getByText('固定首段。', { exact: true }).waitFor();
      const firstParagraph = await reply
        .getByText('固定首段。', { exact: true })
        .elementHandle();
      const scroll = f.page.locator('[data-conversation-scroll]');
      await scroll.evaluate((element) => {
        element.scrollTop = 0;
        element.dispatchEvent(new Event('scroll'));
      });
      for (let i = 1; i <= 3; i++) {
        const delta = `，追加结果 ${i}`;
        text += delta;
        await push('assistant.text.delta', { replyId: 'last', text: delta });
        await expect.poll(() => reply.innerText()).toContain(delta);
        expect(
          await firstParagraph!.evaluate((element) => element.isConnected),
        ).toBe(true);
        expect(
          await scroll.evaluate((element) => element.scrollTop),
        ).toBeLessThan(20);
      }
      f.state.messageStatus = 'completed';
      f.state.reply = text;
      await push('assistant.text.completed', { replyId: 'last', text });
      await push('run.succeeded', {});
      await expect
        .poll(() =>
          f.page
            .locator(`#message-${id(20)}`)
            .getByRole('button', { name: '复制', exact: true })
            .count(),
        )
        .toBe(1);
      expect(
        await firstParagraph!.evaluate((element) => element.isConnected),
      ).toBe(true);
      expect(
        await f.page.getByText('固定首段。', { exact: true }).count(),
      ).toBe(1);
      expect(
        await f.page.getByText('我先读取资料。', { exact: true }).isVisible(),
      ).toBe(false);
      expect(
        await scroll.evaluate((element) => element.scrollTop),
      ).toBeLessThan(20);
    } finally {
      await f.close();
    }
  });

  it('does not query local MCP status or expose technical errors for ordinary and cloud-only replies', async () => {
    for (const width of [1440, 390]) {
      const f = await fixture({ width, localMcp: true });
      let reads = 0;
      try {
        await f.page.route('**/api/v1/runtime/local-mcp?**', (route) => {
          reads++;
          return route.fulfill({ status: 503, json: {} });
        });
        f.state.reply = '付款总额 4286.30 元，剩余预算 4213.70 元。';
        for (const cloudOnly of [false, true]) {
          f.state.events = cloudOnly
            ? [
                {
                  schemaVersion: 3,
                  eventId: id(9400),
                  organizationId: org,
                  workspaceId: workspace,
                  conversationId: A,
                  runId: run,
                  generation: 1,
                  sequence: 1,
                  cursor: `${run}:1`,
                  harness: 'dsh',
                  occurredAt: now,
                  sourceEvent: null,
                  type: 'tool.completed',
                  payload: { name: 'cloud.mcp.call', toolCallId: 'cloud-only' },
                },
              ]
            : [];
          await Promise.all([
            f.page.waitForResponse((response) =>
              new URL(response.url()).pathname.endsWith('/events'),
            ),
            f.page.reload(),
          ]);
          await f.page.getByText(f.state.reply, { exact: true }).waitFor();
          expect(reads).toBe(0);
          expect(
            await f.page.getByRole('region', { name: '电脑工具操作' }).count(),
          ).toBe(0);
          expect(await f.page.getByText('本地 MCP 状态读取失败').count()).toBe(
            0,
          );
        }
        if (process.env.ALLRICE_LOCAL_MCP_SCREENSHOT)
          await f.page.screenshot({
            path: `${process.env.ALLRICE_LOCAL_MCP_SCREENSHOT}-ordinary-${width}.png`,
          });
        expect(f.errors).toEqual([]);
      } finally {
        await f.close();
      }
    }
  });

  it('keeps real local tool status failures readable and retains approval and stop controls', async () => {
    for (const width of [1440, 390]) {
      const f = await fixture({ width, localMcp: true });
      let failing = true;
      const decisions: string[] = [];
      const operation = {
        snapshot: {
          status: 'waiting_user',
          binding: {
            action: 'local.mcp.discover',
            task: operationTask(),
            attempt: { operationId: id(9401) },
          },
        },
        deviceName: '测试电脑',
        payload: {
          capability: 'local.mcp.discover',
          arguments: {
            connectionId: id(9402),
            connectionRevision: 1,
            deviceId: id(9403),
            path: 'tools',
            credential: null,
            imageDigest: `sha256:${'a'.repeat(64)}`,
            source: {
              name: '资料整理工具',
              version: '1.0.0',
              entrypoint: 'server.js',
              files: [],
            },
            limits: { timeoutMs: 30000 },
          },
        },
        approval: {
          request: {
            approvalId: id(9404),
            requestId: id(9405),
            version: 1,
            requestDigest: `sha256:${'b'.repeat(64)}`,
            task: operationTask(),
            respondentId: user,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
          response: null as null | { decision: string },
          revokedAt: null,
        },
        evidence: null,
      };
      try {
        await f.page.route('**/api/v1/runtime/local-mcp?**', async (route) => {
          if (route.request().method() === 'POST') {
            decisions.push('cancel');
            operation.snapshot.status = 'canceled';
            return route.fulfill({ json: {} });
          }
          return failing
            ? route.fulfill({
                status: 503,
                json: { code: 'LOCAL_MCP_UNAVAILABLE' },
              })
            : route.fulfill({ json: { operations: [operation] } });
        });
        await f.page.route(
          `**/api/v1/runtime/approvals/${id(9404)}`,
          async (route) => {
            const { decision } = route.request().postDataJSON();
            decisions.push(decision);
            operation.approval.response = { decision };
            operation.snapshot.status = 'running';
            return route.fulfill({ json: {} });
          },
        );
        f.state.reply = '正在准备电脑上的资料整理工具。';
        f.state.events = [
          {
            schemaVersion: 3,
            eventId: id(9406),
            organizationId: org,
            workspaceId: workspace,
            conversationId: A,
            runId: run,
            generation: 1,
            sequence: 1,
            cursor: `${run}:1`,
            harness: 'dsh',
            occurredAt: now,
            type: width === 1440 ? 'tool.started' : 'harness.native',
            payload:
              width === 1440
                ? { name: 'local.mcp.discover' }
                : { presentation: 'tool' },
            sourceEvent:
              width === 1440
                ? null
                : {
                    id: 'native-local-tool',
                    type: 'tool_execution_start',
                    occurredAt: now,
                    payload: { toolName: 'local_mcp_discover' },
                  },
          },
        ];
        await f.page.reload();
        const panel = f.page.getByRole('region', { name: '电脑工具操作' });
        const feedback = f.page
          .locator(`#message-${id(20)}`)
          .getByRole('alert');
        await feedback.waitFor();
        expect(await feedback.innerText()).toContain(
          '暂时无法更新电脑操作状态，请稍后重试。',
        );
        expect(await f.page.getByText('本地 MCP 状态读取失败').count()).toBe(0);
        expect(await f.page.getByText('LOCAL_MCP_UNAVAILABLE').count()).toBe(0);
        if (process.env.ALLRICE_LOCAL_MCP_SCREENSHOT)
          await f.page.screenshot({
            path: `${process.env.ALLRICE_LOCAL_MCP_SCREENSHOT}-operation-${width}.png`,
          });
        expect(decisions).toEqual([]);
        failing = false;
        await feedback
          .getByRole('button', { name: '刷新', exact: true })
          .click();
        const approve = panel.getByRole('button', {
          name: '批准这一次启动发现',
        });
        await approve.waitFor();
        expect(decisions).toEqual([]);
        await approve.click();
        await panel.getByRole('button', { name: '停止本轮任务' }).click();
        const owner = f.page.locator(`#message-${id(20)}`);
        await owner
          .getByRole('region', { name: '工作过程', exact: true })
          .getByRole('button', { name: '已完成', exact: true })
          .click();
        const stopped = owner.locator(
          `[data-step-id="operation:mcp:${id(9401)}"]`,
        );
        await stopped
          .locator('[data-disclosure-header]')
          .getByText('已确认停止', { exact: true })
          .waitFor();
        expect(await stopped.getAttribute('data-status')).toBe('已确认停止');
        await stopped.locator('[data-disclosure-row]').click();
        expect(
          await stopped
            .locator(`[data-process-material="mcp:${id(9401)}"]`)
            .isVisible(),
        ).toBe(true);
        expect(await panel.locator(`#operation-${id(9401)}`).count()).toBe(0);
        expect(decisions).toEqual(['approved', 'cancel']);
        expect(f.errors).toEqual([]);
      } finally {
        await f.close();
      }
    }
  });

  it('offers a bounded read retry only after a status read failure and preserves unknown outcomes', async () => {
    const f = await fixture();
    let reads = 0,
      writes = 0,
      failing = true,
      hold = false;
    let finishRead: (() => Promise<void>) | undefined;
    const unknown = {
      nativeCallId: 'missing-result',
      createdAt: now,
      snapshot: {
        status: 'unknown',
        binding: {
          action: 'cloud.mcp.call',
          task: operationTask(),
          attempt: { operationId: id(9890) },
        },
      },
      enabled: true,
      mcpAuthorization: { available: true, reason: 'available' },
      proposal: {
        kind: 'mcp',
        endpoint: 'https://example.test/mcp',
        tool: 'mcp__app__list_pull_requests',
        arguments: {},
        risk: 'read',
      },
      approval: null,
      result: null,
    };
    try {
      await f.page.route(
        '**/api/v1/runtime/cloud-operations?**',
        async (route) => {
          if (route.request().method() !== 'GET') {
            writes++;
            return route.abort();
          }
          reads++;
          if (failing) return route.fulfill({ status: 503, json: {} });
          const finish = () =>
            route.fulfill({ json: { operations: [unknown] } });
          if (hold) {
            await new Promise<void>((resolve) => {
              finishRead = async () => {
                await finish();
                resolve();
              };
            });
          } else await finish();
        },
      );
      await f.page.reload();
      const retry = f.page.getByRole('button', { name: '重试读取操作状态' });
      await retry.waitFor();
      const firstReads = reads;
      expect(
        await retry.evaluate((node) => getComputedStyle(node).fontSize),
      ).toBe('13px');
      await retry.click();
      await expect.poll(() => reads).toBe(firstReads + 1);
      await expect.poll(() => retry.isEnabled()).toBe(true);
      expect(
        await f.page
          .getByText('暂时读不到操作状态', { exact: true })
          .isVisible(),
      ).toBe(true);
      failing = false;
      hold = true;
      await retry.click();
      await expect.poll(() => Boolean(finishRead)).toBe(true);
      expect(await retry.isDisabled()).toBe(true);
      expect(await retry.innerText()).toBe('读取中…');
      await finishRead!();
      await f.page
        .getByText('已刷新，结果仍待确认。', { exact: true })
        .waitFor();
      expect(await retry.count()).toBe(0);
      expect(
        await f.page.getByRole('button', { name: '刷新操作状态' }).count(),
      ).toBe(0);
      expect(unknown.snapshot.status).toBe('unknown');
      expect(writes).toBe(0);
    } finally {
      await f.close();
    }
  });

  it('ticks elapsed time every second between server samples, including waits, and settles to the final receipt', async () => {
    const f = await fixture({ running: true });
    try {
      f.state.runTimings = [
        {
          runId: run,
          timing: {
            activeMs: 17000,
            waitingMs: 0,
            wallMs: 17000,
            timeoutMs: 3600000,
            remainingMs: 3583000,
            phase: 'active',
            sources: [],
            calls: null,
          },
        },
      ];
      await f.page.clock.install();
      await f.page.reload();
      const timing = f.page.getByLabel('本轮运行时间', { exact: true });
      await timing.waitFor();
      expect(await timing.innerText()).toBe('\u00a0用时 17秒');
      const motion = () =>
        f.page.evaluate(() => {
          const reply = document.querySelector(
            '[data-actions-reveal="hover"]',
          )!;
          const avatar = reply.querySelector('[class*="assistantIdentity"] i')!;
          const header = reply.querySelector(
            '[aria-label="工作过程"] [data-disclosure-row]',
          )!;
          return [avatar, header].map((element) => ({
            name: getComputedStyle(element).animationName,
            duration: getComputedStyle(element).animationDuration,
            opacity: Number(getComputedStyle(element).opacity),
          }));
        });
      const [avatarMotion, headerMotion] = await motion();
      expect(avatarMotion!.name).not.toBe('none');
      expect(headerMotion!.name).toBe(avatarMotion!.name);
      expect(headerMotion!.duration).toBe(avatarMotion!.duration);
      expect(headerMotion!.duration).toBe('1.4s');
      expect(headerMotion!.opacity).toBe(avatarMotion!.opacity);
      expect(
        await f.page.locator('[aria-label="工作过程"] [data-shimmer]').count(),
      ).toBe(0);
      await f.page.emulateMedia({ reducedMotion: 'reduce' });
      expect((await motion()).map((item) => item.name)).toEqual([
        'none',
        'none',
      ]);
      await f.page.emulateMedia({ reducedMotion: 'no-preference' });
      for (const seconds of [18, 19, 20]) {
        await f.page.clock.runFor(1000);
        await expect
          .poll(() => timing.innerText())
          .toBe(`\u00a0用时 ${seconds}秒`);
      }
      // Server updates do not reset the display interval or make it run backwards.
      f.state.runTimings[0]!.timing.phase = 'waiting';
      f.state.runTimings[0]!.timing.wallMs = 19000;
      await f.page.clock.runFor(2000);
      await expect.poll(() => timing.innerText()).toBe('\u00a0用时 22秒');
      // The local clock can tick before the server phase receipt commits.
      await expect
        .poll(async () => (await motion()).map((item) => item.name))
        .toEqual(['none', 'none']);
      expect(f.state.runTimings[0]!.timing.activeMs).toBe(17000);
      f.state.runTimings[0]!.timing.phase = 'terminal';
      f.state.runTimings[0]!.timing.wallMs = 22500;
      await f.page.clock.runFor(2000);
      await expect.poll(() => timing.innerText()).toBe('\u00a0用时 22秒');
      await f.page.clock.runFor(5000);
      expect(await timing.innerText()).toBe('\u00a0用时 22秒');
      f.state.runTimings[0]!.timing.phase = 'queued';
      f.state.runTimings[0]!.timing.wallMs = 0;
      await f.page.reload();
      await timing.waitFor();
      await f.page.clock.runFor(3000);
      expect(await timing.innerText()).toBe('\u00a0用时 0秒');
    } finally {
      await f.close();
    }
  }, 30000);

  it.each([false, true])(
    'shows ordinary task timing on mobile with workbench disabled=%s, refreshes server waits and recovers from a failed read',
    async (disabled) => {
      const f = await fixture({ width: 390, disabled });
      try {
        f.state.runTimings = [
          {
            runId: run,
            timing: {
              activeMs: 12460,
              waitingMs: 10532,
              wallMs: 22992,
              timeoutMs: 3600000,
              remainingMs: 3587540,
              phase: 'waiting',
              sources: [{ scope: 'user', timeoutMs: 3600000 }],
              calls: { modelRequests: 2, toolCalls: 1, pending: 1 },
            },
          },
        ];
        await f.page.reload();
        const timing = f.page.getByLabel('本轮运行时间', { exact: true });
        const process = f.page.getByRole('region', {
          name: '工作过程',
          exact: true,
        });
        await timing.waitFor();
        expect(await process.getByRole('button').count()).toBe(0);
        expect(await process.locator('[aria-expanded]').count()).toBe(0);
        expect(await timing.innerText()).toContain('用时 22秒');
        expect(await process.innerText()).not.toContain('累计等待');
        expect(await timing.count()).toBe(1);
        expect(await process.innerText()).not.toContain('模型请求');
        f.state.runTimings[0]!.timing.waitingMs = 2400000;
        f.state.runTimings[0]!.timing.wallMs = 2412460;
        await expect
          .poll(() => timing.innerText(), { timeout: 5000 })
          .toContain('用时 40分12秒');
        expect(await timing.innerText()).toContain('用时 40分12秒');
        expect(
          await f.page.evaluate(
            () => document.documentElement.scrollWidth <= window.innerWidth,
          ),
        ).toBe(true);
        f.state.timingError = true;
        await expect.poll(() => timing.count(), { timeout: 5000 }).toBe(0);
        await f.page
          .getByText(
            disabled
              ? '运行时间暂不可用'
              : '暂时读不到需要你确认的操作，会自动重试。',
            {
              exact: true,
            },
          )
          .waitFor();
        f.state.timingError = false;
        await timing.waitFor();
        await f.page.reload();
        await timing.waitFor();
        expect(await timing.count()).toBe(1);
        await timing.waitFor();
        expect(await process.getByRole('button').count()).toBe(0);
        expect(await process.locator('[aria-expanded]').count()).toBe(0);
        expect(await timing.innerText()).toContain('用时 40分12秒');
        f.state.runTimings = [];
        await expect.poll(() => timing.count(), { timeout: 5000 }).toBe(0);
      } finally {
        await f.close();
      }
    },
    30000,
  );

  async function materialFixture(
    options: Parameters<typeof fixture>[0] = {},
    preview?: ArtifactPreview,
  ) {
    const f = await fixture(options);
    const material = (
      n: number,
      name: string,
      overrides: Partial<ReferenceRevision> = {},
    ) =>
      ReferenceRevisionSchema.parse({
        ...fileReference(n, catalogFile(n + 2, { fileName: name })),
        purpose: '资料的已发布用途',
        fullTextReady: true,
        canRetryProcessing: true,
        publication: {
          origin: 'upload',
          publisherId: user,
          publisherName: '当前发布人',
          audience: { scope: 'company', departmentIds: [] },
          audienceRevision: 7,
        },
        ...overrides,
      });
    const state = {
      references: [
        material(9700, '品牌口径.md', { fullTextReady: false }),
        material(9710, '写作习惯.md'),
        material(9720, '待处理资料.md', { processing: 'failed' }),
      ],
      departments: [] as Array<{ id: string; name: string }>,
      denied: new Set<string>(),
      catalogStatus: 200,
      catalogViewer: user,
      catalogDelay: null as Promise<void> | null,
      selectionDelay: null as Promise<void> | null,
      reads: [] as string[],
      preview:
        preview ??
        ({
          kind: 'text',
          mediaType: 'text/markdown',
          text: '# 资料原文\n\n企业资料的独立内容。',
          offset: 1,
          lines: 3,
          eof: true,
        } as ArtifactPreview),
      queries: [] as URLSearchParams[],
      selections: [] as string[],
      selectionReplies: [] as string[],
      retries: [] as {
        sourceId: string;
        input: unknown;
        viewer: string | undefined;
      }[],
      nextCursor: null as {
        queryDigest: string;
        createdAt: string;
        sourceId: string;
      } | null,
    };
    const failure = (ids: string[]) => ({
      error: {
        code: 'REFERENCE_SELECTION_UNAVAILABLE',
        message: '引用失败，文件可能被调整权限或移除',
        requestId: id(9799),
        retryable: false,
        referenceRevisionIds: ids,
      },
    });
    await f.page.route('**/api/v1/references/**', async (route) => {
      const url = new URL(route.request().url());
      const answer = (value: unknown, status = 200) =>
        route.fulfill({
          status,
          contentType: 'application/json',
          body: JSON.stringify(value),
        });
      if (url.pathname.endsWith('/publications')) {
        state.queries.push(url.searchParams);
        if (state.catalogDelay) await state.catalogDelay;
        const query = url.searchParams.get('query');
        const category = url.searchParams.get('category');
        const refs = state.references.filter(
          (r) =>
            (!url.searchParams.has('sourceId') ||
              r.sourceId === url.searchParams.get('sourceId')) &&
            (!query ||
              (query === '配色' &&
                r.revisionId === state.references[0]?.revisionId)) &&
            (category === 'all' ||
              (category === 'mine' && r.publication?.publisherId === user) ||
              category === r.publication?.audience.scope),
        );
        return answer(
          {
            viewerId: state.catalogViewer,
            references: state.nextCursor
              ? refs.slice(
                  url.searchParams.has('cursor') ? 20 : 0,
                  url.searchParams.has('cursor') ? 40 : 20,
                )
              : refs,
            nextCursor: url.searchParams.has('cursor')
              ? null
              : state.nextCursor,
            matches:
              query === '配色' && refs[0]
                ? [
                    {
                      revisionId: refs[0].revisionId,
                      content: '<script>不会执行</script>品牌配色来自原文。',
                      start: 120,
                      end: 155,
                      locations: [
                        { unit: 0, label: '正文', start: 120, end: 155 },
                      ],
                      warnings: ['保留的原始解析警告'],
                    },
                  ]
                : [],
            fullTextCoverage: { ready: 1, unavailable: 2 },
            options: {
              workspaceId: f.state.workspace,
              platformMaintainer: false,
              maintenanceLevel: 'personal',
              writable: true,
              departmentId: null,
              departments: state.departments,
            },
          },
          state.catalogStatus,
        );
      }
      const reference = state.references.find((r) =>
        url.pathname.includes(r.revisionId),
      );
      if (url.pathname.endsWith('/selection') && reference) {
        state.selections.push(reference.revisionId);
        if (state.selectionDelay) await state.selectionDelay;
        if (state.denied.has(reference.revisionId))
          return answer(failure([reference.revisionId]), 409);
        await answer({
          viewerId: f.state.viewer,
          workspaceId: f.state.workspace,
          selection: {
            sourceId: reference.sourceId,
            revisionId: reference.revisionId,
            revision: reference.revision,
            fileName: reference.fileName,
            purpose: reference.purpose,
            digest: reference.checksum,
            checksum: reference.checksum,
            ownership: reference.ownership,
          },
        });
        state.selectionReplies.push(reference.revisionId);
        return;
      }
      if (url.pathname.endsWith('/preview') && reference) {
        state.reads.push(reference.revisionId);
        return answer(state.preview);
      }
      if (route.request().method() === 'POST') {
        const reference = state.references.find((r) =>
          url.pathname.endsWith('/' + r.sourceId),
        );
        if (reference) {
          state.retries.push({
            sourceId: reference.sourceId,
            input: route.request().postDataJSON(),
            viewer: route.request().headers()['x-allrice-expected-viewer-id'],
          });
          reference.processing = 'saved';
          return answer({ sourceId: reference.sourceId });
        }
      }
      return route.fallback();
    });
    return { ...f, materials: state, failure };
  }

  // This path controls image output only. All assertions still execute without
  // it. Images show real components with fixture HTTP data, never shared Dev.
  async function captureF3(
    page: Page,
    state: string,
    variant?: { width: number; theme: 'light' | 'dark' },
    composer = false,
  ) {
    const dir = process.env.ALLRICE_F3_SCREENSHOTS;
    if (!dir) return;
    await mkdir(dir, { recursive: true });
    const viewport = page.viewportSize()!;
    const original = await page.evaluate(() => ({
      theme: document.documentElement.getAttribute('data-theme'),
      dark: document.body.getAttribute('data-ds-dark-theme'),
    }));
    const close = page.getByRole('button', { name: '关闭工作台', exact: true });
    const reopen = composer && (await close.isVisible());
    if (reopen) await close.click();
    try {
      const variants = variant
        ? [variant]
        : [1440, 390].flatMap((width) =>
            (['light', 'dark'] as const).map((theme) => ({ width, theme })),
          );
      for (const item of variants) {
        await page.setViewportSize({
          width: item.width,
          height: item.width === 1440 ? 1000 : 844,
        });
        // Mirror applyTheme's actual DSH switch and its HTML mirror; keep the
        // same interaction state rather than reloading or simulating a reply.
        await page.evaluate((theme) => {
          document.documentElement.setAttribute('data-theme', theme);
          if (theme === 'dark')
            document.body.setAttribute('data-ds-dark-theme', '');
          else document.body.removeAttribute('data-ds-dark-theme');
        }, item.theme);
        await page.evaluate(async () => {
          await document.fonts.ready;
          await new Promise<void>((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done())),
          );
        });
        await page.screenshot({
          path: join(dir, `${item.width}-${item.theme}-f3-${state}.png`),
          animations: 'disabled',
        });
      }
    } finally {
      await page.setViewportSize(viewport);
      await page.evaluate((attributes) => {
        if (attributes.theme === null)
          document.documentElement.removeAttribute('data-theme');
        else
          document.documentElement.setAttribute('data-theme', attributes.theme);
        if (attributes.dark === null)
          document.body.removeAttribute('data-ds-dark-theme');
        else document.body.setAttribute('data-ds-dark-theme', attributes.dark);
      }, original);
      if (reopen)
        await page
          .getByRole('button', { name: '展开工作台', exact: true })
          .click();
    }
  }

  for (const theme of ['light', 'dark'] as const)
    for (const width of [1440, 390])
      it(`composer add menu opens existing file sidebars at ${width}px ${theme}`, async () => {
        const f = await materialFixture({ width, appearance: theme });
        try {
          const input = f.page.getByRole('textbox', { name: /给 .* 的消息/ });
          await input.fill('打开资料目录时保留当前草稿');
          const add = f.page.getByRole('button', {
            name: '添加文件',
            exact: true,
          });
          await add.click();
          const menu = f.page.getByRole('menu');
          expect(await menu.getByRole('menuitem').allTextContents()).toEqual([
            '交付成果',
            '企业资料',
            '本地上传',
          ]);
          expect(
            await menu.getByText('添加到本轮', { exact: true }).count(),
          ).toBe(0);
          await f.page.keyboard.press('Escape');
          await menu.waitFor({ state: 'hidden' });
          expect(
            await add.evaluate((node) => node === document.activeElement),
          ).toBe(true);
          for (const name of ['交付成果', '企业资料']) {
            await add.click();
            await menu.getByRole('menuitem', { name, exact: true }).click();
            await f.panel.getByRole('region', { name, exact: true }).waitFor();
            await menu.waitFor({ state: 'hidden' });
            // The existing mobile workbench is itself a modal; opening a
            // directory must not add any separate picker dialog.
            expect(
              await f.page
                .getByRole('dialog')
                .evaluateAll((nodes) => nodes.map((node) => node.id)),
            ).toEqual(width === 390 ? ['artifact-workbench'] : []);
            expect(await input.inputValue()).toBe('打开资料目录时保留当前草稿');
            expect(f.state.messageInputs).toEqual([]);
            const box = (await f.panel.boundingBox())!;
            expect(box.x).toBeGreaterThanOrEqual(-0.5);
            expect(box.x + box.width).toBeLessThanOrEqual(width + 0.5);
            await f.panel
              .getByRole('button', { name: '关闭工作台', exact: true })
              .click();
            await f.panel.waitFor({ state: 'hidden' });
          }
          await add.click();
          const chooser = f.page.waitForEvent('filechooser');
          await menu
            .getByRole('menuitem', { name: '本地上传', exact: true })
            .click();
          expect((await chooser).isMultiple()).toBe(true);
          await menu.waitFor({ state: 'hidden' });
          expect(await input.inputValue()).toBe('打开资料目录时保留当前草稿');
          expect(f.state.messageInputs).toEqual([]);
          expect(f.errors).toEqual([]);
        } finally {
          await f.close();
        }
      });

  for (const width of [1440, 390])
    it(`composer add menu respects the workbench switch at ${width}px`, async () => {
      const f = await fixture({ width, disabled: true });
      try {
        await f.page
          .getByRole('button', { name: '添加文件', exact: true })
          .click();
        const menu = f.page.getByRole('menu');
        for (const name of ['交付成果', '企业资料'])
          expect(
            await menu
              .getByRole('menuitem', { name, exact: true })
              .isDisabled(),
          ).toBe(true);
        expect(
          await menu
            .getByRole('menuitem', { name: '本地上传', exact: true })
            .isEnabled(),
        ).toBe(true);
        expect(await f.panel.count()).toBe(0);
        expect(f.errors).toEqual([]);
      } finally {
        await f.close();
      }
    });

  for (const theme of ['light', 'dark'] as const)
    for (const width of [1440, 390, 320])
      it(`MET247 native file rows keep shared geometry, dates and independent actions at ${width}px ${theme}`, async () => {
        const f = await materialFixture({ width, appearance: theme });
        try {
          const composer = f.page.getByRole('textbox', {
            name: /给 .* 的消息/,
          });
          const waitForReferenceFocus = () =>
            expect
              .poll(() =>
                composer.evaluate((node) => document.activeElement === node),
              )
              .toBe(true);
          const dates = await f.page.evaluate(() => {
            const today = new Date();
            today.setHours(10, 30, 0, 0);
            const other = new Date(today);
            other.setDate(other.getDate() - 1);
            other.setHours(22, 45);
            return {
              today: today.toISOString(),
              other: other.toISOString(),
              otherLabel: `${other.getMonth() + 1}/${other.getDate()}`,
            };
          });
          const name =
            '很长的中英文文件名称-QuarterlyFinancialReview-'.repeat(6) + '.md';
          const purpose = '只在这份已发布资料展示的超长用途说明。'.repeat(20);
          const department = '财务与跨境业务复核部门'.repeat(10);
          const first = f.materials.references[0]!,
            second = f.materials.references[1]!;
          first.fileName = name;
          first.purpose = purpose;
          first.createdAt = dates.today;
          first.publication!.audience = {
            scope: 'departments',
            departmentIds: [id(60)],
          };
          second.createdAt = dates.other;
          f.materials.references.splice(2);
          f.materials.departments.push({ id: id(60), name: department });
          const delivery = catalogFile(9860, {
            fileName: name,
            category: 'artifact',
            createdAt: dates.today,
          });
          const earlier = catalogFile(9861, {
            fileName: '以前的交付.md',
            category: 'artifact',
            createdAt: dates.other,
          });
          f.state.workbenchFiles.splice(
            0,
            f.state.workbenchFiles.length,
            delivery,
            earlier,
          );
          f.state.favoriteIds.add(`${user}/${workspace}/${delivery.objectId}`);
          const dimensions = (row: Locator) =>
            row.evaluate((node) => {
              const box = node.getBoundingClientRect(),
                style = getComputedStyle(node);
              const open = node.querySelector('[data-file-row-open]')!;
              const icon = open.querySelector('svg')!.getBoundingClientRect();
              const name = node.querySelector('[data-file-row-name]')!,
                text = getComputedStyle(name);
              const subtitle = node.querySelector('[data-file-row-subtitle]')!;
              const actions = node.querySelector('[data-file-row-actions]')!,
                tools = [...actions.querySelectorAll('button')];
              const list = node.parentElement!,
                listStyle = getComputedStyle(list);
              const line = getComputedStyle(node, '::after');
              const rows = list.querySelectorAll(
                ':scope > [data-native-file-row]',
              );
              const lastLine = getComputedStyle(
                rows[rows.length - 1]!,
                '::after',
              );
              const probe = document.createElement('span');
              probe.style.color = 'var(--dsw-alias-border-l3)';
              list.append(probe);
              const separatorColor = getComputedStyle(probe).color;
              probe.remove();
              return {
                height: box.height,
                padding: [
                  style.paddingTop,
                  style.paddingRight,
                  style.paddingBottom,
                  style.paddingLeft,
                ],
                gap: style.gap,
                border: style.borderBottomWidth,
                separator: {
                  content: line.content,
                  position: line.position,
                  height: line.height,
                  bottom: line.bottom,
                  left: line.left,
                  right: line.right,
                  color: line.backgroundColor,
                  pointerEvents: line.pointerEvents,
                  expectedColor: separatorColor,
                  lastContent: lastLine.content,
                },
                font: [text.fontSize, text.fontWeight, text.lineHeight],
                ellipsis: text.textOverflow,
                icon: [icon.width, icon.height],
                actions: tools.map((tool) => {
                  const at = tool.getBoundingClientRect();
                  return [at.width, at.height];
                }),
                actionWidth: actions.getBoundingClientRect().width,
                actionInset: box.right - actions.getBoundingClientRect().right,
                subtitleStyle: [
                  getComputedStyle(subtitle).fontSize,
                  getComputedStyle(subtitle).lineHeight,
                  getComputedStyle(subtitle).textOverflow,
                ],
                subtitleTitle: subtitle.getAttribute('title'),
                subtitleText: subtitle.textContent,
                nameClipped: name.scrollWidth > name.clientWidth,
                noNestedButtons: node.querySelector('button button') === null,
                inside:
                  box.x >= 0 &&
                  box.right <= innerWidth &&
                  node.scrollWidth <= node.clientWidth,
                list: [
                  listStyle.paddingTop,
                  listStyle.paddingRight,
                  listStyle.paddingBottom,
                  listStyle.paddingLeft,
                  listStyle.marginRight,
                  listStyle.scrollbarGutter,
                ],
              };
            });
          const measure = async (row: Locator) => {
            const seen = await dimensions(row);
            expect(Math.abs(seen.height - 49.5)).toBeLessThanOrEqual(0.5);
            expect(seen.padding).toEqual(['5px', '10px', '5px', '10px']);
            expect(seen.gap).toBe('6px');
            expect(seen.border).toBe('0px');
            expect(seen.separator).toEqual({
              content: '""',
              position: 'absolute',
              height: '0.5px',
              bottom: '0px',
              left: '10px',
              right: '10px',
              color: seen.separator.expectedColor,
              pointerEvents: 'none',
              expectedColor: seen.separator.expectedColor,
              lastContent: 'none',
            });
            expect(seen.font).toEqual(['13px', '400', '19.5px']);
            expect(seen.ellipsis).toBe('ellipsis');
            expect(seen.icon).toEqual(pixelGeometry([28, 28]));
            expect(seen.actions).toEqual(
              pixelGeometry([
                [28, 28],
                [28, 28],
              ]),
            );
            expect(Math.abs(seen.actionWidth - 56)).toBeLessThanOrEqual(0.5);
            expect(Math.abs(seen.actionInset - 10)).toBeLessThanOrEqual(0.5);
            expect(seen.subtitleStyle).toEqual(['12px', '18px', 'ellipsis']);
            expect(seen.nameClipped).toBe(true);
            expect(seen.inside).toBe(true);
            expect(seen.noNestedButtons).toBe(true);
            expect(seen.list).toEqual([
              '8px',
              '0px',
              '8px',
              '8px',
              '2px',
              'stable',
            ]);
            return seen;
          };
          const filesEntry = f.page
            .locator('header')
            .getByRole('button', { name: '交付成果', exact: true });
          await filesEntry.click();
          const files = f.panel.getByRole('region', {
            name: '交付成果',
            exact: true,
          });
          const deliveryRow = files.locator(
            `[data-file-id="${delivery.objectId}"]`,
          );
          await deliveryRow.waitFor();
          await expect
            .poll(async () => {
              const box = await deliveryRow.boundingBox();
              return box ? box.x + box.width : Infinity;
            })
            .toBeLessThanOrEqual(width);
          const delivered = await measure(deliveryRow);
          expect(delivered.subtitleTitle).toBe('今日 10:30');
          expect(delivered.subtitleText?.trim()).toBe('今日 10:30');
          expect(
            await files
              .locator(
                `[data-file-id="${earlier.objectId}"] [data-file-row-subtitle]`,
              )
              .textContent(),
          ).toBe(dates.otherLabel);
          await deliveryRow.getByLabel('已收藏', { exact: true }).waitFor();
          await deliveryRow
            .getByRole('button', { name: `文件选项 ${name}`, exact: true })
            .click();
          expect(
            await f.page
              .getByRole('menu')
              .evaluate((node) => !node.closest('[data-native-file-row]')),
          ).toBe(true);
          expect(
            await f.panel.locator('header[aria-label="文件操作"]').count(),
          ).toBe(0);
          await f.page.keyboard.press('Escape');
          await deliveryRow
            .getByRole('button', { name: `引用到对话 ${name}`, exact: true })
            .click();
          await f.page
            .getByRole('button', { name: `移除资料 ${name} v1`, exact: true })
            .waitFor();
          // The reference callback focuses the composer on the next frame.
          // Wait before issuing a key to a file row so it cannot steal Enter.
          await waitForReferenceFocus();
          if (!(await files.isVisible())) await filesEntry.click();
          await deliveryRow.waitFor();
          expect(
            await f.panel.locator('header[aria-label="文件操作"]').count(),
          ).toBe(0);
          await deliveryRow
            .getByRole('button', { name, exact: true })
            .press('Enter');
          await f.panel
            .getByRole('button', { name: '‹ 交付成果', exact: true })
            .waitFor();

          // The fullscreen mobile workbench covers the outer header. Use its
          // existing close action before switching to another directory.
          if ((await f.panel.getAttribute('data-fullscreen')) === 'true') {
            await f.panel
              .getByRole('button', { name: '关闭工作台', exact: true })
              .click();
            await f.panel.waitFor({ state: 'hidden' });
          }
          const materialsEntry = f.page
            .locator('header')
            .getByRole('button', { name: '企业资料', exact: true });
          await materialsEntry.click();
          const materials = f.panel.getByRole('region', {
            name: '企业资料',
            exact: true,
          });
          const materialRow = materials.locator(
            `[data-file-id="${first.revisionId}"]`,
          );
          await materialRow.waitFor();
          const published = await measure(materialRow);
          expect(published.height).toEqual(pixelGeometry(delivered.height));
          expect(published.subtitleTitle).toBe(`${purpose} · 我 · 今日 10:30`);
          expect(published.subtitleText).toBe(published.subtitleTitle);
          expect(
            await materials
              .locator(
                `[data-file-id="${second.revisionId}"] [data-file-row-subtitle]`,
              )
              .textContent(),
          ).toContain(dates.otherLabel);
          const scope = materialRow.locator('[data-file-row-scope]');
          expect(await scope.getAttribute('title')).toBe(department);
          expect(
            await scope.evaluate((node) => node.scrollWidth > node.clientWidth),
          ).toBe(true);
          await materialRow
            .getByRole('button', { name: `资料选项 ${name}`, exact: true })
            .click();
          expect(f.materials.reads).toEqual([]);
          expect(
            await f.page
              .getByRole('menu')
              .evaluate((node) => !node.closest('[data-native-file-row]')),
          ).toBe(true);
          await f.page.keyboard.press('Escape');
          await materialRow
            .getByRole('button', { name: '引用到对话', exact: true })
            .click();
          await expect
            .poll(() => f.materials.selections)
            .toEqual([first.revisionId]);
          await f.page
            .getByRole('button', { name: `移除资料 ${name}`, exact: true })
            .waitFor();
          // A received request is not a completed selection. Mobile closes the
          // panel and returns focus before it can be reopened for searching.
          await waitForReferenceFocus();
          expect(f.materials.reads).toEqual([]);
          if (!(await materials.isVisible())) await materialsEntry.click();
          const search = materials.getByRole('searchbox', {
            name: '查找资料（文件名、用途、正文）',
          });
          await search.fill('配色');
          await materialRow.locator('mark').waitFor();
          expect(await materialRow.locator('mark').innerText()).toBe('配色');
          expect((await materialRow.boundingBox())!.height).toBeGreaterThan(
            published.height,
          );
          expect(await materialRow.locator('script').count()).toBe(0);
          await search.fill('');
          await materialRow
            .getByRole('button', { name, exact: true })
            .press('Space');
          await materials
            .getByRole('heading', { name: '资料原文', exact: true })
            .waitFor();
          expect(f.materials.reads).toContain(first.revisionId);
        } finally {
          await f.close();
        }
      }, 30000);

  for (const theme of ['light', 'dark'] as const)
    for (const width of [1440, 390]) {
      it(`MET247 F3 enterprise list, exact preview, source and approved failure at ${width}px ${theme}`, async () => {
        const f = await materialFixture({ width, appearance: theme });
        try {
          const input = f.page.getByRole('textbox', { name: /给 .* 的消息/ });
          await input.fill('浏览资料时保留文字草稿');
          const entry = f.page
            .locator('header')
            .getByRole('button', { name: '企业资料', exact: true });
          await entry.click();
          const panel = f.panel.getByRole('region', {
            name: '企业资料',
            exact: true,
          });
          await panel
            .getByRole('button', { name: '品牌口径.md', exact: true })
            .waitFor();
          expect(f.materials.queries[0]?.get('category')).toBe('all');
          expect(f.materials.queries[0]?.get('limit')).toBe('20');
          await captureF3(f.page, 'list', { width, theme });
          const search = panel.getByRole('searchbox', {
            name: '查找资料（文件名、用途、正文）',
          });
          await search.fill('配色');
          await panel
            .getByText('<script>不会执行</script>品牌', { exact: false })
            .waitFor();
          expect(await panel.locator('mark').innerText()).toBe('配色');
          expect(await panel.locator('script').count()).toBe(0);
          expect(await panel.getByText('保留的原始解析警告').count()).toBe(0);
          expect(
            await panel
              .getByRole('button', { name: '写作习惯.md', exact: true })
              .count(),
          ).toBe(0);
          await captureF3(f.page, 'search', { width, theme });
          await search.fill('');
          await panel
            .getByRole('button', { name: '品牌口径.md', exact: true })
            .click();
          await panel.getByRole('heading', { name: '资料原文' }).waitFor();
          await captureF3(f.page, 'detail', { width, theme });
          const toolbar = panel.locator('header[aria-label="文件操作"]');
          await toolbar.getByRole('button', { name: '更多文件操作' }).click();
          await f.page
            .getByRole('menuitem', { name: '查看源文本', exact: true })
            .click();
          await panel
            .getByRole('button', { name: '复制文本', exact: true })
            .waitFor();
          await captureF3(f.page, 'source', { width, theme });
          await toolbar.getByRole('button', { name: '更多文件操作' }).click();
          await f.page
            .getByRole('menuitem', { name: '查看预览', exact: true })
            .click();
          expect(
            await panel
              .getByRole('link', { name: '下载', exact: true })
              .first()
              .getAttribute('href'),
          ).toContain(
            `/references/revisions/${f.materials.references[0]!.revisionId}/download`,
          );
          await toolbar
            .getByRole('button', { name: '引用到对话', exact: true })
            .click();
          const quoted = f.page.getByRole('button', {
            name: '移除资料 品牌口径.md',
            exact: true,
          });
          await quoted.waitFor();
          expect(
            await f.page.locator('[aria-label="本次参考资料"]').innerText(),
          ).not.toContain('v1');
          expect(f.materials.selections).toEqual([
            f.materials.references[0]!.revisionId,
          ]);
          expect(await input.inputValue()).toBe('浏览资料时保留文字草稿');
          expect(f.state.messageInputs).toEqual([]);
          if (width === 390) {
            expect(await f.panel.count()).toBe(0);
            await entry.click();
            // The header reopens the catalog; restore the preview before Back.
            await panel
              .getByRole('button', { name: '品牌口径.md', exact: true })
              .click();
          }
          await panel
            .getByRole('button', { name: '‹ 企业资料', exact: true })
            .click();
          await panel
            .getByRole('button', { name: '待处理资料.md', exact: true })
            .click();
          await panel
            .getByText('读取失败：Rice 暂时无法读取这份资料的内容', {
              exact: true,
            })
            .waitFor();
          expect(
            await panel
              .getByRole('button', { name: '引用到对话', exact: true })
              .first()
              .isDisabled(),
          ).toBe(true);
          await captureF3(f.page, 'processing-failed', { width, theme });
          await panel
            .getByRole('button', { name: '重新处理', exact: true })
            .click();
          await expect.poll(() => f.materials.retries.length).toBe(1);
          expect(f.materials.retries[0]).toMatchObject({
            sourceId: f.materials.references[2]!.sourceId,
            viewer: user,
            input: { action: 'retry', expectedRevision: 1 },
          });
          const processingFailure = panel.getByText(
            '读取失败：Rice 暂时无法读取这份资料的内容',
            { exact: true },
          );
          await processingFailure.waitFor({ state: 'hidden' });
          f.materials.references[2]!.processing = 'failed';
          await f.page.evaluate(() =>
            window.dispatchEvent(new Event('allrice:workbench-files-changed')),
          );
          await processingFailure.waitFor();
          await panel
            .getByRole('button', { name: '重新处理', exact: true })
            .click();
          await expect.poll(() => f.materials.retries.length).toBe(2);
          const firstRetry = f.materials.retries[0]!.input as {
            requestId: string;
          };
          const secondRetry = f.materials.retries[1]!.input as {
            requestId: string;
          };
          expect(secondRetry.requestId).not.toBe(firstRetry.requestId);
          expect(await input.inputValue()).toBe('浏览资料时保留文字草稿');
          expect(
            await f.page.getByText('已引用文件。', { exact: true }).count(),
          ).toBe(0);
          expect(
            await f.page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
          ).toBe(true);
        } finally {
          await f.close();
        }
      }, 30000);
    }

  it('MET247 F3 forwards only the issued opaque cursor and clears it when changing search or category', async () => {
    const f = await materialFixture();
    try {
      const original = f.materials.references[0]!;
      f.materials.references = Array.from({ length: 25 }, (_, n) => ({
        ...original,
        sourceId: id(9800 + n * 2),
        revisionId: id(9801 + n * 2),
        fileName: `资料分页-${n}.md`,
      }));
      const cursor = {
        queryDigest: `sha256:${'d'.repeat(64)}`,
        createdAt: now,
        sourceId: f.materials.references[19]!.sourceId,
      };
      f.materials.nextCursor = cursor;
      await f.page
        .locator('header')
        .getByRole('button', { name: '企业资料', exact: true })
        .click();
      const panel = f.panel.getByRole('region', {
        name: '企业资料',
        exact: true,
      });
      await panel
        .getByRole('button', { name: '资料分页-0.md', exact: true })
        .waitFor();
      expect(
        await panel
          .getByRole('button', { name: '资料分页-24.md', exact: true })
          .count(),
      ).toBe(0);
      await panel.locator('[aria-busy]').evaluate((node) => {
        node.scrollTop = node.scrollHeight;
        node.dispatchEvent(new Event('scroll'));
      });
      await panel
        .getByRole('button', { name: '资料分页-24.md', exact: true })
        .waitFor();
      expect(JSON.parse(f.materials.queries.at(-1)!.get('cursor')!)).toEqual(
        cursor,
      );
      expect(f.materials.queries.at(-1)?.get('category')).toBe('all');
      await panel.getByRole('searchbox').fill('配色');
      await expect
        .poll(() => f.materials.queries.at(-1)?.get('query'))
        .toBe('配色');
      expect(f.materials.queries.at(-1)?.has('cursor')).toBe(false);
      await panel.getByRole('tab', { name: '我的', exact: true }).click();
      await expect
        .poll(() => f.materials.queries.at(-1)?.get('category'))
        .toBe('mine');
      expect(f.materials.queries.at(-1)?.get('query')).toBe('配色');
      expect(f.materials.queries.at(-1)?.has('cursor')).toBe(false);
    } finally {
      await f.close();
    }
  });

  it('MET247 F3 copies an exact authenticated publication location and hides a denied target without fetching its preview', async () => {
    const f = await materialFixture();
    try {
      await f.context.grantPermissions(['clipboard-read', 'clipboard-write']);
      const reference = f.materials.references[0]!;
      await f.page
        .locator('header')
        .getByRole('button', { name: '企业资料', exact: true })
        .click();
      const panel = f.panel.getByRole('region', {
        name: '企业资料',
        exact: true,
      });
      await panel
        .getByRole('button', { name: reference.fileName, exact: true })
        .click();
      await panel.getByRole('heading', { name: '资料原文' }).waitFor();
      await panel
        .locator('header[aria-label="文件操作"]')
        .getByRole('button', { name: '复制链接', exact: true })
        .click();
      await f.page
        .getByRole('status')
        .filter({ hasText: '链接已复制，查看仍需资料访问权限' })
        .waitFor();
      const link = new URL(
        await f.page.evaluate(() => navigator.clipboard.readText()),
      );
      expect(link.origin).toBe(new URL(f.page.url()).origin);
      expect(link.pathname).toBe(
        '/r/' + encodeReferenceShortId(reference.revisionId),
      );
      expect(link.search).toBe('');
      const detail = new URLSearchParams({
        workspaceId: workspace,
        referenceSource: reference.sourceId,
        referenceRevision: reference.revisionId,
        organizationId: org,
        disabled: '1',
      });
      // The fixture owns routing here; production Next separately exercises
      // the short-link handler with real cookie identity and PostgreSQL.
      await f.page.route(link.href, (route) =>
        route.fulfill({
          status: 307,
          headers: { Location: '/chatflow?' + detail },
        }),
      );
      const linkedWorkspace = f.page.waitForRequest((request) => {
        const url = new URL(request.url());
        return (
          url.pathname === '/api/v1/workspace' &&
          url.searchParams.get('workspaceId') === workspace &&
          request.headers()['x-allrice-organization-id'] === org
        );
      });
      await f.page.goto(link.href);
      await linkedWorkspace;
      await panel.getByRole('heading', { name: '资料原文' }).waitFor();

      expect(
        await panel
          .getByRole('button', { name: /上传|编辑资料|删除资料|撤销资料/ })
          .count(),
      ).toBe(0);
      const downloadPath = `/api/v1/references/revisions/${reference.revisionId}/download`;
      await f.page.route(`**${downloadPath}?*`, (route) =>
        route.fulfill({
          contentType: 'text/plain',
          body: 'scoped publication bytes',
        }),
      );
      const [downloadRequest, download] = await Promise.all([
        f.page.waitForRequest(
          (request) => new URL(request.url()).pathname === downloadPath,
        ),
        f.page.waitForEvent('download'),
        panel
          .locator('header[aria-label="文件操作"]')
          .getByRole('button', { name: '下载', exact: true })
          .click(),
      ]);
      expect(downloadRequest.headers()['x-allrice-organization-id']).toBe(org);
      expect(
        new URL(downloadRequest.url()).searchParams.get('workspaceId'),
      ).toBe(workspace);
      expect(download.suggestedFilename()).toBe(reference.fileName);

      f.materials.references = [];
      f.materials.reads.length = 0;
      await f.page.goto(link.href);
      await f.panel.getByText('无权访问', { exact: true }).waitFor();
      expect(
        await f.page.getByText(reference.fileName, { exact: true }).count(),
      ).toBe(0);
      expect(f.materials.reads).toEqual([]);
      expect(f.materials.queries.at(-1)?.get('sourceId')).toBe(
        reference.sourceId,
      );
    } finally {
      await f.close();
    }
  });

  it('MET247 F3 failed processing without server retry permission leaves preview and download intact', async () => {
    const f = await materialFixture();
    try {
      f.materials.references[2]!.canRetryProcessing = false;
      await f.page
        .locator('header')
        .getByRole('button', { name: '企业资料', exact: true })
        .click();
      const panel = f.panel.getByRole('region', {
        name: '企业资料',
        exact: true,
      });
      await panel
        .getByRole('button', { name: '待处理资料.md', exact: true })
        .click();
      await panel.getByRole('heading', { name: '资料原文' }).waitFor();
      await panel
        .getByText('读取失败：Rice 暂时无法读取这份资料的内容', { exact: true })
        .waitFor();
      expect(
        await panel
          .getByRole('button', { name: '重新处理', exact: true })
          .count(),
      ).toBe(0);
      expect(
        await panel.getByRole('link', { name: '下载', exact: true }).count(),
      ).toBe(2);
      expect(f.materials.retries).toEqual([]);
      await captureF3(f.page, 'retry-hidden');
    } finally {
      await f.close();
    }
  });

  it('MET247 F3 preflight denial adds no chip, retains mobile draft and never reloads a denied detail after filtering', async () => {
    const f = await materialFixture({ width: 390 });
    try {
      const rejected = f.materials.references[0]!;
      const retained = f.materials.references[1]!;
      f.materials.denied.add(rejected.revisionId);
      const input = f.page.getByRole('textbox', { name: /给 .* 的消息/ });
      await input.fill('原有文字');
      await f.page
        .locator('header')
        .getByRole('button', { name: '企业资料', exact: true })
        .click();
      const panel = f.panel.getByRole('region', {
        name: '企业资料',
        exact: true,
      });
      await panel
        .locator('article')
        .filter({
          has: panel.page().getByRole('button', {
            name: retained.fileName,
            exact: true,
          }),
        })
        .getByRole('button', { name: '引用到对话', exact: true })
        .click();
      await f.page
        .getByRole('button', {
          name: `移除资料 ${retained.fileName}`,
          exact: true,
        })
        .waitFor();
      await f.page
        .locator('header')
        .getByRole('button', { name: '企业资料', exact: true })
        .click();
      await panel
        .getByRole('button', { name: rejected.fileName, exact: true })
        .waitFor();
      await panel
        .locator('article')
        .filter({
          has: panel.page().getByRole('button', {
            name: rejected.fileName,
            exact: true,
          }),
        })
        .getByRole('button', { name: '引用到对话', exact: true })
        .click();
      await panel
        .getByRole('alert')
        .filter({ hasText: '引用失败，文件可能被调整权限或移除' })
        .waitFor();
      expect(await f.page.locator('[data-reference-revision-id]').count()).toBe(
        1,
      );
      expect(
        await f.page
          .locator(`[data-reference-revision-id="${rejected.revisionId}"]`)
          .count(),
      ).toBe(0);
      await f.page
        .getByRole('button', {
          name: `移除资料 ${retained.fileName}`,
          exact: true,
        })
        .waitFor();
      expect(await input.inputValue()).toBe('原有文字');
      expect(await f.panel.count()).toBe(1);
      await captureF3(f.page, 'selection-rejected');
      await panel.getByRole('searchbox').fill('配色');
      await expect
        .poll(() => f.materials.queries.at(-1)?.get('query'))
        .toBe('配色');
      await panel
        .getByRole('button', { name: rejected.fileName, exact: true })
        .waitFor();
      expect(
        await panel
          .getByRole('button', { name: rejected.fileName, exact: true })
          .isDisabled(),
      ).toBe(true);
      expect(f.materials.reads).toEqual([]);
      await captureF3(f.page, 'selection-rejected-search');
    } finally {
      await f.close();
    }
  });

  it.each(['dedicated', 'generic', 'foreign-id'] as const)(
    'MET247 F3 send %s failure keeps draft and marks only the exact rejected local pin',
    async (kind) => {
      const f = await materialFixture();
      try {
        const [bad, good] = f.materials.references;
        const input = f.page.getByRole('textbox', { name: /给 .* 的消息/ });
        await input.fill('请结合两份资料整理周报');
        if (kind === 'dedicated')
          await captureF3(f.page, 'history-continues', undefined, true);
        await f.page
          .locator('header')
          .getByRole('button', { name: '企业资料', exact: true })
          .click();
        const panel = f.panel.getByRole('region', {
          name: '企业资料',
          exact: true,
        });
        for (const reference of [bad!, good!]) {
          await panel
            .getByRole('button', { name: reference.fileName, exact: true })
            .waitFor();
          await panel
            .locator('article')
            .filter({
              has: panel.page().getByRole('button', {
                name: reference.fileName,
                exact: true,
              }),
            })
            .getByRole('button', { name: '引用到对话', exact: true })
            .click();
          await f.page
            .getByRole('button', {
              name: `移除资料 ${reference.fileName}`,
              exact: true,
            })
            .waitFor();
        }
        await f.page.route('**/api/v1/sessions/*/messages?*', (route) => {
          f.state.messageInputs.push(route.request().postDataJSON());
          const body =
            kind === 'generic'
              ? {
                  error: {
                    code: 'CONFLICT',
                    message: '引用失败，文件可能被调整权限或移除',
                  },
                }
              : f.failure([kind === 'foreign-id' ? id(9988) : bad!.revisionId]);
          return route.fulfill({
            status: 409,
            contentType: 'application/json',
            body: JSON.stringify(body),
          });
        });
        await input.press('Enter');
        await expect.poll(() => f.state.messageInputs.length).toBe(1);
        // The composer stays enabled while sending; wait for the failure receipt
        // before checking the restored draft and reference pins.
        await f.page
          .getByRole('alert')
          .filter({ hasText: '引用失败，文件可能被调整权限或移除' })
          .waitFor();
        await expect.poll(() => input.isEnabled()).toBe(true);
        expect(await input.inputValue()).toBe('请结合两份资料整理周报');
        expect(f.state.messageInputs[0]?.referenceRevisionIds).toEqual([
          bad!.revisionId,
          good!.revisionId,
        ]);
        const chips = f.page.locator('[aria-label="本次参考资料"]');
        expect(
          await chips.locator('[data-reference-unavailable="true"]').count(),
        ).toBe(kind === 'dedicated' ? 1 : 0);
        expect(
          await chips
            .locator(`[data-reference-revision-id="${good!.revisionId}"]`)
            .getAttribute('data-reference-unavailable'),
        ).toBeNull();
        if (kind === 'dedicated') {
          expect(
            await chips
              .locator(`[data-reference-revision-id="${bad!.revisionId}"]`)
              .getAttribute('data-reference-unavailable'),
          ).toBe('true');
          await captureF3(f.page, 'send-rejected', undefined, true);
          await f.page
            .getByRole('button', {
              name: `移除资料 ${bad!.fileName}`,
              exact: true,
            })
            .click();
          expect(
            await f.page
              .getByRole('alert')
              .filter({ hasText: '引用失败，文件可能被调整权限或移除' })
              .count(),
          ).toBe(0);
          expect(await input.inputValue()).toBe('请结合两份资料整理周报');
          expect(
            await chips.locator('[data-reference-revision-id]').count(),
          ).toBe(1);
          await captureF3(f.page, 'reference-error-removed', undefined, true);
        }
        expect(f.materials.reads).toEqual([]);
      } finally {
        await f.close();
      }
    },
    30000,
  );

  function materialQuote(panel: Locator, reference: ReferenceRevision) {
    return panel
      .locator('article')
      .filter({
        has: panel.page().getByRole('button', {
          name: reference.fileName,
          exact: true,
        }),
      })
      .getByRole('button', { name: '引用到对话', exact: true });
  }

  it.each([409, 500])(
    'MET247 F3 valid reselection refreshes a rejected pin and the next ordinary %i remains visible',
    async (status) => {
      const f = await materialFixture();
      try {
        const reference = f.materials.references[0]!;
        const input = f.page.getByRole('textbox', { name: /给 .* 的消息/ });
        await input.fill('请根据资料继续整理');
        await f.page
          .locator('header')
          .getByRole('button', { name: '企业资料', exact: true })
          .click();
        const panel = f.panel.getByRole('region', {
          name: '企业资料',
          exact: true,
        });
        const quote = materialQuote(panel, reference);
        await quote.click();
        const chip = f.page.locator(
          `[data-reference-revision-id="${reference.revisionId}"]`,
        );
        await chip.waitFor();
        let dedicated = true;
        const message = `这次发送遇到普通 ${status} 错误`;
        await f.page.route('**/api/v1/sessions/*/messages?*', (route) => {
          f.state.messageInputs.push(route.request().postDataJSON());
          return route.fulfill({
            status: dedicated ? 409 : status,
            contentType: 'application/json',
            body: JSON.stringify(
              dedicated
                ? f.failure([reference.revisionId])
                : {
                    error: {
                      code: status === 409 ? 'CONFLICT' : 'INTERNAL_ERROR',
                      message,
                    },
                  },
            ),
          });
        });
        const send = async (count: number) => {
          await input.press('Enter');
          await expect.poll(() => f.state.messageInputs.length).toBe(count);
          await expect.poll(() => input.isEnabled()).toBe(true);
        };
        await send(1);
        expect(await chip.getAttribute('data-reference-unavailable')).toBe(
          'true',
        );
        await quote.click();
        await expect.poll(() => f.materials.selections.length).toBe(2);
        await expect
          .poll(() => chip.getAttribute('data-reference-unavailable'))
          .toBeNull();
        expect(
          await f.page
            .getByRole('alert')
            .filter({ hasText: '引用失败，文件可能被调整权限或移除' })
            .count(),
        ).toBe(0);
        await send(2);
        expect(await chip.getAttribute('data-reference-unavailable')).toBe(
          'true',
        );
        dedicated = false;
        await send(3);
        await f.page.getByRole('alert').filter({ hasText: message }).waitFor();
        expect(
          await chip.getAttribute('data-reference-unavailable'),
        ).toBeNull();
        expect(await input.inputValue()).toBe('请根据资料继续整理');
        expect(
          await f.page.locator('[data-reference-revision-id]').count(),
        ).toBe(1);
      } finally {
        await f.close();
      }
    },
    30000,
  );

  for (const outcome of ['success', 'rejected'] as const)
    it.each(['send-first', 'preflight-first', 'late-preflight'] as const)(
      `MET247 F3 %s cannot attach an unsent pin across a ${outcome} receipt and quoting recovers`,
      async (order) => {
        const f = await materialFixture();
        let releaseSend = () => {};
        let releaseSelection = () => {};
        try {
          const [sent, next] = f.materials.references;
          const input = f.page.getByRole('textbox', { name: /给 .* 的消息/ });
          await input.fill('只发送已选资料');
          await f.page
            .locator('header')
            .getByRole('button', { name: '企业资料', exact: true })
            .click();
          const panel = f.panel.getByRole('region', {
            name: '企业资料',
            exact: true,
          });
          await materialQuote(panel, sent!).click();
          await f.page
            .getByRole('button', {
              name: `移除资料 ${sent!.fileName}`,
              exact: true,
            })
            .waitFor();
          const quote = materialQuote(panel, next!);
          f.materials.selectionDelay = new Promise<void>((done) => {
            releaseSelection = done;
          });
          const gate = new Promise<void>((done) => {
            releaseSend = done;
          });
          let sending = false;
          await f.page.route(
            '**/api/v1/sessions/*/messages?*',
            async (route) => {
              sending = true;
              await gate;
              if (outcome === 'success') return route.fallback();
              f.state.messageInputs.push(route.request().postDataJSON());
              return route.fulfill({
                status: 409,
                contentType: 'application/json',
                body: JSON.stringify(f.failure([sent!.revisionId])),
              });
            },
          );
          if (order !== 'send-first') {
            await quote.click();
            await expect.poll(() => f.materials.selections.length).toBe(2);
          }
          await input.press('Enter');
          await expect.poll(() => sending).toBe(true);
          expect(await quote.isDisabled()).toBe(true);
          if (order === 'send-first') {
            await quote.evaluate((button) =>
              (button as HTMLButtonElement).click(),
            );
            expect(f.materials.selections).toEqual([sent!.revisionId]);
          }
          const settleSelection = async () => {
            releaseSelection();
            await expect
              .poll(() => f.materials.selectionReplies.length)
              .toBe(2);
            await f.page.evaluate(
              () =>
                new Promise<void>((done) =>
                  requestAnimationFrame(() =>
                    requestAnimationFrame(() => done()),
                  ),
                ),
            );
            expect(
              await f.page
                .locator(`[data-reference-revision-id="${next!.revisionId}"]`)
                .count(),
            ).toBe(0);
          };
          if (order === 'preflight-first') await settleSelection();
          releaseSend();
          await expect.poll(() => input.isEnabled()).toBe(true);
          if (order === 'late-preflight') await settleSelection();
          if (order === 'send-first') releaseSelection();
          await expect.poll(() => quote.isEnabled()).toBe(true);
          expect(f.state.messageInputs[0]?.referenceRevisionIds).toEqual([
            sent!.revisionId,
          ]);
          expect(
            await f.page
              .locator(`[data-reference-revision-id="${next!.revisionId}"]`)
              .count(),
          ).toBe(0);
          expect(
            await f.page.locator('[data-reference-revision-id]').count(),
          ).toBe(outcome === 'success' ? 0 : 1);
          await quote.click();
          await f.page
            .getByRole('button', {
              name: `移除资料 ${next!.fileName}`,
              exact: true,
            })
            .waitFor();
          expect(f.materials.selections).toEqual(
            order === 'send-first'
              ? [sent!.revisionId, next!.revisionId]
              : [sent!.revisionId, next!.revisionId, next!.revisionId],
          );
          expect(
            await f.page.locator('[data-reference-revision-id]').count(),
          ).toBe(outcome === 'success' ? 1 : 2);
          expect(await input.inputValue()).toBe(
            outcome === 'success' ? '' : '只发送已选资料',
          );
        } finally {
          releaseSelection();
          releaseSend();
          await f.close();
        }
      },
      30000,
    );

  it('MET247 F3 late send rejection cannot mark or restore pins in the next session', async () => {
    const f = await materialFixture();
    let release = () => {};
    try {
      const reference = f.materials.references[0]!;
      const input = f.page.getByRole('textbox', { name: /给 .* 的消息/ });
      await input.fill('A会话文字');
      await f.page
        .locator('header')
        .getByRole('button', { name: '企业资料', exact: true })
        .click();
      const panel = f.panel.getByRole('region', {
        name: '企业资料',
        exact: true,
      });
      await panel
        .getByRole('button', { name: reference.fileName, exact: true })
        .waitFor();
      await panel
        .locator('article')
        .filter({
          has: panel.page().getByRole('button', {
            name: reference.fileName,
            exact: true,
          }),
        })
        .getByRole('button', { name: '引用到对话', exact: true })
        .click();
      await f.page
        .getByRole('button', {
          name: `移除资料 ${reference.fileName}`,
          exact: true,
        })
        .waitFor();
      const gate = new Promise<void>((done) => {
        release = done;
      });
      let rejected = false;
      await f.page.route('**/api/v1/sessions/*/messages?*', async (route) => {
        f.state.messageInputs.push(route.request().postDataJSON());
        await gate;
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify(f.failure([reference.revisionId])),
        });
        rejected = true;
      });
      await input.press('Enter');
      await expect.poll(() => f.state.messageInputs.length).toBe(1);
      await f.page.getByText('研究任务 B', { exact: true }).click();
      await input.fill('B会话的新草稿');
      release();
      await expect.poll(() => rejected).toBe(true);
      await f.page.evaluate(
        () =>
          new Promise<void>((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done())),
          ),
      );
      expect(await input.inputValue()).toBe('B会话的新草稿');
      expect(await f.page.locator('[data-reference-revision-id]').count()).toBe(
        0,
      );
      expect(
        await f.page
          .getByRole('alert')
          .filter({ hasText: '引用失败，文件可能被调整权限或移除' })
          .count(),
      ).toBe(0);
    } finally {
      release();
      await f.close();
    }
  }, 30000);

  for (const theme of ['light', 'dark'] as const)
    for (const width of [1440, 390])
      it.each(['md', 'docx', 'pdf', 'xlsx', 'image'] as const)(
        `MET247 F3 native material reading and exact ordinary footer for %s at ${width}px ${theme}`,
        async (kind) => {
          const pageCount = 8;
          const f = await materialFixture(
            { width, appearance: theme },
            kind === 'docx' || kind === 'pdf'
              ? deliverablePdf(
                  kind === 'docx'
                    ? ['Noto Sans CJK SC', 'Aptos Display Semibold']
                    : [],
                  pageCount,
                )
              : undefined,
          );
          try {
            await f.page.setViewportSize({
              width,
              height: width === 1440 ? 1000 : 844,
            });
            const reference = f.materials.references[0]!;
            reference.fileName = `企业资料阅读验收.${kind === 'image' ? 'png' : kind}`;
            const longPurpose =
              width === 390 &&
              theme === 'dark' &&
              (kind === 'image' || kind === 'xlsx');
            reference.purpose = '企业资料的独立阅读副本'.repeat(
              longPurpose ? 26 : 1,
            );
            reference.mediaType = {
              md: 'text/markdown',
              docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
              pdf: 'application/pdf',
              xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              image: 'image/png',
            }[kind];
            f.materials.references = [reference];
            if (kind === 'md')
              f.materials.preview = {
                kind: 'text',
                mediaType: 'text/markdown',
                text:
                  '# 企业资料阅读验收\n\n' +
                  Array.from(
                    { length: 18 },
                    (_, n) =>
                      `## 第 ${n + 1} 节\n\n资料副本使用原生 Markdown 阅读，范围、发布人和普通操作位于本显示页正文之后。\n\n`,
                  ).join(''),
              };
            else if (kind === 'xlsx') {
              const ExcelJS = createRequire(
                resolve('apps/worker/package.json'),
              )('exceljs');
              const book = new ExcelJS.Workbook();
              book
                .addWorksheet('销售明细')
                .addRows([
                  ['名称', '金额'],
                  ...Array.from({ length: 80 }, (_, n) => [
                    `项目 ${n + 1}`,
                    n * 123,
                  ]),
                ]);
              book.addWorksheet('汇总').addRows([['合计', 388680]]);
              f.materials.preview = {
                kind: 'spreadsheet',
                format: 'xlsx',
                base64: Buffer.from(await book.xlsx.writeBuffer()).toString(
                  'base64',
                ),
              };
            } else if (kind === 'image') {
              const base64 = await f.page.evaluate(() => {
                const canvas = document.createElement('canvas');
                canvas.width = 480;
                canvas.height = 220;
                const context = canvas.getContext('2d')!;
                context.fillStyle = '#f1f5f9';
                context.fillRect(0, 0, 480, 220);
                context.fillStyle = '#3970d9';
                context.fillRect(40, 80, 100, 90);
                context.fillStyle = '#5f8f70';
                context.fillRect(180, 50, 100, 120);
                context.fillStyle = '#a889c4';
                context.fillRect(320, 25, 100, 145);
                context.fillStyle = '#20242b';
                context.font = '18px sans-serif';
                context.fillText('F3 fixture image', 40, 205);
                return canvas.toDataURL('image/png').split(',')[1]!;
              });
              f.materials.preview = {
                kind: 'image',
                mediaType: 'image/png',
                base64,
              };
            }
            const input = f.page.getByRole('textbox', { name: /给 .* 的消息/ });
            await input.fill('阅读企业资料时保留草稿');
            await f.page
              .locator('header')
              .getByRole('button', { name: '企业资料', exact: true })
              .click();
            const panel = f.panel.getByRole('region', {
              name: '企业资料',
              exact: true,
            });
            await panel
              .getByRole('button', { name: reference.fileName, exact: true })
              .click();
            const detail = panel.locator('[class*="deliveryDetail"]');
            const toolbar = detail.locator('header[aria-label="文件操作"]');
            const reading = detail.locator('[class*="deliveryReadingArea"]');
            const preview = reading.locator('[class*="deliveryPreview"]');
            const footer = detail.locator('footer');
            if (kind === 'md')
              await detail
                .getByRole('heading', { name: '企业资料阅读验收', exact: true })
                .waitFor();
            else if (kind === 'pdf' || kind === 'docx')
              await detail
                .getByText('Delivery original preview', { exact: true })
                .waitFor({ timeout: 15000 });
            else if (kind === 'xlsx') {
              await detail
                .locator('[data-excel-preview]')
                .getByText('销售明细', { exact: true })
                .waitFor();
              await detail
                .locator('[data-excel-preview]')
                .getByText('汇总', { exact: true })
                .waitFor();
            } else
              await expect
                .poll(() =>
                  detail
                    .locator('[data-image-preview] img')
                    .evaluate(
                      (node) => (node as HTMLImageElement).naturalWidth,
                    ),
                )
                .toBe(480);
            expect(
              await toolbar
                .getByText(reference.purpose, { exact: true })
                .count(),
            ).toBe(1);
            expect(
              await toolbar
                .locator(
                  'button[aria-label="引用到对话"], a[aria-label="下载"], button[aria-label="复制链接"]',
                )
                .evaluateAll((nodes) =>
                  nodes.map((node) => node.getAttribute('aria-label')),
                ),
            ).toEqual(['引用到对话', '下载', '复制链接']);
            const download = `/api/v1/references/revisions/${reference.revisionId}/download?workspaceId=${workspace}`;
            expect(
              await toolbar
                .getByRole('link', { name: '下载', exact: true })
                .getAttribute('href'),
            ).toBe(download);
            expect(
              await footer
                .getByRole('link', { name: '下载', exact: true })
                .getAttribute('href'),
            ).toBe(download);
            expect(await footer.locator('dl').innerText()).toContain('全公司');
            expect(await footer.locator('dl').innerText()).toContain('发布人');
            const areaBox = (await reading.boundingBox())!;
            const previewBox = (await preview.boundingBox())!;
            expect(areaBox.height).toBeGreaterThan(0);
            const heading = (await toolbar.boundingBox())!;
            const pdf = kind === 'pdf' || kind === 'docx';
            const inset = pdf ? 0 : heading.height;
            expect(Math.abs(previewBox.y - areaBox.y - inset)).toBeLessThan(1);
            if (pdf) {
              expect(
                await toolbar.evaluate(
                  (n) => !!n.closest('[data-document-zoom-scrollport]'),
                ),
              ).toBe(true);
            } else expect(Math.abs(heading.y - areaBox.y)).toBeLessThan(1);
            const available = areaBox.height - inset;
            expect(available).toBeGreaterThan(0);
            expect(previewBox.height).toBeGreaterThanOrEqual(available - 1);
            if (kind !== 'md')
              expect(Math.abs(previewBox.height - available)).toBeLessThan(1);
            if (longPurpose)
              expect(heading.height).toBeGreaterThan(
                (await footer.boundingBox())!.height,
              );
            await captureF3(f.page, `reading-${kind}-page`, { width, theme });
            if (kind === 'md') {
              await toolbar
                .getByRole('button', { name: '更多文件操作', exact: true })
                .click();
              await f.page
                .getByRole('menuitem', { name: '查看源文本', exact: true })
                .waitFor();
              await captureF3(f.page, 'reading-md-source-menu', {
                width,
                theme,
              });
              await f.page
                .getByRole('menuitem', { name: '查看源文本', exact: true })
                .click();
              const source = detail.getByRole('region', {
                name: '源文本',
                exact: true,
              });
              await source
                .getByRole('button', { name: '复制文本', exact: true })
                .waitFor();
              expect(
                await source
                  .getByRole('button', { name: /自动换行|取消换行/ })
                  .count(),
              ).toBe(1);
              await captureF3(f.page, 'reading-md-source', { width, theme });
              await toolbar
                .getByRole('button', { name: '更多文件操作', exact: true })
                .click();
              await f.page
                .getByRole('menuitem', { name: '查看预览', exact: true })
                .click();
              await detail
                .getByRole('heading', { name: '企业资料阅读验收', exact: true })
                .waitFor();
            } else
              expect(
                await toolbar
                  .getByRole('button', { name: '更多文件操作', exact: true })
                  .count(),
              ).toBe(0);
            if (kind === 'docx') {
              const warning = toolbar.getByRole('button', {
                name: '缺失 2 种字体，点击查看',
                exact: true,
              });
              await warning.click();
              const fonts = f.page.getByRole('dialog', {
                name: '缺失的字体',
                exact: true,
              });
              await fonts.waitFor();
              expect(
                await fonts.getByRole('listitem').allTextContents(),
              ).toEqual(['Noto Sans CJK SC', 'Aptos Display Semibold']);
              await captureF3(f.page, 'reading-docx-fonts', { width, theme });
              await fonts
                .getByRole('button', { name: '关闭字体详情', exact: true })
                .click();
            } else
              expect(
                await toolbar
                  .getByRole('button', { name: /缺失 .* 种字体/ })
                  .count(),
              ).toBe(0);
            const nativeFrame = detail.locator('[data-document-zoom-frame]');
            const scroll =
              kind === 'pdf' || kind === 'docx'
                ? nativeFrame.locator('[data-document-zoom-scrollport]')
                : reading;
            await scroll.evaluate((node) => {
              node.scrollTop = node.scrollHeight;
            });
            if (kind === 'pdf' || kind === 'docx') {
              const lastPage = detail.locator(`[data-pdf-page="${pageCount}"]`);
              await lastPage
                .getByText(`Delivery original preview page ${pageCount}`, {
                  exact: true,
                })
                .waitFor();
              await expect
                .poll(() =>
                  lastPage
                    .locator('[data-document-zoom-surface]')
                    .evaluate((node) => (node as HTMLElement).hidden),
                )
                .toBe(false);
              await scroll.evaluate((node) => {
                node.scrollTop = node.scrollHeight;
              });
              const lastPageBox = (await lastPage.boundingBox())!;
              expect((await footer.boundingBox())!.y).toBeGreaterThanOrEqual(
                lastPageBox.y + lastPageBox.height - 1,
              );
              expect(await detail.locator('[data-pdf-page]').count()).toBe(
                pageCount,
              );
            }
            expect(
              (await toolbar.boundingBox())!.y + heading.height,
            ).toBeLessThanOrEqual(areaBox.y + 1);
            const footerBox = (await footer.boundingBox())!;
            expect(footerBox.y).toBeGreaterThanOrEqual(areaBox.y - 1);
            expect(footerBox.y + footerBox.height).toBeLessThanOrEqual(
              areaBox.y + areaBox.height + 1,
            );
            const actions = footer.locator(
              ':scope > [class*="detailActions"] > button, :scope > [class*="detailActions"] > a',
            );
            expect(
              (await actions.allTextContents()).map((label) => label.trim()),
            ).toEqual(['引用到对话', '下载', '复制链接']);
            expect(
              await actions.evaluateAll((nodes) =>
                nodes.map((node) => {
                  const box = node.getBoundingClientRect();
                  const hit = document.elementFromPoint(
                    box.x + box.width / 2,
                    box.y + box.height / 2,
                  );
                  return hit !== null && node.contains(hit);
                }),
              ),
            ).toEqual([true, true, true]);
            const styles = await actions.evaluateAll((nodes) =>
              nodes.map((node) => {
                const style = getComputedStyle(node);
                return {
                  background: style.backgroundColor,
                  border: style.borderTopWidth,
                  height: node.getBoundingClientRect().height,
                };
              }),
            );
            expect(styles[0]).toEqual(pixelGeometry(styles[1]));
            expect(styles[1]).toEqual(pixelGeometry(styles[2]));
            expect(parseFloat(styles[0]!.border)).toBeGreaterThan(0);
            await captureF3(f.page, `reading-${kind}-footer`, { width, theme });
            if (kind === 'pdf' || kind === 'docx') {
              const height = styles[0]!.height;
              await nativeFrame
                .getByRole('button', { name: '选择缩放比例', exact: true })
                .press('Enter');
              await f.page
                .getByRole('menuitem', { name: '150%', exact: true })
                .click();
              await expect
                .poll(() => nativeFrame.getAttribute('data-document-zoom-mode'))
                .toBe('fixed');
              await scroll.evaluate((node) => {
                node.scrollTop = node.scrollHeight;
              });
              expect(
                Math.abs(
                  (await actions.first().boundingBox())!.height - height,
                ),
              ).toBeLessThan(1);
              await captureF3(f.page, `reading-${kind}-zoomed-footer`, {
                width,
                theme,
              });
            }
            await footer
              .getByRole('button', { name: '引用到对话', exact: true })
              .click();
            await f.page
              .getByRole('button', {
                name: `移除资料 ${reference.fileName}`,
                exact: true,
              })
              .waitFor();
            expect(f.materials.selections).toEqual([reference.revisionId]);
            expect(await input.inputValue()).toBe('阅读企业资料时保留草稿');
            expect(f.state.messageInputs).toEqual([]);
          } finally {
            await f.close();
          }
        },
        30000,
      );

  it('MET247 F3.2 deliverable row and detail mount publication dialog and refreshed exact publication view', async () => {
    const f = await materialFixture();
    try {
      const reference = f.materials.references[0]!;
      reference.publication!.origin = 'file';
      const file: WorkbenchDeliverable = {
        ...catalogFile(9800, { fileName: reference.fileName }),
        origin: 'user-upload',
        sources: [
          {
            sessionId: A,
            sessionTitle: '研究任务 A',
            employeeAssignmentId: id(7),
            employeeInstanceId: id(7),
            employeeName: 'Rice',
          },
        ],
        favorite: false,
        canPublishReference: true,
        publication: null,
      };
      f.state.workbenchFiles.push(file);
      const writes: { body: Record<string, unknown>; viewer?: string }[] = [];
      await f.page.route('**/api/v1/workbench/files?*', (route) => {
        if (
          new URL(route.request().url()).searchParams.get('view') !==
          'deliverables'
        )
          return route.fallback();
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            viewerId: user,
            files: [file],
            employees: [{ id: id(7), name: 'Rice' }],
            nextCursor: null,
            quotableFileIds: [file.objectId],
          }),
        });
      });
      await f.page.route('**/api/v1/references/publications', (route) => {
        if (route.request().method() !== 'POST') return route.fallback();
        writes.push({
          body: route.request().postDataJSON(),
          viewer: route.request().headers()['x-allrice-expected-viewer-id'],
        });
        file.publication = {
          sourceId: reference.sourceId,
          revisionId: reference.revisionId,
          audience: { scope: 'personal', departmentIds: [] },
        };
        reference.publication!.audience = file.publication.audience;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            sourceId: reference.sourceId,
            revisionId: reference.revisionId,
          }),
        });
      });
      await f.page
        .locator('header')
        .getByRole('button', { name: '交付成果', exact: true })
        .click();
      const directory = f.panel.getByRole('region', {
        name: '交付成果',
        exact: true,
      });
      await directory
        .getByRole('button', { name: `文件选项 ${file.fileName}`, exact: true })
        .click();
      await f.page
        .getByRole('menuitem', { name: '添加为企业资料', exact: true })
        .click();
      const dialog = f.page.getByRole('dialog', {
        name: '添加为企业资料',
        exact: true,
      });
      await dialog.getByText(file.fileName, { exact: true }).waitFor();
      expect(
        await dialog
          .getByRole('radio', { name: '仅自己', exact: true })
          .isChecked(),
      ).toBe(true);
      await captureF3(f.page, 'publish-row');
      await dialog.getByRole('button', { name: '取消', exact: true }).click();
      await directory
        .getByRole('button', { name: file.fileName, exact: true })
        .click();
      await f.panel
        .getByRole('button', { name: '添加为企业资料', exact: true })
        .first()
        .click();
      await dialog
        .getByRole('textbox', { name: '用途', exact: true })
        .fill('本次交付资料');
      await captureF3(f.page, 'publish');
      await dialog.getByRole('button', { name: '确认', exact: true }).click();
      await f.panel
        .getByText('已添加为企业资料 · 仅自己', { exact: true })
        .waitFor();
      expect(writes).toEqual([
        {
          viewer: user,
          body: {
            workspaceId: workspace,
            origin: 'file',
            objectId: file.objectId,
            audience: { scope: 'personal', departmentIds: [] },
            purpose: '本次交付资料',
            requestId: expect.any(String),
          },
        },
      ]);
      expect(
        await f.panel
          .getByRole('button', { name: '已添加为企业资料', exact: true })
          .first()
          .isDisabled(),
      ).toBe(true);
      await captureF3(f.page, 'published-banner');
      await f.panel
        .getByRole('button', { name: '查看 ›', exact: true })
        .click();
      await f.panel
        .getByRole('region', { name: '企业资料', exact: true })
        .getByRole('heading', { name: '资料原文', exact: true })
        .waitFor();
      expect(f.materials.reads.at(-1)).toBe(reference.revisionId);
      expect(f.materials.queries.at(-1)?.get('sourceId')).toBe(
        reference.sourceId,
      );
    } finally {
      await f.close();
    }
  }, 30000);

  it('MET247 F3.2 material callbacks mount upload and precise owner management but hide management from another publisher', async () => {
    const f = await materialFixture();
    try {
      const [owned, colleague, file] = f.materials.references;
      colleague!.publication!.publisherId = id(9890);
      colleague!.publication!.publisherName = '其他发布人';
      file!.publication!.origin = 'file';
      await f.page
        .locator('header')
        .getByRole('button', { name: '企业资料', exact: true })
        .click();
      const panel = f.panel.getByRole('region', {
        name: '企业资料',
        exact: true,
      });
      await panel.getByRole('button', { name: '上传', exact: true }).click();
      const upload = f.page.getByRole('dialog', {
        name: '上传企业资料',
        exact: true,
      });
      await upload
        .getByRole('button', { name: '选择文件', exact: true })
        .waitFor();
      expect(
        await upload
          .getByRole('radio', { name: '仅自己', exact: true })
          .isChecked(),
      ).toBe(true);
      expect(
        await upload
          .getByRole('button', { name: '发布', exact: true })
          .isDisabled(),
      ).toBe(true);
      await captureF3(f.page, 'upload');
      await upload.getByRole('button', { name: '取消', exact: true }).click();
      for (const [reference, action, title] of [
        [owned!, '编辑资料', '编辑资料'],
        [owned!, '删除资料', '删除这份企业资料？'],
        [file!, '撤销资料', '撤销这份企业资料？'],
      ] as const) {
        await panel
          .getByRole('button', {
            name: `资料选项 ${reference.fileName}`,
            exact: true,
          })
          .click();
        await f.page
          .getByRole('menuitem', { name: action, exact: true })
          .click();
        const dialog = f.page.getByRole('dialog', { name: title, exact: true });
        await dialog.waitFor();
        if (action === '编辑资料')
          expect(
            await dialog
              .getByRole('radio', { name: '全公司', exact: true })
              .isChecked(),
          ).toBe(true);
        else expect(await dialog.textContent()).toContain(reference.fileName);
        if (action === '删除资料')
          expect(
            await dialog
              .getByRole('link', { name: '先下载', exact: true })
              .getAttribute('href'),
          ).toContain(`/references/revisions/${reference.revisionId}/download`);
        await captureF3(
          f.page,
          action === '编辑资料'
            ? 'update-scope'
            : action === '撤销资料'
              ? 'revoke'
              : 'delete',
        );
        await dialog.getByRole('button', { name: '取消', exact: true }).click();
      }
      await panel
        .getByRole('button', {
          name: `资料选项 ${colleague!.fileName}`,
          exact: true,
        })
        .click();
      // The popup is portalled. Wait for it before taking the complete action list.
      await f.page
        .getByRole('menuitem', { name: '下载', exact: true })
        .waitFor();
      expect(await f.page.getByRole('menuitem').allTextContents()).toEqual([
        '下载',
        '复制链接',
      ]);
      await f.page.keyboard.press('Escape');
      await panel
        .getByRole('button', { name: colleague!.fileName, exact: true })
        .click();
      await panel
        .getByRole('heading', { name: '资料原文', exact: true })
        .waitFor();
      expect(
        await panel
          .getByRole('button', { name: /^(编辑资料|撤销资料|删除资料)$/ })
          .count(),
      ).toBe(0);
      expect(
        await panel.getByText('管理（只有你能看到）', { exact: true }).count(),
      ).toBe(0);
    } finally {
      await f.close();
    }
  }, 30000);

  for (const theme of ['light', 'dark'] as const)
    for (const width of [1440, 390]) {
      it(`MET247 personal directory, actions and recoverable preview at ${width}px ${theme}`, async () => {
        const f = await fixture({ width, appearance: theme, employeeCount: 2 });
        const reviewDir = process.env.ALLRICE_DELIVERABLES_REVIEW_DIR;
        const capture = async (state: string) => {
          if (!reviewDir) return;
          const { mkdir } = await import('node:fs/promises');
          await mkdir(reviewDir, { recursive: true });
          await f.page.screenshot({
            path: join(reviewDir, `${width}-${theme}-${state}.png`),
            animations: 'disabled',
          });
        };
        try {
          await f.page.setViewportSize({
            width,
            height: width === 1440 ? 1000 : 844,
          });
          const business = catalogFile(9500, {
            fileName: '选题说明.md',
            category: 'artifact',
          });
          const upload = catalogFile(9501, { fileName: '我上传的原件.txt' });
          const image = catalogFile(9502, {
            fileName: '示意图.png',
            mediaType: 'image/png',
          });
          f.state.workbenchFiles.push(business, upload, image);
          f.state.favoriteIds.add(`${user}/${workspace}/${business.objectId}`);
          const input = f.page.getByRole('textbox', { name: /给 .* 的消息/ });
          await input.fill('检查文件期间保留这段草稿');
          await f.page
            .locator('header')
            .getByRole('button', { name: '交付成果', exact: true })
            .click();
          const directory = f.panel.getByRole('region', {
            name: '交付成果',
            exact: true,
          });
          const employee = directory.getByRole('combobox', {
            name: '按员工筛选',
          });
          await expect.poll(() => employee.inputValue()).toBe(id(7));
          await directory
            .getByRole('button', { name: upload.fileName, exact: true })
            .waitFor();
          expect(
            await directory
              .getByRole('tablist', { name: '文件类型' })
              .getByRole('tab')
              .allTextContents(),
          ).toEqual(['全部', '员工交付', '我的上传', '我的收藏']);
          await employee.selectOption(id(17));
          await directory
            .getByText('还没有交付成果', { exact: true })
            .waitFor();
          await employee.selectOption(id(7));
          await directory
            .getByRole('button', { name: upload.fileName, exact: true })
            .waitFor();
          if (width === 390) {
            const filterBox = (await employee.boundingBox())!;
            const searchBox = (await directory
              .getByRole('searchbox', { name: '查找文件' })
              .locator('..')
              .boundingBox())!;
            expect(
              Math.abs(
                filterBox.y +
                  filterBox.height / 2 -
                  searchBox.y -
                  searchBox.height / 2,
              ),
            ).toBeLessThanOrEqual(0.5);
          }
          expect(
            await employee
              .locator('option')
              .evaluateAll((nodes) =>
                nodes.map((node) => (node as HTMLOptionElement).value),
              ),
          ).toEqual(['', id(7), id(17)]);
          await employee.click();
          await capture('employee-filter-all-first');
          await employee.selectOption(id(7));
          expect(await f.panel.isVisible()).toBe(true);
          await capture('deliverables');
          await directory
            .getByRole('tab', { name: '员工交付', exact: true })
            .click();
          await expect.poll(() => directory.locator('article').count()).toBe(1);
          await directory
            .getByRole('tab', { name: '我的上传', exact: true })
            .click();
          await expect.poll(() => directory.locator('article').count()).toBe(2);
          await employee.selectOption('');
          await expect
            .poll(() => f.state.deliverableRequests.at(-1)?.employeeInstanceId)
            .toBeUndefined();
          await directory
            .getByRole('tab', { name: '全部', exact: true })
            .click();
          const row = directory.locator(`[data-file-id="${upload.objectId}"]`);
          await row
            .getByRole('button', {
              name: `文件选项 ${upload.fileName}`,
              exact: true,
            })
            .click();
          await f.page.getByRole('menu').waitFor();
          expect(await f.page.getByRole('menuitem').allTextContents()).toEqual([
            '下载',
            '收藏',
          ]);
          await capture('deliverables-menu');
          const menuDownloadPath = `/api/v1/workbench/files/${upload.objectId}/download?workspaceId=${workspace}`;
          downloadFixtures.set(menuDownloadPath, {
            fileName: upload.fileName,
            body: '本人上传的原始文件字节',
          });
          const menuDownload = f.page.waitForEvent('download');
          await f.page
            .getByRole('menuitem', { name: '下载', exact: true })
            .click();
          const menuDownloaded = await menuDownload;
          expect(menuDownloaded.suggestedFilename()).toBe(upload.fileName);
          expect(await readFile((await menuDownloaded.path())!, 'utf8')).toBe(
            '本人上传的原始文件字节',
          );
          downloadFixtures.delete(menuDownloadPath);
          await row
            .getByRole('button', {
              name: `文件选项 ${upload.fileName}`,
              exact: true,
            })
            .click();
          await f.page
            .getByRole('menuitem', { name: '收藏', exact: true })
            .click();
          await row.getByLabel('已收藏', { exact: true }).waitFor();
          const colleague = catalogFile(9503, {
            fileName: '另一位员工的交付.md',
            category: 'artifact',
            sessionIds: [B],
          });
          f.state.sessionEdits.set(B, {
            employeeAssignmentId: id(17),
            employeeName: 'Office 文档助手',
          });
          f.state.workbenchFiles.push(colleague);
          f.state.favoriteIds.add(`${user}/${workspace}/${colleague.objectId}`);
          await employee.selectOption(id(7));
          await directory
            .getByRole('tab', { name: '我的收藏', exact: true })
            .click();
          await expect.poll(() => directory.locator('article').count()).toBe(3);
          expect(await employee.isDisabled()).toBe(true);
          expect(await employee.inputValue()).toBe('');
          expect(
            f.state.deliverableRequests.at(-1)?.employeeInstanceId,
          ).toBeUndefined();
          await directory
            .getByRole('button', { name: colleague.fileName, exact: true })
            .waitFor();
          await capture('favorites');
          const businessRow = directory.locator(
            `[data-file-id="${business.objectId}"]`,
          );
          await businessRow
            .getByRole('button', {
              name: `文件选项 ${business.fileName}`,
              exact: true,
            })
            .click();
          await f.page.getByRole('menu').waitFor();
          expect(await f.page.getByRole('menuitem').allTextContents()).toEqual([
            '下载',
            '取消收藏',
          ]);
          await capture('favorites-menu');
          await f.page
            .getByRole('menuitem', { name: '取消收藏', exact: true })
            .click();
          await expect.poll(() => directory.locator('article').count()).toBe(2);
          await directory
            .getByRole('tab', { name: '全部', exact: true })
            .click();
          expect(await employee.isEnabled()).toBe(true);
          expect(await employee.inputValue()).toBe(id(7));
          await row
            .getByRole('button', { name: upload.fileName, exact: true })
            .waitFor();
          expect(
            await directory
              .locator(`[data-file-id="${image.objectId}"]`)
              .getByRole('button', {
                name: `引用到对话 ${image.fileName}`,
                exact: true,
              })
              .isDisabled(),
          ).toBe(true);
          await row
            .getByRole('button', { name: upload.fileName, exact: true })
            .click();
          const toolbar = f.panel.locator(
            'header[aria-label="文件操作"]:visible',
          );
          await toolbar
            .getByRole('button', { name: '引用到对话', exact: true })
            .waitFor();
          expect(
            await f.panel
              .getByRole('button', { name: '复制链接', exact: true })
              .count(),
          ).toBe(0);
          expect(
            await f.panel.locator('dl:visible dt').allTextContents(),
          ).toEqual(['我的上传', '来自对话']);
          await capture('upload-detail');
          const headerDownload = toolbar.getByRole('link', {
            name: '下载',
            exact: true,
          });
          const headerDownloadUrl = new URL(
            (await headerDownload.getAttribute('href'))!,
            f.page.url(),
          );
          const headerDownloadPath =
            headerDownloadUrl.pathname + headerDownloadUrl.search;
          downloadFixtures.set(headerDownloadPath, {
            fileName: upload.fileName,
            body: '本人上传的原始文件字节',
          });
          const actualDownload = f.page.waitForEvent('download');
          await headerDownload.click();
          const downloaded = await actualDownload;
          expect(downloaded.suggestedFilename()).toBe(upload.fileName);
          expect(await readFile((await downloaded.path())!, 'utf8')).toBe(
            '本人上传的原始文件字节',
          );
          downloadFixtures.delete(headerDownloadPath);
          await f.panel
            .getByRole('button', { name: '‹ 交付成果', exact: true })
            .click();
          f.state.filePreviewStatus = 503;
          await directory
            .getByRole('button', { name: business.fileName, exact: true })
            .click();
          const failure = f.panel
            .getByRole('alert')
            .filter({ hasText: '预览加载失败' });
          const retry = await expectPreviewFailureBelowToolbar(failure);
          await capture('preview-error');
          const errorFooter = f.panel.locator('footer:visible');
          await errorFooter.scrollIntoViewIfNeeded();
          const errorFooterBox = (await errorFooter.boundingBox())!;
          const errorArea = f.panel.locator(
            '[class*="deliveryReadingArea"]:visible',
          );
          const errorAreaBox = (await errorArea.boundingBox())!;
          expect(errorFooterBox.y).toBeGreaterThanOrEqual(errorAreaBox.y - 1);
          expect(errorFooterBox.y + errorFooterBox.height).toBeLessThanOrEqual(
            errorAreaBox.y + errorAreaBox.height + 1,
          );
          await capture('preview-error-footer');
          await errorArea.evaluate((node) => {
            node.scrollTop = 0;
          });
          const failedPreviewReads = f.state.workbenchPreviewReads;
          f.state.filePreviewStatus = 200;
          await retry.click();
          await failure.waitFor({ state: 'hidden' });
          await f.panel
            .getByRole('heading', { name: '上传的文件', exact: true })
            .waitFor();
          await expect
            .poll(() => f.state.workbenchPreviewReads)
            .toBe(failedPreviewReads + 1);
          expect(await f.panel.getByRole('alert').count()).toBe(0);
          expect(
            await f.panel.locator('dl:visible dt').allTextContents(),
          ).toEqual(['员工交付', '来自对话']);
          const readingArea = f.panel.locator(
            '[class*="deliveryReadingArea"]:visible',
          );
          const previewBox = (await f.panel
            .locator('[class*="deliveryPreview"]:visible')
            .boundingBox())!;
          const areaBox = (await readingArea.boundingBox())!;
          const heading = (await readingArea
            .locator('header[aria-label="文件操作"]')
            .boundingBox())!;
          expect(Math.abs(heading.y - areaBox.y)).toBeLessThan(1);
          expect(
            Math.abs(previewBox.y - heading.y - heading.height),
          ).toBeLessThan(1);
          // The approved canvas keeps short text natural after recovering,
          // with its actions immediately below instead of a full-height gap.
          expect(previewBox.height).toBeGreaterThan(0);
          expect(previewBox.height).toBeLessThan(areaBox.height);
          const recoveredFooter = (await f.panel
            .locator('footer:visible')
            .boundingBox())!;
          expect(
            Math.abs(recoveredFooter.y - previewBox.y - previewBox.height),
          ).toBeLessThan(1);
          expect(
            recoveredFooter.y + recoveredFooter.height,
          ).toBeLessThanOrEqual(areaBox.y + areaBox.height);
          await capture('artifact-detail');
          expect(
            await toolbar
              .getByRole('button', { name: /缺失 .* 种字体/ })
              .count(),
          ).toBe(0);
          await f.panel
            .getByRole('button', { name: '‹ 交付成果', exact: true })
            .click();
          const fontFile = catalogFile(9560, {
            fileName: '字体预览.docx',
            category: 'artifact',
          });
          f.state.workbenchFiles.push(fontFile);
          f.state.filePreview = {
            kind: 'download_only',
            reason: '文档转换暂不可用，请重试预览或下载查看。',
            retryable: true,
          };
          await f.page.evaluate(() =>
            window.dispatchEvent(new Event('allrice:workbench-files-changed')),
          );
          await directory
            .getByRole('button', { name: fontFile.fileName, exact: true })
            .click();
          await f.panel
            .getByText('文档转换暂不可用，请重试预览或下载查看。', {
              exact: true,
            })
            .waitFor();
          f.state.filePreview = deliverablePdf([
            'Noto Sans CJK SC',
            'Aptos Display Semibold',
          ]);
          await f.panel
            .getByRole('button', { name: '重新加载', exact: true })
            .click();
          const warning = toolbar.getByRole('button', {
            name: '缺失 2 种字体，点击查看',
            exact: true,
          });
          await warning.waitFor();
          await f.panel
            .locator(`[data-document-id="${fontFile.objectId}"]:visible`)
            .getByText('Delivery original preview', { exact: true })
            .waitFor({ timeout: 15000 });
          await capture('artifact-font-warning');
          const warningColor = await warning.evaluate(
            (node) => getComputedStyle(node).color,
          );
          await warning.hover();
          expect(
            await warning.evaluate((node) => getComputedStyle(node).color),
          ).toBe(warningColor);
          await warning.click();
          expect(
            await warning.evaluate((node) => getComputedStyle(node).color),
          ).toBe(warningColor);
          const fonts = f.page.getByRole('dialog', {
            name: '缺失的字体',
            exact: true,
          });
          await fonts.waitFor();
          expect(await fonts.getByRole('listitem').allTextContents()).toEqual([
            'Noto Sans CJK SC',
            'Aptos Display Semibold',
          ]);
          expect(await fonts.innerText()).toContain(
            '本次预览无法使用以下字体，预览中的文字和排版可能与原文档不同。',
          );
          const box = await fonts.boundingBox();
          expect(box!.x).toBeGreaterThanOrEqual(0);
          expect(box!.x + box!.width).toBeLessThanOrEqual(width);
          await capture('artifact-fonts-open');
          const previewNode = (await f.panel
            .locator(`[data-document-id="${fontFile.objectId}"]:visible`)
            .getByText('Delivery original preview', { exact: true })
            .elementHandle())!;
          const previewReads = f.state.workbenchPreviewReads;
          f.state.favoriteIds.add(`${user}/${workspace}/${fontFile.objectId}`);
          await f.page.evaluate(() =>
            window.dispatchEvent(new Event('allrice:workbench-files-changed')),
          );
          await toolbar
            .getByRole('button', { name: '取消收藏', exact: true })
            .waitFor();
          expect(await previewNode.evaluate((node) => node.isConnected)).toBe(
            true,
          );
          expect(f.state.workbenchPreviewReads).toBe(previewReads);
          expect(await fonts.isVisible()).toBe(true);
          await fonts
            .getByRole('button', { name: '关闭字体详情', exact: true })
            .click();
          expect(
            await warning.evaluate((node) => document.activeElement === node),
          ).toBe(true);
          const star = toolbar.getByRole('button', {
            name: '取消收藏',
            exact: true,
          });
          const favoriteColor = await star.evaluate(
            (node) => getComputedStyle(node).color,
          );
          await star.hover();
          expect(
            await star.evaluate((node) => getComputedStyle(node).color),
          ).toBe(favoriteColor);
          await f.page
            .getByRole('tooltip', { name: '取消收藏', exact: true })
            .waitFor();
          const filled = await star
            .locator('svg path')
            .evaluate((node) => getComputedStyle(node).fill);
          expect(filled).not.toBe('none');
          await capture('favorite-hover');
          await star.click();
          await toolbar
            .getByRole('button', { name: '收藏', exact: true })
            .waitFor();
          expect(await previewNode.evaluate((node) => node.isConnected)).toBe(
            true,
          );
          expect(f.state.workbenchPreviewReads).toBe(previewReads);
          await warning.click();
          await fonts.waitFor();
          await f.page.keyboard.press('Escape');
          expect(await fonts.count()).toBe(0);
          expect(
            await warning.evaluate((node) => document.activeElement === node),
          ).toBe(true);
          await warning.click();
          await fonts.waitFor();
          await toolbar
            .getByRole('link', { name: '下载', exact: true })
            .focus();
          expect(await fonts.count()).toBe(0);
          await warning.click();
          await fonts.waitFor();
          await toolbar.getByText(fontFile.fileName, { exact: true }).click();
          expect(await fonts.count()).toBe(0);
          await f.panel
            .getByRole('button', { name: '‹ 交付成果', exact: true })
            .click();
          const singleFontFile = catalogFile(9561, {
            fileName: '单字体上传.docx',
          });
          f.state.workbenchFiles.push(singleFontFile);
          f.state.filePreview = deliverablePdf(['Noto Sans CJK SC']);
          await f.page.evaluate(() =>
            window.dispatchEvent(new Event('allrice:workbench-files-changed')),
          );
          await directory
            .getByRole('button', { name: singleFontFile.fileName, exact: true })
            .click();
          await toolbar
            .getByRole('button', {
              name: '缺失 1 种字体，点击查看',
              exact: true,
            })
            .waitFor();
          await f.panel
            .getByRole('button', { name: '‹ 交付成果', exact: true })
            .click();
          const noFontsFile = catalogFile(9562, { fileName: '无缺字.pdf' });
          f.state.workbenchFiles.push(noFontsFile);
          f.state.filePreview = deliverablePdf([]);
          await f.page.evaluate(() =>
            window.dispatchEvent(new Event('allrice:workbench-files-changed')),
          );
          await directory
            .getByRole('button', { name: noFontsFile.fileName, exact: true })
            .click();
          await f.panel
            .locator(`[data-document-id="${noFontsFile.objectId}"]:visible`)
            .getByText('Delivery original preview', { exact: true })
            .waitFor();
          expect(
            await toolbar
              .getByRole('button', { name: /缺失 .* 种字体/ })
              .count(),
          ).toBe(0);
          expect(await fonts.count()).toBe(0);
          await f.panel
            .getByRole('button', { name: '‹ 交付成果', exact: true })
            .click();
          f.state.workbenchFiles.push(
            ...[
              '报告.docx',
              '数据.xlsx',
              '文档.pdf',
              '图片.jpg',
              '附件.bin',
            ].map((fileName, n) => catalogFile(9550 + n, { fileName })),
          );
          await f.page.evaluate(() =>
            window.dispatchEvent(new Event('allrice:workbench-files-changed')),
          );
          for (const name of [
            '报告.docx',
            '数据.xlsx',
            '文档.pdf',
            '图片.jpg',
            '附件.bin',
          ])
            await directory
              .getByRole('button', { name, exact: true })
              .waitFor();
          await capture('file-types');
          f.state.filePreview = {
            kind: 'download_only',
            reason: '此文件格式暂不支持预览，请下载查看。',
          };
          await directory
            .getByRole('button', { name: '附件.bin', exact: true })
            .click();
          await f.panel
            .getByText('此文件格式暂不支持预览，请下载查看。', { exact: true })
            .waitFor();
          expect(
            await f.panel
              .getByRole('button', { name: '重新加载', exact: true })
              .count(),
          ).toBe(0);
          await f.panel
            .getByRole('button', { name: '‹ 交付成果', exact: true })
            .click();
          f.state.filePreview = {
            kind: 'text',
            mediaType: 'text/markdown',
            text: '# 上传的文件',
          };
          await directory
            .getByRole('button', { name: business.fileName, exact: true })
            .click();
          expect(await input.inputValue()).toBe('检查文件期间保留这段草稿');
          await toolbar
            .getByRole('button', { name: '引用到对话', exact: true })
            .click();
          await expect
            .poll(() => f.state.workbenchReferenceUses)
            .toEqual([business.objectId]);
          expect(f.state.messageInputs).toEqual([]);
          const removeReference = f.page.getByRole('button', {
            name: `移除资料 ${business.fileName} v1`,
            exact: true,
          });
          await removeReference.waitFor();
          const referenceContrast = await removeReference
            .locator('..')
            .evaluate((chip) => {
              const rgba = (color: string) =>
                color.match(/[\d.]+/g)!.map(Number);
              const layers: number[][] = [];
              for (
                let node: Element | null = chip;
                node;
                node = node.parentElement
              ) {
                const layer = rgba(getComputedStyle(node).backgroundColor);
                layers.push(layer);
                if ((layer[3] ?? 1) === 1) break;
              }
              const background = layers
                .reverse()
                .reduce(
                  (back, front) =>
                    back.map(
                      (channel, i) =>
                        front[i]! * (front[3] ?? 1) +
                        channel * (1 - (front[3] ?? 1)),
                    ),
                  [255, 255, 255],
                );
              const luminance = (color: number[]) =>
                color
                  .slice(0, 3)
                  .map((channel) => {
                    const c = channel / 255;
                    return c <= 0.04045
                      ? c / 12.92
                      : ((c + 0.055) / 1.055) ** 2.4;
                  })
                  .reduce(
                    (sum, channel, i) =>
                      sum + channel * [0.2126, 0.7152, 0.0722][i]!,
                    0,
                  );
              return [...chip.children].map((node) => {
                const foreground = rgba(getComputedStyle(node).color);
                const painted = background.map(
                  (channel, i) =>
                    foreground[i]! * (foreground[3] ?? 1) +
                    channel * (1 - (foreground[3] ?? 1)),
                );
                const [light, dark] = [
                  luminance(painted),
                  luminance(background),
                ].sort((a, b) => b - a);
                return (light! + 0.05) / (dark! + 0.05);
              });
            });
          for (const contrast of referenceContrast)
            expect(contrast).toBeGreaterThanOrEqual(4.5);
          expect(
            await f.page.getByText('已引用文件。', { exact: true }).count(),
          ).toBe(0);
          await capture('reference-attached-no-notice');
          expect(await input.inputValue()).toBe('检查文件期间保留这段草稿');
          expect(
            await f.page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
          ).toBe(true);
        } finally {
          await f.close();
        }
      }, 30000);
    }

  for (const appearance of ['light', 'dark'] as const)
    for (const width of [1440, 390])
      it(`MET247 Markdown paper keeps code readable at ${width}px ${appearance}`, async () => {
        const f = await fixture({ width, appearance });
        try {
          const file = catalogFile(9692, { fileName: '代码示例.md' });
          f.state.workbenchFiles.push(file);
          f.state.filePreview = {
            kind: 'text',
            mediaType: 'text/markdown',
            text: '行内 `inline_value`\n\n```\nplain_value\n```\n\n```js\nconst total = 28;\n```',
          };
          await f.page
            .locator('header')
            .getByRole('button', { name: '交付成果', exact: true })
            .click();
          await f.panel
            .getByRole('region', { name: '交付成果', exact: true })
            .getByRole('button', { name: file.fileName, exact: true })
            .click();
          const body = f.panel
            .locator(`[data-document-id="${file.objectId}"]:visible`)
            .getByRole('region', { name: '文件正文', exact: true });
          await body.getByText('inline_value', { exact: true }).waitFor();
          await body.locator('pre').nth(1).waitFor();
          const contrasts = await body.evaluate((root) => {
            const rgb = (value: string) =>
              (value.match(/[\d.]+/g) ?? []).map(Number);
            const luminance = (color: number[]) =>
              color.slice(0, 3).reduce((sum, channel, i) => {
                const value = channel / 255;
                return (
                  sum +
                  (value <= 0.04045
                    ? value / 12.92
                    : ((value + 0.055) / 1.055) ** 2.4) *
                    [0.2126, 0.7152, 0.0722][i]!
                );
              }, 0);
            return [...root.querySelectorAll('code, pre span, button')]
              .filter((n) => n.textContent?.trim())
              .map((n) => {
                let parent: Element | null = n;
                let background = [255, 255, 255];
                while (parent) {
                  const color = rgb(getComputedStyle(parent).backgroundColor);
                  if ((color[3] ?? 1) === 1) {
                    background = color;
                    break;
                  }
                  parent = parent.parentElement;
                }
                const [light, dark] = [
                  luminance(rgb(getComputedStyle(n).color)),
                  luminance(background),
                ].sort((a, b) => b - a);
                return {
                  text: n.textContent,
                  ratio: (light! + 0.05) / (dark! + 0.05),
                };
              });
          });
          expect(contrasts.length).toBeGreaterThanOrEqual(3);
          for (const value of contrasts)
            expect(value.ratio, value.text ?? '').toBeGreaterThanOrEqual(4.5);
          expect(f.errors).toEqual([]);
        } finally {
          await f.close();
        }
      }, 30000);

  for (const appearance of ['light', 'dark'] as const)
    for (const width of [1440, 390])
      it.each(['txt-short', 'txt-long', 'json', 'md'] as const)(
        `MET247 approved canvas keeps text natural and footer adjacent for %s at ${width}px ${appearance}`,
        async (kind) => {
          const f = await fixture({ width, appearance });
          try {
            const file = catalogFile(9691, {
              fileName: `自然高度.${kind.startsWith('txt') ? 'txt' : kind}`,
            });
            f.state.workbenchFiles.push(file);
            const text =
              kind === 'txt-long'
                ? Array.from(
                    { length: 180 },
                    (_, n) => `第 ${n + 1} 行经营记录`,
                  ).join('\n')
                : kind === 'json'
                  ? JSON.stringify({ status: 'ready', total: 28 }, null, 2)
                  : kind === 'md'
                    ? '# 经营记录\n\n本周新增客户 **28 家**。'
                    : '经营记录\n新增客户：28 家\n交付完成率：96%';
            f.state.filePreview = {
              kind: 'text',
              mediaType:
                kind === 'md'
                  ? 'text/markdown'
                  : kind === 'json'
                    ? 'application/json'
                    : 'text/plain',
              text,
            };
            await f.page
              .locator('header')
              .getByRole('button', { name: '交付成果', exact: true })
              .click();
            await f.panel
              .getByRole('region', { name: '交付成果', exact: true })
              .getByRole('button', { name: file.fileName, exact: true })
              .click();
            const detail = f.panel.locator(
              `[data-document-id="${file.objectId}"]:visible`,
            );
            const reading = detail.locator('[class*="deliveryReadingArea"]');
            const preview = reading.locator('[class*="deliveryPreview"]');
            const footer = detail.locator('footer');
            const body = preview.getByRole('region', {
              name: '文件正文',
              exact: true,
            });
            await body.waitFor();
            if (kind === 'md')
              await body
                .getByRole('heading', { name: '经营记录', exact: true })
                .waitFor();
            else
              await body
                .getByRole('button', { name: '复制文本', exact: true })
                .waitFor();
            const areaBox = (await reading.boundingBox())!;
            const contentBox = (await preview.boundingBox())!;
            const footerBox = (await footer.boundingBox())!;
            expect(
              Math.abs(footerBox.y - contentBox.y - contentBox.height),
            ).toBeLessThan(1);
            expect(
              await preview.evaluate(
                (n) => getComputedStyle(n).backgroundColor,
              ),
            ).toBe(
              kind === 'md'
                ? appearance === 'dark'
                  ? 'rgb(15, 15, 15)'
                  : 'rgb(245, 245, 245)'
                : 'rgba(0, 0, 0, 0)',
            );
            if (kind === 'md') {
              expect(
                await body.evaluate((n) => getComputedStyle(n).backgroundColor),
              ).toBe('rgb(255, 255, 255)');
              // CSS Color 4 serializes a mixture as color(srgb ...). Require
              // the exact original RGBA bytes in both themes, including alpha.
              expect(
                await body.evaluate((n) => {
                  const swatch = document
                    .createElement('canvas')
                    .getContext('2d')!;
                  // Check rendered Markdown as well as its paper container.
                  return [
                    n,
                    n.querySelector('h1')!,
                    n.querySelector('p')!,
                    n.querySelector('strong')!,
                  ].map((element) => {
                    swatch.clearRect(0, 0, 1, 1);
                    swatch.fillStyle = getComputedStyle(element).color;
                    swatch.fillRect(0, 0, 1, 1);
                    return [...swatch.getImageData(0, 0, 1, 1).data];
                  });
                }),
              ).toEqual(Array(4).fill([32, 36, 43, 255]));
            }
            if (kind === 'txt-long') {
              expect(contentBox.height).toBeGreaterThan(areaBox.height);
              await f.page.mouse.move(
                areaBox.x + areaBox.width / 2,
                areaBox.y + 100,
              );
              await f.page.mouse.wheel(0, 20000);
              await expect
                .poll(async () => {
                  const box = (await footer.boundingBox())!;
                  return (
                    box.y >= areaBox.y - 1 &&
                    box.y + box.height <= areaBox.y + areaBox.height + 1
                  );
                })
                .toBe(true);
            } else {
              expect(contentBox.height).toBeLessThan(areaBox.height / 2);
              expect(footerBox.y + footerBox.height).toBeLessThanOrEqual(
                areaBox.y + areaBox.height,
              );
            }
            for (const name of ['引用到对话', '下载', '收藏'])
              expect(
                await footer
                  .getByRole('button', { name, exact: true })
                  .evaluate((n) => {
                    const r = n.getBoundingClientRect();
                    return n.contains(
                      document.elementFromPoint(
                        r.x + r.width / 2,
                        r.y + r.height / 2,
                      ),
                    );
                  }),
              ).toBe(true);
            if (kind === 'md') {
              await detail
                .getByRole('button', { name: '更多文件操作', exact: true })
                .click();
              await f.page
                .getByRole('menuitem', { name: '查看源文本', exact: true })
                .click();
              await preview
                .getByRole('region', { name: '源文本', exact: true })
                .waitFor();
              expect(
                await preview.evaluate(
                  (n) => getComputedStyle(n).backgroundColor,
                ),
              ).toBe('rgba(0, 0, 0, 0)');
              expect(
                await preview
                  .getByRole('button', { name: '复制文本', exact: true })
                  .count(),
              ).toBe(1);
            }
            expect(f.errors).toEqual([]);
          } finally {
            await f.close();
          }
        },
        30000,
      );

  for (const theme of ['light', 'dark'] as const)
    for (const width of [1440, 390])
      it.each(['md', 'docx', 'pptx', 'pdf', 'xlsx', 'image'] as const)(
        `MET247 v7 full reading area and reachable ordinary footer for %s at ${width}px ${theme}`,
        async (kind) => {
          const f = await fixture({ width, appearance: theme });
          const capture = async (state: string) => {
            const batch = process.env.ALLRICE_CI_COLLECTION_BATCH;
            const dir =
              process.env.ALLRICE_DELIVERABLES_REVIEW_DIR ??
              (state === 'page' && batch
                ? join(
                    dirname(resolve(batch)),
                    'test-failure-evidence',
                    'met247-canvas-review',
                  )
                : undefined);
            if (!dir) return;
            await mkdir(dir, { recursive: true });
            await f.page.screenshot({
              path: join(dir, `${width}-${theme}-v7-${kind}-${state}.png`),
              animations: 'disabled',
            });
          };
          try {
            await f.page.setViewportSize({
              width,
              height: width === 1440 ? 1000 : 844,
            });
            const pdfPageCount = 8;
            const pdfKind = ['pdf', 'docx', 'pptx'].includes(kind);
            const file = catalogFile(9590, {
              fileName: `阅读验收.${kind === 'image' ? 'png' : kind}`,
              category: 'artifact',
            });
            f.state.workbenchFiles.push(file);
            if (kind === 'md')
              f.state.filePreview = {
                kind: 'text',
                mediaType: 'text/markdown',
                text:
                  '# 交付成果阅读验收\n\n' +
                  Array.from(
                    { length: 18 },
                    (_, n) =>
                      `## 第 ${n + 1} 节\n\n保留原生 Markdown 阅读、文件身份与对话引用；两行来源信息和普通操作在本显示页正文之后。\n\n`,
                  ).join(''),
              };
            else if (pdfKind)
              f.state.filePreview = deliverablePdf(
                kind === 'docx' ? ['Noto Sans CJK SC'] : [],
                pdfPageCount,
              );
            else if (kind === 'xlsx') {
              const ExcelJS = createRequire(
                resolve('apps/worker/package.json'),
              )('exceljs');
              const book = new ExcelJS.Workbook();
              book
                .addWorksheet('销售明细')
                .addRows([
                  ['名称', '金额'],
                  ...Array.from({ length: 80 }, (_, n) => [
                    `项目 ${n + 1}`,
                    n * 123,
                  ]),
                ]);
              book.addWorksheet('汇总').addRows([['合计', 388680]]);
              f.state.filePreview = {
                kind: 'spreadsheet',
                format: 'xlsx',
                base64: Buffer.from(await book.xlsx.writeBuffer()).toString(
                  'base64',
                ),
              };
            } else {
              const base64 = await f.page.evaluate(() => {
                const canvas = document.createElement('canvas');
                canvas.width = 480;
                canvas.height = 220;
                const context = canvas.getContext('2d')!;
                context.fillStyle = '#f1f5f9';
                context.fillRect(0, 0, 480, 220);
                context.fillStyle = '#3970d9';
                context.fillRect(40, 80, 100, 90);
                context.fillStyle = '#5f8f70';
                context.fillRect(180, 50, 100, 120);
                context.fillStyle = '#a889c4';
                context.fillRect(320, 25, 100, 145);
                context.fillStyle = '#20242b';
                context.font = '18px sans-serif';
                context.fillText('Delivery preview', 40, 205);
                return canvas.toDataURL('image/png').split(',')[1]!;
              });
              f.state.filePreview = {
                kind: 'image',
                mediaType: 'image/png',
                base64,
              };
            }
            await f.page
              .locator('header')
              .getByRole('button', { name: '交付成果', exact: true })
              .click();
            await f.panel
              .getByRole('region', { name: '交付成果', exact: true })
              .getByRole('button', { name: file.fileName, exact: true })
              .click();
            const detail = f.panel.locator(
              `[data-document-id="${file.objectId}"]:visible`,
            );
            const toolbar = detail.locator('header[aria-label="文件操作"]');
            const reading = detail.locator('[class*="deliveryReadingArea"]');
            const preview = reading.locator('[class*="deliveryPreview"]');
            const footer = detail.locator('footer');
            if (kind === 'md')
              await detail
                .getByRole('heading', { name: '交付成果阅读验收', exact: true })
                .waitFor();
            else if (pdfKind)
              await detail
                .getByText('Delivery original preview', { exact: true })
                .waitFor();
            else if (kind === 'xlsx') {
              await detail
                .locator('[data-excel-preview]')
                .getByText('销售明细', { exact: true })
                .waitFor();
              await detail
                .locator('[data-excel-preview]')
                .getByText('汇总', { exact: true })
                .waitFor();
            } else
              await expect
                .poll(() =>
                  detail
                    .locator('[data-image-preview] img')
                    .evaluate(
                      (node) => (node as HTMLImageElement).naturalWidth,
                    ),
                )
                .toBe(480);
            {
              const canvas = pdfKind
                ? preview.locator('[data-pdf-preview]')
                : preview;
              expect(
                await canvas.evaluate(
                  (n) => getComputedStyle(n).backgroundColor,
                ),
              ).toBe(
                pdfKind
                  ? theme === 'dark'
                    ? 'rgb(21, 21, 23)'
                    : 'rgb(235, 238, 242)'
                  : theme === 'dark'
                    ? 'rgb(15, 15, 15)'
                    : 'rgb(245, 245, 245)',
              );
              const paper =
                kind === 'md'
                  ? preview.getByRole('region', {
                      name: '文件正文',
                      exact: true,
                    })
                  : preview
                      .locator(
                        kind === 'xlsx'
                          ? '[data-excel-preview]'
                          : '[data-document-zoom-surface]',
                      )
                      .first();
              if (!pdfKind)
                expect(
                  await paper.evaluate(
                    (n) => getComputedStyle(n).backgroundColor,
                  ),
                ).toBe('rgb(255, 255, 255)');
              const topInset = width === 390 ? 8 : 12;
              const inset = pdfKind ? 6 : topInset;
              const geometry = await paper.evaluate((node, image) => {
                const host = image
                  ? node.closest('[data-image-preview]')!
                  : (node.closest('[data-pdf-preview]') ?? node.parentElement!);
                const style = getComputedStyle(host);
                const box = host.getBoundingClientRect();
                const paper = node.getBoundingClientRect();
                const left = parseFloat(style.paddingLeft);
                const right = parseFloat(style.paddingRight);
                const top = parseFloat(style.paddingTop);
                const bottom = parseFloat(style.paddingBottom);
                return {
                  padding: [top, right, bottom, left],
                  sideError:
                    paper.left -
                    box.left -
                    left -
                    Math.max(
                      0,
                      (host.clientWidth - left - right - paper.width) / 2,
                    ),
                  rightError:
                    box.left +
                    host.clientWidth -
                    paper.right -
                    right -
                    Math.max(
                      0,
                      (host.clientWidth - left - right - paper.width) / 2,
                    ),
                  topError:
                    paper.top -
                    box.top -
                    top -
                    (image
                      ? Math.max(
                          0,
                          (host.clientHeight - top - bottom - paper.height) / 2,
                        )
                      : 0),
                };
              }, kind === 'image');
              expect(geometry.padding).toEqual(
                kind === 'image'
                  ? [inset, 8, inset, 8]
                  : [topInset, inset, inset, inset],
              );
              expect(Math.abs(geometry.sideError)).toBeLessThanOrEqual(0.5);
              expect(Math.abs(geometry.rightError)).toBeLessThanOrEqual(0.5);
              expect(Math.abs(geometry.topError)).toBeLessThanOrEqual(0.5);
              if (kind === 'image') {
                const outerInset = await preview
                  .locator(':scope > div')
                  .evaluate((node) =>
                    parseFloat(getComputedStyle(node).paddingLeft),
                  );
                expect(outerInset + geometry.padding[3]!).toBe(inset);
              }
              if (kind === 'xlsx') {
                const card = (await paper.boundingBox())!;
                const canvas = (await preview.boundingBox())!;
                expect(
                  Math.abs(card.width - (canvas.width - inset * 2)),
                ).toBeLessThanOrEqual(0.5);
              }
              if (kind === 'image') {
                const image = preview.locator('[data-image-preview] img');
                const displayed = (await image.boundingBox())!.width;
                const intrinsic = await image.evaluate(
                  (n) => (n as HTMLImageElement).naturalWidth,
                );
                expect(
                  await preview
                    .getByRole('button', { name: '选择缩放比例', exact: true })
                    .textContent(),
                ).toBe(`${Math.round((displayed / intrinsic) * 100)}%`);
              }
            }
            const lastPage = detail.locator(
              `[data-pdf-page="${pdfPageCount}"]`,
            );
            const lastPageText = `Delivery original preview page ${pdfPageCount}`;
            if (pdfKind) {
              // A distant final page starts as the native lazy placeholder.
              await lastPage.waitFor({ state: 'attached' });
              expect(
                await lastPage
                  .locator('[data-document-zoom-surface]')
                  .isHidden(),
              ).toBe(true);
              expect(
                await lastPage
                  .locator('[data-document-zoom-surface]')
                  .evaluate((node) => (node as HTMLElement).hidden),
              ).toBe(true);
              expect(
                await lastPage.getByText(lastPageText, { exact: true }).count(),
              ).toBe(0);
            }
            const areaBox = (await reading.boundingBox())!;
            const previewBox = (await preview.boundingBox())!;
            expect(areaBox.height).toBeGreaterThan(0);
            const heading = (await toolbar.boundingBox())!;
            const inset = pdfKind ? 0 : heading.height;
            expect(Math.abs(previewBox.y - areaBox.y - inset)).toBeLessThan(1);
            if (pdfKind) {
              expect(
                await toolbar.evaluate(
                  (n) => !!n.closest('[data-document-zoom-scrollport]'),
                ),
              ).toBe(true);
            } else expect(Math.abs(heading.y - areaBox.y)).toBeLessThan(1);
            const available = areaBox.height - inset;
            expect(available).toBeGreaterThan(0);
            expect(previewBox.height).toBeGreaterThanOrEqual(available - 1);
            if (kind !== 'md')
              expect(Math.abs(previewBox.height - available)).toBeLessThan(1);
            expect((await footer.boundingBox())!.y).toBeGreaterThanOrEqual(
              areaBox.y + areaBox.height - 1,
            );
            expect(
              await toolbar
                .locator(
                  'button[aria-label="引用到对话"], a[aria-label="下载"], button[aria-label="收藏"]',
                )
                .evaluateAll((nodes) =>
                  nodes.map((node) => node.getAttribute('aria-label')),
                ),
            ).toEqual(['引用到对话', '下载', '收藏']);
            expect(
              await detail
                .getByRole('button', { name: '复制链接', exact: true })
                .count(),
            ).toBe(0);
            expect(
              await detail
                .getByRole('button', {
                  name: /添加为企业资料|已添加为企业资料/,
                })
                .count(),
            ).toBe(0);
            expect(
              await detail
                .getByText('交付成果只有你自己能看到。', { exact: true })
                .count(),
            ).toBe(0);
            await capture('page');
            if (kind === 'md') {
              await toolbar
                .getByRole('button', { name: '更多文件操作', exact: true })
                .click();
              await f.page
                .getByRole('menuitem', { name: '查看源文本', exact: true })
                .waitFor();
              await capture('source-menu');
              await f.page
                .getByRole('menuitem', { name: '查看源文本', exact: true })
                .click();
              const source = detail.getByRole('region', {
                name: '源文本',
                exact: true,
              });
              await source
                .getByRole('button', { name: '复制文本', exact: true })
                .waitFor();
              expect(
                await source
                  .getByRole('button', { name: /自动换行|取消换行/ })
                  .count(),
              ).toBe(1);
              const wrap = source.getByRole('button', {
                name: '自动换行',
                exact: true,
              });
              expect(await wrap.getAttribute('aria-pressed')).toBe('true');
              await wrap.click();
              expect(
                await source
                  .locator('[data-code-wrap]')
                  .getAttribute('data-code-wrap'),
              ).toBe('false');
              await wrap.click();
              expect(
                await source
                  .locator('[data-code-wrap]')
                  .getAttribute('data-code-wrap'),
              ).toBe('true');
              const nativeActions = source.locator(
                '[data-code-block-banner] button',
              );
              expect(
                await nativeActions.evaluateAll((buttons) =>
                  buttons.map((button) => {
                    const icon = button
                      .querySelector('svg')
                      ?.getBoundingClientRect();
                    if (!icon) return false;
                    const box = button.getBoundingClientRect();
                    const hit = document.elementFromPoint(
                      icon.x + icon.width / 2,
                      icon.y + icon.height / 2,
                    );
                    return (
                      icon.width >= 10 &&
                      icon.height >= 10 &&
                      icon.x >= box.x &&
                      icon.right <= box.right &&
                      icon.y >= box.y &&
                      icon.bottom <= box.bottom &&
                      hit !== null &&
                      button.contains(hit)
                    );
                  }),
                ),
              ).toEqual([true, true]);
              await capture('source');
              await toolbar
                .getByRole('button', { name: '更多文件操作', exact: true })
                .click();
              await f.page
                .getByRole('menuitem', { name: '查看预览', exact: true })
                .waitFor();
              await capture('preview-return-menu');
              await f.page
                .getByRole('menuitem', { name: '查看预览', exact: true })
                .click();
              await detail
                .getByRole('heading', { name: '交付成果阅读验收', exact: true })
                .waitFor();
            } else
              expect(
                await toolbar
                  .getByRole('button', { name: '更多文件操作', exact: true })
                  .count(),
              ).toBe(0);
            const nativeFrame = detail.locator('[data-document-zoom-frame]');
            const originalFrame = (await nativeFrame.count())
              ? await nativeFrame.elementHandle()
              : null;
            const scroll = pdfKind
              ? nativeFrame.locator('[data-document-zoom-scrollport]')
              : reading;
            await scroll.evaluate((node) => {
              node.scrollTop = node.scrollHeight;
            });
            if (pdfKind) {
              await lastPage.getByText(lastPageText, { exact: true }).waitFor();
              // Native ready is committed after drawImage; CSS visibility alone
              // does not prove the initially hidden surface has finished painting.
              await expect
                .poll(() =>
                  lastPage
                    .locator('[data-document-zoom-surface]')
                    .evaluate((node) => (node as HTMLElement).hidden),
                )
                .toBe(false);
              await expect
                .poll(() =>
                  lastPage.locator('[data-document-zoom-surface]').isVisible(),
                )
                .toBe(true);
              // Native page rendering can replace the lazy placeholder height.
              await scroll.evaluate((node) => {
                node.scrollTop = node.scrollHeight;
              });
              const lastPageBox = (await lastPage.boundingBox())!;
              expect((await footer.boundingBox())!.y).toBeGreaterThanOrEqual(
                lastPageBox.y + lastPageBox.height - 1,
              );
              expect(await detail.locator('[data-pdf-page]').count()).toBe(
                pdfPageCount,
              );
            }
            expect(
              (await toolbar.boundingBox())!.y + heading.height,
            ).toBeLessThanOrEqual(areaBox.y + 1);
            const footerBox = (await footer.boundingBox())!;
            expect(footerBox.y).toBeGreaterThanOrEqual(areaBox.y - 1);
            expect(footerBox.y + footerBox.height).toBeLessThanOrEqual(
              areaBox.y + areaBox.height + 1,
            );
            const actions = footer.locator('[class*="detailActions"] > button');
            expect(
              (await actions.allTextContents()).map((label) => label.trim()),
            ).toEqual(['引用到对话', '下载', '收藏']);
            const buttonStyles = await actions.evaluateAll((nodes) =>
              nodes.map((node) => {
                const css = getComputedStyle(node);
                return {
                  background: css.backgroundColor,
                  border: css.borderTopWidth,
                  height: node.getBoundingClientRect().height,
                };
              }),
            );
            expect(buttonStyles[0]).toEqual(pixelGeometry(buttonStyles[1]));
            expect(buttonStyles[1]).toEqual(pixelGeometry(buttonStyles[2]));
            expect(parseFloat(buttonStyles[0]!.border)).toBeGreaterThan(0);
            await capture('footer');
            let nativeZoom: string | undefined;
            if (pdfKind) {
              const quoteHeight = (await actions.first().boundingBox())!.height;
              const zoom = nativeFrame.getByRole('button', {
                name: '选择缩放比例',
                exact: true,
              });
              await zoom.focus();
              await zoom.press('Enter');
              await f.page
                .getByRole('menuitem', { name: '150%', exact: true })
                .click();
              await expect
                .poll(() => nativeFrame.getAttribute('data-document-zoom-mode'))
                .toBe('fixed');
              await scroll.evaluate((node) => {
                node.scrollTop = node.scrollHeight;
              });
              expect(
                Math.abs(
                  (await actions.first().boundingBox())!.height - quoteHeight,
                ),
              ).toBeLessThan(1);
              const zoomedLastPage = (await lastPage.boundingBox())!;
              expect((await footer.boundingBox())!.y).toBeGreaterThanOrEqual(
                zoomedLastPage.y + zoomedLastPage.height - 1,
              );
              nativeZoom = await nativeFrame.evaluate((node) =>
                node.style.getPropertyValue('--document-zoom'),
              );
              expect(
                await nativeFrame.evaluate(
                  (node, original) => node === original,
                  originalFrame,
                ),
              ).toBe(true);
              await expectFooterActionsReachable(footer, nativeFrame);
              expect(
                await lastPage
                  .locator('[data-document-zoom-surface]')
                  .evaluate((node) => (node as HTMLElement).hidden),
              ).toBe(false);
              await capture('zoomed-footer');
            }
            await footer
              .getByRole('button', { name: '收藏', exact: true })
              .click();
            await toolbar
              .getByRole('button', { name: '取消收藏', exact: true })
              .waitFor();
            await footer
              .getByRole('button', { name: '取消收藏', exact: true })
              .waitFor();
            expect(
              await footer
                .getByRole('button', { name: '取消收藏', exact: true })
                .getAttribute('aria-pressed'),
            ).toBe('true');
            if (originalFrame)
              expect(
                await originalFrame.evaluate((node) => node.isConnected),
              ).toBe(true);
            if (nativeZoom !== undefined) {
              expect(
                await nativeFrame.getAttribute('data-document-zoom-mode'),
              ).toBe('fixed');
              expect(
                await nativeFrame.evaluate((node) =>
                  node.style.getPropertyValue('--document-zoom'),
                ),
              ).toBe(nativeZoom);
            }
            expect(
              f.state.favoriteWrites.map((write) => write.objectId),
            ).toEqual([file.objectId]);
            expect(f.errors).toEqual([]);
          } finally {
            await f.close();
          }
        },
        30000,
      );

  it.each([1440, 390])(
    'MET247 v7 reference preparation preserves cancellation and errors, then attaches without success notice at %ipx',
    async (width) => {
      const f = await fixture({ width, employeeCount: 2 });
      try {
        const file = catalogFile(9592, {
          fileName: '引用准备验收.md',
          category: 'artifact',
        });
        const reference = fileReference(9594, file);
        let processing: ReferenceRevision['processing'] = 'processing';
        let failed = false;
        f.state.workbenchFiles.push(file);
        await f.page.route('**/api/v1/workbench/files/*/reference?*', (route) =>
          route.fulfill({
            status: failed ? 503 : 200,
            contentType: 'application/json',
            body: JSON.stringify(
              failed
                ? { error: { message: '引用读取失败，请重试。' } }
                : { reference: { ...reference, processing } },
            ),
          }),
        );
        await f.page.route('**/api/v1/references?*', (route) =>
          route.fulfill({
            contentType: 'application/json',
            body: JSON.stringify({
              references: [{ ...reference, processing }],
            }),
          }),
        );
        const input = f.page.getByRole('textbox', { name: /给 .* 的消息/ });
        await input.fill('保留引用中的草稿');
        const entry = f.page
          .locator('header')
          .getByRole('button', { name: '交付成果', exact: true });
        await entry.click();
        const directory = f.panel.getByRole('region', {
          name: '交付成果',
          exact: true,
        });
        const quote = directory.getByRole('button', {
          name: `引用到对话 ${file.fileName}`,
          exact: true,
        });
        await quote.click();
        const cancel = directory.getByRole('button', {
          name: '取消等待',
          exact: true,
        });
        await cancel.waitFor();
        expect(await quote.isDisabled()).toBe(true);
        await cancel.click();
        expect(await cancel.count()).toBe(0);
        expect(
          await f.page
            .getByRole('button', {
              name: `移除资料 ${file.fileName} v1`,
              exact: true,
            })
            .count(),
        ).toBe(0);
        failed = true;
        await quote.click();
        await directory
          .getByRole('alert')
          .filter({ hasText: '成果服务暂不可用，请重试。' })
          .waitFor();
        expect(await quote.isEnabled()).toBe(true);
        failed = false;
        await quote.click();
        await cancel.waitFor();
        processing = 'ready';
        await f.page
          .getByRole('button', {
            name: `移除资料 ${file.fileName} v1`,
            exact: true,
          })
          .waitFor();
        expect(
          await f.page.getByText('已引用文件。', { exact: true }).count(),
        ).toBe(0);
        expect(await cancel.count()).toBe(0);
        expect(await input.inputValue()).toBe('保留引用中的草稿');
        await expect
          .poll(() => input.evaluate((node) => document.activeElement === node))
          .toBe(true);
        const dir = process.env.ALLRICE_DELIVERABLES_REVIEW_DIR;
        if (dir) {
          await mkdir(dir, { recursive: true });
          await f.page.screenshot({
            path: join(dir, `${width}-v7-reference-ready-no-notice.png`),
            animations: 'disabled',
          });
        }
        await directory
          .getByRole('combobox', { name: '按员工筛选' })
          .selectOption(id(17));
        await directory.getByText('还没有交付成果', { exact: true }).waitFor();
        expect(
          await f.page
            .getByRole('button', {
              name: `移除资料 ${file.fileName} v1`,
              exact: true,
            })
            .count(),
        ).toBe(1);
        expect(
          await f.page.getByText('已引用文件。', { exact: true }).count(),
        ).toBe(0);
        if (dir)
          await f.page.screenshot({
            path: join(dir, `${width}-v7-reference-filter-empty.png`),
            animations: 'disabled',
          });
        expect(f.state.messageInputs).toEqual([]);
      } finally {
        await f.close();
      }
    },
    30000,
  );

  it.each([1440, 390])(
    'MET247 a pending favorite can be canceled by hiding and reopened in the same retained module at %ipx',
    async (width) => {
      const f = await fixture({ width });
      let release = () => {};
      try {
        const file = catalogFile(9580, {
          fileName: '挂起收藏.md',
          category: 'artifact',
        });
        f.state.workbenchFiles.push(file);
        const input = f.page.getByRole('textbox', { name: /给 .* 的消息/ });
        await input.fill('收藏等待期间保留草稿');
        const entry = f.page
          .locator('header')
          .getByRole('button', { name: '交付成果', exact: true });
        await entry.click();
        const directory = f.panel.getByRole('region', {
          name: '交付成果',
          exact: true,
        });
        await directory
          .getByRole('tab', { name: '员工交付', exact: true })
          .click();
        await directory
          .getByRole('searchbox', { name: '查找文件' })
          .fill('挂起收藏');
        const row = directory.locator(`[data-file-id="${file.objectId}"]`);
        await row.waitFor();
        f.state.favoriteDelay = new Promise<void>((done) => {
          release = done;
        });
        await row
          .getByRole('button', {
            name: `文件选项 ${file.fileName}`,
            exact: true,
          })
          .click();
        await f.page
          .getByRole('menuitem', { name: '收藏', exact: true })
          .click();
        await expect.poll(() => f.state.favoriteWrites.length).toBe(1);
        const host = (await f.panel.elementHandle())!;
        await f.panel
          .getByRole('button', { name: '关闭工作台', exact: true })
          .click();
        expect(await host.evaluate((node) => node.isConnected)).toBe(true);
        await entry.click();
        expect(
          await directory
            .getByRole('tab', { name: '员工交付', exact: true })
            .getAttribute('aria-selected'),
        ).toBe('true');
        expect(
          await directory
            .getByRole('searchbox', { name: '查找文件' })
            .inputValue(),
        ).toBe('挂起收藏');
        await row
          .getByRole('button', {
            name: `文件选项 ${file.fileName}`,
            exact: true,
          })
          .click();
        expect(
          await f.page
            .getByRole('menuitem', { name: '收藏', exact: true })
            .isEnabled(),
        ).toBe(true);
        f.state.favoriteDelay = null;
        await f.page
          .getByRole('menuitem', { name: '收藏', exact: true })
          .click();
        await row.getByLabel('已收藏', { exact: true }).waitFor();
        release();
        await expect.poll(() => f.state.favoriteSettled.has(0)).toBe(true);
        await row
          .getByRole('button', {
            name: `文件选项 ${file.fileName}`,
            exact: true,
          })
          .click();
        await f.page
          .getByRole('menuitem', { name: '取消收藏', exact: true })
          .click();
        await expect
          .poll(() => row.getByLabel('已收藏', { exact: true }).count())
          .toBe(0);
        expect(f.state.favoriteWrites).toHaveLength(3);
        expect(
          f.state.favoriteWrites.every(
            (write) => write.expected === user && write.viewerId === user,
          ),
        ).toBe(true);
        expect(await input.inputValue()).toBe('收藏等待期间保留草稿');
        expect(f.state.messageInputs).toEqual([]);
      } finally {
        release();
        await f.close();
      }
    },
    30000,
  );

  async function expectPreviewFailureBelowToolbar(failure: Locator) {
    await failure.waitFor();
    const geometry = await failure.evaluate((node) => {
      const toolbar = node.previousElementSibling!;
      const preview =
        node
          .closest('[data-document-zoom-scrollport]')
          ?.querySelector('[data-pdf-page]') ??
        node.parentElement!.nextElementSibling!;
      const alertBox = node.getBoundingClientRect();
      const toolbarBox = toolbar.getBoundingClientRect();
      const toolbarStyle = getComputedStyle(toolbar);
      const style = getComputedStyle(node);
      const probe = document.createElement('span');
      probe.hidden = true;
      probe.style.color =
        'var(--ar-danger-text, var(--dsw-alias-state-error-primary))';
      node.append(probe);
      const dangerColor = getComputedStyle(probe).color;
      probe.remove();
      return {
        afterToolbar:
          toolbar.matches('header[aria-label="文件操作"]') &&
          alertBox.top >= toolbarBox.bottom,
        beforePreview:
          (preview.matches('[class*="deliveryPreview"]') ||
            preview.matches('[data-pdf-page]')) &&
          alertBox.bottom <= preview.getBoundingClientRect().top,
        inViewport: alertBox.top >= 0 && alertBox.bottom <= innerHeight,
        inlineInsetError: Math.max(
          Math.abs(
            alertBox.left -
              toolbarBox.left -
              Number.parseFloat(toolbarStyle.paddingInlineStart),
          ),
          Math.abs(
            toolbarBox.right -
              alertBox.right -
              Number.parseFloat(toolbarStyle.paddingInlineEnd),
          ),
        ),
        background: style.backgroundColor,
        color: style.color,
        dangerColor,
        borderWidth: style.borderTopWidth,
        radius: style.borderTopLeftRadius,
      };
    });
    expect(geometry.afterToolbar).toBe(true);
    expect(geometry.beforePreview).toBe(true);
    expect(geometry.inViewport).toBe(true);
    expect(geometry.inlineInsetError).toBeLessThanOrEqual(0.5);
    expect(geometry.background).not.toBe('rgba(0, 0, 0, 0)');
    expect(geometry.color).toBe(geometry.dangerColor);
    expect(geometry.borderWidth).toBe('1px');
    expect(geometry.radius).toBe('8px');

    const retry = failure.getByRole('button', {
      name: '重新加载',
      exact: true,
    });
    await retry.waitFor();
    expect(await retry.isEnabled()).toBe(true);
    return retry;
  }

  async function expectFooterActionsReachable(footer: Locator, frame: Locator) {
    await frame
      .getByRole('button', { name: '选择缩放比例', exact: true })
      .focus();
    await expect
      .poll(() =>
        frame
          .locator('[data-document-zoom-controls]')
          .getAttribute('data-document-zoom-visible'),
      )
      .toBe('true');
    const viewport = (await frame.boundingBox())!;
    const bounds = (await footer.boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(viewport.x - 1);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(
      viewport.x + viewport.width + 1,
    );
    await expect
      .poll(() =>
        footer
          .locator('[class*="detailActions"] > button')
          .evaluateAll((buttons) =>
            buttons.map((button) => {
              const box = button.getBoundingClientRect();
              const hit = document.elementFromPoint(
                box.x + box.width / 2,
                box.y + box.height / 2,
              );
              return hit !== null && button.contains(hit);
            }),
          ),
      )
      .toEqual([true, true, true]);
  }

  // The file actions now scroll away with the pages. Bring the action into
  // view, then keep reading at the original offset while the write is pending.
  async function clickPdfActionAndRead(button: Locator) {
    const scroll = button
      .page()
      .locator('[data-document-zoom-scrollport]:visible');
    await scroll.evaluate((n) => {
      n.scrollTop = 20;
    });
    await button.click();
    expect(await scroll.evaluate((n) => n.scrollTop)).toBe(20);
    await scroll.evaluate((n) => {
      n.scrollTop = 80;
    });
  }

  function pdfHeading(frame: Locator) {
    return frame.locator(
      '[data-document-zoom-scrollport] > :has(header[aria-label="文件操作"])',
    );
  }

  // At 80px the toolbar is already offscreen. A new alert moves the start
  // of the pages, so the same reading position has a larger scrollTop.
  async function measurePdfAlertGrowth(frame: Locator) {
    const heading = pdfHeading(frame);
    const before = (await heading.boundingBox())!.height;
    return async () => {
      const growth = (await heading.boundingBox())!.height - before;
      expect(growth).toBeGreaterThan(0);
      return growth;
    };
  }

  async function retainedPdfReader(f: Awaited<ReturnType<typeof fixture>>) {
    await f.panel
      .getByText('Delivery original preview', { exact: true })
      .waitFor();
    const frame = f.panel.locator('[data-document-zoom-frame]:visible');
    const zoomButton = frame.getByRole('button', {
      name: '选择缩放比例',
      exact: true,
    });
    // Exercise the native keyboard entry, independently of the mouse-reveal
    // failure observed in the separate metadata/FontNotice regression.
    await zoomButton.focus();
    await zoomButton.press('Enter');
    await f.page.getByRole('menuitem', { name: '150%', exact: true }).click();
    await expect
      .poll(() => frame.getAttribute('data-document-zoom-mode'))
      .toBe('fixed');
    const scroll = frame.locator('[data-document-zoom-scrollport]');
    await expect
      .poll(() =>
        scroll.evaluate((node) => node.scrollHeight > node.clientHeight),
      )
      .toBe(true);
    const top = await scroll.evaluate((node) => {
      node.scrollTop = 80;
      return node.scrollTop;
    });
    expect(top).toBeGreaterThan(0);
    const original = await frame.elementHandle();
    if (!original) throw Error('The native PDF frame must be present.');
    const zoom = await original.evaluate((node) =>
      node.style.getPropertyValue('--document-zoom'),
    );
    const previewReads = f.state.workbenchPreviewReads;
    return async (visible: boolean | 'tab-hidden' = false, alertGrowth = 0) => {
      expect(await original.evaluate((node) => node.isConnected)).toBe(true);
      expect(
        await original.evaluate((node) =>
          node.style.getPropertyValue('--document-zoom'),
        ),
      ).toBe(zoom);
      if (visible === 'tab-hidden')
        expect(
          await original.evaluate((node) => {
            const host = node.closest('[data-dockkit-host]');
            return {
              hidden: host?.hasAttribute('hidden'),
              display: host ? getComputedStyle(host).display : null,
              boxes: node.getClientRects().length,
            };
          }),
        ).toEqual({ hidden: true, display: 'none', boxes: 0 });
      else
        expect(
          await original.evaluate(
            (node) =>
              node.querySelector<HTMLElement>('[data-document-zoom-scrollport]')
                ?.scrollTop,
          ),
        ).toEqual(pixelGeometry(top + alertGrowth));
      expect(f.state.workbenchPreviewReads).toBe(previewReads);
      if (visible === true)
        expect(
          await frame.evaluate((node, prior) => node === prior, original),
        ).toBe(true);
    };
  }

  it.each([
    { width: 1440, completeBeforeReopen: true },
    { width: 390, completeBeforeReopen: true },
    { width: 1440, completeBeforeReopen: false },
    { width: 390, completeBeforeReopen: false },
  ])(
    'MET247 retained file details reconcile both favorite directions at $width px, completed before reopen: $completeBeforeReopen',
    async ({ width, completeBeforeReopen }) => {
      const f = await fixture({ width });
      let release = () => {};
      try {
        const file = catalogFile(9582, {
          fileName: '详情收藏对账.pdf',
          category: 'artifact',
        });
        f.state.workbenchFiles.push(file);
        f.state.filePreview = deliverablePdf();
        const input = f.page.getByRole('textbox', { name: /给 .* 的消息/ });
        await input.fill('详情隐藏期间保留草稿');
        const entry = f.page
          .locator('header')
          .getByRole('button', { name: '交付成果', exact: true });
        await entry.click();
        await f.panel
          .getByRole('region', { name: '交付成果', exact: true })
          .getByRole('button', { name: file.fileName, exact: true })
          .click();
        const toolbar = f.panel.locator(
          'header[aria-label="文件操作"]:visible',
        );
        await toolbar
          .getByRole('button', { name: '收藏', exact: true })
          .waitFor();
        const expectReaderRetained = await retainedPdfReader(f);
        for (const [index, desired] of [true, false].entries()) {
          const button = toolbar.getByRole('button', {
            name: desired ? '收藏' : '取消收藏',
            exact: true,
          });
          f.state.favoriteDelay = new Promise<void>((done) => {
            release = done;
          });
          await clickPdfActionAndRead(button);
          await expect
            .poll(() => f.state.favoriteWrites.length)
            .toBe(index + 1);
          expect(await button.isDisabled()).toBe(true);
          const reads = f.state.deliverableRequests.filter(
            (request) => request.objectId === file.objectId,
          ).length;
          await f.panel
            .getByRole('button', { name: '关闭工作台', exact: true })
            .click();
          await expectReaderRetained();
          if (completeBeforeReopen) {
            release();
            await expect
              .poll(() => f.state.favoriteSettled.has(index))
              .toBe(true);
          }
          const [metadata] = await Promise.all([
            completeBeforeReopen
              ? Promise.resolve(null)
              : f.page.waitForResponse((response) => {
                  const url = new URL(response.url());
                  return (
                    response.request().method() === 'GET' &&
                    url.pathname === '/api/v1/workbench/files' &&
                    url.searchParams.get('objectId') === file.objectId &&
                    response.status() === 200
                  );
                }),
            (async () => {
              await entry.click();
              await expectReaderRetained('tab-hidden');
              await f.panel
                .getByRole('tab')
                .filter({ hasText: file.fileName })
                .click();
            })(),
          ]);
          const reopenedFavorite = completeBeforeReopen ? desired : !desired;
          if (metadata)
            expect(await metadata.json()).toMatchObject({
              files: [{ objectId: file.objectId, favorite: reopenedFavorite }],
            });
          const reopened = toolbar.getByRole('button', {
            name: reopenedFavorite ? '取消收藏' : '收藏',
            exact: true,
          });
          await reopened.waitFor();
          expect(await reopened.isEnabled()).toBe(true);
          expect(await reopened.getAttribute('aria-pressed')).toBe(
            String(reopenedFavorite),
          );
          expect(
            f.state.favoriteIds.has(`${user}/${workspace}/${file.objectId}`),
          ).toBe(reopenedFavorite);
          expect(f.state.favoriteWrites).toHaveLength(index + 1);
          if (!completeBeforeReopen) {
            expect(f.state.favoriteSettled.has(index)).toBe(false);
            release();
            await expect
              .poll(() => f.state.favoriteSettled.has(index))
              .toBe(true);
          }
          f.state.favoriteDelay = null;
          const reconciled = toolbar.getByRole('button', {
            name: desired ? '取消收藏' : '收藏',
            exact: true,
          });
          await reconciled.waitFor();
          expect(await reconciled.isEnabled()).toBe(true);
          expect(await reconciled.getAttribute('aria-pressed')).toBe(
            String(desired),
          );
          expect(
            f.state.favoriteIds.has(`${user}/${workspace}/${file.objectId}`),
          ).toBe(desired);
          expect(
            f.state.deliverableRequests.filter(
              (request) => request.objectId === file.objectId,
            ).length,
          ).toBeGreaterThan(reads);
          expect(f.state.favoriteWrites).toHaveLength(index + 1);
          await expectReaderRetained(true);
        }
        expect(f.state.favoriteWrites.map((write) => write.favorite)).toEqual([
          true,
          false,
        ]);
        expect(await input.inputValue()).toBe('详情隐藏期间保留草稿');
        expect(f.state.messageInputs).toEqual([]);
      } finally {
        release();
        await f.close();
      }
    },
    30000,
  );

  it.each([1440, 390])(
    'MET247 retained detail reports a late failed favorite in both directions and recovers only on manual action at %ipx',
    async (width) => {
      const f = await fixture({ width });
      let release = () => {};
      try {
        const file = catalogFile(9584, {
          fileName: '详情收藏失败恢复.pdf',
          category: 'artifact',
        });
        f.state.workbenchFiles.push(file);
        f.state.filePreview = deliverablePdf();
        const input = f.page.getByRole('textbox', { name: /给 .* 的消息/ });
        await input.fill('收藏失败保留草稿');
        const entry = f.page
          .locator('header')
          .getByRole('button', { name: '交付成果', exact: true });
        await entry.click();
        await f.panel
          .getByRole('region', { name: '交付成果', exact: true })
          .getByRole('button', { name: file.fileName, exact: true })
          .click();
        const toolbar = f.panel.locator(
          'header[aria-label="文件操作"]:visible',
        );
        const expectReaderRetained = await retainedPdfReader(f);
        const failure = f.panel.getByRole('alert').filter({
          hasText: '成果服务暂不可用，请重试。',
        });
        for (const [index, desired] of [true, false].entries()) {
          f.state.favoriteStatus = 500;
          f.state.favoriteDelay = new Promise<void>((done) => {
            release = done;
          });
          const button = toolbar.getByRole('button', {
            name: desired ? '收藏' : '取消收藏',
            exact: true,
          });
          await clickPdfActionAndRead(button);
          await expect
            .poll(() => f.state.favoriteWrites.length)
            .toBe(index * 2 + 1);
          expect(await button.isDisabled()).toBe(true);
          await f.panel
            .getByRole('button', { name: '关闭工作台', exact: true })
            .click();
          await expectReaderRetained();
          const [metadata] = await Promise.all([
            f.page.waitForResponse((response) => {
              const url = new URL(response.url());
              return (
                response.request().method() === 'GET' &&
                url.pathname === '/api/v1/workbench/files' &&
                url.searchParams.get('objectId') === file.objectId &&
                response.status() === 200
              );
            }),
            (async () => {
              await entry.click();
              await f.panel
                .getByRole('tab')
                .filter({ hasText: file.fileName })
                .click();
            })(),
          ]);
          expect(await metadata.json()).toMatchObject({
            files: [{ objectId: file.objectId, favorite: !desired }],
          });
          await button.waitFor();
          expect(await button.isEnabled()).toBe(true);
          expect(f.state.favoriteSettled.has(index * 2)).toBe(false);
          const growth = await measurePdfAlertGrowth(
            f.panel.locator('[data-document-zoom-frame]:visible'),
          );
          release();
          await expect
            .poll(() => f.state.favoriteSettled.has(index * 2))
            .toBe(true);
          await failure.waitFor();
          expect(await failure.innerText()).toBe('成果服务暂不可用，请重试。');
          expect(await button.isEnabled()).toBe(true);
          expect(await button.getAttribute('aria-pressed')).toBe(
            String(!desired),
          );
          expect(
            f.state.favoriteIds.has(`${user}/${workspace}/${file.objectId}`),
          ).toBe(!desired);
          expect(f.state.favoriteWrites).toHaveLength(index * 2 + 1);
          await expectReaderRetained(true, await growth());
          await f.panel
            .getByRole('button', { name: '关闭工作台', exact: true })
            .click();
          await entry.click();
          await f.panel
            .getByRole('tab')
            .filter({ hasText: file.fileName })
            .click();
          await failure.waitFor();
          f.state.favoriteStatus = 200;
          f.state.favoriteDelay = null;
          await clickPdfActionAndRead(button);
          const recovered = toolbar.getByRole('button', {
            name: desired ? '取消收藏' : '收藏',
            exact: true,
          });
          await recovered.waitFor();
          expect(await recovered.isEnabled()).toBe(true);
          expect(await recovered.getAttribute('aria-pressed')).toBe(
            String(desired),
          );
          expect(
            f.state.favoriteIds.has(`${user}/${workspace}/${file.objectId}`),
          ).toBe(desired);
          expect(f.state.favoriteWrites).toHaveLength(index * 2 + 2);
          expect(await failure.count()).toBe(0);
          await expectReaderRetained(true);
        }
        expect(f.state.favoriteWrites.map((write) => write.favorite)).toEqual([
          true,
          true,
          false,
          false,
        ]);
        expect(
          f.state.favoriteWrites.every(
            (write) => write.expected === user && write.viewerId === user,
          ),
        ).toBe(true);
        expect(await input.inputValue()).toBe('收藏失败保留草稿');
        expect(f.state.messageInputs).toEqual([]);
      } finally {
        release();
        f.state.favoriteStatus = 200;
        await f.close();
      }
    },
    30000,
  );

  function delayResponse() {
    let resolve = () => {};
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  it(
    'MET247 keeps the visible material purpose in place when the PDF viewport mounts',
    () => checkMaterialPurpose(false),
    30000,
  );
  it(
    'MET247 keeps the visible material purpose across the preview response and PDF mount',
    () => checkMaterialPurpose(true),
    30000,
  );

  const tallImage = (page: Page) =>
    page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 600;
      c.height = 2400;
      const ctx = c.getContext('2d')!;
      for (let y = 0; y < c.height; y += 100) {
        ctx.fillStyle = y % 200 ? '#cde2ff' : '#fff';
        ctx.fillRect(0, y, c.width, 100);
        ctx.fillStyle = '#234';
        ctx.font = '32px sans-serif';
        ctx.fillText(String(y), 48, y + 50);
      }
      return c.toDataURL('image/png').split(',')[1]!;
    });

  async function wheelToImageFooter(page: Page, port: Locator) {
    await page.mouse.wheel(0, 100000);
    await expect
      .poll(() =>
        port.evaluate((n) => n.scrollHeight - n.clientHeight - n.scrollTop),
      )
      .toBeLessThanOrEqual(1);
    // Start an independent wheel gesture for the native scroll chain.
    await page.waitForTimeout(550);
    await page.mouse.wheel(0, 1000);
  }

  for (const name of ['企业资料', '交付成果'] as const) {
    it.each([
      ['scrolls the toolbar with the tall image', false],
      ['preserves the first image wheel after outer scrolling', true],
      ['preserves a continuous image drag across the heading move', 'drag'],
    ] as const)(
      'MET247 %s in ' + name,
      async (_scenario, preScrolled) => {
        const f = await materialFixture({ width: 390 });
        try {
          await f.page.setViewportSize({ width: 390, height: 844 });
          const file = catalogFile(9586, {
            fileName: '纵向长图.png',
            category: 'artifact',
          });
          const base64 = await tallImage(f.page);
          f.state.workbenchFiles.push(file);
          f.materials.references[0]!.fileName = file.fileName;
          if (preScrolled && name === '企业资料')
            f.materials.references[0]!.purpose =
              '企业资料的独立阅读副本'.repeat(48);
          f.state.filePreview = {
            kind: 'image',
            mediaType: 'image/png',
            base64,
          };
          f.materials.preview = f.state.filePreview;
          await f.page
            .locator('header')
            .getByRole('button', { name, exact: true })
            .click();
          await f.panel
            .getByRole('region', { name, exact: true })
            .getByRole('button', { name: file.fileName, exact: true })
            .click();
          const area = f.panel.locator(
            '[class*="deliveryReadingArea"]:visible',
          );
          const port = area.locator('[data-document-zoom-scrollport]');
          const image = port.locator('[data-image-preview] img');
          await expect
            .poll(() =>
              image.evaluate((n) => (n as HTMLImageElement).naturalHeight),
            )
            .toBe(2400);
          const back = f.panel.getByRole('button', {
            name: '‹ ' + name,
            exact: true,
          });
          const toolbar = area.locator('header[aria-label="文件操作"]');
          const getBoxes = async () => ({
            back: (await back.boundingBox())!.y,
            tools: (await toolbar.boundingBox())!,
            outer: await area.evaluate((n) => n.scrollTop),
            inner: await port.evaluate((n) => n.scrollTop),
            img: (await image.boundingBox())!.y,
            room: await port.evaluate(
              (n) => n.scrollHeight - n.clientHeight - n.scrollTop,
            ),
          });
          if (preScrolled) {
            // The 200 label on the 600 x 2400 fixture must consume the first input.
            const marker = () =>
              image.evaluate((n) => {
                const box = n.getBoundingClientRect();
                const y = box.y + (box.height * 240) / 2400;
                const x = box.x + (box.width * 65) / 600;
                return { y, hit: document.elementFromPoint(x, y) === n };
              });
            const original = await port.elementHandle();
            const offset = name === '企业资料' ? 260 : 42;
            await f.page.mouse.move(150, 120);
            await f.page.mouse.wheel(0, offset);
            await expect
              .poll(() => area.evaluate((n) => n.scrollTop))
              .toBe(offset);
            const start = await getBoxes();
            expect(start.outer).toBeGreaterThan(0);
            expect(start.inner).toBe(0);
            const first = await marker();
            expect(first.hit).toBe(true);
            await f.page.mouse.move(150, first.y);
            const dragging = preScrolled === 'drag';
            if (dragging) {
              await f.page.mouse.down();
              await f.page.mouse.move(150, first.y - 42);
            } else await f.page.mouse.wheel(0, 42);
            await port
              .locator('header[aria-label="文件操作"]')
              .waitFor({ state: 'attached' });
            const moved = await getBoxes();
            const last = await marker();
            expect(last.hit).toBe(true);
            expect(Math.abs(first.y - last.y - 42)).toBeLessThanOrEqual(1);
            expect(
              Math.abs(start.tools.y - moved.tools.y - 42),
            ).toBeLessThanOrEqual(1);
            expect(moved.room).toBeGreaterThan(0);
            expect(moved.back).toBe(start.back);
            if (dragging) {
              // The long purpose forces compensation. A short delivery heading
              // can leave the outer scroll intact when its footer still fits.
              const transferred = start.outer - moved.outer;
              if (name === '企业资料') expect(transferred).toBeGreaterThan(0);
              expect(
                Math.abs(moved.inner - 42 - transferred),
              ).toBeLessThanOrEqual(1);
              await f.page.mouse.move(150, first.y - 56);
              const next = await marker();
              await f.page.mouse.up();
              expect(next.hit).toBe(true);
              expect(Math.abs(last.y - next.y - 14)).toBeLessThanOrEqual(1);
              expect((await getBoxes()).back).toBe(start.back);
            }
            await f.page.mouse.wheel(0, -10000);
            await expect.poll(() => port.evaluate((n) => n.scrollTop)).toBe(0);
            await expect.poll(() => port.locator('header').count()).toBe(0);
            if ((await area.evaluate((n) => n.scrollTop)) > 0) {
              await f.page.mouse.move(150, 120);
              await f.page.mouse.wheel(0, -10000);
            }
            await expect.poll(() => area.evaluate((n) => n.scrollTop)).toBe(0);

            const top = await marker();
            expect(top.hit).toBe(true);
            await f.page.mouse.move(150, top.y);
            await f.page.mouse.wheel(0, 500);
            await expect
              .poll(() => port.evaluate((n) => n.scrollTop))
              .toBe(500);
            const frame = area.locator('[data-document-zoom-frame]');
            await frame
              .getByRole('button', { name: '选择缩放比例', exact: true })
              .press('Enter');
            await f.page
              .getByRole('menuitem', { name: '150%', exact: true })
              .click();
            const zoom = () =>
              frame.evaluate((n) =>
                n.style.getPropertyValue('--document-zoom'),
              );
            await expect.poll(zoom).toBe('1.5');
            const left = await port.evaluate((n) => n.scrollLeft);
            const dx = left > 60 ? 50 : -50;
            await f.page.mouse.move(180, 420);
            await f.page.mouse.down();
            await f.page.mouse.move(180 + dx, 380, { steps: 4 });
            await f.page.mouse.up();
            expect(await port.evaluate((n) => n.scrollLeft)).toBe(left - dx);
            expect(await port.evaluate((n, old) => n === old, original)).toBe(
              true,
            );
            expect(await zoom()).toBe('1.5');
            expect((await getBoxes()).back).toBe(start.back);
          } else {
            const before = await getBoxes();
            const b = (await port.boundingBox())!;
            await f.page.mouse.move(b.x + b.width / 2, b.y + 220);
            await f.page.mouse.wheel(0, 180);
            await expect
              .poll(() => port.evaluate((n) => n.scrollTop))
              .toBeGreaterThan(0);
            await expect
              .poll(async () => (await getBoxes()).tools.y)
              .toBeLessThan(before.tools.y);
            const after = await getBoxes();
            expect(after.inner).toBe(180);
            expect(after.room).toBeGreaterThan(0);
            expect(after.outer).toBe(before.outer);
            expect(after.back).toBe(before.back);
            expect(after.img).toBeLessThan(before.img);
            expect(after.tools.y + after.tools.height).toBeLessThanOrEqual(
              (await area.boundingBox())!.y + 1,
            );
            expect(
              Math.abs(
                before.tools.y - after.tools.y - (before.img - after.img),
              ),
            ).toBeLessThanOrEqual(1);
          }
          await wheelToImageFooter(f.page, port);
          await expect
            .poll(() =>
              area
                .locator('footer')
                .getByText('下载', { exact: true })
                .evaluate((n) => {
                  const b = n.getBoundingClientRect();
                  return n.contains(
                    document.elementFromPoint(
                      b.x + b.width / 2,
                      b.y + b.height / 2,
                    ),
                  );
                }),
            )
            .toBe(true);
          expect(
            name === '企业资料'
              ? f.materials.reads.length
              : f.state.workbenchPreviewReads,
          ).toBe(1);
        } finally {
          await f.close();
        }
      },
      30000,
    );

    it.each(['response', 'module', 'external'] as const)(
      'MET247 preserves footer download focus at PDF %s in ' + name,
      async (phase) => {
        const pdf = deliverablePdf([], 4);
        const f = await materialFixture({ width: 390 }, pdf);
        const preview = delayResponse(),
          chunk = delayResponse();
        let key = '';
        try {
          await f.page.setViewportSize({ width: 390, height: 844 });
          const file = catalogFile(9585, {
            fileName: '操作位置.pdf',
            category: 'artifact',
          });
          f.state.workbenchFiles.push(file);
          f.state.filePreview = pdf;
          const ref = f.materials.references[0]!;
          ref.fileName = file.fileName;
          const path =
            name === '企业资料'
              ? '/api/v1/references/revisions/' + ref.revisionId + '/download'
              : '/api/v1/workbench/files/' + file.objectId + '/download';
          const files: string[] = [];
          f.page.on('download', (d) => files.push(d.suggestedFilename()));
          const url =
            path +
            '?workspaceId=' +
            workspace +
            (name === '企业资料'
              ? ''
              : '&name=' + encodeURIComponent(file.fileName));
          key = url;
          downloadFixtures.set(url, { fileName: file.fileName, body: url });
          await f.page.route('**/preview*', async (r) => {
            await preview.promise;
            await r.fallback();
          });
          await f.page.route('**/api/dsh-ui/pdf?*', async (r) => {
            await chunk.promise;
            await r.fallback();
          });
          await f.page
            .locator('header')
            .getByRole('button', { name, exact: true })
            .click();
          await f.panel
            .getByRole('region', { name, exact: true })
            .getByRole('button', { name: file.fileName, exact: true })
            .click();
          const area = f.panel.locator(
            '[class*="deliveryReadingArea"]:visible',
          );
          const download = area
            .locator('footer')
            .getByText('下载', { exact: true });
          const back = f.panel.getByRole('button', {
            name: '‹ ' + name,
            exact: true,
          });
          const focused = (target: Locator) =>
            target.evaluate((n) => n === document.activeElement);
          const tabToDownload = async () => {
            await back.focus();
            for (let i = 0; i < 20 && !(await focused(download)); i++)
              await f.page.keyboard.press('Tab');
            expect(await focused(download)).toBe(true);
            if (phase === 'external') await back.focus();
          };
          const check = async (stage: string) => {
            const target = phase === 'external' ? back : download;
            const info = await target.evaluate((n) => {
              const b = n.getBoundingClientRect();
              return {
                active: n === document.activeElement,
                visible: n.contains(
                  document.elementFromPoint(
                    b.x + b.width / 2,
                    b.y + b.height / 2,
                  ),
                ),
              };
            });
            expect(info, stage).toEqual({ active: true, visible: true });
          };
          await area
            .getByRole('status', { name: '正在加载文件预览…' })
            .waitFor();
          if (phase !== 'module') await tabToDownload();
          preview.resolve();
          await area
            .getByRole('status', { name: '正在加载 PDF 预览…' })
            .waitFor();
          if (phase === 'module') await tabToDownload();
          else await check('response');
          chunk.resolve();
          await area
            .getByText('Delivery original preview', { exact: true })
            .waitFor();
          await f.page.evaluate(
            () =>
              new Promise<void>((resolve) =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => resolve()),
                ),
              ),
          );
          await check('mounted');
          expect(files).toEqual([]);
          if (phase !== 'external') {
            const [downloaded] = await Promise.all([
              f.page.waitForEvent('download', { timeout: 5000 }),
              f.page.keyboard.press('Enter'),
            ]);
            expect(await downloaded.failure()).toBeNull();
            expect(await readFile((await downloaded.path())!, 'utf8')).toBe(
              url,
            );
            expect(files).toEqual([file.fileName]);
          }
          expect(
            name === '企业资料'
              ? f.materials.reads.length
              : f.state.workbenchPreviewReads,
          ).toBe(1);
        } finally {
          downloadFixtures.delete(key);
          preview.resolve();
          chunk.resolve();
          await f.close();
        }
      },
      30000,
    );
  }

  async function expectPreviewLoader(area: Locator, name: string) {
    const placeholder = area.locator('[data-document-preview-loading]');
    const layout = await placeholder
      .getByRole('status', { name, exact: true })
      .evaluate((node) => {
        const slot = node.parentElement!.getBoundingClientRect();
        const icon = node.querySelector('svg')!.getBoundingClientRect();
        const label = node.lastElementChild!.getBoundingClientRect();
        return {
          iconTop: icon.top,
          iconBottom: icon.bottom,
          labelTop: label.top,
          labelBottom: label.bottom,
          top: slot.top,
          bottom: slot.bottom,
        };
      });
    const box = (await area.boundingBox())!;
    expect(layout.iconTop).toBeGreaterThanOrEqual(box.y);
    expect(layout.iconTop).toBeGreaterThanOrEqual(layout.top);
    expect(layout.iconBottom).toBeGreaterThan(layout.iconTop);
    expect(layout.labelBottom).toBeGreaterThan(layout.labelTop);
    expect(layout.labelBottom).toBeLessThanOrEqual(box.y + box.height);
    expect(layout.iconBottom).toBeLessThanOrEqual(layout.labelTop);
    expect(layout.labelBottom).toBeLessThanOrEqual(layout.bottom);
    expect(layout.bottom).toBeLessThanOrEqual(
      (await area.locator('footer').boundingBox())!.y,
    );
  }

  it.each(['response', 'module'])(
    'MET247 keeps the purpose after wheeling away from focused download at %s',
    (phase) => checkMaterialPurpose(phase === 'response', true),
    30000,
  );

  it(
    'MET247 keeps the purpose when a focused download is clipped inside the pending PDF viewport',
    () => checkMaterialPurpose(false, 'clipped'),
    30000,
  );

  it.each(['response', 'module', 'inner'])(
    'MET247 keeps the purpose when only the download edge is visible at %s',
    (phase) =>
      checkMaterialPurpose(
        phase === 'response',
        phase === 'inner' ? 'clipped' : true,
        true,
      ),
    30000,
  );

  async function checkMaterialPurpose(
    scrollBeforeResponse: boolean,
    leaveDownload: boolean | 'clipped' = false,
    edgeOnly = false,
  ) {
    const clipped = leaveDownload === 'clipped';
    const f = await materialFixture(
      { width: 390, touch: scrollBeforeResponse && !leaveDownload },
      deliverablePdf(),
    );
    const preview = delayResponse();
    const chunk = delayResponse();
    try {
      await f.page.setViewportSize({
        width: 390,
        height: clipped ? 390 : leaveDownload ? 866 : 844,
      });
      const marker = '退货核验';
      const regions = '华东 华南 西南 华北 东北 西北 华中 港澳 海外';
      const purpose = (leaveDownload ? regions + ' 东南 西部' : regions)
        .split(' ')
        .map((region) => {
          const topic = region === '华中' ? marker : '月度结算';
          return `${region}区${topic}适用说明：对照销售台账、出库明细与签收日期，按客户和结算周期核对发货数量、折扣与运费。跨月订单单独汇总，差异项附原始单据，并由区域负责人在关账前复核。`;
        })
        .join('');
      const ref = ReferenceRevisionSchema.parse({
        ...f.materials.references[0],
        fileName: '月度结算指南.pdf',
        mediaType: 'application/pdf',
        purpose,
      });
      f.materials.references = [ref];
      let previewRequests = 0;
      let moduleRequests = 0;
      await f.page.route('**/preview*', async (route) => {
        previewRequests++;
        await preview.promise;
        await route.fallback();
      });
      await f.page.route('**/api/dsh-ui/pdf?*', async (route) => {
        moduleRequests++;
        await chunk.promise;
        await route.fallback();
      });
      await f.page
        .locator('header')
        .getByRole('button', { name: '企业资料', exact: true })
        .click();
      await Promise.all([
        f.page.waitForRequest('**/preview*'),
        f.panel
          .getByRole('region', { name: '企业资料', exact: true })
          .getByRole('button', { name: ref.fileName, exact: true })
          .click(),
      ]);
      expect(f.materials.reads).toEqual([]);
      const area = f.panel.locator('[class*="deliveryReadingArea"]:visible');
      const placeholder = area.locator('[data-document-preview-loading]');
      if (clipped)
        await placeholder
          .getByRole('status', { name: '正在加载文件预览…', exact: true })
          .waitFor();
      else await expectPreviewLoader(area, '正在加载文件预览…');
      const paragraph = (await area
        .getByText(purpose, { exact: true })
        .elementHandle())!;
      const position = () =>
        paragraph.evaluate(
          async (node, text) => {
            await new Promise<void>((done) =>
              requestAnimationFrame(() => requestAnimationFrame(() => done())),
            );
            const start = node.textContent!.lastIndexOf(text);
            const range = document.createRange();
            range.setStart(node.firstChild!, start);
            range.setEnd(node.firstChild!, start + text.length);
            const { x, y, height } = range.getClientRects()[0]!;
            const hit = document.elementFromPoint(x + 1, y + height / 2);
            return { y, visible: node.contains(hit) };
          },
          clipped ? '差异项' : marker,
        );
      const downloads: string[] = [];
      f.page.on('download', (d) => downloads.push(d.suggestedFilename()));
      const original = (await area
        .locator('footer')
        .getByText('下载', { exact: true })
        .elementHandle())!;
      const focused = () =>
        original.evaluate((n) => n === document.activeElement);
      const checkEdge = async (limit: number) => {
        const button = (await original.boundingBox())!;
        expect(Math.abs(limit - button.y - 5)).toBeLessThanOrEqual(1);
        expect(button.y + button.height / 2).toBeGreaterThan(limit);
        expect(
          await original.evaluate((n) => {
            const r = n.getBoundingClientRect();
            const hit = (y: number) =>
              n.contains(document.elementFromPoint(r.x + r.width / 2, y));
            return [hit(r.y + 1), hit(r.y + r.height / 2)];
          }),
        ).toEqual([true, false]);
      };
      const scrollPurpose = async () => {
        if (!leaveDownload) {
          await area.evaluate((n) => {
            n.scrollTop = 160;
          });
          return;
        }
        await f.panel
          .getByRole('button', { name: '‹ 企业资料', exact: true })
          .focus();
        for (let i = 0; i < 20 && !(await focused()); i++)
          await f.page.keyboard.press('Tab');
        expect(await focused()).toBe(true);
        const box = (await area.boundingBox())!;
        const bottom = box.y + box.height;
        const action = (await original.boundingBox())!;
        expect(action.y).toBeGreaterThanOrEqual(box.y);
        expect(action.y + action.height).toBeLessThanOrEqual(bottom);
        const offset = await area.evaluate((n) => n.scrollTop);
        expect(offset).toBeGreaterThan(12);
        if (clipped) {
          // Bring the waiting PDF viewport fully inside the reading area,
          // then wheel inside it until the focused download is just below it.
          const waiting = placeholder.locator('../..');
          const container = (await waiting.boundingBox())!;
          const by =
            Math.ceil(container.y + container.height - bottom) +
            action.height +
            22;
          await f.page.mouse.move(180, box.y + 28);
          await f.page.mouse.wheel(0, by);
          await expect
            .poll(() => area.evaluate((n) => n.scrollTop))
            .toBe(offset + by);
          const current = (await original.boundingBox())!;
          await f.page.mouse.move(
            current.x + current.width / 2,
            current.y + current.height / 2,
          );
          const moved = (await waiting.boundingBox())!;
          const target = edgeOnly
            ? moved.y + moved.height - 5
            : bottom - current.height - 8;
          await f.page.mouse.wheel(0, current.y - target);
          await expect
            .poll(async () =>
              Math.abs((await original.boundingBox())!.y - target),
            )
            .toBeLessThanOrEqual(1);
          const hidden = (await original.boundingBox())!;
          const clip = (await waiting.boundingBox())!;
          expect(hidden.y).toBeGreaterThanOrEqual(box.y);
          expect(hidden.y + hidden.height).toBeLessThanOrEqual(bottom);
          if (edgeOnly) await checkEdge(clip.y + clip.height);
          else expect(hidden.y).toBeGreaterThanOrEqual(clip.y + clip.height);
          expect(
            await original.evaluate((n) => {
              const r = n.getBoundingClientRect();
              return n.contains(
                document.elementFromPoint(
                  r.x + r.width / 2,
                  r.y + r.height / 2,
                ),
              );
            }),
          ).toBe(false);
          expect(await focused()).toBe(true);
          return;
        }
        await f.page.mouse.move(145, 340);
        const delta = edgeOnly
          ? Math.round(action.y - (bottom - 5))
          : 12 - offset;
        await f.page.mouse.wheel(0, delta);
        await expect
          .poll(() => area.evaluate((n) => n.scrollTop))
          .toBe(edgeOnly ? offset + delta : 12);
        if (edgeOnly) await checkEdge(bottom);
        else expect((await original.boundingBox())!.y).toBeGreaterThan(bottom);
        expect(await focused()).toBe(true);
      };
      if (scrollBeforeResponse) await scrollPurpose();
      const pending = scrollBeforeResponse ? await position() : null;
      if (pending) {
        expect(pending.visible).toBe(true);
        expect(await area.evaluate((n) => n.scrollTop)).toBeGreaterThan(0);
        expect(f.materials.reads).toEqual([]);
      }
      const loading = f.page.waitForRequest('**/api/dsh-ui/pdf?*');
      preview.resolve();
      await loading;
      if (clipped)
        await placeholder
          .getByRole('status', { name: '正在加载 PDF 预览…', exact: true })
          .waitFor();
      else await expectPreviewLoader(area, '正在加载 PDF 预览…');
      const viewport = area.locator('[data-document-zoom-scrollport]');
      expect(await viewport.count()).toBe(0);
      expect(f.materials.reads).toEqual([ref.revisionId]);
      if (!scrollBeforeResponse) await scrollPurpose();
      const before = await position();
      if (leaveDownload) expect(await focused()).toBe(true);
      expect(downloads).toEqual([]);
      expect(await area.evaluate((n) => n.scrollTop)).toBeGreaterThan(0);
      expect(before.visible).toBe(true);
      if (pending)
        expect(Math.abs(before.y - pending.y)).toBeLessThanOrEqual(1);
      chunk.resolve();
      await viewport
        .getByText('Delivery original preview', { exact: true })
        .waitFor();
      expect(await placeholder.count()).toBe(0);
      const after = await position();
      expect(after.visible).toBe(true);
      if (leaveDownload) expect(await focused()).toBe(true);
      expect(downloads).toEqual([]);
      expect(f.materials.reads).toEqual([ref.revisionId]);
      expect([previewRequests, moduleRequests]).toEqual([1, 1]);
      expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(1);
    } finally {
      preview.resolve();
      chunk.resolve();
      await f.close();
    }
  }

  it.each(['企业资料', '交付成果'])(
    'MET247 keeps the focused download through delayed preview and PDF viewport in %s',
    async (name) => {
      const pdf = deliverablePdf(['Aptos']);
      const f = await materialFixture({ width: 390 }, pdf);
      const preview = delayResponse();
      const chunk = delayResponse();
      try {
        const file = catalogFile(9587, {
          fileName: '异步预览.docx',
          category: 'artifact',
        });
        f.state.workbenchFiles.push(file);
        f.state.filePreview = pdf;
        f.materials.references[0]!.fileName = file.fileName;
        await f.page.route('**/preview*', async (route) => {
          await preview.promise;
          await route.fallback();
        });
        await f.page.route('**/api/dsh-ui/pdf?*', async (route) => {
          await chunk.promise;
          await route.fallback();
        });
        await f.page
          .locator('header')
          .getByRole('button', { name, exact: true })
          .click();
        await f.panel
          .getByRole('region', { name, exact: true })
          .getByRole('button', { name: file.fileName, exact: true })
          .click();
        const toolbar = f.panel.locator(
          'header[aria-label="文件操作"]:visible',
        );
        await f.panel
          .locator('[data-document-preview-loading]:visible')
          .waitFor();
        const area = f.panel.locator('[class*="deliveryReadingArea"]:visible');
        await expectPreviewLoader(area, '正在加载文件预览…');
        const download = toolbar.locator('[aria-label="下载"]');
        const original = (await download.elementHandle())!;
        const focused = () =>
          original.evaluate((node) => node === document.activeElement);
        await f.panel
          .getByRole('button', { name: '‹ ' + name, exact: true })
          .focus();
        for (let i = 0; i < 8 && !(await focused()); i++)
          await f.page.keyboard.press('Tab');
        expect(await focused()).toBe(true);
        preview.resolve();
        await toolbar.locator('[data-office-font-warning]').waitFor();
        expect(
          await f.panel.locator('[data-document-zoom-frame]:visible').count(),
        ).toBe(0);
        await expectPreviewLoader(area, '正在加载 PDF 预览…');
        expect(await focused(), 'preview response').toBe(true);
        chunk.resolve();
        await f.panel
          .getByText('Delivery original preview', { exact: true })
          .waitFor();
        expect(await focused(), 'PDF viewport').toBe(true);
        const shortName = toolbar.locator('[data-path-label]');
        expect(await shortName.textContent()).toBe(file.fileName);
        expect(await shortName.getAttribute('tabindex')).toBeNull();
        expect(await shortName.getAttribute('role')).toBeNull();
      } finally {
        preview.resolve();
        chunk.resolve();
        await f.close();
      }
    },
    30000,
  );

  it(
    'MET247 keeps the offset when retrying a complete metadata alert below a clipped download error',
    () => checkScopedAlerts(false),
    30000,
  );
  it(
    'MET247 anchors metadata tail and first page when scoped download fails late',
    () => checkScopedAlerts(true),
    30000,
  );

  const imageCases = [
    'wheel',
    'drag',
    'edge',
    'visible',
    'return',
    'pinned',
    'away',
    'clear tail',
    'above tail',
    'complete retry',
    'outer wheel',
    'outer drag',
    'footer drag',
    'upper tail',
    'upper edge',
    'upper gap',
    'lower edge',
    'lower gap',
    'footer clamp',
    'footer room',
  ] as const;
  type ImageCase = (typeof imageCases)[number];

  it.each(imageCases)(
    'MET247 keeps the image reading position across download alerts (%s)',
    (mode) => checkScopedAlerts(true, mode),
    30000,
  );

  const centerHit = (target: Locator) =>
    target.evaluate((n) => {
      const r = n.getBoundingClientRect();
      return n.contains(
        document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
      );
    });

  async function checkImageAlertTail(
    page: Page,
    panel: Locator,
    mode: ImageCase,
    marker: () => Promise<number>,
    fail: () => void,
  ) {
    const port = panel.locator('[data-document-zoom-scrollport]');
    const tools = panel.locator('header[aria-label="文件操作"]');
    const download = panel
      .getByRole('alert')
      .filter({ hasText: '文件服务请求失败 (502)。' });
    const metadata = panel
      .getByRole('alert')
      .filter({ hasText: '预览加载失败' });
    const late = mode === 'above tail';
    if (!late) {
      fail();
      await download.waitFor();
    }
    if (mode !== 'clear tail') {
      await tools.getByRole('button', { name: '收藏', exact: true }).click();
      await metadata.waitFor();
    }
    const clearUpper = mode.startsWith('upper ');
    const paired = clearUpper || mode.startsWith('lower ');
    const button = tools.getByRole('button', { name: '下载', exact: true });
    const focused = () => button.evaluate((n) => n === document.activeElement);
    if (clearUpper) {
      // Return to Download before scrolling while both notices are present.
      await panel
        .getByRole('button', { name: '‹ 交付成果', exact: true })
        .focus();
      await page.keyboard.press('Tab');
      expect(await focused()).toBe(true);
    }
    const clipped = late ? metadata : download;
    const original = (await clipped.elementHandle())!;
    const tail = () =>
      original.evaluate((n) => {
        const r = n.getBoundingClientRect();
        return {
          top: r.top,
          bottom: r.bottom,
          hit: n.contains(
            document.elementFromPoint(r.x + r.width / 2, r.bottom - 6),
          ),
        };
      });
    const area = panel.locator('[class*="deliveryReadingArea"]');
    const edge = (await area.boundingBox())!.y;
    const bottom = (await tail()).bottom;
    let remaining = 12;
    if (paired && !mode.endsWith('tail')) {
      const gap = (await metadata.boundingBox())!.y - bottom;
      expect(gap).toBeGreaterThan(0);
      remaining = mode.endsWith('edge') ? 0 : -Math.round(gap / 2);
    }
    await page.mouse.move(150, 560);
    await page.mouse.wheel(0, Math.round(bottom - edge - remaining));
    await port.locator('header').waitFor({ state: 'attached' });
    const before = await tail();
    const bar = (await tools.boundingBox())!;
    expect(bar.y + bar.height).toBeLessThanOrEqual(edge);
    expect(before.top).toBeLessThan(edge);
    expect(Math.abs(before.bottom - edge - remaining)).toBeLessThanOrEqual(1);
    expect(before.hit).toBe(remaining > 0);
    const outer = await area.evaluate((n) => n.scrollTop);
    const retry = metadata.getByRole('button', { name: '重新加载' });
    const y = await marker();
    if (mode === 'clear tail' || clearUpper) {
      expect(await focused()).toBe(true);
      const lower = clearUpper ? await metadata.elementHandle() : null;
      if (clearUpper) expect(await centerHit(retry)).toBe(true);
      const originalY = (await lower?.boundingBox())?.y;
      const saved = page.waitForEvent('download');
      await page.keyboard.press('Enter');
      await download.waitFor({ state: 'detached' });
      const file = await saved;
      expect(Math.abs((await marker()) - y)).toBeLessThanOrEqual(1);
      if (clearUpper) {
        expect(originalY!).toBeGreaterThanOrEqual(edge);
        expect(await metadata.evaluate((n, old) => n === old, lower)).toBe(
          true,
        );
        expect(
          Math.abs((await metadata.boundingBox())!.y - originalY!),
        ).toBeLessThanOrEqual(1);
        expect(await centerHit(retry)).toBe(true);
        expect(await area.evaluate((n) => n.scrollTop)).toBe(outer);
      }
      return file;
    }
    if (late) {
      expect(await download.count()).toBe(0);
      fail();
      await download.waitFor({ state: 'attached' });
      expect(Math.abs((await marker()) - y)).toBeLessThanOrEqual(1);
    } else {
      const offset = await port.evaluate((n) => n.scrollTop);
      const lower = (await metadata.boundingBox())!;
      expect(lower.y).toBeGreaterThanOrEqual(edge);
      expect(lower.y + lower.height).toBeLessThanOrEqual(
        edge + (await port.evaluate((n) => n.clientHeight)),
      );
      expect(await centerHit(retry)).toBe(true);
      await retry.click();
      await metadata.waitFor({ state: 'detached' });
      await tools
        .getByRole('button', { name: '取消收藏', exact: true })
        .waitFor();
      expect(await port.evaluate((n) => n.scrollTop)).toBe(offset);
      expect(await marker()).toBeLessThan(y);
      expect(await area.evaluate((n) => n.scrollTop)).toBe(outer);
    }
    const retained = await tail();
    expect(retained.hit).toBe(remaining > 0);
    expect(Math.abs(retained.bottom - before.bottom)).toBeLessThanOrEqual(1);
    return null;
  }

  async function checkImageAlert(
    page: Page,
    panel: Locator,
    mode: ImageCase,
    calls: string[],
    fail: () => void,
  ) {
    const frame = panel.locator('[data-document-zoom-frame]');
    const port = frame.locator('[data-document-zoom-scrollport]');
    const img = port.locator('[data-image-preview] img');
    const toolbar = panel.locator('header[aria-label="文件操作"]');
    const action = { name: '下载', exact: true };
    const button = toolbar.getByRole('button', action);
    const alert = panel
      .getByRole('alert')
      .filter({ hasText: '文件服务请求失败 (502)。' });
    await expect
      .poll(() => img.evaluate((n) => (n as HTMLImageElement).naturalHeight))
      .toBe(2400);
    const original = (await port.elementHandle())!;
    const image = (await img.elementHandle())!;
    const zoom = () =>
      frame.evaluate((n) => n.style.getPropertyValue('--document-zoom'));
    const scale = await zoom();
    expect(Number(scale)).toBeGreaterThan(0);
    const top = () => port.evaluate((n) => n.scrollTop);
    const reverse = mode === 'footer clamp' || mode === 'footer room';
    const atFooter = mode === 'pinned' || mode === 'away' || reverse;
    // The 600 and 1900 labels on the same marked PNG.
    const marker = async (y = 640) => {
      expect(await port.evaluate((n, old) => n === old, original)).toBe(true);
      expect(await zoom()).toBe(scale);
      const point = await img.evaluate(
        (n, { image, y }) => {
          const b = n.getBoundingClientRect();
          const x = b.left + (b.width * 65) / 600;
          const py = b.top + (b.height * y) / 2400;
          return {
            y: py,
            hit: n === image && document.elementFromPoint(x, py) === image,
          };
        },
        { image, y },
      );
      expect(point.hit).toBe(true);
      return point.y;
    };
    const focused = () => button.evaluate((n) => n === document.activeElement);
    if (atFooter) await button.click();
    else {
      for (let i = 0; i < 8 && !(await focused()); i++)
        await page.keyboard.press('Tab');
      expect(await focused()).toBe(true);
      await page.keyboard.press('Enter');
    }
    await expect.poll(() => calls.includes('download')).toBe(true);
    if (
      mode === 'clear tail' ||
      mode === 'above tail' ||
      mode === 'complete retry' ||
      mode.startsWith('upper ') ||
      mode.startsWith('lower ')
    )
      return checkImageAlertTail(page, panel, mode, marker, fail);
    const footer = panel.locator('footer').getByRole('button', action);
    const area = panel.locator('[class*="deliveryReadingArea"]');
    const outer = () => area.evaluate((n) => n.scrollTop);
    const nested =
      mode === 'outer wheel' || mode === 'outer drag' || mode === 'footer drag';
    const dragging =
      mode === 'drag' || mode === 'outer drag' || mode === 'footer drag';
    const height = await toolbar.evaluate(
      (n) => n.parentElement!.getBoundingClientRect().height,
    );
    let dragY = 340;
    let expectedOuter = 0;
    await page.mouse.move(150, mode === 'footer drag' ? 500 : 560);
    if (mode === 'footer drag') {
      expect(await outer()).toBe(0);
      expect(await top()).toBe(0);
      // Cross the heading boundary before using the image's final scroll range.
      await page.mouse.wheel(0, 180);
      await port.locator('header').waitFor({ state: 'attached' });
      expect(await top()).toBe(180);
      expect(await outer()).toBe(0);
      await wheelToImageFooter(page, port);
      await expect.poll(() => centerHit(footer)).toBe(true);
      await marker(1940);
      expectedOuter = await outer();
      const start = (await area.boundingBox())!.y + 30;
      dragY = start + (await top()) - 42;
      await page.mouse.move(150, start);
      await page.mouse.down();
      await page.mouse.move(150, dragY);
    } else if (nested) {
      // Pre-scroll on the toolbar, then move the image independently.
      expectedOuter = 90;
      await page.mouse.move(150, (await area.boundingBox())!.y + 22);
      await page.mouse.wheel(0, expectedOuter);
      await expect.poll(outer).toBe(expectedOuter);
      expect(await top()).toBe(0);
      await page.mouse.move(150, 520);
      if (dragging) {
        await page.mouse.down();
        dragY = 478;
        await page.mouse.move(150, dragY);
      } else await page.mouse.wheel(0, 54);
    } else if (mode === 'drag') {
      await page.mouse.down();
      await page.mouse.move(150, 340);
    } else
      await page.mouse.wheel(
        0,
        mode === 'visible' ? 24 : mode === 'edge' ? Math.ceil(height) : 220,
      );
    const inner = port.locator('header[aria-label="文件操作"]');
    await inner.waitFor({ state: 'attached' });
    if (mode === 'return') {
      await page.mouse.wheel(0, -10000);
      await inner.waitFor({ state: 'detached' });
      expect(await top()).toBe(0);
    }
    const offset = await top();
    const visible = mode === 'visible' || mode === 'return';
    const edge =
      (await toolbar.evaluate(
        (n) => n.parentElement!.getBoundingClientRect().bottom,
      )) - (await port.boundingBox())!.y;
    // At the top the heading is back outside the port, directly above it.
    if (nested) {
      expect(expectedOuter).toBeGreaterThan(0);
      expect(await outer()).toBe(expectedOuter);
      expect(edge).toBeGreaterThan(0);
      expect((await port.boundingBox())!.y + edge).toBeLessThanOrEqual(
        (await area.boundingBox())!.y,
      );
    } else if (mode === 'return') expect(await centerHit(button)).toBe(true);
    else if (visible) expect(edge).toBeGreaterThan(0);
    else expect(edge).toBeLessThanOrEqual(0);
    if (mode === 'edge') expect(Math.abs(edge)).toBeLessThanOrEqual(1);
    const before = await marker();
    expect(await alert.count()).toBe(0);
    fail();
    await alert.waitFor({ state: 'attached' });
    const after = await marker();
    if (visible) {
      expect(await top()).toBe(offset);
      expect(await inner.count()).toBe(mode === 'return' ? 0 : 1);
      expect(await centerHit(alert)).toBe(true);
      expect(after).toBeGreaterThan(before);
    } else expect(Math.abs(after - before)).toBeLessThanOrEqual(1);
    if (nested) expect(await outer()).toBe(expectedOuter);
    if (dragging) {
      await page.mouse.move(150, dragY - 14);
      const next = await marker();
      await page.mouse.up();
      expect(Math.abs(after - next - 14)).toBeLessThanOrEqual(1);
    }
    const room = () =>
      port.evaluate((n) => n.scrollHeight - n.clientHeight - n.scrollTop);
    if (atFooter) {
      const notice = (await top()) - offset;
      await wheelToImageFooter(page, port);
      await expect.poll(() => centerHit(footer)).toBe(true);
      if (mode === 'away') {
        await page.mouse.move(154, 320);
        await page.mouse.down();
        await page.mouse.move(154, 480);
        await page.mouse.up();
        expect(await room()).toBeGreaterThan(150);
        expect(await centerHit(footer)).toBe(true);
      }
      if (reverse) {
        // Keep the footer exposed while dragging back up inside the image.
        const target = mode === 'footer clamp' ? 20 : notice + 30;
        expectedOuter = await outer();
        expect(expectedOuter).toBeGreaterThan(0);
        for (const dy of [160, (await top()) - target - 160]) {
          expect(dy).toBeGreaterThan(0);
          expect(80 + dy).toBeLessThan(844);
          await page.mouse.move(150, 80);
          await page.mouse.down();
          await page.mouse.move(150, 80 + dy);
          await page.mouse.up();
        }
        expect(await top()).toBe(target);
        expect(await outer()).toBe(expectedOuter);
        expect(await centerHit(footer)).toBe(true);
        const box = (await alert.boundingBox())!;
        expect(box.y + box.height).toBeLessThanOrEqual(
          (await area.boundingBox())!.y,
        );
        if (mode === 'footer clamp') {
          expect(target).toBeLessThan(box.height);
          expectedOuter -= notice - target;
        }
      }
    }
    const label = atFooter && !reverse ? 1940 : 640;
    const retry = await marker(label);
    if (nested) {
      expect(await outer()).toBe(expectedOuter);
      const bottom = await toolbar.evaluate(
        (n) => n.parentElement!.getBoundingClientRect().bottom,
      );
      expect(bottom).toBeGreaterThan((await port.boundingBox())!.y);
      expect(bottom).toBeLessThanOrEqual((await area.boundingBox())!.y);
    }
    if (!atFooter) expect(await focused()).toBe(true);
    const saved = page.waitForEvent('download');
    if (atFooter) await footer.click();
    else await page.keyboard.press('Enter');
    await alert.waitFor({ state: 'detached' });
    const file = await saved;
    if (mode === 'footer clamp') {
      await inner.waitFor({ state: 'detached' });
      expect(await top()).toBe(0);
      expect(await area.locator('header').count()).toBe(1);
    }
    if (mode === 'footer room') {
      expect(await top()).toBe(30);
      expect(await inner.count()).toBe(1);
    }
    if (reverse) expect(await outer()).toBe(expectedOuter);
    const cleared = await marker(label);
    if (visible) {
      expect(await top()).toBe(offset);
      expect(await inner.count()).toBe(mode === 'return' ? 0 : 1);
      expect(Math.abs(cleared - before)).toBeLessThanOrEqual(1);
    } else expect(Math.abs(cleared - retry)).toBeLessThanOrEqual(1);
    if (nested) expect(await outer()).toBe(expectedOuter);
    if (mode === 'pinned') expect(await room()).toBeLessThanOrEqual(1);
    return file;
  }

  async function checkScopedAlerts(
    lateDownload: boolean,
    imageCase?: ImageCase,
  ) {
    const pending = delayResponse();
    const f = await fixture({ width: 390 });
    try {
      await f.page.setViewportSize({ width: 390, height: 844 });
      const base64 = imageCase && (await tallImage(f.page));
      const file = {
        ...catalogFile(9589, {
          fileName: base64 ? '纵向长图.png' : '双告警.pdf',
          category: 'artifact',
        }),
        ...(base64 ? { mediaType: 'image/png' } : {}),
        origin: 'business-deliverable',
        sources: [],
        favorite: false,
      };
      const api = '/api/v1/d-entry/panels/' + id(17) + '/deliverables';
      const resource = api + '/' + file.objectId;
      const calls: string[] = [];
      const downloads: string[] = [];
      f.page.on('download', (d) => downloads.push(d.suggestedFilename()));
      await f.page.route('**' + api + '**', async (route) => {
        const url = new URL(route.request().url());
        const path = url.pathname;
        if (path === resource + '/download') {
          calls.push('download');
          if (base64 && calls.filter((x) => x === 'download').length === 2)
            return route.fulfill({
              contentType: 'image/png',
              body: Buffer.from(base64, 'base64'),
            });
          if (lateDownload) await pending.promise;
          return route.fulfill({ status: 502, json: {} });
        }
        if (path === resource + '/favorite') {
          calls.push('favorite');
          file.favorite = route.request().postDataJSON().favorite;
          return route.fulfill({
            json: {
              objectId: file.objectId,
              viewerId: user,
              favorite: file.favorite,
            },
          });
        }
        if (path === resource + '/preview') {
          calls.push('preview');
          return route.fulfill({
            json: base64
              ? { kind: 'image', mediaType: 'image/png', base64 }
              : deliverablePdf([], 8),
          });
        }
        if (path !== api || url.searchParams.get('objectId') !== file.objectId)
          return route.fallback();
        if (file.favorite && !calls.includes('error')) {
          calls.push('error');
          return route.fulfill({ status: 500, json: {} });
        }
        calls.push('metadata');
        return route.fulfill({
          json: {
            viewerId: user,
            files: [file],
            employees: [],
            nextCursor: null,
          },
        });
      });
      await f.page.goto(
        origin +
          '/?' +
          new URLSearchParams({
            scopedDelivery: file.objectId,
            workspace,
            employee: id(17),
            viewer: user,
          }),
      );
      const panel = f.page.locator('[data-document-id]');
      if (imageCase && base64) {
        const result = await checkImageAlert(
          f.page,
          panel,
          imageCase,
          calls,
          pending.resolve,
        );
        if (!result) {
          expect(downloads).toEqual([]);
          expect(calls).toEqual([
            'metadata',
            'preview',
            'download',
            'favorite',
            'error',
            ...(imageCase === 'complete retry' || imageCase.startsWith('lower ')
              ? ['metadata']
              : []),
          ]);
          return;
        }
        const bytes = await readFile((await result.path())!);
        expect(bytes.equals(Buffer.from(base64, 'base64'))).toBe(true);
        expect(downloads).toEqual([file.fileName]);
        expect(calls).toEqual([
          'metadata',
          'preview',
          'download',
          ...(imageCase.startsWith('upper ') ? ['favorite', 'error'] : []),
          'download',
        ]);
        return;
      }
      await retainedPdfReader({ ...f, panel });
      const frame = panel.locator('[data-document-zoom-frame]');
      const port = frame.locator('[data-document-zoom-scrollport]');
      const original = (await port.elementHandle())!;
      const toolbar = frame.locator('header[aria-label="文件操作"]');
      const download = frame
        .getByRole('alert')
        .filter({ hasText: '文件服务请求失败 (502)。' });
      const metadata = frame
        .getByRole('alert')
        .filter({ hasText: '预览加载失败' });
      await toolbar.getByRole('button', { name: '下载', exact: true }).click();
      if (lateDownload)
        await expect.poll(() => calls.includes('download')).toBe(true);
      else await download.waitFor();
      await toolbar.getByRole('button', { name: '收藏', exact: true }).click();
      await metadata.waitFor();
      const viewport = (await port.boundingBox())!;
      const clipped = lateDownload ? metadata : download;
      const b = (await clipped.boundingBox())!;
      const prior = await port.evaluate(
        (node, offset) => (node.scrollTop += offset),
        b.y + b.height / 2 - viewport.y,
      );
      const notice = (await clipped.elementHandle())!;
      const tail = () =>
        notice.evaluate((n) => {
          const { x, width, top, bottom } = n.getBoundingClientRect();
          return {
            top,
            bottom,
            hit: n.contains(
              document.elementFromPoint(x + width / 2, bottom - 6),
            ),
          };
        });
      const before = await tail();
      expect(before.top).toBeLessThan(viewport.y);
      expect(before.bottom).toBeGreaterThan(viewport.y);
      expect(before.hit).toBe(true);
      if (lateDownload) {
        expect(await download.count()).toBe(0);
        const tools = (await toolbar.boundingBox())!;
        expect(tools.y + tools.height).toBeLessThanOrEqual(viewport.y);
        const marker = (await frame
          .getByText('Delivery original preview', { exact: true })
          .elementHandle())!;
        const line = () =>
          marker.evaluate((n) => {
            const { x, y, width, height } = n.getBoundingClientRect();
            return {
              y,
              hit: n.contains(
                document.elementFromPoint(x + width / 2, y + height / 2),
              ),
            };
          });
        const first = await line();
        expect(first.hit).toBe(true);
        expect(first.y).toBeGreaterThan(before.bottom);
        pending.resolve();
        await download.waitFor();
        const after = await line();
        expect(after.hit).toBe(true);
        expect(Math.abs(after.y - first.y)).toBeLessThanOrEqual(1);
      } else {
        const lower = (await metadata.boundingBox())!;
        expect(lower.y).toBeGreaterThanOrEqual(viewport.y);
        expect(lower.y + lower.height).toBeLessThanOrEqual(
          viewport.y + viewport.height,
        );
        await metadata.getByRole('button', { name: '重新加载' }).click();
        await metadata.waitFor({ state: 'hidden' });
        await toolbar
          .getByRole('button', { name: '取消收藏', exact: true })
          .waitFor();
        expect(await download.isVisible()).toBe(true);
        expect(await port.evaluate((n) => n.scrollTop)).toBe(prior);
      }
      const retained = await tail();
      expect(retained.hit).toBe(true);
      expect(retained.top).toBeLessThan(viewport.y);
      expect(retained.bottom).toBeGreaterThan(viewport.y);
      expect(Math.abs(retained.bottom - before.bottom)).toBeLessThanOrEqual(1);
      expect(await port.evaluate((n, old) => n === old, original)).toBe(true);
      expect(
        await frame.evaluate((n) =>
          n.style.getPropertyValue('--document-zoom'),
        ),
      ).toBe('1.5');
      expect(downloads).toEqual([]);
      expect(calls).toEqual([
        'metadata',
        'preview',
        'download',
        'favorite',
        'error',
        ...(lateDownload ? [] : ['metadata']),
      ]);

      if (lateDownload) {
        const lateNotice = (await download.elementHandle())!;
        await f.page.mouse.move(viewport.x + 100, viewport.y + 250);
        await f.page.mouse.wheel(0, -10000);
        await expect.poll(() => port.evaluate((n) => n.scrollTop)).toBe(0);
        expect(await centerHit(download)).toBe(true);
        const retry = metadata.getByRole('button', { name: '重新加载' });
        expect(await centerHit(retry)).toBe(true);
        await retry.click();
        await metadata.waitFor({ state: 'hidden' });
        await toolbar
          .getByRole('button', { name: '取消收藏', exact: true })
          .waitFor();
        expect(await download.evaluate((n, old) => n === old, lateNotice)).toBe(
          true,
        );
        expect(await centerHit(download)).toBe(true);
        expect(
          await port.evaluate(
            (n, old) => n === old && n.scrollTop === 0,
            original,
          ),
        ).toBe(true);
        expect(
          await frame.evaluate((n) =>
            n.style.getPropertyValue('--document-zoom'),
          ),
        ).toBe('1.5');
        expect(downloads).toEqual([]);
        expect(calls).toEqual([
          'metadata',
          'preview',
          'download',
          'favorite',
          'error',
          'metadata',
        ]);
      }
    } finally {
      pending.resolve();
      await f.close();
    }
  }

  it.each([
    'page 1',
    'page 3',
    'last page',
    'visible toolbar',
    'alert tail',
  ] as const)(
    'MET247 anchors visible PDF content on %s when a metadata alert appears and clears above it',
    async (position) => {
      const f = await fixture({ width: 390 });
      const favorite = delayResponse();
      const recovery = delayResponse();
      try {
        const file = catalogFile(9588, {
          fileName: '连续阅读.pdf',
          category: 'artifact',
        });
        f.state.workbenchFiles.push(file);
        f.state.filePreview = deliverablePdf([], 8);
        await f.page
          .locator('header')
          .getByRole('button', { name: '交付成果', exact: true })
          .click();
        await f.panel
          .getByRole('region', { name: '交付成果', exact: true })
          .getByRole('button', { name: file.fileName, exact: true })
          .click();
        await retainedPdfReader(f);
        const frame = f.panel.locator('[data-document-zoom-frame]:visible');
        const scroll = frame.locator('[data-document-zoom-scrollport]');
        const toolbar = frame.locator('header[aria-label="文件操作"]');
        const original = (await scroll.elementHandle())!;
        const zoom = () =>
          frame.evaluate((node) =>
            node.style.getPropertyValue('--document-zoom'),
          );
        const scale = await zoom();
        expect(Number(scale)).toBeCloseTo(1.5);
        const reads = f.state.workbenchPreviewReads;
        const alertTail = position === 'alert tail';
        const atStart = position === 'page 1';
        const atEnd = position === 'last page';
        const toolbarVisible = position === 'visible toolbar';
        const heading = pdfHeading(frame);
        const anchor = toolbarVisible
          ? toolbar
          : atEnd
            ? frame.locator('[data-pdf-page]').last()
            : frame.getByText(
                atStart || alertTail
                  ? 'Delivery original preview'
                  : 'Delivery original preview page 3',
                {
                  exact: true,
                },
              );
        const y = async () =>
          anchor.evaluate(async (node, end) => {
            await new Promise<void>((done) =>
              requestAnimationFrame(() => requestAnimationFrame(() => done())),
            );
            const rect = node.getBoundingClientRect();
            return end ? rect.bottom : rect.top;
          }, atEnd || toolbarVisible);
        const failure = f.panel
          .getByRole('alert')
          .filter({ hasText: '预览加载失败' });
        for (const adding of [true, false]) {
          await scroll.evaluate((n) => {
            n.scrollTop = 0;
          });
          if (adding) {
            f.state.favoriteDelay = favorite.promise;
            await toolbar
              .getByRole('button', { name: '收藏', exact: true })
              .click();
            await expect.poll(() => f.state.favoriteWrites.length).toBe(1);
            f.state.deliverablesStatus = 500;
          } else {
            f.state.deliverablesStatus = 200;
            f.state.fileDelay = recovery.promise;
            const requests = f.state.deliverableRequests.length;
            await (await expectPreviewFailureBelowToolbar(failure)).click();
            await expect
              .poll(() => f.state.deliverableRequests.length)
              .toBeGreaterThan(requests);
          }
          if (alertTail && !adding) {
            const alert = (await failure.boundingBox())!;
            const top = (await scroll.boundingBox())!.y;
            await scroll.evaluate(
              (n, y) => {
                n.scrollTop = y;
              },
              alert.y + alert.height / 2 - top,
            );
          } else if (atStart || toolbarVisible || alertTail) {
            const height = (await heading.boundingBox())!.height;
            await scroll.evaluate(
              (n, top) => {
                n.scrollTop = top;
              },
              toolbarVisible ? 20 : Math.ceil(height),
            );
          } else if (atEnd) {
            await scroll.evaluate((n) => {
              n.scrollTop = n.scrollHeight;
            });
          } else {
            // Bring page 3 into the native rendering window before centering its text.
            await frame
              .locator('[data-pdf-page]')
              .nth(2)
              .evaluate((n) => n.scrollIntoView({ block: 'start' }));
            await anchor.waitFor();
            await anchor.evaluate((n) => n.scrollIntoView({ block: 'center' }));
          }
          const before = await y();
          const box = (await scroll.boundingBox())!;
          expect(before).toBeGreaterThan(box.y);
          expect(before).toBeLessThan(box.y + box.height);
          const prior = await scroll.evaluate((n) => n.scrollTop);
          if (atStart) {
            const old = (await heading.boundingBox())!;
            expect(prior).toBe(Math.ceil(old.height));
            expect(old.y + old.height).toBeLessThanOrEqual(box.y);
          }
          if (alertTail && !adding) {
            const tools = (await toolbar.boundingBox())!;
            const alert = (await failure.boundingBox())!;
            expect(tools.y + tools.height).toBeLessThanOrEqual(box.y);
            expect(alert.y).toBeLessThan(box.y);
            expect(alert.y + alert.height).toBeGreaterThan(box.y);
            expect(before).toBeGreaterThan(alert.y + alert.height);
          }
          (adding ? favorite : recovery).resolve();
          await failure.waitFor({ state: adding ? 'visible' : 'hidden' });
          if (!adding)
            await toolbar
              .getByRole('button', { name: '取消收藏', exact: true })
              .waitFor();
          if (atStart && adding)
            expect(prior).toBeLessThan((await heading.boundingBox())!.height);
          if (toolbarVisible)
            expect(await scroll.evaluate((n) => n.scrollTop)).toBe(20);
          expect
            .soft(
              Math.abs((await y()) - before),
              adding ? 'alert added' : 'alert cleared',
            )
            .toBeLessThanOrEqual(1);
          expect(await original.evaluate((n) => n.isConnected)).toBe(true);
          expect(await zoom()).toBe(scale);
          expect(f.state.workbenchPreviewReads).toBe(reads);
        }
      } finally {
        favorite.resolve();
        recovery.resolve();
        await f.close();
      }
    },
    30000,
  );

  for (const theme of ['light', 'dark'] as const)
    for (const width of [1440, 390]) {
      it(`MET247 metadata failure preserves the native file, fonts and reader state until manual recovery at ${width}px ${theme}`, async () => {
        const f = await fixture({ width, appearance: theme });
        let release = () => {};
        let readerStage = 'mount';
        const readerObservations: unknown[] = [];
        let inspectReader: ((phase: string) => Promise<void>) | undefined;
        try {
          await f.page.setViewportSize({
            width,
            height: width === 1440 ? 1000 : 844,
          });
          const file = catalogFile(9583, {
            fileName: '收藏元数据恢复.docx',
            category: 'artifact',
          });
          f.state.workbenchFiles.push(file);
          f.state.filePreview = deliverablePdf([
            'Noto Sans CJK SC',
            'Aptos Display Semibold',
          ]);
          const holdPdf = width === 390 && theme === 'dark';
          if (holdPdf) {
            const pending = new Promise<void>((done) => {
              release = done;
            });
            await f.page.route('**/api/dsh-ui/pdf?*', async (route) => {
              await pending;
              await route.fallback();
            });
          }
          const input = f.page.getByRole('textbox', { name: /给 .* 的消息/ });
          await input.fill('元数据失败不清草稿');
          await f.page
            .locator('header')
            .getByRole('button', { name: '交付成果', exact: true })
            .click();
          await f.panel
            .getByRole('region', { name: '交付成果', exact: true })
            .getByRole('button', { name: file.fileName, exact: true })
            .click();
          const toolbar = f.panel.locator(
            'header[aria-label="文件操作"]:visible',
          );
          const loadingFonts = f.page.getByRole('dialog', {
            name: '缺失的字体',
            exact: true,
          });
          if (holdPdf) {
            await toolbar
              .getByRole('button', {
                name: '缺失 2 种字体，点击查看',
                exact: true,
              })
              .click();
            await loadingFonts.waitFor();
            expect(
              await f.panel
                .locator('[data-document-zoom-frame]:visible')
                .count(),
            ).toBe(0);
            release();
          }
          await f.panel
            .getByText('Delivery original preview', { exact: true })
            .waitFor({ timeout: 15000 });
          if (holdPdf) {
            expect(await loadingFonts.isVisible()).toBe(true);
            expect(
              await loadingFonts.evaluate((n) =>
                n.contains(document.activeElement),
              ),
            ).toBe(true);
            await loadingFonts
              .getByRole('button', { name: '关闭字体详情', exact: true })
              .click();
            expect(
              await toolbar
                .locator('[data-office-font-warning] button')
                .evaluate((n) => n === document.activeElement),
            ).toBe(true);
          }
          const frame = f.panel.locator('[data-document-zoom-frame]:visible');
          const scroll = frame.locator('[data-document-zoom-scrollport]');
          const box = (await frame.boundingBox())!;
          const observedFrame = await frame.elementHandle();
          if (!observedFrame) throw Error('The reader frame must be present.');
          inspectReader = async (phase) => {
            const detail = await observedFrame.evaluate((node) => {
              const bounds = (element: Element | null) => {
                if (!element) return null;
                const css = getComputedStyle(element);
                return {
                  rect: element.getBoundingClientRect().toJSON(),
                  opacity: css.opacity,
                  pointerEvents: css.pointerEvents,
                  transform: css.transform,
                  overflow: css.overflow,
                  minHeight: css.minHeight,
                  maxHeight: css.maxHeight,
                  clientHeight: element.clientHeight,
                  scrollHeight: element.scrollHeight,
                  scrollTop: element.scrollTop,
                };
              };
              const hit = (x: number, y: number) => {
                const chain: Array<{
                  tag: string;
                  className: string | null;
                  label: string | null;
                  pointerEvents: string;
                }> = [];
                let element = document.elementFromPoint(x, y);
                for (
                  let n = 0;
                  element && n < 6;
                  n++, element = element.parentElement
                )
                  chain.push({
                    tag: element.tagName,
                    className: element.getAttribute('class'),
                    label: element.getAttribute('aria-label'),
                    pointerEvents: getComputedStyle(element).pointerEvents,
                  });
                return { x, y, chain };
              };
              const rect = node.getBoundingClientRect();
              const controls = node.querySelector(
                '[data-document-zoom-controls]',
              );
              const button = node.querySelector('[aria-label="选择缩放比例"]');
              const buttonRect = button?.getBoundingClientRect();
              return {
                viewport: { width: innerWidth, height: innerHeight },
                mouse: {
                  hoverNone: matchMedia('(hover: none)').matches,
                  coarse: matchMedia('(pointer: coarse)').matches,
                },
                frame: bounds(node),
                wrapper: bounds(node.parentElement),
                preview: bounds(node.parentElement?.parentElement ?? null),
                controls: bounds(controls),
                controlsVisible: controls?.getAttribute(
                  'data-document-zoom-visible',
                ),
                button: bounds(button),
                moveHit: hit(
                  rect.x + rect.width / 2,
                  rect.y + rect.height - 20,
                ),
                buttonHit: buttonRect
                  ? hit(
                      buttonRect.x + buttonRect.width / 2,
                      buttonRect.y + buttonRect.height / 2,
                    )
                  : null,
              };
            });
            readerObservations.push({ phase, detail });
          };
          readerStage = 'pointer-move';
          await inspectReader('before-pointer-move');
          await f.page.mouse.move(
            box.x + box.width / 2,
            box.y + box.height - 20,
          );
          await inspectReader('after-pointer-move');
          readerStage = 'zoom-button-click';
          await inspectReader('before-zoom-click');
          await frame
            .getByRole('button', { name: '选择缩放比例', exact: true })
            .click();
          readerStage = 'zoom-menu-select';
          await f.page
            .getByRole('menuitem', { name: '150%', exact: true })
            .click();
          readerStage = 'reader-state';
          await expect
            .poll(() => frame.getAttribute('data-document-zoom-mode'))
            .toBe('fixed');
          await expect
            .poll(() =>
              scroll.evaluate((node) => node.scrollHeight > node.clientHeight),
            )
            .toBe(true);
          const top = await scroll.evaluate((node) => {
            node.scrollTop = 80;
            return node.scrollTop;
          });
          expect(top).toBeGreaterThan(0);
          const original = (await frame.elementHandle())!;
          const zoom = await frame.evaluate((node) =>
            node.style.getPropertyValue('--document-zoom'),
          );
          const previewReads = f.state.workbenchPreviewReads;
          const reads = f.state.deliverableRequests.filter(
            (request) => request.objectId === file.objectId,
          ).length;
          readerStage = 'favorite-write';
          await scroll.evaluate((n) => {
            n.scrollTop = 20;
          });
          f.state.favoriteDelay = new Promise<void>((done) => {
            release = done;
          });
          await toolbar
            .getByRole('button', { name: '收藏', exact: true })
            .click();
          await expect.poll(() => f.state.favoriteWrites.length).toBe(1);
          await toolbar
            .getByRole('button', {
              name: '缺失 2 种字体，点击查看',
              exact: true,
            })
            .click();
          const fonts = f.page.getByRole('dialog', {
            name: '缺失的字体',
            exact: true,
          });
          await fonts.waitFor();
          expect(await scroll.evaluate((n) => n.scrollTop)).toBe(20);
          await scroll.evaluate((n, t) => {
            n.scrollTop = t;
          }, top);
          f.state.deliverablesStatus = 500;
          const growth = await measurePdfAlertGrowth(frame);
          release();
          readerStage = 'metadata-failure';
          const failure = f.panel
            .getByRole('alert')
            .filter({ hasText: '预览加载失败' });
          const retry = await expectPreviewFailureBelowToolbar(failure);
          expect(
            f.state.favoriteIds.has(`${user}/${workspace}/${file.objectId}`),
          ).toBe(true);
          expect(await original.evaluate((node) => node.isConnected)).toBe(
            true,
          );
          expect(await fonts.isVisible()).toBe(true);
          expect(await scroll.evaluate((node) => node.scrollTop)).toEqual(
            pixelGeometry(top + (await growth())),
          );
          expect(
            await frame.evaluate((node) =>
              node.style.getPropertyValue('--document-zoom'),
            ),
          ).toBe(zoom);
          expect(f.state.workbenchPreviewReads).toBe(previewReads);
          expect(
            f.state.deliverableRequests.filter(
              (request) => request.objectId === file.objectId,
            ),
          ).toHaveLength(reads + 1);
          expect(
            await toolbar
              .getByRole('button', { name: '收藏', exact: true })
              .isEnabled(),
          ).toBe(true);
          const footer = f.panel.locator('footer:visible');
          await scroll.evaluate((node) => {
            node.scrollTop = node.scrollHeight;
          });
          await expectFooterActionsReachable(footer, frame);
          const retryTop = await scroll.evaluate((node, prior) => {
            node.scrollTop = prior;
            return node.scrollTop;
          }, top);
          const reviewDir = process.env.ALLRICE_DELIVERABLES_REVIEW_DIR;
          if (reviewDir) {
            await (
              await import('node:fs/promises')
            ).mkdir(reviewDir, { recursive: true });
            await f.page.screenshot({
              path: join(
                reviewDir,
                `${width}-${theme}-artifact-metadata-error.png`,
              ),
              animations: 'disabled',
            });
          }
          f.state.deliverablesStatus = 200;
          readerStage = 'manual-recovery';
          await retry.click();
          await failure.waitFor({ state: 'hidden' });
          await toolbar
            .getByRole('button', { name: '取消收藏', exact: true })
            .waitFor();
          expect(await failure.count()).toBe(0);
          expect(await original.evaluate((node) => node.isConnected)).toBe(
            true,
          );
          expect(
            await scroll.evaluate(
              (node, prior) =>
                Math.abs(
                  node.scrollTop -
                    Math.min(prior, node.scrollHeight - node.clientHeight),
                ),
              retryTop,
            ),
          ).toBeLessThan(1);
          expect(
            await frame.evaluate((node) =>
              node.style.getPropertyValue('--document-zoom'),
            ),
          ).toBe(zoom);
          expect(f.state.workbenchPreviewReads).toBe(previewReads);
          expect(
            f.state.deliverableRequests.filter(
              (request) => request.objectId === file.objectId,
            ),
          ).toHaveLength(reads + 2);
          await toolbar
            .getByRole('button', {
              name: '缺失 2 种字体，点击查看',
              exact: true,
            })
            .click();
          await fonts.waitFor();
          expect(await fonts.getByRole('listitem').allTextContents()).toEqual([
            'Noto Sans CJK SC',
            'Aptos Display Semibold',
          ]);
          expect(f.state.favoriteWrites).toHaveLength(1);
          expect(await input.inputValue()).toBe('元数据失败不清草稿');
          expect(f.state.messageInputs).toEqual([]);
        } catch (error) {
          await inspectReader?.('failure').catch((captureError: unknown) => {
            readerObservations.push({ captureError: String(captureError) });
          });
          console.error(
            'MET247 metadata reader failure',
            JSON.stringify({
              width,
              theme,
              stage: readerStage,
              observations: readerObservations,
            }),
          );
          throw error;
        } finally {
          release();
          await f.close();
        }
      }, 30000);
    }

  it.each([401, 403, 404, 200])(
    'MET247 metadata denial or an invisible object clears an already loaded preview (%i)',
    async (status) => {
      const f = await fixture();
      try {
        const file = catalogFile(9584, {
          fileName: '撤权后的原件.md',
          category: 'artifact',
        });
        f.state.workbenchFiles.push(file);
        await f.page
          .locator('header')
          .getByRole('button', { name: '交付成果', exact: true })
          .click();
        await f.panel
          .getByRole('region', { name: '交付成果', exact: true })
          .getByRole('button', { name: file.fileName, exact: true })
          .click();
        const content = f.panel
          .locator('[data-document-id]:visible')
          .getByRole('heading', { name: '上传的文件', exact: true });
        await content.waitFor();
        const original = (await content.elementHandle())!;
        f.state.deliverablesStatus = status;
        if (status === 200) f.state.workbenchFiles = [];
        await f.page.evaluate(() =>
          window.dispatchEvent(new Event('allrice:workbench-files-changed')),
        );
        await f.panel.getByText('无权访问', { exact: true }).waitFor();
        expect(await original.evaluate((node) => node.isConnected)).toBe(false);
        expect(
          await f.panel
            .locator('header[aria-label="文件操作"]:visible')
            .count(),
        ).toBe(0);
        expect(f.state.favoriteWrites).toEqual([]);
        expect(f.state.messageInputs).toEqual([]);
      } finally {
        await f.close();
      }
    },
    30000,
  );

  for (const theme of ['light', 'dark'] as const)
    for (const width of [1440, 390]) {
      it(`MET247 three separate same-name objects keep their final download names at ${width}px ${theme}`, async () => {
        const f = await fixture({ width, appearance: theme });
        try {
          await f.page.setViewportSize({
            width,
            height: width === 1440 ? 1000 : 844,
          });
          const names = ['同名交付.md', '同名交付（2）.md', '同名交付（3）.md'];
          const files = names.map((fileName, n) =>
            catalogFile(9570 + n, { fileName, category: 'artifact' }),
          );
          f.state.workbenchFiles.push(...files);
          await f.page
            .locator('header')
            .getByRole('button', { name: '交付成果', exact: true })
            .click();
          const directory = f.panel.getByRole('region', {
            name: '交付成果',
            exact: true,
          });
          await expect.poll(() => directory.locator('article').count()).toBe(3);
          expect(
            new Set(
              await directory
                .locator('article')
                .evaluateAll((nodes) =>
                  nodes.map((node) => node.getAttribute('data-file-id')),
                ),
            ).size,
          ).toBe(3);
          const reviewDir = process.env.ALLRICE_DELIVERABLES_REVIEW_DIR;
          if (reviewDir) {
            await (
              await import('node:fs/promises')
            ).mkdir(reviewDir, { recursive: true });
            await f.page.screenshot({
              path: join(
                reviewDir,
                `${width}-${theme}-deliverables-same-name.png`,
              ),
              animations: 'disabled',
            });
          }
          const file = files[2]!;
          await directory
            .getByRole('button', { name: file.fileName, exact: true })
            .click();
          const toolbar = f.panel.locator(
            'header[aria-label="文件操作"]:visible',
          );
          await toolbar.getByText(file.fileName, { exact: true }).waitFor();
          const download = toolbar.getByRole('link', {
            name: '下载',
            exact: true,
          });
          const url = new URL(
            (await download.getAttribute('href'))!,
            f.page.url(),
          );
          expect(url.searchParams.get('name')).toBe(file.fileName);
          expect(url.pathname).toContain(file.objectId);
          const path = url.pathname + url.search;
          downloadFixtures.set(path, {
            fileName: file.fileName,
            body: '第三份独立对象的原始字节',
          });
          const pending = f.page.waitForEvent('download');
          await download.click();
          const original = await pending;
          expect(original.suggestedFilename()).toBe(file.fileName);
          expect(await readFile((await original.path())!, 'utf8')).toBe(
            '第三份独立对象的原始字节',
          );
          downloadFixtures.delete(path);
          await f.panel
            .getByRole('button', { name: '‹ 交付成果', exact: true })
            .click();
          for (const name of names)
            await directory
              .getByRole('button', { name, exact: true })
              .waitFor();
          expect(f.state.messageInputs).toEqual([]);
        } finally {
          await f.close();
        }
      }, 30000);
    }

  it('MET247 mobile deliverables, personal memory and capabilities icons open their real panels', async () => {
    const f = await fixture({
      width: 390,
      employeeDetails: true,
    });
    try {
      const input = f.page.getByRole('textbox', {
        name: '给 Rice 的消息',
        exact: true,
      });
      await input.fill('手机入口切换期间保留草稿');
      const header = f.page.locator('header');
      await header
        .getByRole('button', { name: '交付成果', exact: true })
        .click();
      await f.panel
        .getByRole('region', { name: '交付成果', exact: true })
        .getByRole('heading', { name: '还没有交付成果', exact: true })
        .waitFor();
      await f.panel
        .getByRole('button', { name: '关闭工作台', exact: true })
        .click();
      await header.getByRole('button', { name: '记忆', exact: true }).click();
      await f.panel
        .getByRole('region', { name: '个人记忆', exact: true })
        .waitFor();
      await f.panel
        .getByRole('heading', { name: '还没有记忆', exact: true })
        .waitFor();
      await f.panel
        .getByRole('button', { name: '返回员工详情', exact: true })
        .click();
      const details = f.page.getByRole('dialog', {
        name: `${f.state.employeeDetails.profile.name}员工详情`,
        exact: true,
      });
      await details.getByRole('button', { name: '关闭', exact: true }).click();
      await details.waitFor({ state: 'hidden' });
      await header.getByRole('button', { name: '能力', exact: true }).click();
      await f.page
        .getByRole('region', { name: 'Rice · 能力', exact: true })
        .getByRole('heading', { name: '还没有场景', exact: true })
        .waitFor();
      expect(await input.inputValue()).toBe('手机入口切换期间保留草稿');
      expect(f.state.messageInputs).toEqual([]);
      expect(f.errors).toEqual([]);
    } finally {
      await f.close();
    }
  });

  async function deliverableScopeFixture(
    options: Parameters<typeof fixture>[0],
    test: string,
  ) {
    const observation: { current?: Awaited<ReturnType<typeof fixture>> } = {};
    const evidence = createFailureEvidence({
      file: import.meta.url,
      test,
      collect: () => ({
        viewer: observation.current?.state.viewer,
        workspace: observation.current?.state.workspace,
        workspaceReads: observation.current?.state.workspaceReads,
        deliverableRequests: observation.current?.state.deliverableRequests,
        settled: [...(observation.current?.state.deliverableSettled ?? [])],
      }),
    });
    const f = await fixture({
      ...options,
      employeeDetails: true,
      failureEvidence: evidence,
    });
    observation.current = f;
    const responses = new Set<Request>();
    f.page.on('response', (response) => responses.add(response.request()));
    return { ...f, evidence, responses };
  }
  async function holdWorkspaceRefresh(
    f: Awaited<ReturnType<typeof deliverableScopeFixture>>,
  ) {
    const hold: { request?: Request; release: () => void } = {
      release: () => {},
    };
    const gate = new Promise<void>((done) => {
      hold.release = done;
    });
    await f.page.route(
      (url) => url.pathname === '/api/v1/workspace',
      async (route) => {
        hold.request = route.request();
        f.evidence.mark('workspace-refresh-held');
        await gate;
        await route.fallback();
      },
    );
    return hold;
  }
  it('MET247 a late authorized A favorite cannot update the known B workspace or its metadata', async () => {
    const f = await deliverableScopeFixture({}, 'MET247 favorite scope');
    let release = () => {};
    let refresh: Awaited<ReturnType<typeof holdWorkspaceRefresh>> | undefined;
    try {
      const file = catalogFile(9581, { fileName: 'A 账号的收藏原件.txt' });
      f.state.workbenchFiles.push(file);
      refresh = await holdWorkspaceRefresh(f);
      const details = await openOwnerDetails(f);
      await expect.poll(() => !!refresh?.request).toBe(true);
      await details.getByRole('button', { name: '关闭', exact: true }).click();
      await f.page
        .locator('header')
        .getByRole('button', { name: '交付成果', exact: true })
        .click();
      const directory = f.panel.getByRole('region', {
        name: '交付成果',
        exact: true,
      });
      await directory
        .getByRole('button', { name: file.fileName, exact: true })
        .click();
      const toolbar = f.panel.locator('header[aria-label="文件操作"]:visible');
      await toolbar
        .getByRole('button', { name: '收藏', exact: true })
        .waitFor();
      const original = (await toolbar.elementHandle())!;
      f.state.favoriteDelay = new Promise<void>((done) => {
        release = done;
      });
      await toolbar.getByRole('button', { name: '收藏', exact: true }).click();
      await expect.poll(() => f.state.favoriteWrites.length).toBe(1);
      expect(await original.evaluate((node) => node.isConnected)).toBe(true);
      expect(f.state.favoriteIds.size).toBe(0);
      const workspaceReads = f.state.workspaceReads;
      f.state.viewer = id(999);
      f.state.workspace = id(998);
      refresh.release();
      await expect
        .poll(() => f.state.workspaceReads)
        .toBeGreaterThan(workspaceReads);
      await expect
        .poll(() => original.evaluate((node) => node.isConnected))
        .toBe(false);
      release();
      await expect
        .poll(() =>
          f.state.favoriteIds.has(`${user}/${workspace}/${file.objectId}`),
        )
        .toBe(true);
      expect([...f.state.favoriteIds]).toEqual([
        `${user}/${workspace}/${file.objectId}`,
      ]);
      expect(
        await f.page.getByText(file.fileName, { exact: true }).count(),
      ).toBe(0);
      expect(
        await f.page.locator('header[aria-label="文件操作"]').count(),
      ).toBe(0);
      expect(f.state.favoriteWrites).toEqual([
        {
          viewerId: user,
          workspaceId: workspace,
          objectId: file.objectId,
          favorite: true,
          expected: user,
        },
      ]);
    } catch (error) {
      await f.evidence.capture(error);
      throw error;
    } finally {
      refresh?.release();
      release();
      await f.close();
      f.evidence.dispose();
    }
  }, 30000);

  it('MET247 keyset pages survive category, employee and search round trips and reject a late old-owner title', async () => {
    const f = await deliverableScopeFixture(
      { employeeCount: 2 },
      'MET247 keyset scope',
    );
    let release = () => {};
    let refresh: Awaited<ReturnType<typeof holdWorkspaceRefresh>> | undefined;
    try {
      for (let n = 0; n < 55; n++)
        f.state.workbenchFiles.push(catalogFile(9600 + n));
      await f.page
        .locator('header')
        .getByRole('button', { name: '交付成果', exact: true })
        .click();
      const directory = f.panel.getByRole('region', {
        name: '交付成果',
        exact: true,
      });
      await expect.poll(() => directory.locator('article').count()).toBe(50);
      await directory
        .locator('[aria-busy]')
        .evaluate((node) => (node.scrollTop = node.scrollHeight));
      await expect.poll(() => directory.locator('article').count()).toBe(55);
      expect(
        f.state.deliverableRequests.filter((request) => request.cursor),
      ).toHaveLength(1);
      const employee = directory.getByRole('combobox', { name: '按员工筛选' });
      const search = directory.getByRole('searchbox', { name: '查找文件' });
      const roundTrips = [
        async () => {
          await directory
            .getByRole('tab', { name: '员工交付', exact: true })
            .click();
          await directory
            .getByText('还没有交付成果', { exact: true })
            .waitFor();
          await directory
            .getByRole('tab', { name: '全部', exact: true })
            .click();
        },
        async () => {
          await employee.selectOption(id(17));
          await directory
            .getByText('还没有交付成果', { exact: true })
            .waitFor();
          await employee.selectOption(id(7));
        },
        async () => {
          await search.fill('资料-9600');
          await expect.poll(() => directory.locator('article').count()).toBe(1);
          await search.fill('');
        },
      ];
      for (const roundTrip of roundTrips) {
        await roundTrip();
        await expect.poll(() => directory.locator('article').count()).toBe(50);
        await directory.locator(`[data-file-id="${id(9600)}"]`).waitFor();
        expect(f.state.deliverableRequests.at(-1)?.cursor).toBeUndefined();
        await directory
          .locator('[aria-busy]')
          .evaluate((node) => (node.scrollTop = node.scrollHeight));
        await expect.poll(() => directory.locator('article').count()).toBe(55);
      }
      f.state.fileDelay = new Promise<void>((done) => {
        release = done;
      });
      const [oldRequest] = await Promise.all([
        f.page.waitForRequest((request) => {
          const url = new URL(request.url());
          return (
            url.pathname === '/api/v1/workbench/files' &&
            url.searchParams.get('query') === '资料'
          );
        }),
        directory.getByRole('searchbox', { name: '查找文件' }).fill('资料'),
      ]);
      await expect
        .poll(() => f.state.deliverableRequests.at(-1)?.query)
        .toBe('资料');
      const oldRead = f.state.deliverableRequests.at(-1)!;
      const oldNode = (await directory.elementHandle())!;
      refresh = await holdWorkspaceRefresh(f);
      const details = await openOwnerDetails(f);
      await expect.poll(() => !!refresh?.request).toBe(true);
      await details.getByRole('button', { name: '关闭', exact: true }).click();
      expect(await oldNode.evaluate((node) => node.isConnected)).toBe(true);
      expect(oldRequest.failure()).toBeNull();
      expect(f.responses.has(oldRequest)).toBe(false);
      expect(f.state.deliverableSettled.has(oldRead)).toBe(false);
      f.evidence.mark('old-directory-pending-before-identity');
      const workspaceReads = f.state.workspaceReads;
      f.state.viewer = id(999);
      f.state.workspace = id(998);
      f.state.fileDelay = null;
      refresh.release();
      await expect
        .poll(() => f.state.workspaceReads)
        .toBeGreaterThan(workspaceReads);
      await expect
        .poll(() => oldNode.evaluate((node) => node.isConnected))
        .toBe(false);
      expect(
        await f.page.getByText('资料-9600.txt', { exact: true }).count(),
      ).toBe(0);
      await f.page
        .locator('header')
        .getByRole('button', { name: '交付成果', exact: true })
        .click();
      await f.panel
        .getByRole('heading', { name: '还没有交付成果', exact: true })
        .waitFor();
      release();
      await expect
        .poll(() => f.state.deliverableSettled.has(oldRead))
        .toBe(true);
      await expect
        .poll(() => f.page.getByText('资料-9600.txt', { exact: true }).count())
        .toBe(0);
      expect(
        await f.page.locator('header[aria-label="文件操作"]').count(),
      ).toBe(0);
    } catch (error) {
      await f.evidence.capture(error);
      throw error;
    } finally {
      refresh?.release();
      release();
      await f.close();
      f.evidence.dispose();
    }
  }, 30000);

  it.each([1440, 390])(
    'MET247 an application file link resolves my object before showing its title and clears a late old-account detail at %ipx',
    async (width) => {
      const f = await deliverableScopeFixture(
        { width },
        `MET247 file link scope ${width}`,
      );
      let release = () => {};
      let refresh: Awaited<ReturnType<typeof holdWorkspaceRefresh>> | undefined;
      try {
        const file = catalogFile(9590, { fileName: '本人链接原件.txt' });
        f.state.workbenchFiles.push(file);
        const link = `${origin}/?session=${A}&file=${file.objectId}&workspaceId=${workspace}`;
        await f.page.goto(link);
        await f.panel
          .locator('header[aria-label="文件操作"]')
          .getByText(file.fileName, { exact: true })
          .waitFor();
        expect(
          f.state.deliverableRequests.some(
            (request) => request.objectId === file.objectId,
          ),
        ).toBe(true);
        await f.panel
          .getByRole('button', { name: '关闭工作台', exact: true })
          .click();
        refresh = await holdWorkspaceRefresh(f);
        const details = await openOwnerDetails(f);
        await expect.poll(() => !!refresh?.request).toBe(true);
        await details
          .getByRole('button', { name: '关闭', exact: true })
          .click();
        if (width === 390)
          await f.page
            .getByRole('button', { name: '收起侧边栏', exact: true })
            .click();
        const objectReads = f.state.deliverableRequests.filter(
          (request) => request.objectId === file.objectId,
        ).length;
        f.state.fileDelay = new Promise<void>((done) => {
          release = done;
        });
        const linkRequests: Request[] = [];
        const observeRequest = (request: Request) => {
          const url = new URL(request.url());
          if (
            url.pathname === '/api/v1/workbench/files' &&
            url.searchParams.get('objectId') === file.objectId
          )
            linkRequests.push(request);
        };
        f.page.on('request', observeRequest);
        await f.page
          .locator('header')
          .getByRole('button', { name: '交付成果', exact: true })
          .click();
        await expect
          .poll(
            () =>
              f.state.deliverableRequests.filter(
                (request) => request.objectId === file.objectId,
              ).length,
          )
          .toBeGreaterThan(objectReads);
        const directory = f.panel.getByRole('region', {
          name: '交付成果',
          exact: true,
        });
        await directory.waitFor();
        const pending = () =>
          linkRequests.filter((request) => {
            const record = f.state.deliverableRequestObjects.get(request);
            return (
              record &&
              request.failure() === null &&
              !f.responses.has(request) &&
              !f.state.deliverableSettled.has(record)
            );
          });
        // Reopening briefly activates the retained detail before the module
        // effect selects files. Bind the one live directory read, not that
        // legitimately cancelled metadata read or an unrelated last record.
        await expect.poll(() => pending().length).toBe(1);
        const [oldRequest] = pending();
        if (!oldRequest) throw Error('One live file-link request is required.');
        const oldRead = f.state.deliverableRequestObjects.get(oldRequest);
        if (!oldRead) throw Error('The live request must reach this fixture.');
        f.page.off('request', observeRequest);
        const oldNode = (await directory.elementHandle())!;
        expect(await oldNode.evaluate((node) => node.isConnected)).toBe(true);
        expect(oldRequest.failure()).toBeNull();
        expect(f.responses.has(oldRequest)).toBe(false);
        expect(f.state.deliverableSettled.has(oldRead)).toBe(false);
        f.evidence.mark('old-file-link-pending-before-identity', {
          selected: linkRequests.indexOf(oldRequest),
          requests: linkRequests.map((request, index) => {
            const record = f.state.deliverableRequestObjects.get(request);
            return {
              index,
              recordIndex: record
                ? f.state.deliverableRequests.indexOf(record)
                : -1,
              failure: request.failure(),
              response: f.responses.has(request),
              settled: record ? f.state.deliverableSettled.has(record) : false,
            };
          }),
        });
        const workspaceReads = f.state.workspaceReads;
        f.state.viewer = id(999);
        f.state.fileDelay = null;
        refresh.release();
        await expect
          .poll(() => f.state.workspaceReads)
          .toBeGreaterThan(workspaceReads);
        await expect
          .poll(() => oldNode.evaluate((node) => node.isConnected))
          .toBe(false);
        await f.panel.getByText('无权访问', { exact: true }).waitFor();
        release();
        await expect
          .poll(() => f.state.deliverableSettled.has(oldRead))
          .toBe(true);
        expect(
          await f.page.getByText(file.fileName, { exact: true }).count(),
        ).toBe(0);
        expect(
          await f.panel
            .getByRole('link', { name: '下载', exact: true })
            .count(),
        ).toBe(0);
        expect(f.state.workbenchReferenceUses).toEqual([]);
      } catch (error) {
        await f.evidence.capture(error);
        throw error;
      } finally {
        refresh?.release();
        release();
        await f.close();
        f.evidence.dispose();
      }
    },
    30000,
  );

  it('MET160 keeps the chosen files tab when an artifact list arrives late, and honors explicit reopening', async () => {
    const f = await fixture();
    let release!: () => void;
    f.state.delay = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.state.items = [artifact(10)];
    try {
      await f.page.reload();
      await f.page
        .getByRole('button', { name: '交付成果', exact: true })
        .click();
      const tree = f.panel.getByRole('region', {
        name: '交付成果',
        exact: true,
      });
      await tree.waitFor();
      release();
      await tree
        .getByRole('button', { name: 'report-10.md', exact: true })
        .waitFor();
      expect(await tree.isVisible()).toBe(true);
      await f.openWorkbench();
      await f.panel.getByRole('tab', { name: /^report-10.md/ }).waitFor();
      expect(await tree.isVisible()).toBe(false);
      await f.page
        .getByRole('button', { name: '交付成果', exact: true })
        .click();
      await tree.waitFor();
      await f.openWorkbench();
      expect(await tree.isVisible()).toBe(false);
    } finally {
      release();
      await f.close();
    }
  });

  it('switches native dock tabs in place without replaying the panel entrance', async () => {
    const f = await fixture({ artifacts: true });
    try {
      await f.panel.getByRole('heading', { name: /COIN/ }).waitFor();
      await f.page
        .getByRole('button', { name: '交付成果', exact: true })
        .click();
      await f.panel
        .getByRole('region', { name: '交付成果', exact: true })
        .waitFor();
      // The initial panel entrance may finish; tab changes below must not animate.
      await f.page.waitForTimeout(400);
      const offsets = await f.panel.evaluate(async (panel) => {
        const samples: number[] = [];
        for (let i = 0; i < 8; i++) {
          const host = panel.querySelector<HTMLElement>(
            '[data-dockkit-host="dock"]:not([hidden])',
          )!;
          const tabs = [...host.querySelectorAll<HTMLElement>('[role="tab"]')];
          const target = tabs.find((t) =>
            i % 2 === 0
              ? t.textContent?.includes('report-10')
              : t.textContent?.includes('交付成果'),
          )!;
          target.click();
          for (let frame = 0; frame < 3; frame++) {
            await new Promise(requestAnimationFrame);
            const active = panel.querySelector<HTMLElement>(
              '[data-dockkit-host="dock"]:not([hidden])',
            )!;
            samples.push(
              active.getBoundingClientRect().left -
                panel.getBoundingClientRect().left,
            );
          }
        }
        return samples;
      });
      expect(Math.max(...offsets.map(Math.abs))).toBeLessThan(1);
      expect(
        await f.panel
          .getByRole('region', { name: '交付成果', exact: true })
          .isVisible(),
      ).toBe(true);
      expect(f.errors).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it('honors repeated empty-catalog header switches immediately, including behind a modal and a delayed refresh', async () => {
    const f = await fixture({ employeeDetails: true });
    let release = () => {};
    try {
      const entry = f.page
        .locator('header')
        .getByRole('button', { name: '记忆', exact: true });
      const files = f.page
        .locator('header')
        .getByRole('button', { name: '交付成果', exact: true });
      await files.click();
      await f.panel
        .getByRole('region', { name: '交付成果', exact: true })
        .waitFor();
      await f.page.waitForTimeout(400);
      f.state.delay = new Promise<void>((resolve) => {
        release = resolve;
      });
      for (let i = 0; i < 6; i++) {
        await entry.evaluate((button: HTMLButtonElement) => button.click());
        await expect
          .poll(() =>
            f.panel
              .getByRole('tab', { name: /^记忆/ })
              .getAttribute('aria-selected'),
          )
          .toBe('true');
        expect(
          await f.panel
            .getByRole('region', { name: '交付成果', exact: true })
            .isVisible(),
        ).toBe(false);
        await files.evaluate((button: HTMLButtonElement) => button.click());
        await expect
          .poll(() =>
            f.panel
              .getByRole('tab', { name: /^交付成果/ })
              .getAttribute('aria-selected'),
          )
          .toBe('true');
      }
      await openCapabilities(f);
      await f.page.getByRole('dialog', { name: '设置', exact: true }).waitFor();
      release();
      f.state.delay = null;
      expect(await f.page.locator('#artifact-workbench').count()).toBe(1);
      const offsets = await f.panel.evaluate(async (panel) => {
        const samples: number[] = [];
        const end = performance.now() + 450;
        do {
          await new Promise(requestAnimationFrame);
          const hosts = panel.querySelectorAll<HTMLElement>(
            '[data-dockkit-host="dock"]:not([hidden])',
          );
          if (hosts.length !== 1) throw Error('Unexpected duplicate dock');
          samples.push(
            hosts[0]!.getBoundingClientRect().left -
              panel.getBoundingClientRect().left,
          );
        } while (performance.now() < end);
        return samples;
      });
      expect(Math.max(...offsets.map(Math.abs))).toBeLessThan(1);
      expect(
        await f.panel
          .getByRole('region', { name: '交付成果', exact: true })
          .isVisible(),
      ).toBe(true);
      await f.page
        .getByRole('dialog', { name: '设置', exact: true })
        .getByRole('button', { name: '关闭设置', exact: true })
        .click();
      await entry.click();
      expect(
        await f.panel
          .getByRole('tab', { name: /^记忆/ })
          .getAttribute('aria-selected'),
      ).toBe('true');
      await files.click();
      expect(await f.page.locator('#artifact-workbench').count()).toBe(1);
      expect(f.errors).toEqual([]);
      expect(f.writes).toEqual([]);
    } finally {
      release();
      await f.close();
    }
  });

  it('MET160 published official PDF chunk renders actual PDF bytes with its bundled worker', async () => {
    const f = await fixture({ artifacts: true });
    try {
      // A real one-page PDF, with offsets computed from its actual object bytes.
      const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      ];
      const content =
        'BT /F1 16 Tf 30 350 Td (Allrice native PDF preview) Tj ET';
      objects.push(
        `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
      );
      let pdf = '%PDF-1.4\n';
      const offsets = [0];
      objects.forEach((object, index) => {
        offsets.push(Buffer.byteLength(pdf));
        pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
      });
      const xref = Buffer.byteLength(pdf);
      pdf += `xref\n0 6\n0000000000 65535 f \n${offsets
        .slice(1)
        .map((offset) => String(offset).padStart(10, '0') + ' 00000 n ')
        .join(
          '\n',
        )}\ntrailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
      f.state.officePreview = {
        kind: 'pdf',
        base64: Buffer.from(pdf).toString('base64'),
      };
      await f.page.reload();
      const canvas = f.panel.getByRole('img', {
        name: 'PDF 第 1 页',
        exact: true,
      });
      await canvas.waitFor({ timeout: 15000 });
      await expect
        .poll(() =>
          canvas.evaluate((element) => (element as HTMLCanvasElement).width),
        )
        .toBeGreaterThan(300);
      await f.panel
        .getByText('Allrice native PDF preview', { exact: true })
        .waitFor();
      expect(
        await f.page.evaluate(() => Object.hasOwn(window, '__ModuleLoader__')),
      ).toBe(false);
      await f.page.screenshot({ path: '/tmp/allrice-met160-native-pdf.png' });
    } finally {
      await f.close();
    }
  }, 25_000);

  it
    .skipIf(!process.env.ALLRICE_OFFICE_PREVIEW_DIR)
    .each(['docx', 'xlsx', 'pptx'])(
    'MET160 real %s renderer output opens in native zoom viewport',
    { tags: ['manual:ALLRICE_OFFICE_PREVIEW_DIR'], timeout: 25_000 },
    async (format) => {
      const rendered = OfficeRenderResponseSchema.parse(
        JSON.parse(
          await readFile(
            join(process.env.ALLRICE_OFFICE_PREVIEW_DIR!, `${format}.json`),
            'utf8',
          ),
        ),
      );
      const f = await fixture({ artifacts: true });
      try {
        f.state.officePreview = officePreview(rendered);
        await f.page.reload();
        await f.openWorkbench();
        const preview = f.panel.getByRole('region', {
          name: 'Office 文档预览',
        });
        const page = preview.getByRole('img', { name: 'Office 文档第 1 页' });
        await page.waitFor();
        await expect
          .poll(() =>
            page.evaluate((element: HTMLImageElement) => element.naturalWidth),
          )
          .toBeGreaterThan(500);
        await preview
          .locator('[data-document-zoom-frame]')
          .scrollIntoViewIfNeeded();
        const frame = await preview
          .locator('[data-document-zoom-mode]')
          .boundingBox();
        expect(frame).not.toBeNull();
        await f.page.mouse.move(
          frame!.x + frame!.width / 2,
          frame!.y + frame!.height - 20,
        );
        await preview.getByRole('button', { name: '选择缩放比例' }).click();
        await f.page
          .getByRole('menuitem', { name: '150%', exact: true })
          .click();
        await expect
          .poll(() =>
            preview.getByRole('button', { name: '选择缩放比例' }).innerText(),
          )
          .toContain('150%');
        await preview.getByRole('button', { name: '选择缩放比例' }).click();
        await f.page
          .getByRole('menuitem', { name: '适应宽度', exact: true })
          .click();
        await preview
          .locator('[data-document-zoom-scrollport]')
          .evaluate((element) => {
            element.scrollTop = 0;
            element.scrollLeft = 0;
          });
        await preview.evaluate((element) =>
          element.scrollIntoView({ block: 'start' }),
        );
        await f.page.screenshot({
          path: `/tmp/allrice-met160-native-${format}.png`,
        });
        if (rendered.pages.length > 1) {
          await preview
            .getByRole('img', { name: 'Office 文档第 2 页' })
            .scrollIntoViewIfNeeded();
        }
      } finally {
        await f.close();
      }
    },
  );

  it('shows Office pages and actual formula errors without confusing rendering with layout approval', async () => {
    const f = await fixture({ artifacts: true });
    try {
      const png =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=';
      f.state.officePreview = {
        kind: 'office',
        checksum: `sha256:${'a'.repeat(64)}`,
        format: 'xlsx',
        pageCount: 3,
        pages: [
          { number: 1, base64: png },
          { number: 2, base64: png },
        ],
        formulaCount: 2,
        formulaErrorCount: 1,
        formulas: [
          { sheet: '明细', cell: 'C2', formula: 'B2*2', type: 'n', value: 60 },
          {
            sheet: '明细',
            cell: 'D2',
            formula: '1/0',
            type: 'e',
            value: '#DIV/0!',
          },
        ],
      };
      await f.page.reload();
      await f.openWorkbench();
      const preview = f.panel.getByRole('region', { name: 'Office 文档预览' });
      await preview.waitFor();
      expect(await preview.innerText()).toContain('发现 1 个公式错误');
      expect(await preview.innerText()).toContain('展示前 2 页');
      await preview.locator('summary').click();
      expect(await preview.innerText()).toContain('#DIV/0!');
      expect(await preview.innerText()).toContain('60');
      await preview.getByRole('img', { name: 'Office 文档第 2 页' }).waitFor();
      expect(
        await preview.getByRole('button', { name: /上一页|下一页/ }).count(),
      ).toBe(0);
      expect(
        await preview.locator('[data-document-zoom-scrollport]').count(),
      ).toBe(1);
      expect(await preview.innerText()).not.toContain('请检查分页');
    } finally {
      await f.close();
    }
  });

  it.each([
    [1440, false],
    [1440, true],
    [390, false],
    [390, true],
  ] as const)(
    'mixed native image and document delivery at %ipx streaming=%s stays compact, previews and downloads after reload',
    async (width, streamingOutput) => {
      const f = await fixture({
        width,
        touch: width === 390,
        running: true,
        streamingOutput,
      });
      try {
        const png = await f.page.evaluate(() => {
          const c = document.createElement('canvas');
          c.width = 1200;
          c.height = 300;
          const ctx = c.getContext('2d')!;
          ctx.fillStyle = 'white';
          ctx.fillRect(0, 0, 1200, 300);
          ctx.fillStyle = '#ff8a00';
          ctx.beginPath();
          ctx.arc(600, 150, 100, 0, Math.PI * 2);
          ctx.fill();
          // Deterministic texture makes this a realistic large PNG rather
          // than a tiny solid-color image that misses the old preview limit.
          const pixels = ctx.getImageData(0, 0, 1200, 300);
          let seed = 163;
          for (let i = 0; i < pixels.data.length; i++) {
            if (i % 4 === 3) continue;
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            pixels.data[i] = (pixels.data[i]! & 0xf0) | (seed >>> 28);
          }
          ctx.putImageData(pixels, 0, 0);
          return c.toDataURL('image/png').split(',')[1]!;
        });
        expect(Buffer.from(png, 'base64').length).toBeGreaterThan(512_000);
        const img = artifact(10);
        img.version.fileName = '圆形海报.png';
        img.version.format = 'png';
        img.object.mediaType = 'image/png';
        img.object.sizeBytes = Buffer.from(png, 'base64').length;
        img.version.version = 2;
        const slides = artifact(11);
        slides.version.fileName = '企业介绍.pptx';
        slides.version.format = 'pptx';
        slides.object.mediaType =
          'application/vnd.openxmlformats-officedocument.presentationml.presentation';
        const otherImage = artifact(12);
        otherImage.version.fileName = '浅色Logo.png';
        otherImage.version.format = 'png';
        otherImage.object.mediaType = 'image/png';
        otherImage.object.sizeBytes = img.object.sizeBytes;
        f.state.officePreview = {
          kind: 'image',
          mediaType: 'image/png',
          base64: png,
        };
        await f.page.route('**/api/v1/files/*/download?*', (route) =>
          route.fulfill({
            contentType: 'image/png',
            headers: {
              'content-disposition':
                "attachment; filename*=UTF-8''" +
                encodeURIComponent(img.version.fileName),
            },
            body: Buffer.from(png, 'base64'),
          }),
        );
        f.state.reply = '已把蓝色圆形修改为橙色，并保留原图版本。';
        f.state.workMethods = ['cloud_images'];
        f.finishRun();
        f.state.items = [slides, img, otherImage];
        const message = f.page.locator('#message-' + id(20));
        const cards = message.locator('[data-presented-file]');
        const picture = f.page
          .getByRole('button', {
            name: '侧栏预览 圆形海报.png',
            exact: true,
          })
          .first();
        await picture.waitFor();
        const closePanel = f.panel.getByRole('button', {
          name: '关闭工作台',
          exact: true,
        });
        if (await closePanel.isVisible()) await closePanel.click();
        await expect.poll(() => cards.count()).toBe(3);
        const checkLayout = async () => {
          // Closing the dock animates the conversation width. Wait for its
          // native container breakpoint before measuring the settled rows.
          await expect
            .poll(async () => {
              const first = await cards.nth(0).boundingBox();
              const second = await cards.nth(1).boundingBox();
              return !!first && !!second && second.x > first.x;
            })
            .toBe(width === 1440);
          const boxes = await cards.evaluateAll((elements) =>
            elements.map((element) => {
              const box = element.getBoundingClientRect();
              return { x: box.x, y: box.y, height: box.height };
            }),
          );
          expect(boxes).toHaveLength(3);
          for (const box of boxes) expect(box.height).toBeCloseTo(60, 0);
          expect(boxes[2]!.x).toBeCloseTo(boxes[0]!.x, 0);
          if (width === 1440) {
            expect(boxes[1]!.y).toBeCloseTo(boxes[0]!.y, 0);
            expect(boxes[1]!.x).toBeGreaterThan(boxes[0]!.x);
            expect(boxes[2]!.y - boxes[0]!.y).toBeCloseTo(70, 0);
          } else {
            expect(boxes[1]!.x).toBeCloseTo(boxes[0]!.x, 0);
            expect(boxes[1]!.y - boxes[0]!.y).toBeCloseTo(70, 0);
            expect(boxes[2]!.y - boxes[1]!.y).toBeCloseTo(70, 0);
          }
        };
        await checkLayout();
        expect(
          await message
            .getByRole('button', {
              name: '侧栏预览 圆形海报.png',
              exact: true,
            })
            .count(),
        ).toBe(1);
        await f.page.locator('#message-' + id(20)).hover();
        expect(
          await f.page
            .getByRole('group', { name: '工作方式', exact: true })
            .innerText(),
        ).toContain('云端-图片');
        expect(
          await f.page
            .locator('body')
            .evaluate((el) => el.scrollWidth <= innerWidth),
        ).toBe(true);
        await picture.click();
        const preview = f.panel.locator('[data-image-preview] img:visible');
        await preview.waitFor();
        await expect
          .poll(() =>
            preview.evaluate((element: HTMLImageElement) => ({
              width: element.naturalWidth,
              height: element.naturalHeight,
            })),
          )
          .toEqual({ width: 1200, height: 300 });
        const zoomFrame = f.panel.locator('[data-document-zoom-frame]:visible');
        await zoomFrame.scrollIntoViewIfNeeded();
        const bounds = (await zoomFrame.boundingBox())!;
        await f.page.mouse.move(
          bounds.x + bounds.width / 2,
          bounds.y + bounds.height - 20,
        );
        await f.panel
          .getByRole('button', { name: '放大', exact: true })
          .click();
        expect(
          await f.panel
            .locator('[data-document-zoom-scrollport]:visible')
            .count(),
        ).toBe(1);
        await f.panel
          .getByRole('button', { name: '关闭工作台', exact: true })
          .click();
        await f.page.reload();
        await picture.waitFor();
        await checkLayout();
        await picture.scrollIntoViewIfNeeded();
        await f.page.screenshot({
          path: `/tmp/allrice-native-delivery-${width}-${streamingOutput}.png`,
        });
        const card = f.page
          .locator('[data-presented-file]')
          .filter({ hasText: '圆形海报.png' })
          .first();
        await card
          .getByRole('button', { name: '圆形海报.png 文件选项' })
          .click();
        const downloaded = f.page.waitForEvent('download');
        await f.page
          .getByRole('menuitem', { name: '下载文件', exact: true })
          .click();
        const download = await downloaded;
        expect(download.suggestedFilename()).toBe('圆形海报.png');
        expect(new URL(download.url()).pathname).toBe(
          `/api/v1/files/${img.object.id}/download`,
        );
        expect(new URL(download.url()).searchParams.get('name')).toBe(
          img.version.fileName,
        );
        await picture.click();
        await preview.waitFor();
      } finally {
        await f.close();
      }
    },
    30_000,
  );

  it.each([1440, 390])(
    'native delivery cards preview and download at width %i',
    async (width) => {
      const f = await fixture({ artifacts: true, width });
      try {
        const card = f.page
          .locator('[data-presented-file]')
          .filter({ hasText: 'report-10.md' })
          .first();
        await card.waitFor();
        expect(await card.locator('svg').count()).toBeGreaterThan(0);
        expect(
          await card
            .getByRole('button', { name: '打开 report-10.md', exact: true })
            .count(),
        ).toBe(0);
        const menu = card.getByRole('button', {
          name: 'report-10.md 文件选项',
        });
        await menu.click();
        await f.page
          .getByRole('menuitem', { name: '侧栏预览', exact: true })
          .waitFor();
        expect(await f.page.getByRole('menuitem').allTextContents()).toEqual([
          '侧栏预览',
          '下载文件',
        ]);
        await f.page.keyboard.press('Escape');
        await expect
          .poll(() =>
            f.page
              .getByRole('menuitem', { name: '侧栏预览', exact: true })
              .count(),
          )
          .toBe(0);
        await menu.click();
        await f.page
          .getByRole('menuitem', { name: '侧栏预览', exact: true })
          .click();
        await f.panel.getByRole('heading', { name: /COIN/ }).waitFor();
        await f.panel
          .getByRole('button', { name: '关闭工作台', exact: true })
          .click();
        await f.page.route('**/api/v1/files/*/download?*', (route) =>
          route.fulfill({
            status: 200,
            contentType: 'text/markdown',
            headers: {
              'content-disposition': 'attachment; filename="report-10.md"',
            },
            body: report,
          }),
        );
        await menu.click();
        const downloadEvent = f.page.waitForEvent('download');
        await f.page
          .getByRole('menuitem', { name: '下载文件', exact: true })
          .click();
        const download = await downloadEvent;
        expect(download.suggestedFilename()).toBe('report-10.md');
        expect(new URL(download.url()).pathname).toBe(
          `/api/v1/files/${artifact(10).object.id}/download`,
        );
        expect(await f.panel.count()).toBe(0);
        expect(
          await f.page
            .locator('body')
            .evaluate((body) => body.scrollWidth <= innerWidth),
        ).toBe(true);
      } finally {
        await f.close();
      }
    },
  );

  it.each([1440, 390])(
    'Office paper canvas scrolls continuously in both themes at width %i',
    async (width) => {
      const f = await fixture({ artifacts: true, width });
      try {
        const png = await f.page.evaluate(() => {
          const canvas = document.createElement('canvas');
          canvas.width = 900;
          canvas.height = 1200;
          const c = canvas.getContext('2d')!;
          c.fillStyle = '#fff';
          c.fillRect(0, 0, 900, 1200);
          c.fillStyle = '#163b65';
          c.font = '40px sans-serif';
          c.fillText('Office document preview', 60, 100);
          return canvas.toDataURL('image/png').split(',')[1]!;
        });
        f.state.officePreview = {
          kind: 'office',
          checksum: `sha256:${'a'.repeat(64)}`,
          format: 'xlsx',
          pageCount: 2,
          pages: [
            { number: 1, base64: png },
            { number: 2, base64: png },
          ],
          formulaCount: 0,
          formulaErrorCount: 0,
          formulas: [],
        };
        await f.page.reload();
        await f.openWorkbench();
        const preview = f.panel.getByRole('region', {
          name: 'Office 文档预览',
        });
        const second = preview.getByRole('img', { name: 'Office 文档第 2 页' });
        await second.waitFor();
        expect(await preview.locator('summary').count()).toBe(0);
        const scroll = preview.locator('[data-document-zoom-scrollport]');
        const paper = preview.locator('[data-document-zoom-surface]').first();
        const topInset = await paper.evaluate((el) => {
          const canvas = el.parentElement!;
          return (
            el.getBoundingClientRect().top - canvas.getBoundingClientRect().top
          );
        });
        expect(
          Math.abs(topInset - (width === 390 ? 8 : 12)),
        ).toBeLessThanOrEqual(0.5);
        await expect
          .poll(() =>
            scroll.evaluate((el) => el.scrollHeight > el.clientHeight),
          )
          .toBe(true);
        expect(
          await scroll.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        ).toBe(true);
        expect(
          await paper.evaluate((el) => getComputedStyle(el).backgroundColor),
        ).toBe('rgb(255, 255, 255)');
        const canvasColor = () =>
          scroll.evaluate(
            (el) =>
              getComputedStyle(el.parentElement!.parentElement!)
                .backgroundColor,
          );
        const light = await canvasColor();
        expect(light).not.toBe('rgb(255, 255, 255)');
        expect(light).not.toBe('rgba(0, 0, 0, 0)');
        await f.page.evaluate(() =>
          document.body.setAttribute('data-ds-dark-theme', ''),
        );
        expect(await canvasColor()).not.toBe(light);
        await second.scrollIntoViewIfNeeded();
        expect(await scroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
        expect(
          await f.page
            .locator('body')
            .evaluate((body) => body.scrollWidth <= innerWidth),
        ).toBe(true);
        await f.page.screenshot({
          path: `/tmp/allrice-office-continuous-${width}.png`,
        });
      } finally {
        await f.close();
      }
    },
  );

  it.each([1440, 390])(
    'resolves chat downloads only for this Run’s authenticated artifacts at width %i',
    async (width) => {
      const f = await fixture({ artifacts: true, width });
      try {
        const path = `/api/v1/files/${artifact(10).object.id}/download`;
        f.state.reply = `[下载报告](https://allrice.example${path}?name=wrong)\n\n[下载 report-10.md](/api/v1/files/broken-id?name=wrong)\n\n[原始来源](https://example.org/source)`;
        await f.page.reload();
        const link = f.page.getByRole('link', {
          name: '下载报告',
          exact: true,
        });
        await expect
          .poll(() => link.getAttribute('href'))
          .toBe(`${origin}${path}?name=report-10.md`);
        const repaired = f.page.getByRole('link', {
          name: '下载 report-10.md',
          exact: true,
        });
        expect(await repaired.getAttribute('href')).toBe(
          `${origin}${path}?name=report-10.md`,
        );
        // Native Markdown opens HTTP links without navigating away from the chat.
        expect(await link.getAttribute('target')).toBe('_blank');
        expect(await link.getAttribute('rel')).toBe('noopener noreferrer');
        // The --ar-link design token (MET-214 L04): 500 was 4.23:1 on white.
        expect(
          await link.evaluate((node) => getComputedStyle(node).color),
        ).toBe('rgb(30, 64, 175)');
        await f.page.evaluate(() =>
          document.body.setAttribute('data-ds-dark-theme', ''),
        );
        expect(
          await link.evaluate((node) => getComputedStyle(node).color),
        ).toBe('rgb(183, 200, 254)');
        await f.page.evaluate(() =>
          document.body.removeAttribute('data-ds-dark-theme'),
        );
        const pageCount = f.page.context().pages().length;
        await link.click();
        await f.panel.getByRole('heading', { name: /COIN/ }).waitFor();
        expect(
          await f.panel
            .locator('header[aria-label="文件操作"]')
            .getByRole('link', { name: '下载', exact: true })
            .getAttribute('href'),
        ).toContain(
          `/api/v1/workbench/files/${artifact(10).object.id}/download`,
        );
        expect(f.page.context().pages()).toHaveLength(pageCount);
        expect(new URL(f.page.url()).pathname).toBe('/');
        expect(
          await f.page
            .getByRole('link', { name: '原始来源', exact: true })
            .getAttribute('href'),
        ).toBe('https://example.org/source');
        // Even a known file in the Session cannot resolve another Run's link.
        f.state.items = [
          {
            ...artifact(10),
            provenance: { ...artifact(10).provenance, runId: id(90) },
          },
        ];
        await f.page.reload();
        await expect
          .poll(() => link.getAttribute('href'))
          .toBe(`https://allrice.example${path}?name=wrong`);
        expect(await repaired.count()).toBe(0);
      } finally {
        await f.close();
      }
    },
  );

  it(
    'MET-210 keeps cloud work settings and drafts available after retiring assistant controls',
    { timeout: 20_000 },
    async () => {
      const f = await fixture();
      try {
        const composer = f.page.getByRole('textbox', {
          name: '给 Rice 的消息',
        });
        await composer.fill('保留我的原始问题');
        await openCapabilities(f);
        const dialog = f.page.getByRole('dialog', {
          name: '设置',
          exact: true,
        });
        const glyphs = await dialog
          .locator('nav button svg')
          .evaluateAll((nodes) => nodes.map((node) => node.innerHTML));
        expect(glyphs.length).toBe(5);
        expect(new Set(glyphs).size).toBe(glyphs.length);
        expect(
          await f.page
            .locator('header')
            .getByRole('button', { name: '能力与环境', exact: true })
            .count(),
        ).toBe(0);
        await dialog
          .getByRole('button', { name: '准备报告与文件交付任务' })
          .waitFor();
        expect(
          await dialog
            .locator('[data-capability]')
            .evaluateAll((cards) =>
              cards.map((card) => card.getAttribute('data-capability')),
            ),
        ).toEqual([
          'report',
          'cloud_command',
          'cloud_browser',
          'boost',
          'teamwork',
        ]);
        expect(
          await dialog.locator('[data-capability="assistants"]').count(),
        ).toBe(0);
        expect(
          await dialog.getByRole('switch', { name: '子智能体' }).count(),
        ).toBe(0);
        expect(
          await dialog
            .locator('[data-capability="boost"]')
            .getByRole('button', { name: /准备/ })
            .count(),
        ).toBe(0);
        expect(await dialog.getByRole('link', { name: /配置/ }).count()).toBe(
          0,
        );
        await f.page.screenshot({
          path: '/tmp/met147-capabilities-desktop.png',
        });
        await dialog
          .getByRole('button', { name: '准备报告与文件交付任务' })
          .click();
        expect(await composer.inputValue()).toContain('保留我的原始问题');
        // The prompt keeps the delivery intent in words, not a tool name.
        expect(await composer.inputValue()).toContain(
          '保存为正式交付的 Markdown 文件',
        );
        expect(await composer.inputValue()).not.toContain('workspace.export');
        await expect
          .poll(() => composer.evaluate((e) => e === document.activeElement))
          .toBe(true);
        expect(f.writes).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );

  it('UX01-B bridges missing configuration to the real pairing dialog and refreshes on return', async () => {
    const f = await fixture({ width: 390 });
    try {
      await openCapabilities(f, 'computer');
      const dialog = f.page.getByRole('dialog', { name: '设置', exact: true });
      const card = dialog.locator('[data-capability="local_files"]');
      await card.getByRole('button', { name: '连接与管理电脑' }).click();
      const bridge = f.page
        .getByRole('dialog', {
          name: '设置',
          exact: true,
        })
        .locator('[data-bridge-settings]');
      await bridge.waitFor();
      await bridge
        .getByRole('link', { name: /下载 AllRice 助手（Apple 芯片）/ })
        .waitFor();
      const calls = f.state.readinessRequests;
      await f.page.keyboard.press('Escape');
      await expect.poll(() => f.state.readinessRequests).toBeGreaterThan(calls);
      await openCapabilities(f);
      await dialog.waitFor();
      await f.page.keyboard.press('Shift+Tab');
      expect(
        await dialog.evaluate((e) => e.contains(document.activeElement)),
      ).toBe(true);
      expect(
        await dialog.evaluate((e) => e.scrollWidth <= e.clientWidth + 1),
      ).toBe(true);
      await f.page.screenshot({
        path: '/tmp/met147-capabilities-mobile.png',
      });
    } finally {
      await f.close();
    }
  });

  it.each([
    [1440, 'light'],
    [1440, 'dark'],
    [390, 'light'],
    [390, 'dark'],
  ] as const)(
    'MET-214 offers one Apple silicon AllRice 助手 download in 我的电脑 at width %i in %s theme',
    async (width, theme) => {
      const f = await fixture({ width });
      try {
        await f.page.emulateMedia({ colorScheme: theme });
        await f.page.evaluate((theme) => {
          document.documentElement.style.colorScheme = theme;
          document.body.toggleAttribute('data-ds-dark-theme', theme === 'dark');
        }, theme);
        await openCapabilities(f, 'computer');
        const settings = f.page.getByRole('dialog', {
          name: '设置',
          exact: true,
        });
        await settings
          .locator('[data-capability="local_files"]')
          .getByRole('button', { name: '连接与管理电脑' })
          .click();
        const computer = settings.locator('[data-bridge-settings]');
        const downloads = computer.getByRole('region', {
          name: '下载 AllRice 助手',
          exact: true,
        });
        const link = downloads.getByRole('link', {
          name: '下载 AllRice 助手（Apple 芯片） · v0.6.0-dev.7',
          exact: true,
        });
        await link.waitFor();
        expect(await downloads.getByRole('link').count()).toBe(1);
        expect(await link.getAttribute('href')).toBe(
          '/api/v1/bridge/client/macos-arm64',
        );
        expect(await link.getAttribute('download')).toBe(
          'AllRice-Assistant.zip',
        );
        expect(await f.page.locator('a[href*="macos-x64"]').count()).toBe(0);
        const text = await computer.innerText();
        expect(text).toContain('安装 AllRice 助手后，输入配对码就能连接。');
        expect(text).not.toMatch(/Intel|M 芯片|电脑端|Rice Bridge/);
        expect(
          await f.page.evaluate(() =>
            document.body.hasAttribute('data-ds-dark-theme'),
          ),
        ).toBe(theme === 'dark');
        // Readable in both themes: link text against the nearest painted background.
        const colors = await link.evaluate((element) => {
          let node: Element | null = element;
          let background = 'rgba(0, 0, 0, 0)';
          while (node && /rgba\(.*, 0\)$|transparent/.test(background)) {
            background = getComputedStyle(node).backgroundColor;
            node = node.parentElement;
          }
          return { foreground: getComputedStyle(element).color, background };
        });
        const luminance = (color: string) => {
          const [r, g, b] = color
            .match(/[\d.]+/g)!
            .slice(0, 3)
            .map((channel) => {
              const value = Number(channel) / 255;
              return value <= 0.04045
                ? value / 12.92
                : ((value + 0.055) / 1.055) ** 2.4;
            });
          return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
        };
        const [a, b] = [colors.foreground, colors.background].map(luminance);
        expect(
          (Math.max(a!, b!) + 0.05) / (Math.min(a!, b!) + 0.05),
        ).toBeGreaterThanOrEqual(4.5);
        // No horizontal overflow: page, dialog, and the download entry.
        const box = (await link.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width);
        expect(
          await f.page.evaluate(
            () =>
              document.documentElement.scrollWidth <=
              document.documentElement.clientWidth,
          ),
        ).toBe(true);
        expect(
          await settings.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        ).toBe(true);
        expect(
          await downloads.evaluate((section) =>
            [section, ...section.querySelectorAll('*')]
              .filter(
                (node) =>
                  node.checkVisibility() &&
                  getComputedStyle(node).display !== 'inline' &&
                  node.scrollWidth > node.clientWidth + 1,
              )
              .map((node) => node.tagName),
          ),
        ).toEqual([]);
        if (process.env.ALLRICE_DIALOG_SCREENSHOT)
          await f.page.screenshot({
            path: `${process.env.ALLRICE_DIALOG_SCREENSHOT}-met214-${width}-${theme}.png`,
          });
        expect(f.errors).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );

  it.each(['online', 'offline'] as const)(
    'MET-214 keeps a paired %s Intel Mac on its version: no update prompt and no Apple silicon package to replace it',
    async (status) => {
      const f = await fixture({ width: 1440 });
      try {
        f.state.bridgeDevices = [
          {
            id: id(902),
            name: 'iMac-Intel.local · Rice Bridge',
            platform: 'macos-x64',
            status,
            clientVersion: '0.6.0-dev.40',
            lastSeenAt: now,
            folderGrants: [],
            readiness: [
              {
                capability: 'local.browser',
                state: 'unsupported',
                reason: 'legacy_unavailable',
                missing: [],
                versions: { bridge: '0.6.0-dev.40' },
                observedAt: now,
              },
            ],
          },
        ];
        await f.page.reload();
        await openCapabilities(f, 'computer');
        const settings = f.page.getByRole('dialog', {
          name: '设置',
          exact: true,
        });
        const notice = 'Intel 芯片的电脑不再提供新版本，现有版本可以继续使用。';
        // 我的电脑: switches and browser login say why, not "please update".
        const permissions = settings.getByRole('region', {
          name: 'iMac-Intel.local',
          exact: true,
        });
        await permissions
          .getByText(`${notice}这台电脑的版本不支持这些开关。`, {
            exact: true,
          })
          .waitFor();
        await settings
          .locator('[data-capability="local_files"]')
          .getByRole('button', { name: '连接与管理电脑' })
          .click();
        const computer = settings.locator('[data-bridge-settings]');
        await computer.getByText('不再提供新版本', { exact: true }).waitFor();
        if (status === 'online') {
          await computer
            .locator('[data-bridge-capabilities] > summary')
            .click();
          await computer.getByText(notice, { exact: true }).first().waitFor();
        }
        // Offline, the install section opens by itself; it must not offer the
        // Apple silicon package as this Mac's update.
        const install = computer.locator('[data-bridge-install]');
        if ((await install.getAttribute('open')) === null)
          await install.locator(':scope > summary').click();
        await computer.getByText(`· ${notice}`, { exact: true }).waitFor();
        const download = computer.locator(
          'a[href="/api/v1/bridge/client/macos-arm64"]',
        );
        expect(await download.count()).toBe(1);
        expect(await download.isVisible()).toBe(false);
        expect(await computer.getByText(/直接替换/).count()).toBe(0);
        const text = await settings.innerText();
        expect(text).not.toMatch(
          /请更新|可更新至|有新版本|Rice Bridge|下载 AllRice 助手/,
        );
        expect(text).toContain('Intel 芯片');
        // Installing on another, Apple silicon Mac is a separate entry.
        await computer
          .locator('[data-bridge-other-mac] > summary')
          .getByText('给另一台 Apple 芯片的 Mac 安装', { exact: true })
          .click();
        await download.waitFor();
        expect(await download.textContent()).toContain(
          '下载 AllRice 助手（Apple 芯片）',
        );
        await computer
          .getByText(
            '只在 Apple 芯片的 Mac 上安装；Intel 芯片的电脑继续用现有版本，不要替换。',
            { exact: true },
          )
          .waitFor();
        expect(await computer.getByText(/直接替换/).count()).toBe(0);
        expect(f.errors).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );

  it.each([390, 1280])(
    'shows downloadable and installed Bridge versions at width %i and refreshes after an upgrade',
    async (width) => {
      const f = await fixture({ width });
      let installed = '0.6.0-dev.6';
      try {
        await f.page.route('**/api/v1/bridge/devices?*', (route) =>
          route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              devices: [
                {
                  id: id(500),
                  name: 'Synthetic Mac',
                  platform: 'macos-arm64',
                  status: 'online',
                  clientVersion: installed,
                  lastSeenAt: new Date().toISOString(),
                  folderGrants: [],
                },
              ],
            }),
          }),
        );
        await openCapabilities(f, 'computer');
        const settings = f.page.getByRole('dialog', {
          name: '设置',
          exact: true,
        });
        await settings
          .locator('[data-capability="local_files"]')
          .getByRole('button', { name: '连接与管理电脑' })
          .click();
        const dialog = f.page
          .getByRole('dialog', {
            name: '设置',
            exact: true,
          })
          .locator('[data-bridge-settings]');
        const download = dialog.getByRole('link', {
          name: '下载 AllRice 助手（Apple 芯片） · v0.6.0-dev.7',
          exact: true,
        });
        await dialog.getByText('有新版本', { exact: true }).waitFor();
        expect(await download.isVisible()).toBe(false);
        await dialog.locator('[data-bridge-install] > summary').click();
        await dialog.getByText('v0.6.0-dev.6', { exact: true }).waitFor();
        await download.waitFor();
        expect(await download.getAttribute('href')).toBe(
          '/api/v1/bridge/client/macos-arm64',
        );
        expect(
          await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        ).toBe(true);
        await f.page.screenshot({
          path: `/tmp/bridge-release-versions-${width}.png`,
        });
        installed = '0.6.0-dev.7';
        await dialog
          .getByRole('button', { name: '刷新状态', exact: true })
          .click();
        await dialog.getByText('v0.6.0-dev.7', { exact: true }).waitFor();
        await dialog.getByText('已是最新版', { exact: true }).waitFor();
        expect(
          await dialog.getByText('有新版本', { exact: true }).count(),
        ).toBe(0);
        installed = 'legacy';
        await dialog
          .getByRole('button', { name: '刷新状态', exact: true })
          .click();
        await dialog.getByText('vlegacy', { exact: true }).waitFor();
        await dialog
          .locator('[data-bridge-install] > summary')
          .getByText('待确认', { exact: true })
          .waitFor();
        expect(
          await dialog.getByText('已是最新版', { exact: true }).count(),
        ).toBe(0);
        expect(f.writes).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );

  it('checks once on opening and preserves cards while manually refreshing, without polling or focus refresh', async () => {
    const f = await fixture();
    let release!: () => void;
    try {
      await f.page.clock.install();
      const entry = { click: () => openCapabilities(f) };
      await entry.click();
      const dialog = f.page.getByRole('dialog', { name: '设置', exact: true });
      const refresh = dialog.getByRole('button', { name: '刷新能力状态' });
      await expect.poll(() => refresh.isEnabled()).toBe(true);
      const unavailable = dialog.locator('[data-capability="boost"]');
      await unavailable.getByText('查看处理步骤', { exact: true }).click();
      const before = await dialog
        .locator('[data-capability]')
        .allTextContents();
      const calls = f.state.readinessRequests;
      await f.page.clock.runFor(31_000);
      await f.page.evaluate(() => {
        window.dispatchEvent(new Event('focus'));
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await f.page.waitForTimeout(50);
      expect(f.state.readinessRequests).toBe(calls);
      expect(
        await dialog.locator('[data-capability]').allTextContents(),
      ).toEqual(before);

      f.state.readinessDelay = new Promise<void>((done) => {
        release = done;
      });
      await refresh.click();
      await expect.poll(() => f.state.readinessRequests).toBe(calls + 1);
      expect(
        await dialog.locator('[data-capability]').allTextContents(),
      ).toEqual(before);
      expect(
        await unavailable.locator('details').getAttribute('open'),
      ).not.toBeNull();
      expect(
        await dialog
          .getByRole('button', { name: '准备报告与文件交付任务' })
          .isDisabled(),
      ).toBe(true);
      release();
      f.state.readinessDelay = null;
      await expect.poll(() => refresh.isEnabled()).toBe(true);
      expect(
        await unavailable.locator('details').getAttribute('open'),
      ).not.toBeNull();
      await f.page.keyboard.press('Escape');
      await f.page.waitForTimeout(50);
      expect(f.state.readinessRequests).toBe(calls + 1);
      await entry.click();
      await expect.poll(() => refresh.isEnabled()).toBe(true);
      expect(f.state.readinessRequests).toBe(calls + 2);
      expect(f.writes).toEqual([]);
    } finally {
      release?.();
      await f.close();
    }
  });

  it('shows connection status only in linked apps while keeping four local capabilities in computer settings', async () => {
    const f = await fixture();
    try {
      f.state.connections = ['GitHub', 'Linear'].map((name, index) =>
        McpConnectionSchema.parse({
          id: id(70 + index),
          definitionId: id(80 + index),
          workspaceId: workspace,
          name,
          endpoint: `https://${name.toLowerCase()}.example.test/mcp`,
          enabled: true,
          revision: 1,
          credentialConfigured: true,
          credentialReference: 'synthetic',
          managed: true,
          shared: false,
          discoveryState: 'ready',
          discoveryCode: null,
          checkedAt: now,
          tools: [],
        }),
      );
      f.state.capabilities = f.state.capabilities.map((c) =>
        c.id === 'cloud_mcp' || c.id === 'local_mcp'
          ? {
              ...c,
              state: 'ready',
              reason: 'ready',
              action: 'compose',
              releaseEnabled: true,
            }
          : c,
      );
      await openCapabilities(f);
      const dialog = f.page.getByRole('dialog', { name: '设置', exact: true });
      const work = dialog.locator('[data-capability-scope="work"]');
      expect(await work.locator('[data-capability="cloud_mcp"]').count()).toBe(
        0,
      );
      expect(
        await work.getByRole('list', { name: '在线应用连接状态' }).count(),
      ).toBe(0);
      expect(await work.getByText('GitHub', { exact: true }).count()).toBe(0);
      expect(await work.getByText('Linear', { exact: true }).count()).toBe(0);
      await selectSettings(dialog, '我的电脑');
      const computer = dialog.locator('[data-capability-scope="computer"]');
      expect(await computer.locator('[data-capability]').count()).toBe(4);
      expect(
        await computer.locator('[data-capability="local_mcp"]').count(),
      ).toBe(0);
      expect(
        await computer.getByRole('list', { name: '在线应用连接状态' }).count(),
      ).toBe(0);
      await selectSettings(dialog, '已链接应用');
      expect(
        await dialog.getByText('本地应用高级设置', { exact: true }).count(),
      ).toBe(0);
      expect(
        await dialog.getByLabel('固定来源与完整文件校验和 JSON').count(),
      ).toBe(0);
      const apps = dialog.getByRole('region', {
        name: '已链接应用',
        exact: true,
      });
      const github = apps.getByRole('article').filter({
        has: f.page.getByRole('heading', { name: 'GitHub', exact: true }),
      });
      await github.getByText('管理连接', { exact: true }).click();
      await github
        .getByRole('button', { name: '断开连接', exact: true })
        .click();
      await github.getByText('已断开', { exact: true }).waitFor();
      await selectSettings(dialog, '工作方式');
      expect(await work.getByText('GitHub', { exact: true }).count()).toBe(0);
      expect(await work.getByText('已断开', { exact: true }).count()).toBe(0);
      await selectSettings(dialog, '已链接应用');
      await github.getByText('已断开', { exact: true }).waitFor();
      f.state.connectionError = true;
      await apps
        .getByRole('button', { name: '刷新连接状态', exact: true })
        .click();
      await apps.getByRole('alert').waitFor();
      expect(f.state.connectionActions).toEqual(['disconnect']);
      expect(f.state.messageInputs).toEqual([]);
      expect(f.errors).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it('UX01-B explicitly refreshes after settings and never treats errors or wrong scope as ready', async () => {
    const f = await fixture();
    try {
      await openCapabilities(f);
      const dialog = f.page.getByRole('dialog', { name: '设置', exact: true });
      const work = dialog.locator('[data-capability-scope="work"]');
      const report = work.locator('[data-capability="report"]');
      await report
        .getByRole('button', { name: '准备报告与文件交付任务' })
        .waitFor();
      expect(await report.getByRole('link').count()).toBe(0);
      await selectSettings(dialog, '已链接应用');
      await dialog.getByText('还没有连接应用。', { exact: false }).waitFor();
      expect(await report.isVisible()).toBe(false);
      await selectSettings(dialog, '工作方式');
      await report
        .getByRole('button', { name: '准备报告与文件交付任务' })
        .waitFor();
      f.state.readinessError = true;
      await work.getByRole('button', { name: '刷新能力状态' }).click();
      await work
        .getByText('能力状态未知，请刷新重试或重新登录。', { exact: true })
        .waitFor();
      expect(await work.getByRole('button', { name: /^准备/ }).count()).toBe(0);
      expect(await report.getAttribute('data-state')).toBe('unknown');
      f.state.readinessError = false;
      f.state.readinessWrongScope = true;
      await work.getByRole('button', { name: '刷新能力状态' }).click();
      await work
        .getByText('能力状态未知，请刷新重试或重新登录。', { exact: true })
        .waitFor();
      expect(await work.getByRole('button', { name: /^准备/ }).count()).toBe(0);
      expect(await report.getAttribute('data-state')).toBe('unknown');
      expect(f.state.messageInputs).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it('UX01-B ignores late readiness from a previous session and recovers after a failed check', async () => {
    const f = await fixture();
    let release!: () => void;
    try {
      await openCapabilities(f);
      const dialog = f.page.getByRole('dialog', { name: '设置', exact: true });
      await dialog
        .getByRole('button', { name: '准备报告与文件交付任务' })
        .waitFor();
      f.state.readinessDelay = new Promise<void>((done) => {
        release = done;
      });
      const calls = f.state.readinessRequests;
      await dialog.getByRole('button', { name: '刷新能力状态' }).click();
      await expect.poll(() => f.state.readinessRequests).toBeGreaterThan(calls);
      await f.page.keyboard.press('Escape');
      f.state.capabilities = f.state.capabilities.map((c) => ({
        ...c,
        state: 'not_released',
        reason: 'release_disabled',
        action: 'guide',
        releaseEnabled: false,
      }));
      await f.page.getByRole('treeitem', { name: /研究任务 B/ }).click();
      await openCapabilities(f);
      await dialog.getByText(/更新于/).waitFor();
      release();
      expect(
        await dialog
          .locator('[data-capability="report"]')
          .getAttribute('data-state'),
      ).toBe('not_released');
      expect(await dialog.getByRole('button', { name: /^准备/ }).count()).toBe(
        0,
      );
      f.state.readinessError = true;
      await dialog.getByRole('button', { name: '刷新能力状态' }).click();
      await dialog
        .getByText('能力状态未知，请刷新重试或重新登录。', { exact: true })
        .waitFor();
      f.state.readinessError = false;
      await dialog.getByRole('button', { name: '刷新能力状态' }).click();
      await dialog.getByText(/更新于/).waitFor();
      expect(
        await dialog
          .locator('[data-capability="report"]')
          .getAttribute('data-state'),
      ).toBe('not_released');
    } finally {
      release?.();
      await f.close();
    }
  });

  it(
    'restores the selected Session after reload and removes stale links for new work',
    { timeout: 20_000 },
    async () => {
      const f = await fixture({ artifacts: true });
      try {
        await f.page.getByRole('treeitem', { name: /^研究任务 B/ }).click();
        await expect
          .poll(() => new URL(f.page.url()).searchParams.get('session'))
          .toBe(B);
        await f.page.reload();
        await f.page.getByRole('textbox', { name: '给 Rice 的消息' }).waitFor();
        await expect
          .poll(() => f.page.locator('h1').first().textContent())
          .toBe('研究任务 B');
        expect(
          await f.panel.getByRole('heading', { name: /COIN/ }).count(),
        ).toBe(0);
        await f.page.getByRole('treeitem', { name: /^研究任务 A/ }).click();
        await f.page.reload();
        await f.panel.getByRole('heading', { name: /COIN/ }).waitFor();
        await startEmployeeWork(f.page);
        await expect
          .poll(() => new URL(f.page.url()).searchParams.has('session'))
          .toBe(false);
      } finally {
        await f.close();
      }
    },
  );

  it.each([false, true])(
    'resolves a Session outside the sidebar page only through scoped history (denied=%s)',
    async (denied) => {
      const f = await fixture({ artifacts: true });
      try {
        f.state.omitSessionA = true;
        f.state.deepLinkDenied = denied;
        await f.page.reload();
        await expect
          .poll(() => f.page.locator('h1').first().textContent())
          .toBe(denied ? '研究任务 B' : '研究任务 A');
        expect(new URL(f.page.url()).searchParams.get('session')).toBe(
          denied ? B : A,
        );
        if (denied)
          expect(
            await f.panel.getByRole('heading', { name: /COIN/ }).count(),
          ).toBe(0);
        else await f.panel.getByRole('heading', { name: /COIN/ }).waitFor();
        expect(f.writes).toEqual([]);
        expect(f.errors).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );
  it('returns close focus only while its original destination is still current', async () => {
    const f = await fixture({ artifacts: true });
    try {
      const composer = f.page.getByRole('textbox', { name: '给 Rice 的消息' });
      await composer.fill('迟到回焦不能覆盖草稿');
      for (const destination of ['entry', 'composer', 'reopened'] as const) {
        await f.openWorkbench();
        const input = await composer.elementHandle();
        if (!input) throw Error('The live composer is required.');
        const retained = await f.panel
          .getByRole('button', { name: '关闭工作台', exact: true })
          .evaluate(
            async (button, { input, destination }) => {
              if (!(button instanceof HTMLButtonElement))
                throw Error('The native close button is required.');
              button.focus();
              button.click();
              // Flush the click's React commit without advancing the RAF.
              await Promise.resolve();
              if (destination === 'reopened') {
                const entry = document.querySelector(
                  'button[aria-label="展开工作台"]',
                );
                if (!(entry instanceof HTMLButtonElement))
                  throw Error(
                    'The closed workbench must expose its native opener.',
                  );
                entry.click();
              }
              await Promise.resolve();
              if (destination === 'composer') input.focus();
              const chosen = document.activeElement;
              // The original close RAF cannot run until this browser task exits.
              return new Promise<boolean>((done) =>
                requestAnimationFrame(() =>
                  done(document.activeElement === chosen),
                ),
              );
            },
            { input, destination },
          );
        if (destination === 'entry')
          expect(
            await f.entry.evaluate((node) => node === document.activeElement),
          ).toBe(true);
        else expect(retained).toBe(true);
        expect(await f.panel.count()).toBe(destination === 'reopened' ? 1 : 0);
        expect(await composer.inputValue()).toBe('迟到回焦不能覆盖草稿');
      }
      expect(f.state.messageInputs).toEqual([]);
      expect(f.errors).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it.each([false, true])(
    'automatically presents a newly completed SSE delivery with its full answer, but never reopens a panel the user closed (streaming=%s)',
    { timeout: 20_000 },
    async (streamingOutput) => {
      for (const closed of [false, true]) {
        const f = await fixture({
          running: true,
          artifacts: closed,
          streamingOutput,
        });
        const evidence = createFailureEvidence({
          file: import.meta.url,
          test: `SSE delivery focus streaming=${streamingOutput} closed=${closed}`,
          collect: () =>
            f.page.evaluate(() => ({
              url: location.href,
              active: document.activeElement?.outerHTML.slice(0, 500),
              originalConnected: Reflect.get(window, 'sseOriginalComposer')
                ?.isConnected,
              sameComposer:
                Reflect.get(window, 'sseOriginalComposer') ===
                document.querySelector('textarea'),
              events: Reflect.get(window, 'sseFocusEvents'),
            })),
        });
        try {
          await expect.poll(() => f.state.streamRequests).toBeGreaterThan(0);
          const focusObservation = f.page.evaluate(() => {
            Reflect.set(
              window,
              'sseOriginalComposer',
              document.querySelector('textarea[aria-label="给 Rice 的消息"]'),
            );
            const events: string[] = [];
            Reflect.set(window, 'sseFocusEvents', events);
            for (const type of ['focusin', 'focusout'])
              document.addEventListener(type, (event) => {
                if (events.length < 16 && event.target instanceof Element)
                  events.push(
                    `${type}:${event.target.outerHTML.slice(0, 240)}`,
                  );
              });
          });
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            focusObservation,
            new Promise<void>((resolve) => {
              timer = setTimeout(() => {
                evidence.mark('focus-observer-timeout', { timeoutMs: 2000 });
                resolve();
              }, 2000);
            }),
          ])
            .catch((error) =>
              evidence.mark('focus-observer-error', String(error)),
            )
            .finally(() => clearTimeout(timer));
          if (closed) {
            await f.panel.waitFor();
            await f.page
              .getByRole('button', { name: '关闭工作台', exact: true })
              .click();
          } else {
            expect(await f.panel.count()).toBe(0);
            expect(await f.entry.count()).toBe(1);
          }
          const composer = f.page.getByRole('textbox', {
            name: '给 Rice 的消息',
          });
          await composer.fill('我的后续问题');
          f.finishRun();
          const transcript = f.page.locator('[data-chat-scroll]');
          await transcript.getByRole('heading', { name: /COIN/ }).waitFor();
          expect(await transcript.getByRole('table').isVisible()).toBe(true);
          expect(
            await transcript
              .getByText('多步研究结果与引用说明。'.repeat(100), {
                exact: true,
              })
              .isVisible(),
          ).toBe(true);
          expect(
            await transcript.getByText('展开完整回复', { exact: true }).count(),
          ).toBe(0);
          expect(
            await composer.evaluate((e) => e === document.activeElement),
          ).toBe(true);
          if (closed) {
            expect(await f.panel.count()).toBe(0);
            await f.page
              .locator('header')
              .getByRole('button', {
                name: '交付成果，1 项新增',
                exact: true,
              })
              .waitFor();
            await f.openWorkbench();
          }
          await f.panel.getByRole('heading', { name: /COIN/ }).waitFor();
        } catch (error) {
          await evidence.capture([error]);
          throw error;
        } finally {
          await f.close();
        }
      }
    },
  );

  it.each([
    [1440, true],
    [390, true],
    [1440, false],
    [390, false],
  ] as const)(
    'steering timeline places continued work and late PPT delivery below two inputs at %ipx streaming=%s',
    async (width, streamingOutput) => {
      const f = await fixture({
        width,
        streamingOutput,
        running: true,
        controlledStream: true,
      });
      const event = (
        sequence: number,
        type: ChatFlowEventEnvelope['type'],
        payload: Record<string, unknown>,
        native = sequence,
      ): ChatFlowEventEnvelope => ({
        schemaVersion: 3,
        eventId: id(9400 + sequence),
        organizationId: org,
        workspaceId: workspace,
        conversationId: A,
        runId: run,
        generation: 3,
        cursor: `${run}:${sequence}`,
        sequence,
        harness: 'dsh',
        type,
        occurredAt: now,
        sourceEvent: {
          id: `dsh:${native}`,
          type: 'user/message',
          occurredAt: now,
          payload: {},
        },
        payload: { generation: 3, turnId: 'native-turn:1', ...payload },
      });
      const emit = async (events: ChatFlowEventEnvelope[]) => {
        for (const e of events)
          await f.page.evaluate(
            (value) =>
              window.dispatchEvent(
                new CustomEvent('allrice-test-stream', {
                  detail: `data: ${JSON.stringify(value)}\n\n`,
                }),
              ),
            e,
          );
      };
      try {
        const input1: Message = {
          id: id(9501),
          role: 'user',
          runId: null,
          status: 'completed',
          content: { text: '要突出经验沉淀这个点' },
          createdAt: now,
          steering: {
            runId: run,
            turnId: 'native-turn:1',
            generation: 3,
            status: 'pending',
            sequence: null,
          },
        };
        const input2: Message = {
          ...input1,
          id: id(9502),
          content: { text: '在干活了吗' },
          steering: { ...input1.steering! },
        };
        f.state.messages = [
          {
            id: id(9500),
            role: 'assistant',
            runId: run,
            status: 'pending',
            content: { text: '' },
            createdAt: now,
          },
          input1,
          input2,
        ];
        f.state.inputs = [input1, input2].map((m, n) => ({
          inputId: id(9600 + n),
          kind: 'steer_current',
          status: 'pending',
          runId: id(9700 + n),
          messageId: m.id,
          artifactId: null,
          createdAt: now,
          turnId: 'native-turn:1',
          generation: 3,
          evidence: null,
        }));
        await f.page.reload();
        await f.page.getByText('在干活了吗', { exact: true }).waitFor();
        await expect
          .poll(() =>
            f.page.getByText('等待当前任务采纳', { exact: true }).count(),
          )
          .toBe(2);
        await expect
          .poll(() => f.page.locator('html').getAttribute('data-stream-ready'))
          .toBe('true');
        f.state.events = [
          event(1, 'tool.completed', {
            toolCallId: 'before',
            name: 'read',
            summary: '阅读原始资料',
          }),
          event(2, 'harness.native', {}, 132),
          event(3, 'tool.completed', {
            toolCallId: 'middle',
            name: 'read',
            summary: '整理经验沉淀',
          }),
          event(4, 'harness.native', {}, 139),
          event(5, 'tool.started', {
            toolCallId: 'after',
            name: 'write',
            summary: '制作员工版演示稿',
          }),
        ];
        input1.steering = {
          ...input1.steering!,
          status: 'adopted',
          sequence: 132,
        };
        input2.steering = {
          ...input2.steering!,
          status: 'adopted',
          sequence: 139,
        };
        f.state.inputs.forEach((input, n) => {
          input.status = 'adopted';
          input.evidence = {
            sequence: n ? 139 : 132,
            checkpoint: 'step_user_message',
          };
        });
        await emit(f.state.events);
        await expect
          .poll(
            () => f.page.getByText('已补充到当前任务', { exact: true }).count(),
            { timeout: 10000 },
          )
          .toBe(2);
        const segments = f.page.locator('[data-steering-segment]');
        await expect.poll(() => segments.count()).toBe(3);
        expect(await segments.nth(2).getAttribute('data-working')).toBe('true');
        expect(await segments.nth(0).getAttribute('data-working')).toBeNull();
        expect(await segments.nth(1).getAttribute('data-working')).toBeNull();
        expect(
          await f.page
            .getByText('已补充给正在工作的 Rice。', { exact: true })
            .count(),
        ).toBe(0);
        const beforeReads = f.state.artifactReads;
        const ppt = artifact(11);
        ppt.version.fileName = '员工版经验沉淀.pptx';
        ppt.version.format = 'pptx';
        ppt.object.mediaType =
          'application/vnd.openxmlformats-officedocument.presentationml.presentation';
        f.state.items = [ppt];
        f.state.officePreview = {
          kind: 'office',
          format: 'pptx',
          checksum: ppt.object.checksum,
          pageCount: 1,
          pages: [
            {
              number: 1,
              base64:
                'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=',
            },
          ],
          formulaCount: 0,
          formulaErrorCount: 0,
          formulas: [],
        };
        const text = `员工版已完成。\n\n[下载员工版 PPT](/api/v1/files/${ppt.object.id}/download?name=${encodeURIComponent(ppt.version.fileName)})`;
        f.state.messages[0] = {
          ...f.state.messages[0]!,
          status: 'completed',
          content: { text },
        };
        f.state.events.push(
          event(6, 'tool.completed', { toolCallId: 'after', name: 'write' }),
          event(7, 'assistant.text.completed', { text }),
          event(8, 'run.succeeded', {}),
        );
        await emit(f.state.events.slice(-3));
        const link = f.page
          .locator('[data-chat-scroll]')
          .getByRole('link', { name: '下载员工版 PPT', exact: true });
        await link.waitFor();
        await expect.poll(() => f.state.artifactReads > beforeReads).toBe(true);
        expect(
          await f.page.evaluate(
            ([messageId]) => {
              const user = document.getElementById(`message-${messageId}`)!;
              const link = [
                ...document.querySelectorAll('[data-chat-scroll] a'),
              ].find((el) => el.textContent === '下载员工版 PPT')!;
              return Boolean(
                user.compareDocumentPosition(link) &
                Node.DOCUMENT_POSITION_FOLLOWING,
              );
            },
            [input2.id],
          ),
        ).toBe(true);
        await link.click();
        await f.panel
          .getByRole('img', { name: 'Office 文档第 1 页' })
          .waitFor();
        expect(f.context.pages()).toHaveLength(1);
        await f.page.reload();
        await f.page
          .locator(`[data-steering-segment="${input2.id}"]`)
          .waitFor();
        await link.waitFor();
        expect(
          await f.page.getByText('已补充到当前任务', { exact: true }).count(),
        ).toBe(2);
        expect(
          await f.page
            .getByText('已补充给正在工作的 Rice。', { exact: true })
            .count(),
        ).toBe(0);
        if (process.env.ALLRICE_STEERING_SCREENSHOTS)
          await f.page.screenshot({
            path: `${process.env.ALLRICE_STEERING_SCREENSHOTS}-${width}-${streamingOutput}.png`,
          });
        expect(f.errors).toEqual([]);
      } finally {
        await f.close();
      }
    },
    30000,
  );

  it('reconciles an uncatalogued delivery on click without leaving the current conversation', async () => {
    const f = await fixture();
    try {
      const a = artifact(11);
      f.state.reply = `[下载补发报告](/api/v1/files/${a.object.id}/download)`;
      f.state.files = [
        {
          id: a.object.id,
          fileName: a.version.fileName,
          mediaType: a.object.mediaType,
          sizeBytes: a.object.sizeBytes,
          visibility: 'private',
          ownedByMe: true,
          category: 'exports',
          deliverableVersion: 1,
        },
      ];
      await f.page.reload();
      const link = f.page
        .locator('[data-chat-scroll]')
        .getByRole('link', { name: '下载补发报告', exact: true });
      await link.waitFor();
      f.state.items = [a];
      await link.click();
      await f.panel.getByRole('heading', { name: /COIN/ }).waitFor();
      expect(f.context.pages()).toHaveLength(1);
      expect(f.errors).toEqual([]);
    } finally {
      await f.close();
    }
  });
  it('slides the native dock with the conversation track, restores cached catalogs and respects reduced motion', async () => {
    const f = await fixture({ artifacts: true });
    let release = () => {};
    try {
      await f.panel.getByRole('heading', { name: /COIN/ }).waitFor();
      const host = f.panel
        .locator('[data-dockkit-host="dock"]:not([hidden])')
        .first();
      await expect
        .poll(() => host.evaluate((e) => getComputedStyle(e).transform))
        .toBe('none');
      expect(f.state.artifactReads).toBe(1);
      // The catalog can arrive while the initial opening is still moving.
      // The host's transform stays none even when its inherited offset moves.
      const closeButton = f.page.getByRole('button', {
        name: '关闭工作台',
        exact: true,
      });
      const closing = await closeButton.evaluateHandle(async (button) => {
        const panel = document.querySelector('#artifact-workbench')!;
        const main = document.querySelector('main')!;
        const offset = '--allrice-workbench-offset';
        const targets = new Map([
          [panel, offset],
          [main, 'grid-template-columns'],
        ]);
        const settled = (open: boolean) => {
          const style = getComputedStyle(panel);
          const width = style.getPropertyValue('--dsh-sidebar-width').trim();
          const track =
            getComputedStyle(main).gridTemplateColumns.split(' ')[2];
          return (
            panel.hasAttribute('data-sidebar-right-open') === open &&
            parseFloat(width) > 0 &&
            style.getPropertyValue(offset).trim() === (open ? '0px' : width) &&
            track === (open ? width : '0px') &&
            [...targets].every(([node, property]) =>
              node
                .getAnimations()
                .every(
                  (a) =>
                    !(a instanceof CSSTransition) ||
                    a.transitionProperty !== property ||
                    a.playState === 'finished',
                ),
            )
          );
        };
        await new Promise<void>((resolve, reject) => {
          let frame = 0;
          let wasOpen = false;
          const timer = window.setTimeout(() => {
            cancelAnimationFrame(frame);
            reject(Error('Dock initial opening did not settle'));
          }, 2000);
          const tick = () => {
            const open = settled(true);
            if (wasOpen && open) {
              clearTimeout(timer);
              resolve();
            } else {
              wasOpen = open;
              frame = requestAnimationFrame(tick);
            }
          };
          frame = requestAnimationFrame(tick);
        });

        // Install before Playwright clicks, but only count transitions after
        // this button's real click, while the panel is closing.
        const controller = new AbortController();
        const { signal } = controller;
        const result = new Promise<string>((resolve) => {
          const started = new Set<string>();
          const pending = new Set(targets.values());
          const timer = window.setTimeout(() => {
            resolve('Dock close timeout: ' + [...pending].join(', '));
          }, 2000);
          signal.onabort = () => clearTimeout(timer);
          let clicked = false;
          button.addEventListener(
            'click',
            (event) => {
              if (!event.isTrusted) return;
              if (!settled(true)) resolve('Dock moved before close click');
              clicked = true;
            },
            { capture: true, signal },
          );
          const observe = (event: TransitionEvent) => {
            const name = event.propertyName;
            if (
              !clicked ||
              !event.isTrusted ||
              event.pseudoElement ||
              targets.get(event.target as Element) !== name
            )
              return;
            if (event.type === 'transitioncancel')
              resolve('Dock close canceled: ' + name);
            if (panel.hasAttribute('data-sidebar-right-open'))
              resolve('Dock reopened during close: ' + name);
            if (event.type === 'transitionstart') started.add(name);
            if (event.type === 'transitionend' && started.has(name)) {
              pending.delete(name);
              if (!pending.size)
                resolve(settled(false) ? 'closed' : 'Dock did not close');
            }
          };
          for (const type of [
            'transitionstart',
            'transitionend',
            'transitioncancel',
          ] as const)
            document.addEventListener(type, observe, { signal });
        });
        return { controller, result };
      });
      try {
        await closeButton.click();
        expect(await closing.evaluate((state) => state.result)).toBe('closed');
      } finally {
        await closing.evaluate((state) => state.controller.abort());
        await closing.dispose();
      }
      expect(await f.panel.count()).toBe(0);
      await expect
        .poll(() =>
          f.page
            .locator(
              '#artifact-workbench [data-dockkit-host="dock"]:not([hidden])',
            )
            .first()
            .evaluate((e) => getComputedStyle(e).visibility),
        )
        .toBe('hidden');
      // Opening can start after the first paint. Keep the full original
      // observation window even if both transitions have already finished.
      const motion = await f.page.evaluate(async () => {
        const panel = document.querySelector('#artifact-workbench')!;
        const entry = Array.from(
          document.querySelectorAll<HTMLButtonElement>('button'),
        ).find((e) => e.getAttribute('aria-label') === '展开工作台')!;
        const main = document.querySelector('main')!;
        const samples: Array<{
          time: number;
          x: number;
          width: number;
          track: number;
        }> = [];
        const events: Array<{
          time: number;
          type: string;
          property: string;
          seconds: number;
        }> = [];
        const targets = new Map([
          [panel, '--allrice-workbench-offset'],
          [main, 'grid-template-columns'],
        ]);
        const start = performance.now();
        const pending = new Set(targets.values());
        const observe = (e: TransitionEvent) => {
          if (targets.get(e.target as Element) !== e.propertyName) return;
          if (e.type === 'transitionend') pending.delete(e.propertyName);
          events.push({
            time: performance.now() - start,
            type: e.type,
            property: e.propertyName,
            seconds: e.elapsedTime,
          });
        };
        const types = [
          'transitionrun',
          'transitionstart',
          'transitionend',
          'transitioncancel',
        ] as const;
        for (const type of types) document.addEventListener(type, observe);
        const timedOut = await new Promise<boolean>((done) => {
          let frame = 0;
          const timer = window.setTimeout(() => {
            cancelAnimationFrame(frame);
            done(true);
          }, 2000);
          const tick = () => {
            const rect = panel
              .querySelector<HTMLElement>(
                '[data-dockkit-host="dock"]:not([hidden])',
              )!
              .getBoundingClientRect();
            const columns =
              getComputedStyle(main).gridTemplateColumns.split(' ');
            samples.push({
              time: performance.now() - start,
              x: rect.x,
              width: rect.width,
              track: parseFloat(columns[2]!),
            });
            if (performance.now() - start > 450 && !pending.size) {
              clearTimeout(timer);
              done(false);
            } else frame = requestAnimationFrame(tick);
          };
          entry.click();
          frame = requestAnimationFrame(tick);
        });
        for (const type of types) document.removeEventListener(type, observe);
        return {
          timedOut,
          missing: [...pending],
          samples,
          events,
          reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
        };
      });
      onTestFailed(() =>
        console.error('Native dock transition', JSON.stringify(motion)),
      );
      expect(
        motion.events.filter((e) => e.type === 'transitioncancel'),
        'Dock transition canceled',
      ).toEqual([]);
      if (motion.timedOut) {
        const reason = motion.missing.map((property) => {
          const started = motion.events.some(
            (e) => e.property === property && e.type === 'transitionstart',
          );
          return (
            property + (started ? ' missing transitionend' : ' never started')
          );
        });
        throw Error(
          'Dock transition timeout after 2000 ms: ' +
            (reason.join(', ') || 'no frame after 450 ms'),
        );
      }
      expect(
        motion.events
          .filter((e) => e.type === 'transitionstart')
          .map((e) => e.property)
          .sort(),
      ).toEqual(['--allrice-workbench-offset', 'grid-template-columns']);
      const frames = motion.samples;
      expect(
        motion.events
          .filter((e) => e.type === 'transitionend')
          .map((e) => e.property)
          .sort(),
      ).toEqual(['--allrice-workbench-offset', 'grid-template-columns']);
      const end = frames.at(-1)!;
      expect(frames.some((f) => f.x > end.x + 20 && f.x < 1440 - 20)).toBe(
        true,
      );
      expect(frames.some((f) => f.track > 20 && f.track < end.track - 20)).toBe(
        true,
      );
      expect(
        Math.max(...frames.map((f) => f.width)) -
          Math.min(...frames.map((f) => f.width)),
      ).toBeLessThan(2);
      f.state.delay = new Promise<void>((done) => {
        release = done;
      });
      const [bCatalog] = await Promise.all([
        f.page.waitForResponse(
          (r) =>
            new URL(r.url()).pathname === `/api/v1/sessions/${B}/artifacts`,
        ),
        f.page.getByRole('treeitem', { name: /^研究任务 B/ }).click(),
      ]);
      await bCatalog.finished();
      await expect.poll(() => f.panel.count()).toBe(0);
      await f.page.getByRole('treeitem', { name: /^研究任务 A/ }).click();
      // A's refreshed catalog is blocked. The retained catalog still opens now.
      await f.panel.getByRole('heading', { name: /COIN/ }).waitFor();
      expect(await f.panel.count()).toBe(1);
      release();
      f.state.delay = null;
      await f.page.emulateMedia({ reducedMotion: 'reduce' });
      for (const target of ['#artifact-workbench', 'main']) {
        expect(
          await f.page
            .locator(target)
            .evaluate((n) => getComputedStyle(n).transitionDuration),
          target,
        ).toBe('0s');
      }
      expect(
        await host.evaluate((e) => getComputedStyle(e).transitionDuration),
      ).toBe('0s');
    } finally {
      release();
      await f.close();
    }
  });

  it.each([false, true])(
    'shows a real report in a persistent third column, leaves composer focus alone and keeps the full historical answer visible (streaming=%s)',
    async (streamingOutput) => {
      const f = await fixture({
        artifacts: true,
        running: true,
        streamingOutput,
        initialMessages: [
          {
            id: id(9000),
            role: 'assistant',
            runId: null,
            status: 'completed',
            content: { text: report },
            createdAt: now,
          },
          {
            id: id(20),
            role: 'assistant',
            runId: run,
            status: 'pending',
            content: { text: '' },
            createdAt: now,
          },
        ],
      });
      try {
        await f.panel.getByRole('heading', { name: /COIN/ }).waitFor();
        expect(await f.panel.getByRole('table').count()).toBe(1);
        expect(
          await f.page.getByText('展开完整回复', { exact: true }).count(),
        ).toBe(0);
        const transcript = f.page.locator('[data-chat-scroll]');
        expect(
          await transcript.getByRole('heading', { name: /COIN/ }).isVisible(),
        ).toBe(true);
        expect(await transcript.getByRole('table').isVisible()).toBe(true);
        expect(
          await transcript
            .getByText('多步研究结果与引用说明。'.repeat(100), { exact: true })
            .isVisible(),
        ).toBe(true);
        expect(
          await f.page.evaluate(
            () =>
              getComputedStyle(
                document.querySelector('main')!,
              ).gridTemplateColumns.split(' ').length,
          ),
        ).toBe(3);
        const composer = f.page.getByRole('textbox', {
          name: '给 Rice 的消息',
        });
        await composer.fill('继续核对来源');
        await f.page.screenshot({ path: '/tmp/met147-desktop.png' });
        // Complete the current synthetic turn through the real stream/history
        // entrance; a successful immutable preview has no refresh action.
        f.state.messages![1] = {
          ...f.state.messages![1]!,
          status: 'completed',
          content: { text: report },
        };
        f.finishRun();
        await composer.focus();
        await expect
          .poll(() =>
            f.panel
              .locator('[data-document-id]:visible')
              .last()
              .getAttribute('data-document-id'),
          )
          .toBe(id(11));
        expect(
          await composer.evaluate((e) => e === document.activeElement),
        ).toBe(true);
        expect(await composer.inputValue()).toBe('继续核对来源');
      } finally {
        await f.close();
      }
    },
  );

  it(
    'remembers explicit closure and sidebar preferences per user/workspace, including blocked storage fallback',
    { timeout: 20_000 },
    async () => {
      const f = await fixture({ artifacts: true });
      try {
        await f.panel.getByRole('heading', { name: /COIN/ }).waitFor();
        await f.page
          .getByRole('button', { name: '收起侧边栏', exact: true })
          .click();
        await f.page
          .getByRole('button', { name: '关闭工作台', exact: true })
          .click();
        await f.page.reload();
        await f.entry.waitFor();
        expect(await f.panel.count()).toBe(0);
        expect(
          await f.page
            .getByRole('button', { name: '展开侧边栏', exact: true })
            .count(),
        ).toBe(1);
        const value = await f.page.evaluate(
          (key) => localStorage.getItem(key),
          layoutPreferenceKey(user, org, workspace)!,
        );
        expect(JSON.parse(value!)).toEqual({
          sidebarCollapsed: true,
          panelOpen: false,
          panelWidth: null,
          sidebarWidth: null,
        });
        f.state.viewer = id(50);
        await f.page.reload();
        await f.panel.waitFor();
        expect(
          await f.page
            .getByRole('button', { name: '收起侧边栏', exact: true })
            .count(),
        ).toBe(1);
        await f.page
          .getByRole('button', { name: '关闭工作台', exact: true })
          .click();
        f.state.workspace = id(51);
        f.state.items = [];
        await f.page.reload();
        await f.page.getByRole('textbox', { name: '给 Rice 的消息' }).waitFor();
        expect(await f.panel.count()).toBe(0);
      } finally {
        await f.close();
      }
      const fallback = await fixture({ noStorage: true, artifacts: true });
      try {
        await fallback.panel.waitFor();
        await fallback.page
          .getByRole('button', { name: '关闭工作台', exact: true })
          .click();
        expect(await fallback.panel.count()).toBe(0);
      } finally {
        await fallback.close();
      }
    },
  );

  async function employeeSidebarFixture() {
    const f = await fixture({
      artifacts: true,
      employeeCount: 2,
      employeeHistory: true,
    });
    const sidebar = f.page.locator('#chat-sidebar');
    const splitter = f.page.getByRole('separator', {
      name: '调整员工侧栏宽度',
    });
    const width = async () => Math.round((await sidebar.boundingBox())!.width);
    async function dragTo(x: number) {
      const box = (await splitter.boundingBox())!;
      await f.page.mouse.move(box.x + box.width / 2, box.y + 150);
      await f.page.mouse.down();
      await f.page.mouse.move(x, box.y + 150, { steps: 8 });
      expect(await f.page.locator('main').getAttribute('data-dragging')).toBe(
        'true',
      );
      await f.page.mouse.up();
    }
    return { ...f, splitter, width, dragTo };
  }

  // Keep each independent contract within the default timeout, including mount
  // and cleanup. All interactions and geometry assertions still use real time.
  it('preserves employee sidebar width and draft across collapse and reload, scoped to the viewer', async () => {
    const f = await employeeSidebarFixture();
    const { splitter, width, dragTo } = f;
    try {
      await splitter.waitFor();
      await expect.poll(width).toBe(320);
      const composer = f.page.getByRole('textbox', { name: '给 Rice 的消息' });
      await composer.fill('侧栏拖动不丢草稿');
      await dragTo(360);
      await expect.poll(width).toBe(360);
      await f.page
        .getByRole('button', { name: '收起侧边栏', exact: true })
        .click();
      await expect.poll(() => splitter.count()).toBe(0);
      await f.page
        .getByRole('button', { name: '展开侧边栏', exact: true })
        .click();
      await expect.poll(width).toBe(360);
      expect(await composer.inputValue()).toBe('侧栏拖动不丢草稿');
      await f.page.reload();
      await splitter.waitFor();
      await expect.poll(width).toBe(360);
      f.state.viewer = id(50);
      await f.page.reload();
      await splitter.waitFor();
      await expect.poll(width).toBe(320);
    } finally {
      await f.close();
    }
  });

  it('resizes the employee sidebar with native capture and keyboard while reserving conversation space', async () => {
    const f = await employeeSidebarFixture();
    const { splitter, width, dragTo } = f;
    try {
      await splitter.waitFor();
      await expect.poll(width).toBe(320);
      await dragTo(900);
      await expect.poll(width).toBe(420);
      const right = f.page.getByRole('separator', { name: '调整交付成果宽度' });
      await right.focus();
      await f.page.keyboard.press('Shift+ArrowLeft');
      // Reproduce classic Linux scrollbar/embedded-frame space on every host.
      await f.page.addStyleTag({
        content: 'main { width: calc(100% - 8px) !important; }',
      });
      await f.page.setViewportSize({ width: 1101, height: 950 });
      await expect
        .poll(async () =>
          Math.round(
            (await f.page.locator('main > section').boundingBox())!.width,
          ),
        )
        .toBeGreaterThanOrEqual(340);
      await expect.poll(width).toBeLessThan(420);
      const clampedSidebar = await width();
      await splitter.focus();
      await f.page.keyboard.press('ArrowLeft');
      await expect.poll(width).toBe(clampedSidebar - 20);
      await dragTo(100);
      await expect.poll(width).toBe(240);
      await splitter.focus();
      await f.page.keyboard.press('Shift+ArrowRight');
      await expect.poll(width).toBe(340);
      await splitter.dblclick({ position: { x: 4, y: 150 } });
      await expect.poll(width).toBe(320);
    } finally {
      await f.close();
    }
  });

  it('preserves the resized employee sidebar across mobile and desktop without horizontal overflow', async () => {
    const f = await employeeSidebarFixture();
    const { splitter, width } = f;
    try {
      await splitter.waitFor();
      // Same constrained desktop geometry as the native resize contract above.
      const right = f.page.getByRole('separator', { name: '调整交付成果宽度' });
      await right.focus();
      await f.page.keyboard.press('Shift+ArrowLeft');
      await f.page.addStyleTag({
        content: 'main { width: calc(100% - 8px) !important; }',
      });
      await f.page.setViewportSize({ width: 1101, height: 950 });
      await expect
        .poll(async () => Number(await splitter.getAttribute('aria-valuemax')))
        .toBeLessThan(420);
      await splitter.focus();
      const widenedDefault = Math.min(
        420,
        Number(await splitter.getAttribute('aria-valuemax')),
      );
      await f.page.keyboard.press('Shift+ArrowRight');
      await expect.poll(width).toBe(widenedDefault);
      await f.page.setViewportSize({ width: 390, height: 844 });
      // matchMedia delivers its change after the viewport command resolves.
      await expect.poll(() => splitter.count()).toBe(0);
      await f.page
        .getByRole('button', { name: '关闭工作台', exact: true })
        .click();
      await f.page
        .getByRole('button', { name: '展开侧边栏', exact: true })
        .click();
      await f.page.getByRole('dialog', { name: '任务与历史' }).waitFor();
      expect(
        await f.page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await f.page.screenshot({ path: '/tmp/met160-employee-blue-mobile.png' });
      await f.page.setViewportSize({ width: 1440, height: 950 });
      await expect.poll(width).toBe(widenedDefault);
      await f.page.screenshot({
        path: '/tmp/met160-employee-blue-desktop.png',
      });
    } finally {
      await f.close();
    }
  });

  it.each([1440, 900])(
    'keeps workbench expand and collapse controls under the same pointer at %ipx',
    async (width) => {
      const f = await fixture({ width, artifacts: true });
      try {
        if (width > 1100)
          await f.page.addStyleTag({
            content: 'main { width: calc(100% - 8px) !important; }',
          });
        const expand = f.page.getByRole('button', {
          name: '展开工作台',
          exact: true,
        });
        const collapse = f.panel.getByRole('button', {
          name: '关闭工作台',
          exact: true,
        });
        const geometry = (control: Locator) =>
          control.evaluate((button) => {
            const target = button.getBoundingClientRect();
            const glyph = button.querySelector('svg')!.getBoundingClientRect();
            const frame = document
              .querySelector('main')!
              .getBoundingClientRect();
            return {
              target: [target.width, target.height],
              glyph: [glyph.width, glyph.height],
              center: [
                target.x + target.width / 2,
                target.y + target.height / 2,
              ],
              glyphCenter: [
                glyph.x + glyph.width / 2,
                glyph.y + glyph.height / 2,
              ],
              gap: frame.right - target.right,
            };
          });
        const centerDelta = (actual: number[], expected: number[]) =>
          Math.max(
            Math.abs(actual[0]! - expected[0]!),
            Math.abs(actual[1]! - expected[1]!),
          );
        if (await collapse.isVisible()) await collapse.click();
        await expand.waitFor();
        await expect
          .poll(async () => Math.abs((await geometry(expand)).gap - 28))
          .toBeLessThanOrEqual(0.5);
        const folded = await geometry(expand);
        expect(folded.target).toEqual(pixelGeometry([32, 32]));
        expect(folded.glyph).toEqual(pixelGeometry([20, 20]));
        expect(
          centerDelta(folded.glyphCenter, folded.center),
        ).toBeLessThanOrEqual(0.5);
        await f.page.mouse.click(folded.center[0]!, folded.center[1]!);
        await collapse.waitFor();
        await expect
          .poll(async () =>
            Math.abs((await geometry(collapse)).gap - folded.gap),
          )
          .toBeLessThanOrEqual(0.5);
        const expanded = await geometry(collapse);
        expect(centerDelta(expanded.target, folded.target)).toBeLessThanOrEqual(
          0.5,
        );
        expect(expanded.glyph).toEqual(pixelGeometry(folded.glyph));
        expect(
          centerDelta(expanded.glyphCenter, expanded.center),
        ).toBeLessThanOrEqual(0.5);
        expect(centerDelta(expanded.center, folded.center)).toBeLessThanOrEqual(
          0.5,
        );
        // The pointer can close and reopen without moving to another header.
        await f.page.mouse.click(folded.center[0]!, folded.center[1]!);
        await expand.waitFor();
        await expect
          .poll(async () =>
            centerDelta((await geometry(expand)).center, folded.center),
          )
          .toBeLessThanOrEqual(0.5);
        await f.page.mouse.click(folded.center[0]!, folded.center[1]!);
        await collapse.waitFor();
      } finally {
        await f.close();
      }
    },
  );

  it('aligns 56px headers and resizes deliverables with native capture, limits, reset and preserved drafts', async () => {
    const f = await fixture({ artifacts: true });
    try {
      // Classic scrollbars / embedded frames can make the frame narrower than
      // the viewport. Reset uses 38% of that frame; cap leaves usable chat width.
      await f.page.addStyleTag({
        content: 'main { width: calc(100% - 8px) !important; }',
      });
      await f.panel.getByRole('heading', { name: /COIN/ }).waitFor();
      const defaultWidth = Math.round(
        (await f.page.locator('main').boundingBox())!.width * 0.38,
      );
      const splitter = f.page.getByRole('separator', {
        name: '调整交付成果宽度',
      });
      const composer = f.page.getByRole('textbox', { name: '给 Rice 的消息' });
      await composer.fill('保留我的聊天草稿');
      const headerGeometry = () =>
        f.page.evaluate(() => {
          const left = document
            .querySelector('main > section header')!
            .getBoundingClientRect();
          const right = document
            .querySelector('#artifact-workbench [data-dockkit-strip]')!
            .getBoundingClientRect();
          return {
            left: left.height,
            right: right.height,
            delta: left.bottom - right.bottom,
          };
        });
      expect(await headerGeometry()).toEqual(
        pixelGeometry({ left: 56, right: 56, delta: 0 }),
      );
      expect(await f.panel.getByRole('tab', { name: /^开始/ }).count()).toBe(1);
      expect(
        await f.page
          .locator('header')
          .getByRole('button', { name: '交付成果', exact: true })
          .count(),
      ).toBe(1);
      const panelWidth = async () =>
        Math.round((await f.panel.boundingBox())!.width);
      await expect.poll(panelWidth).toBe(defaultWidth);
      async function dragTo(x: number) {
        const box = (await splitter.boundingBox())!;
        await f.page.mouse.move(box.x + box.width / 2, box.y + 100);
        await f.page.mouse.down();
        await f.page.mouse.move(x, box.y + 100, { steps: 8 });
        expect(await f.page.locator('main').getAttribute('data-dragging')).toBe(
          'true',
        );
        await f.page.mouse.up();
        expect(
          await f.page.locator('main').getAttribute('data-dragging'),
        ).toBeNull();
      }
      await dragTo(1400);
      await expect.poll(panelWidth).toBe(340);
      await dragTo(30);
      await expect
        .poll(panelWidth)
        .toBe(
          Math.round((await f.page.locator('main').boundingBox())!.width) -
            Math.round(
              (await f.page.locator('#chat-sidebar').boundingBox())!.width,
            ) -
            340,
        );
      expect(await splitter.getAttribute('aria-valuenow')).toBe(
        String(
          Math.round((await f.page.locator('main').boundingBox())!.width) -
            Math.round(
              (await f.page.locator('#chat-sidebar').boundingBox())!.width,
            ) -
            340,
        ),
      );
      const center = (await f.page.locator('main > section').boundingBox())!;
      for (const control of [
        f.page.getByRole('button', { name: '添加文件', exact: true }),
        f.page.getByRole('button', { name: '发送', exact: true }),
      ]) {
        const box = (await control.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(center.x);
        expect(box.x + box.width).toBeLessThanOrEqual(center.x + center.width);
      }
      expect(await headerGeometry()).toEqual(
        pixelGeometry({ left: 56, right: 56, delta: 0 }),
      );
      await splitter.dblclick({ position: { x: 4, y: 100 } });
      await expect.poll(panelWidth).toBe(defaultWidth);
      await splitter.focus();
      await f.page.keyboard.press('ArrowLeft');
      await expect.poll(panelWidth).toBe(defaultWidth + 20);
      await f.page.keyboard.press('Home');
      await expect.poll(panelWidth).toBe(defaultWidth);
      // A canceled gesture must release capture and restore grid transitions.
      const box = (await splitter.boundingBox())!;
      await f.page.mouse.move(box.x + 4, box.y + 100);
      await f.page.mouse.down();
      await f.page.mouse.move(box.x - 50, box.y + 100);
      await splitter.dispatchEvent('pointercancel');
      await f.page.mouse.up();
      expect(
        await f.page.locator('main').getAttribute('data-dragging'),
      ).toBeNull();
      expect(await composer.inputValue()).toBe('保留我的聊天草稿');
      await f.page.screenshot({
        path: '/tmp/allrice-deliverables-desktop.png',
      });
    } finally {
      await f.close();
    }
  });

  it('remembers resized width per viewer, clamps on viewport resize and retains the narrow drawer', async () => {
    const f = await fixture({ artifacts: true });
    try {
      const splitter = f.page.getByRole('separator', {
        name: '调整交付成果宽度',
      });
      await splitter.waitFor();
      const defaultWidth = Math.round(
        (await f.page.locator('main').boundingBox())!.width * 0.38,
      );
      const resizedWidth = String(defaultWidth + 100);
      await expect
        .poll(() => splitter.getAttribute('aria-valuenow'))
        .toBe(String(defaultWidth));
      await splitter.focus();
      await f.page.keyboard.press('Shift+ArrowLeft');
      await expect
        .poll(() => splitter.getAttribute('aria-valuenow'))
        .toBe(resizedWidth);
      await f.page
        .getByRole('button', { name: '关闭工作台', exact: true })
        .click();
      await f.openWorkbench();
      expect(await splitter.getAttribute('aria-valuenow')).toBe(resizedWidth);
      await f.page.reload();
      await splitter.waitFor();
      await expect
        .poll(() => splitter.getAttribute('aria-valuenow'))
        .toBe(resizedWidth);
      const box = (await splitter.boundingBox())!;
      await f.page.mouse.move(box.x + 4, box.y + 100);
      await f.page.mouse.down();
      await f.page.mouse.move(10, box.y + 100, { steps: 6 });
      await f.page.mouse.up();
      await f.page.setViewportSize({ width: 1200, height: 950 });
      await expect
        .poll(() => splitter.getAttribute('aria-valuenow'))
        .toBe(
          String(
            Math.round((await f.page.locator('main').boundingBox())!.width) -
              Math.round(
                (await f.page.locator('#chat-sidebar').boundingBox())!.width,
              ) -
              340,
          ),
        );
      await f.page.setViewportSize({ width: 1440, height: 950 });
      await expect
        .poll(() => splitter.getAttribute('aria-valuenow'))
        .toBe(
          String(
            Math.round((await f.page.locator('main').boundingBox())!.width) -
              Math.round(
                (await f.page.locator('#chat-sidebar').boundingBox())!.width,
              ) -
              340,
          ),
        );
      await f.page.setViewportSize({ width: 390, height: 950 });
      await expect.poll(() => splitter.count()).toBe(0);
      expect(await f.panel.getAttribute('role')).toBe('dialog');
      await f.page.screenshot({ path: '/tmp/allrice-deliverables-mobile.png' });
      f.state.viewer = id(50);
      await f.page.setViewportSize({ width: 1440, height: 950 });
      await f.page.reload();
      await splitter.waitFor();
      await expect
        .poll(() => splitter.getAttribute('aria-valuenow'))
        .toBe(String(defaultWidth));
    } finally {
      await f.close();
    }
  });

  it('uses a narrow drawer, traps/restores focus, preserves preview state across resize, and has no horizontal overflow', async () => {
    const f = await fixture({ width: 390, artifacts: true });
    try {
      expect(await f.panel.count()).toBe(0);
      await f.page
        .getByRole('button', { name: '展开侧边栏', exact: true })
        .click();
      await f.page.getByRole('dialog', { name: '任务与历史' }).waitFor();
      const quota = f.page.getByRole('button', { name: '设置', exact: true });
      await quota.focus();
      await f.page.keyboard.press('Tab');
      expect(
        await f.page
          .getByRole('dialog', { name: '任务与历史' })
          .evaluate((e) => e.contains(document.activeElement)),
      ).toBe(true);
      await f.page.keyboard.press('Shift+Tab');
      expect(await quota.evaluate((e) => e === document.activeElement)).toBe(
        true,
      );
      await f.page.keyboard.press('Escape');
      expect(
        await f.page.getByRole('dialog', { name: '任务与历史' }).count(),
      ).toBe(0);
      await f.openWorkbench();
      await f.panel.getByRole('heading', { name: /COIN/ }).waitFor();
      expect(await f.panel.getAttribute('role')).toBe('dialog');
      await f.page.keyboard.press('Shift+Tab');
      expect(
        await f.panel.evaluate((e) => e.contains(document.activeElement)),
      ).toBe(true);
      await f.page.keyboard.press('Escape');
      await expect
        .poll(() => f.entry.evaluate((e) => e === document.activeElement))
        .toBe(true);
      expect(await f.panel.count()).toBe(0);
      await f.page.setViewportSize({ width: 1440, height: 950 });
      await f.panel.waitFor();
      await expect
        .poll(() => f.panel.getAttribute('role'))
        .toBe('complementary');
      await f.fileAction('查看源文本');
      const metadata = f.panel.getByRole('region', {
        name: '源文本',
        exact: true,
      });
      await f.page.setViewportSize({ width: 390, height: 844 });
      // Viewport acknowledgement precedes the matchMedia event/React commit.
      // Await the rendered drawer, rather than racing its previous wide role.
      await expect.poll(() => f.panel.getAttribute('role')).toBe('dialog');
      expect(await metadata.isVisible()).toBe(true);
      await f.page.screenshot({ path: '/tmp/met147-mobile.png' });
      expect(
        await f.page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await f.page.keyboard.press('Escape');
      expect(await f.panel.count()).toBe(0);
    } finally {
      await f.close();
    }
  });

  it('MET160 native Dock preserves previews across tabs, split, fullscreen, close and restored layout', async () => {
    const f = await fixture({ technicalArtifacts: true, artifacts: true });
    try {
      await f.panel.getByRole('heading', { name: /COIN/ }).waitFor();
      // Selecting a version pins it while newer artifacts arrive.
      await f.selectArtifact(10);
      await f.fileAction('查看源文本');
      const metadata = f.panel.getByRole('region', {
        name: '源文本',
        exact: true,
      });
      f.state.items.push(artifact(11));
      await f.reloadList();
      await f.panel
        .getByRole('button', { name: '全屏查看', exact: true })
        .click();
      await f.panel
        .getByRole('button', { name: '并排查看', exact: true })
        .click();
      await expect
        .poll(() => f.panel.locator('[data-dockkit-pane]').count())
        .toBe(2);
      await f.panel
        .getByRole('button', {
          name: /交付成果.*员工交付的文件和你在对话中上传的文件/,
        })
        .click();
      await f.panel
        .getByRole('region', { name: '交付成果', exact: true })
        .getByRole('button', { name: 'report-11.md', exact: true })
        .click();
      await expect
        .poll(() => f.panel.locator('[data-document-id]:visible').count())
        .toBe(2);
      // The pane shell mounts before its authenticated preview has returned.
      await f.panel
        .getByRole('region', { name: '文件正文', exact: true })
        .waitFor();
      expect(await metadata.count()).toBe(1);
      expect(
        await f.panel
          .getByRole('region', { name: '文件正文', exact: true })
          .count(),
      ).toBe(1);
      const divider = f.panel.locator('[data-dockkit-divider]');
      const box = (await divider.boundingBox())!;
      await f.page.mouse.move(box.x, box.y + 120);
      await f.page.mouse.down();
      await f.page.mouse.move(box.x + 100, box.y + 120, { steps: 6 });
      await f.page.mouse.up();
      const panes = await f.panel.locator('[data-dockkit-pane]').all();
      expect((await panes[0]!.boundingBox())!.width).toBeGreaterThan(
        (await panes[1]!.boundingBox())!.width,
      );
      await f.panel
        .getByRole('button', { name: '退出全屏', exact: true })
        .click();
      expect(await metadata.count()).toBe(1);
      expect(
        await f.panel
          .getByRole('region', { name: '文件正文', exact: true })
          .count(),
      ).toBe(1);
      await f.panel
        .getByRole('button', { name: '全屏查看', exact: true })
        .click();
      await f.page.screenshot({ path: '/tmp/allrice-met160-dock-split.png' });
      await f.page.reload();
      await expect
        .poll(() => f.panel.locator('[data-dockkit-pane]').count())
        .toBe(2);
      expect(await f.panel.getAttribute('data-fullscreen')).toBe('true');
      await expect
        .poll(() => f.panel.getByRole('heading', { name: /COIN/ }).count())
        .toBe(2);
      await f.panel
        .getByRole('tab', { name: /^report-11.md/ })
        .getByRole('button', { name: '关闭标签', exact: true })
        .click();
      expect(
        await f.panel.getByRole('tab', { name: /^report-11.md/ }).count(),
      ).toBe(0);
    } finally {
      await f.close();
    }
  }, 30_000);

  it('does not poll immutable or hidden document tabs and retries genuine load errors', async () => {
    const f = await fixture({ technicalArtifacts: true, artifacts: true });
    try {
      await f.panel.getByRole('heading', { name: /COIN/ }).waitFor();
      f.state.items.push({
        ...artifact(11),
        provenance: {
          ...artifact(11).provenance,
          kind: 'project_snapshot' as const,
        },
      });
      await f.reloadList();
      await f.panel
        .locator(`[data-document-id="${id(11)}"]`)
        .getByRole('heading', { name: /COIN/ })
        .waitFor();
      const before = { ...f.state.detailReads };
      // Longer than the previous five-second timer; both visible and hidden reads stay quiet.
      await new Promise((resolve) => setTimeout(resolve, 5500));
      expect(f.state.detailReads).toEqual(before);
      f.state.detailStatus = 503;
      await f.fileAction('刷新文件');
      await f.panel
        .getByRole('button', { name: '重试加载文件', exact: true })
        .waitFor();
      f.state.detailStatus = 200;
      await f.panel
        .getByRole('button', { name: '重试加载文件', exact: true })
        .click();
      await f.panel.getByRole('heading', { name: /COIN/ }).waitFor();
      expect(await f.panel.getByRole('alert').count()).toBe(0);
      f.state.detailStatus = 403;
      await f.fileAction('刷新文件');
      await f.panel.getByRole('alert').waitFor();
      expect(await f.panel.getByRole('heading', { name: /COIN/ }).count()).toBe(
        0,
      );
    } finally {
      await f.close();
    }
  }, 30_000);

  it('keeps model-proposal plan review, recovers refresh errors and sends the exact plan confirmation', async () => {
    const f = await fixture({ artifacts: true });
    try {
      f.state.items[0]!.kind = 'plan';
      await f.page.reload();
      await f.page
        .locator('[data-chat-scroll]')
        .getByRole('button', { name: '侧栏预览 report-10.md', exact: true })
        .click();
      const heading = f.panel.getByRole('heading', { name: /COIN/ });
      await heading.waitFor();
      const plan = f.state.items[0]!;
      expect(plan.provenance.kind).toBe('model_proposal');
      const approve = f.panel.getByRole('button', {
        name: '认可本版计划，继续',
        exact: true,
      });
      await approve.waitFor();
      expect(await approve.isEnabled()).toBe(true);
      f.state.detailStatus = 503;
      await f.panel.getByRole('alert').waitFor({ timeout: 10000 });
      expect(await heading.isVisible()).toBe(true);
      expect(await approve.isEnabled()).toBe(false);
      f.state.detailStatus = 200;
      await expect
        .poll(() => f.panel.getByRole('alert').count(), { timeout: 10000 })
        .toBe(0);
      expect(await heading.isVisible()).toBe(true);
      await f.page
        .locator('header')
        .getByRole('button', { name: '交付成果', exact: true })
        .click();
      await f.panel
        .getByRole('region', { name: '交付成果', exact: true })
        .getByRole('button', { name: plan.version.fileName, exact: true })
        .click();
      await approve.click();
      await expect.poll(() => f.state.messageInputs.length).toBe(1);
      expect(f.state.messageInputs[0]).toMatchObject({
        text: '认可本版计划并继续',
        deliveryMode: 'follow_up',
        attachmentIds: [],
        reviewContinuation: {
          kind: 'plan_review',
          artifactId: plan.id,
          checksum: plan.object.checksum,
        },
      });
      await f.panel
        .getByRole('button', { name: '计划确认已发送', exact: true })
        .waitFor();
    } finally {
      await f.close();
    }
  }, 30_000);

  it('protects explicit version selection on new artifacts, including list failure/retry', async () => {
    const f = await fixture({ technicalArtifacts: true, artifacts: true });
    try {
      await f.panel.getByRole('heading', { name: /COIN/ }).waitFor();
      await f.selectArtifact(10);
      f.state.items.unshift({
        ...artifact(11),
        provenance: {
          ...artifact(11).provenance,
          kind: 'project_snapshot' as const,
        },
      });
      await f.reloadList();
      expect(
        await f.panel
          .locator('[data-document-id]:visible')
          .last()
          .getAttribute('data-document-id'),
      ).toBe(id(10));
      await f.panel.getByRole('button', { name: '查看新成果' }).waitFor();
      expect(
        await f.panel.getByRole('heading', { name: /COIN/ }).isVisible(),
      ).toBe(true);
      f.state.listError = true;
      await f.reloadList();
      // A catalog refresh failure is not a failure of the loaded document.
      await f.fileAction('查看所有成果');
      await f.panel.getByRole('alert').waitFor();
      await f.panel
        .getByRole('button', { name: '侧栏预览 report-10.md', exact: true })
        .click();
      expect(await f.panel.getByRole('alert').count()).toBe(0);
      expect(
        await f.panel.getByRole('heading', { name: /COIN/ }).isVisible(),
      ).toBe(true);
      f.state.listError = false;
      await f.reloadList();
      await f.panel.getByRole('button', { name: '查看新成果' }).click();
      await expect
        .poll(() =>
          f.panel
            .locator('[data-document-id]:visible')
            .last()
            .getAttribute('data-document-id'),
        )
        .toBe(id(11));
      f.state.items.unshift({
        ...artifact(12),
        provenance: {
          ...artifact(12).provenance,
          kind: 'project_snapshot' as const,
        },
      });
      await f.reloadList();
      expect(
        await f.panel
          .locator('[data-document-id]:visible')
          .last()
          .getAttribute('data-document-id'),
      ).toBe(id(11));
      await f.panel.getByRole('button', { name: '查看新成果' }).waitFor();
    } finally {
      await f.close();
    }
  });

  for (const width of [1440, 390])
    it(`restores, removes and resends persisted session references at ${width}px`, async () => {
      const f = await fixture({ width, running: true, queue: true });
      try {
        // The custom picker entry was removed. References already persisted
        // in queued messages must still survive edit, removal and resend.
        f.state.queue.push({
          id: id(804),
          runId: id(805),
          text: '请根据引用整理汇报',
          sessionReferences: [
            { sessionId: B, label: '历史财报' },
            { sessionId: id(801), label: '市场研究' },
            { sessionId: id(802), label: '上次汇报' },
          ],
          attachments: [],
          createdAt: now,
        });
        await f.page.reload();
        await f.page
          .locator('[data-queue-dock]')
          .getByRole('button', { name: '重新编辑', exact: true })
          .click();
        await f.page
          .getByRole('button', { name: '移除引用：历史财报' })
          .waitFor();
        await f.page
          .getByRole('button', { name: '移除引用：市场研究' })
          .click();
        await f.page
          .getByRole('button', { name: '移除引用：上次汇报' })
          .click();
        const input = f.page.getByRole('textbox', { name: /给 .* 的消息/ });
        await input.fill('请根据引用整理汇报');
        await input.press('Enter');
        await expect.poll(() => f.state.messageInputs.length).toBe(1);
        expect(f.state.messageInputs[0]).toMatchObject({
          text: '请根据引用整理汇报',
          sessionReferenceIds: [B],
          deliveryMode: 'follow_up',
        });
        await expect
          .poll(() =>
            f.page.getByRole('button', { name: '移除引用：历史财报' }).count(),
          )
          .toBe(0);
        expect(f.errors).toEqual([]);
      } finally {
        await f.close();
      }
    });

  it('keeps long replies entirely in the transcript and hides the workbench for conversations without artifacts', async () => {
    const f = await fixture();
    try {
      await f.page.getByRole('heading', { name: /COIN/ }).waitFor();
      expect(await f.page.getByRole('table').count()).toBe(1);
      expect(
        await f.page
          .getByText('多步研究结果与引用说明。'.repeat(100), { exact: true })
          .count(),
      ).toBe(1);
      expect(
        await f.page
          .getByRole('button', { name: '在工作台预览回复（非工件）' })
          .count(),
      ).toBe(0);
      expect(await f.panel.count()).toBe(0);
      expect(await f.entry.count()).toBe(1);
      await f.page.getByRole('treeitem', { name: /^研究任务 B/ }).click();
      expect(await f.panel.count()).toBe(0);
      expect(await f.entry.count()).toBe(1);
      await startEmployeeWork(f.page);
      expect(await f.panel.count()).toBe(0);
      expect(await f.entry.count()).toBe(1);
    } finally {
      await f.close();
    }
  });

  it('rejects late cross-session responses, isolates unsafe Markdown and reads native text pages', async () => {
    const f = await fixture({ technicalArtifacts: true, artifacts: true });
    try {
      await f.panel.getByRole('heading', { name: /COIN/ }).waitFor();
      let release!: () => void;
      f.state.delay = new Promise<void>((done) => {
        release = done;
      });
      await f.openWorkbench();
      await f.page.getByRole('treeitem', { name: /^研究任务 B/ }).click();
      await expect.poll(() => f.panel.count()).toBe(0);
      release();
      f.state.delay = null;
      expect(await f.panel.getByRole('heading', { name: /COIN/ }).count()).toBe(
        0,
      );
      f.state.contentError = true;
      await f.page.getByRole('treeitem', { name: /^研究任务 A/ }).click();
      await f.panel
        .getByRole('button', { name: '重试预览', exact: true })
        .waitFor();
      f.state.contentError = false;
      let imageRequested = false;
      await f.page.route('https://example.com/tracker.png', async (route) => {
        imageRequested = true;
        await route.fulfill({
          contentType: 'image/png',
          body: Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
            'base64',
          ),
        });
      });
      f.state.text =
        '# Safe report\n<script>window.BAD = true</script>\n\n![tracking](https://example.com/tracker.png)\n\n[bad](javascript:alert(1))';
      await f.panel
        .getByRole('button', { name: '重试预览', exact: true })
        .click();
      await f.panel.getByRole('heading', { name: 'Safe report' }).waitFor();
      expect(
        await f.panel.locator('iframe,script,a[href^="javascript:"]').count(),
      ).toBe(0);
      expect(
        await f.page.evaluate(() => Reflect.get(window, 'BAD')),
      ).toBeUndefined();
      await expect.poll(() => imageRequested).toBe(true);
      await expect
        .poll(() =>
          f.panel
            .locator('img[src="https://example.com/tracker.png"]')
            .evaluateAll((images) =>
              images.some(
                (image) => (image as HTMLImageElement).naturalWidth > 0,
              ),
            ),
        )
        .toBe(true);
      f.state.text = Array.from(
        { length: 601 },
        (_, i) => `较长的安全原文 ${i}`,
      ).join('\n');
      f.state.textPageLines = 400;
      const paged = artifact(12);
      paged.provenance.kind = 'project_snapshot';
      f.state.items.unshift(paged);
      await f.reloadList();
      const body = f.panel.getByRole('region', {
        name: '文件正文',
        exact: true,
      });
      await body.waitFor();
      const firstLength = (await body.innerText()).length;
      expect(firstLength).toBeLessThan(f.state.text.length);
      for (let i = 0; i < 3; i++) {
        await f.panel.getByRole('button', { name: '下一页' }).click();
      }
      await expect
        .poll(() => body.innerText(), { timeout: 10_000 })
        .toContain('较长的安全原文 600');
      expect(
        await f.panel.getByRole('button', { name: '下一页' }).isDisabled(),
      ).toBe(true);
    } finally {
      await f.close();
    }
  });

  it('keeps the existing feature gate and does not invent artifacts from streaming / failed messages', async () => {
    const off = await fixture({ disabled: true });
    try {
      expect(await off.panel.count()).toBe(0);
      expect(await off.entry.count()).toBe(0);
    } finally {
      await off.close();
    }
    const f = await fixture();
    try {
      f.state.messageStatus = 'pending';
      await f.page.reload();
      await f.page.getByRole('textbox', { name: '给 Rice 的消息' }).waitFor();
      expect(await f.entry.count()).toBe(1);
      expect(
        await f.page
          .getByRole('button', { name: '在工作台预览回复（非工件）' })
          .count(),
      ).toBe(0);
      expect(
        await f.page.getByText('展开完整回复', { exact: true }).count(),
      ).toBe(0);
      f.state.messageStatus = 'failed';
      await f.page.reload();
      await f.page
        .getByText(
          '这次未完成。已有的内容都保留了，请稍后再试；一直这样请联系管理员。',
          {
            exact: true,
          },
        )
        .waitFor();
      expect(
        await f.page
          .getByRole('button', { name: '在工作台预览回复（非工件）' })
          .count(),
      ).toBe(0);
    } finally {
      await f.close();
    }
  });
  it.each([1440, 390])(
    'persists native session menu pins and rename without double-click editing at %i',
    async (width) => {
      const f = await fixture({ width, touch: width < 600 });
      try {
        await f.page.evaluate(() =>
          Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {
              writeText: async (value: string) =>
                sessionStorage.setItem('copied-session', value),
            },
          }),
        );
        if (width < 600)
          await f.page
            .getByRole('button', { name: '展开侧边栏', exact: true })
            .click();
        const row = f.page.locator(`[data-row-key="session:${B}"]`);
        await row.hover();
        expect(
          await row
            .getByRole('button', { name: '归档会话', exact: true })
            .count(),
        ).toBe(0);
        await row.dblclick();
        if (width < 600)
          await f.page
            .getByRole('button', { name: '展开侧边栏', exact: true })
            .click();
        await row.hover();
        expect(
          await f.page.getByRole('dialog', { name: '重命名会话' }).count(),
        ).toBe(0);
        await row.getByRole('button', { name: /^会话.*的操作$/ }).click();
        expect(await f.page.getByRole('menuitem').allTextContents()).toEqual([
          '置顶对话',
          '重命名',
          '归档会话',
          '复制对话编号',
        ]);
        await f.page
          .getByRole('menuitem', { name: '置顶对话', exact: true })
          .click();
        await expect
          .poll(() => f.state.sessionEdits.get(B)?.pinnedAt)
          .toBe(now);
        await row.getByRole('img', { name: '已置顶' }).waitFor();
        expect(
          await f.page
            .locator('[data-row-key^="session:"]')
            .first()
            .getAttribute('data-row-key'),
        ).toBe(`session:${B}`);
        await selectSessionAction(f.page, row, '重命名');
        const rename = f.page.getByRole('dialog', { name: '重命名会话' });
        await rename
          .getByRole('textbox', { name: '会话名称' })
          .fill('新的会话名称');
        await rename.getByRole('button', { name: '保存', exact: true }).click();
        await expect.poll(() => rename.count()).toBe(0);
        await selectSessionAction(f.page, row, '复制对话编号');
        expect(
          await f.page.evaluate(() => sessionStorage.getItem('copied-session')),
        ).toBe(B);
        await f.page.reload();
        if (width < 600)
          await f.page
            .getByRole('button', { name: '展开侧边栏', exact: true })
            .click();
        await row.getByText('新的会话名称', { exact: true }).waitFor();
        await row.getByRole('img', { name: '已置顶' }).waitFor();
        await selectSessionAction(f.page, row, '取消置顶');
        await expect
          .poll(() => f.state.sessionEdits.get(B)?.pinnedAt)
          .toBeNull();
        await expect
          .poll(() => row.getByRole('img', { name: '已置顶' }).count())
          .toBe(0);
        expect(f.errors).toEqual([]);
      } finally {
        await f.close();
      }
    },
    30_000,
  );

  it('archives with native Undo and restores an archived read-only transcript', async () => {
    const f = await fixture({ artifacts: true });
    try {
      const archiveEntry = f.page.getByRole('button', {
        name: '查看归档',
        exact: true,
      });
      const newWork = f.page.getByRole('button', {
        name: '创建员工',
        exact: true,
      });
      const archiveBox = await archiveEntry.boundingBox();
      const newWorkBox = await newWork.boundingBox();
      expect(archiveBox!.x).toBeGreaterThan(newWorkBox!.x);
      expect(Math.abs(archiveBox!.y - newWorkBox!.y)).toBeLessThan(1);
      expect(await f.page.getByLabel('工作记录筛选').count()).toBe(0);
      expect(
        await f.page.getByRole('button', { name: '返回当前工作' }).count(),
      ).toBe(0);
      if (process.env.ALLRICE_ARCHIVE_SCREENSHOTS === '1')
        await f.page.screenshot({ path: '.local/archive-entry-desktop.png' });
      const row = f.page.locator(`[data-row-key="session:${A}"]`);
      await row.hover();
      await selectSessionAction(f.page, row, '归档会话');
      await f.page.getByRole('button', { name: '恢复并继续' }).waitFor();
      expect(await f.page.getByRole('dialog').count()).toBe(0);
      expect(await row.count()).toBe(0);
      expect(
        await f.page
          .getByRole('heading', { name: 'COIN / MSTR / CRCL · 合成研究报告' })
          .count(),
      ).toBeGreaterThan(0);
      await f.page.getByRole('button', { name: '撤销', exact: true }).click();
      await row.waitFor();
      expect(
        await f.page.getByRole('button', { name: '恢复并继续' }).count(),
      ).toBe(0);
      await row.hover();
      await selectSessionAction(f.page, row, '归档会话');
      await f.page.getByRole('button', { name: '恢复并继续' }).waitFor();
      await f.openWorkbench();
      await f.panel.getByRole('heading', { name: /COIN/ }).waitFor();
      expect(
        await f.panel
          .getByRole('link', { name: '下载', exact: true })
          .getAttribute('href'),
      ).toContain(artifact(10).object.id);
      await archiveEntry.click();
      const archives = await archiveConversations(f.page);
      await archives.locator(`[data-row-key="session:${A}"]`).waitFor();
      expect(
        await f.page
          .getByRole('button', {
            name: '查看归档',
            exact: true,
            includeHidden: true,
          })
          .getAttribute('aria-pressed'),
      ).toBe('true');
      await archives
        .getByRole('button', { name: '关闭归档', exact: true })
        .click();
      await row.waitFor({ state: 'detached' });
      expect(await archiveEntry.getAttribute('aria-pressed')).toBe('false');
      await archiveEntry.click();
      await archiveConversations(f.page);
      await f.page
        .getByRole('dialog', { name: '已归档', exact: true })
        .locator(`[data-row-key="session:${A}"]`)
        .waitFor();
      if (process.env.ALLRICE_ARCHIVE_SCREENSHOTS === '1')
        await f.page.screenshot({ path: '.local/archive-desktop.png' });
      await f.page.reload();
      await f.page.getByRole('button', { name: '恢复并继续' }).waitFor();
      await f.page.getByRole('button', { name: '恢复并继续' }).click();
      await row.waitFor();
      expect(f.state.archiveRequests.map((r) => r.archived)).toEqual([
        true,
        false,
        true,
        false,
      ]);
      expect(f.errors).toEqual([]);
    } finally {
      await f.context.close();
    }
  }, 30_000);
  it('uses the native stop-and-archive confirmation, cancel leaves the work running', async () => {
    const f = await fixture({
      archiveActive: true,
      sidebarActivity: true,
      controlledStream: true,
      running: true,
    });
    try {
      const row = f.page.locator(`[data-row-key="session:${A}"]`);
      await row.hover();
      await selectSessionAction(f.page, row, '归档会话');
      const dialog = f.page.getByRole('dialog');
      await dialog.getByText('正在分析报表', { exact: false }).waitFor();
      await dialog.getByRole('button', { name: '取消', exact: true }).click();
      expect(f.state.archivedIds.size).toBe(0);
      await row.hover();
      await selectSessionAction(f.page, row, '归档会话');
      await dialog
        .getByRole('button', { name: '停止并归档', exact: true })
        .click();
      await f.page.getByRole('button', { name: '恢复并继续' }).waitFor();
      expect(f.state.archiveRequests.at(-1)).toEqual({
        archived: true,
        stopActivity: true,
      });
      // B remains a background row when its archive receipt arrives. An
      // unavailable follow-up list must not retain its old Run observer.
      const b = f.page.locator(`[data-row-key="session:${B}"]`);
      f.state.sidebarRunIds[B] = [id(406)];
      await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect.poll(() => sidebarStreams(f.page)).toContain(id(406));
      f.state.sessionListError = true;
      await b.hover();
      await selectSessionAction(f.page, b, '归档会话');
      await dialog
        .getByRole('button', { name: '停止并归档', exact: true })
        .click();
      await expect
        .poll(() => f.state.archiveRequests.at(-1))
        .toEqual({ archived: true, stopActivity: true });
      await expect.poll(() => sidebarStreams(f.page)).not.toContain(id(406));
      await f.page
        .locator('#chat-sidebar')
        .getByRole('alert', { name: '会话列表状态' })
        .waitFor();
      expect(await b.locator('svg[data-state="ongoing"]').count()).toBe(0);
      const reads = f.state.sessionListRequests;
      await finishSidebarRun(f.page, id(406));
      await f.page.evaluate(() => new Promise(requestAnimationFrame));
      expect(f.state.sessionListRequests).toBe(reads);
      expect(f.errors).toEqual([]);
    } finally {
      await f.context.close();
    }
  }, 30_000);
  it.each([
    'candidates',
    'start',
    'article',
    'image',
    'scope-changed',
    'unlisted',
    'terminal',
    'retired image 409',
    'current image 409',
    'retired article 409',
    'current article 409',
    'retired retry 409',
    'current retry 409',
    'stale sidebar 401',
    'current sidebar 401',
  ] as const)(
    'projects real plugin %s receipts into the authorized host sidebar without changing the selected chat',
    async (kind) => {
      const binding = {
        organizationId: org,
        workspaceId: workspace,
        ownerId: user,
        instanceId: id(7),
        release: brandMediaRelease,
        revision: 1,
        enabledAt: now,
        revokedAt: null,
      };
      const f = await fixture({
        employeeDetails: true,
        sidebarActivity: true,
        controlledStream: true,
        brandMediaBinding: binding,
      });
      const { page } = f,
        changed = kind === 'scope-changed',
        unlisted = kind === 'unlisted',
        rejected = kind.endsWith(' 409'),
        image = kind === 'image' || kind.includes('image 409'),
        retry = kind === 'retired retry 409' || kind === 'current retry 409',
        sidebarExpired =
          kind === 'stale sidebar 401' || kind === 'current sidebar 401',
        terminal = kind === 'terminal' || sidebarExpired;
      const rejection = '旧文章已更新，请刷新记录版本';
      const originalInstructions = '原始修改意见，保留文章结构';
      const sessionId = unlisted ? id(7401) : A,
        runId = id(7400);
      const topic = {
        workspaceId: workspace,
        instanceId: id(7),
        id: id(7410),
        revision: 1,
        createdAt: now,
        updatedAt: now,
        candidate: {
          title: '宿主里的真实选题',
          summary: '用于插件接线的合成资料',
        },
        direction: '日常故事',
        sourceRunId: run,
        references: [],
      };
      const article = {
        workspaceId: workspace,
        instanceId: id(7),
        id: id(7420),
        revision: 1,
        createdAt: now,
        updatedAt: now,
        topicId: topic.id,
        title: '宿主里的文章',
        requirements: '',
        body: null,
        references: [],
        images: [],
        publication: { state: 'draft', schedule: null, links: null },
      };
      const status = retry ? 'failed' : terminal ? 'succeeded' : 'queued';
      const snapshot = RunSnapshotSchema.parse({
        id: runId,
        organizationId: org,
        workspaceId: workspace,
        ownerId: user,
        status,
        job: {
          id: id(7402),
          organizationId: org,
          workspaceId: workspace,
          ownerId: user,
          status,
          idempotencyKey: 'plugin-host-receipt',
          priority: 0,
          attempt: 0,
          maxAttempts: 3,
          availableAt: now,
          timeoutAt: now,
          payload: {
            schemaVersion: 1,
            type: 'allrice.employee.run',
            input: {},
          },
          lease: null,
        },
        cancelRequestedAt: null,
        result: null,
        error: null,
        createdAt: now,
        updatedAt: now,
      });
      const runProjection = (intent: Record<string, unknown>) => ({
        run: snapshot,
        sessionId,
        invocation: { module: binding, intent },
        addedCandidates: [],
        unavailable: false,
        submission: null,
        deliveries: [],
        image: null,
      });
      const firstIntent = {
        operation: 'article',
        workspaceId: workspace,
        instanceId: id(7),
        sessionId: A,
        requestId: id(7404),
        articleId: article.id,
        expectedRevision: article.revision,
        instructions: originalInstructions,
        references: [],
      };
      let accepted: Record<string, unknown> | undefined;
      let receipt = retry ? runProjection(firstIntent) : undefined;
      let release = () => {},
        list = () => {},
        releaseSidebar = () => {};
      const gate = new Promise<void>((done) => {
        release = done;
      });
      const generationResponse = () =>
        page.waitForResponse(
          (response) =>
            response.request().method() === 'POST' &&
            new URL(response.url()).pathname.endsWith('/brand-media'),
        );
      await page.route(
        (url) =>
          url.pathname === `/api/v1/employee-instances/${id(7)}/brand-media`,
        async (route) => {
          const request = route.request(),
            url = new URL(request.url());
          expect(request.headers()['x-allrice-organization-id']).toBe(org);
          expect(request.headers()['x-allrice-workspace-id']).toBe(workspace);
          const reply = (body: unknown) =>
            route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify(body),
            });
          if (request.method() === 'GET') {
            expect(url.searchParams.get('workspaceId')).toBe(workspace);
            const view = url.searchParams.get('view');
            if (view === 'runs')
              return reply({ runs: receipt ? [receipt] : [] });
            if (view === 'topics')
              return reply({ view, items: [topic], nextCursor: null });
            if (view === 'articles')
              return reply({ view, items: [article], nextCursor: null });
            if (view === 'article') return reply({ view, article });
            if (view === 'calendar') return reply({ view, items: [] });
            throw Error('Unexpected plugin read ' + view);
          }
          expect(request.method()).toBe('POST');
          const body = request.postDataJSON();
          if (body.operation === 'article.start')
            return reply({
              result: { kind: 'article', article },
              replayed: false,
            });
          expect(['candidates', 'article', 'image']).toContain(body.operation);
          expect(body).toMatchObject({
            workspaceId: workspace,
            instanceId: id(7),
            sessionId: A,
          });
          expect(body).not.toHaveProperty('deliveryMode');
          if (retry) {
            const { requestId, ...original } = firstIntent;
            expect(body).toMatchObject(original);
            expect(body.requestId).not.toBe(requestId);
          }
          accepted = body;
          if (rejected) {
            await gate;
            return route.fulfill({
              status: 409,
              json: {
                error: {
                  code: 'CONFLICT',
                  message: rejection,
                  requestId: id(7403),
                  retryable: false,
                },
              },
            });
          }
          receipt = runProjection(body);
          f.state.sidebarRunIds[sessionId] = terminal ? [] : [runId];
          await gate;
          return reply({
            run: snapshot,
            invocation: receipt.invocation,
            userMessage: { sessionId },
          });
        },
      );
      try {
        const refreshed = page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === '/api/v1/workspace',
        );
        const details = await openOwnerDetails(f);
        await (await refreshed).finished();
        await details
          .getByRole('button', { name: '打开 品牌自媒体', exact: true })
          .click();
        const brand = page.getByRole('region', {
          name: '品牌自媒体',
          exact: true,
        });
        await brand.getByRole('tab', { name: '排期表', exact: true }).waitFor();
        f.state.sessionListDelay = new Promise<void>((done) => {
          list = done;
        });
        if (kind === 'start') {
          await brand.getByRole('tab', { name: '选题库', exact: true }).click();
          await brand
            .getByRole('button', { name: '写正文', exact: true })
            .click();
          await page
            .getByRole('dialog', { name: '写正文', exact: true })
            .getByRole('button', { name: '开始写', exact: true })
            .click();
        } else if (kind === 'article' || image || rejected) {
          await brand.getByRole('tab', { name: '文章库', exact: true }).click();
          if (retry) {
            await brand
              .getByRole('button', { name: '重试', exact: true })
              .click();
          } else if (image) {
            await brand
              .getByRole('button', { name: '＋ 加配图', exact: true })
              .click();
            const modal = page.getByRole('dialog', {
              name: '加配图',
              exact: true,
            });
            await modal.getByLabel('画面描述').fill('一张蓝色品牌封面');
            await modal
              .getByRole('button', { name: '生成', exact: true })
              .click();
          } else {
            await brand.getByLabel('修改意见').fill('保留结构，增加结尾');
            await brand
              .getByRole('button', { name: '修改', exact: true })
              .click();
          }
        } else {
          await brand.getByRole('tab', { name: '选题库', exact: true }).click();
          await brand
            .getByRole('button', { name: '＋ 想选题', exact: true })
            .click();
          await brand
            .getByLabel('内容方向', { exact: true })
            .fill('新品的日常故事');
          await brand
            .getByRole('button', {
              name: '出选题',
              exact: true,
            })
            .click();
        }
        await expect.poll(() => !!accepted).toBe(true);
        if (rejected && kind.startsWith('current ')) {
          const response = generationResponse();
          release();
          expect((await response).status()).toBe(409);
          const feedback = image
            ? page.getByRole('dialog', { name: '加配图', exact: true })
            : brand;
          if (retry) {
            const alert = feedback
              .getByRole('alert')
              .filter({ hasText: rejection });
            await alert.waitFor();
            expect(await alert.textContent()).toBe(`${rejection} 刷新`);
          } else {
            await feedback.getByText(rejection, { exact: true }).waitFor();
          }
          return;
        }
        await page.keyboard.press('Escape');
        await page.locator(`[data-row-key="session:${B}"]`).click();
        await expect
          .poll(() =>
            page.locator('[data-brand-media-host]').getAttribute('data-open'),
          )
          .toBe('false');
        expect(await brand.count()).toBe(0);
        const input = page.getByRole('textbox', { name: '给 Rice 的消息' });
        await expect.poll(() => input.isEditable()).toBe(true);
        await input.fill('B的草稿保留');
        if (changed) {
          list();
          f.state.sessionListDelay = null;
          f.state.employeeDetailStatus = 403;
          f.state.viewer = id(999);
          f.state.workspace = id(998);
          f.state.sidebarRunIds[A] = [];
          const scoped = page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname.endsWith('/modules') &&
              new URL(response.url()).searchParams.get('workspaceId') ===
                id(998),
          );
          await page
            .getByRole('button', { name: '查看Rice详情', exact: true })
            .click();
          await (await scoped).finished();
          await page
            .getByRole('dialog', { name: /员工详情/ })
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          await page
            .locator('[data-composer-seat]')
            .getByText('归档列表读取失败，请重试。', { exact: true })
            .waitFor();
        }
        await page.evaluate(() => new Promise(requestAnimationFrame));
        const reads = f.state.sessionListRequests;
        let sidebarCaptured = false;
        const loginRequests: string[] = [];
        if (sidebarExpired) {
          list();
          f.state.sessionListDelay = null;
          const sidebarGate = new Promise<void>((done) => {
            releaseSidebar = done;
          });
          await page.route(
            (url) =>
              url.pathname === '/api/v1/sessions' &&
              url.searchParams.get('workspaceId') === workspace,
            async (route) => {
              if (sidebarCaptured || route.request().method() !== 'GET')
                return route.fallback();
              sidebarCaptured = true;
              await sidebarGate;
              return route.fulfill({
                status: 401,
                json: { error: { message: '登录已过期' } },
              });
            },
          );
          await page.route(
            (url) => url.pathname === '/login',
            (route) => {
              loginRequests.push(new URL(route.request().url()).search);
              return route.fulfill({ contentType: 'text/html', body: '登录' });
            },
          );
        }
        const response = generationResponse();
        release();
        const generation = await response;
        await generation.finished();
        if (rejected) {
          expect(generation.status()).toBe(409);
          await page.evaluate(
            () =>
              new Promise<void>((done) =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => done()),
                ),
              ),
          );
          const hidden = page.locator('[data-brand-media-host]');
          expect(
            await hidden.getByText(rejection, { exact: true }).count(),
          ).toBe(0);
          expect(
            await hidden.locator('[role="alert"]').allTextContents(),
          ).toEqual([]);
          expect(
            await hidden.getByText('正文还未生成', { exact: true }).count(),
          ).toBe(1);
          expect(await hidden.getAttribute('data-open')).toBe('false');
          expect(await input.inputValue()).toBe('B的草稿保留');
          expect(f.state.sessionListRequests).toBe(reads);
          return;
        }
        if (sidebarExpired) {
          expect(generation.status()).toBe(200);
          await expect.poll(() => sidebarCaptured).toBe(true);
          if (kind === 'stale sidebar 401') {
            f.state.employeeDetailStatus = 403;
            f.state.viewer = id(999);
            f.state.workspace = id(998);
            const newer = page.waitForResponse((response) => {
              const url = new URL(response.url());
              return (
                url.pathname === '/api/v1/sessions' &&
                url.searchParams.get('workspaceId') === id(998)
              );
            });
            await page
              .getByRole('button', { name: '查看Rice详情', exact: true })
              .click();
            await (await newer).finished();
            await page
              .getByRole('dialog', { name: /员工详情/ })
              .getByRole('button', { name: '关闭', exact: true })
              .click();
          }
          const expired = page.waitForResponse((response) => {
            const url = new URL(response.url());
            return (
              response.status() === 401 &&
              url.pathname === '/api/v1/sessions' &&
              url.searchParams.get('workspaceId') === workspace
            );
          });
          releaseSidebar();
          await expired;
          if (kind === 'current sidebar 401') {
            await page.waitForURL(
              (url) =>
                url.pathname === '/login' &&
                url.searchParams.get('next') === '/chatflow',
            );
            expect(loginRequests).toEqual(['?next=/chatflow']);
          } else {
            await page
              .evaluate(
                () =>
                  new Promise<void>((done) =>
                    requestAnimationFrame(() =>
                      requestAnimationFrame(() => done()),
                    ),
                  ),
              )
              .catch((cause: unknown) => {
                if (!loginRequests.length) throw cause;
              });
            expect(loginRequests).toEqual([]);
            expect(new URL(page.url()).pathname).toBe('/');
          }
          return;
        }
        const a = page.locator(`[data-row-key="session:${A}"]`);
        if (!changed)
          await expect
            .poll(() => f.state.sessionListRequests)
            .toBeGreaterThan(reads);
        await page.evaluate(() => new Promise(requestAnimationFrame));
        await expect
          .poll(() => a.locator('svg[data-state="ongoing"]').count())
          .toBe(changed || unlisted || terminal ? 0 : 1);
        expect(
          await page.locator(`[data-row-key="session:${id(7401)}"]`).count(),
        ).toBe(0);
        if (changed) {
          expect(f.state.sessionListRequests).toBe(reads);
          expect(await input.count()).toBe(0);
          expect(await sidebarStreams(page)).toEqual([]);
        } else {
          expect(await input.inputValue()).toBe('B的草稿保留');
          list();
          f.state.sessionListDelay = null;
          if (!unlisted && !terminal) {
            await expect.poll(() => sidebarStreams(page)).toContain(runId);
            f.state.sidebarRunIds[A] = [];
            snapshot.status = 'succeeded';
            snapshot.job.status = 'succeeded';
            await finishSidebarRun(page, runId);
            await expect
              .poll(() => a.locator('svg[data-state="ongoing"]').count())
              .toBe(0);
            await expect.poll(() => sidebarStreams(page)).not.toContain(runId);
          }
        }
        expect(
          await page
            .locator('[data-chat-scroll]')
            .getByText('新品的日常故事', { exact: true })
            .count(),
        ).toBe(0);
      } finally {
        release();
        list();
        releaseSidebar();
        await f.close();
      }
    },
  );

  it.each([false, true])(
    'keeps a late accepted send scoped to its original Session (tenant changed=%s)',
    async (changed) => {
      const f = await fixture({
        queue: true,
        employeeDetails: true,
        sidebarActivity: true,
        controlledStream: true,
      });
      let receipt = () => {},
        list = () => {};
      try {
        const sidebar = f.page.locator('#chat-sidebar');
        const a = sidebar.locator(`[data-row-key="session:${A}"]`);
        const input = f.page.getByRole('textbox', { name: '给 Rice 的消息' });
        f.state.sessionListDelay = new Promise<void>((done) => {
          list = done;
        });
        const reads = f.state.sessionListRequests;
        await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await expect
          .poll(() => f.state.sessionListRequests)
          .toBeGreaterThan(reads);
        f.state.messageReceiptDelay = new Promise<void>((done) => {
          receipt = done;
        });
        await input.fill('给原会话继续整理资料。');
        await input.press('Enter');
        await expect.poll(() => f.state.messageInputs.length).toBe(1);
        await sidebar.locator(`[data-row-key="session:${B}"]`).click();
        await input.fill('这里的草稿继续保留。');
        if (changed) {
          const scoped = f.page.waitForResponse(
            (value) =>
              new URL(value.url()).pathname.endsWith('/modules') &&
              new URL(value.url()).searchParams.get('workspaceId') === id(998),
          );
          const historyDenied = f.page.waitForResponse((value) => {
            const url = new URL(value.url());
            return (
              value.request().method() === 'GET' &&
              url.pathname === '/api/v1/employee-instances' &&
              url.searchParams.get('workspaceId') === id(998) &&
              url.searchParams.get('view') === 'history'
            );
          });
          f.state.employeeDetailStatus = 403;
          f.state.viewer = id(999);
          f.state.workspace = id(998);
          f.state.sidebarRunIds[A] = [];
          await f.page
            .getByRole('button', { name: '查看Rice详情', exact: true })
            .click();
          await (await scoped).finished();
          expect((await historyDenied).status()).toBe(403);
          await f.page
            .getByRole('dialog', { name: /员工详情/ })
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          await f.page
            .locator('[data-composer-seat]')
            .getByRole('alert')
            .getByText('归档列表读取失败，请重试。', { exact: true })
            .waitFor();
        }
        const response = f.page.waitForResponse(
          (value) =>
            value.request().method() === 'POST' &&
            new URL(value.url()).pathname === `/api/v1/sessions/${A}/messages`,
        );
        receipt();
        list();
        f.state.messageReceiptDelay = f.state.sessionListDelay = null;
        await (await response).finished();
        await f.page.evaluate(() => new Promise(requestAnimationFrame));
        await expect
          .poll(() => a.locator('svg[data-state="ongoing"]').count())
          .toBe(changed ? 0 : 1);
        if (changed) expect(await input.count()).toBe(0);
        else expect(await input.inputValue()).toBe('这里的草稿继续保留。');
        expect(
          await f.page
            .locator('[data-chat-scroll]')
            .getByText('给原会话继续整理资料。', { exact: true })
            .count(),
        ).toBe(0);
        if (changed) expect(await sidebarStreams(f.page)).toEqual([]);
        else await expect.poll(() => sidebarStreams(f.page)).toEqual([id(401)]);
      } finally {
        receipt();
        list();
        await f.close();
      }
    },
  );

  it('recovers an exhausted background Run stream on online before its old activity read finishes using the original retry budget', async () => {
    const f = await fixture({
      queue: true,
      sidebarActivity: true,
      controlledStream: true,
    });
    let releaseList = () => {};
    let heldRead: Request | undefined;
    let heldReadFinished = false;
    const activityRead = (request: Request) =>
      request.method() === 'GET' &&
      new URL(request.url()).pathname === '/api/v1/sessions';
    f.page.on('requestfinished', (request) => {
      if (request === heldRead) heldReadFinished = true;
    });
    try {
      const input = f.page.getByRole('textbox', { name: '给 Rice 的消息' });
      await input.fill('切走后继续执行。');
      await input.press('Enter');
      await expect.poll(() => input.isEnabled()).toBe(true);
      await f.page.locator(`[data-row-key="session:${B}"]`).click();
      const a = f.page.locator(`[data-row-key="session:${A}"]`);
      const attempts = () =>
        f.page.evaluate(() =>
          Number(document.documentElement.dataset.streamStarted ?? 0),
        );
      await f.page.clock.install();
      for (let index = 0; index < 7; index++) {
        await expect.poll(attempts).toBe(index + 1);
        const reads = f.state.sessionListRequests;
        const exhaustedRead =
          index === 6 ? f.page.waitForRequest(activityRead) : null;
        if (index === 6)
          f.state.sessionListDelay = new Promise<void>((done) => {
            releaseList = done;
          });
        await f.page.evaluate(
          (runId) =>
            window.dispatchEvent(
              new CustomEvent('allrice-test-stream', {
                detail: { runId, close: true },
              }),
            ),
          id(401),
        );
        await f.page.clock.runFor(3000);
        if (exhaustedRead) {
          heldRead = await exhaustedRead;
          await expect.poll(() => f.state.sessionListRequests).toBe(reads + 1);
          // That request already captured its gate. New online reads stay live.
          f.state.sessionListDelay = null;
        }
      }
      await f.page.clock.runFor(30000);
      expect(await attempts()).toBe(7);
      expect(await a.locator('svg[data-state="ongoing"]').count()).toBe(1);
      const refreshed = f.page.waitForResponse(
        (response) =>
          activityRead(response.request()) && response.request() !== heldRead,
      );
      await f.page.evaluate(() => window.dispatchEvent(new Event('online')));
      await (await refreshed).finished();
      expect(heldReadFinished).toBe(false);
      await expect.poll(attempts).toBe(8);
      await expect.poll(() => sidebarStreams(f.page)).toEqual([id(401)]);
      releaseList();
      await expect.poll(() => heldReadFinished).toBe(true);
      expect(await attempts()).toBe(8);
      f.state.sidebarRunIds[A] = [];
      await finishSidebarRun(f.page, id(401));
      await expect
        .poll(() => a.locator('svg[data-state="ongoing"]').count())
        .toBe(0);
      await f.page.clock.runFor(30000);
      expect(await attempts()).toBe(8);
      expect(await sidebarStreams(f.page)).toEqual([]);
    } finally {
      f.state.sessionListDelay = null;
      releaseList();
      await f.close();
    }
  });

  it.each(['edit', 'remove'] as const)(
    'refreshes queued Run facts after %s without clearing another queued Run',
    async (action) => {
      const f = await fixture({
        queue: true,
        sidebarActivity: true,
        controlledStream: true,
      });
      try {
        const input = f.page.getByRole('textbox', { name: '给 Rice 的消息' });
        const a = f.page.locator(`[data-row-key="session:${A}"]`);
        for (const text of ['排队一', '排队二']) {
          await input.fill(text);
          await input.press('Enter');
          await expect.poll(() => input.isEnabled()).toBe(true);
        }
        await f.page.getByRole('button', { name: /排队消息 · 2/ }).click();
        const dock = f.page.locator('[data-queue-dock]');
        for (let index = 0; index < 2; index++) {
          const reads = f.state.sessionListRequests;
          await dock
            .getByRole('button', {
              name: action === 'edit' ? '重新编辑' : '撤回消息',
            })
            .first()
            .click();
          await expect.poll(() => f.state.queue.length).toBe(1 - index);
          await expect
            .poll(() => f.state.sessionListRequests)
            .toBeGreaterThan(reads);
          await expect
            .poll(() => a.locator('svg[data-state="ongoing"]').count())
            .toBe(index === 0 ? 1 : 0);
          if (action === 'edit') {
            expect(await input.inputValue()).toBe(
              index === 0 ? '排队一' : '排队二',
            );
            await input.fill('');
          }
        }
        expect(f.state.queueActions.map((item) => item.action)).toEqual([
          action,
          action,
        ]);
        expect(await sidebarStreams(f.page)).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );

  for (const width of [1440, 390])
    for (const appearance of ['light', 'dark'] as const)
      it(`keeps accepted work running after switching sessions with full native corners at ${width}px ${appearance}`, async () => {
        const f = await fixture({
          width,
          touch: width === 390,
          appearance,
          employeeDetails: true,
          sidebarActivity: true,
          controlledStream: true,
          queue: true,
        });
        let release = () => {};
        try {
          await f.page.emulateMedia({ reducedMotion: 'reduce' });
          const sidebar = f.page.locator('#chat-sidebar');
          const a = sidebar.locator(`[data-row-key="session:${A}"]`);
          const b = sidebar.locator(`[data-row-key="session:${B}"]`);
          const ongoing = a.locator('svg[data-state="ongoing"]');
          const open = async () => {
            if (width === 390) {
              await f.page
                .getByRole('button', { name: '展开侧边栏', exact: true })
                .click();
              expect(await sidebar.getAttribute('aria-modal')).toBe('true');
            }
          };
          const corners = async (selected: typeof a) => {
            const box = await selected.evaluate((row) => {
              const rect = row.getBoundingClientRect();
              const card = row
                .closest('section[aria-label]')!
                .querySelector('[class*="employeeCard"]')!
                .getBoundingClientRect();
              let left = Math.max(0, rect.left),
                right = Math.min(
                  document.documentElement.clientWidth,
                  rect.right,
                ),
                fixedToViewport = false;
              for (let at = row.parentElement; at; at = at.parentElement) {
                const style = getComputedStyle(at);
                if (fixedToViewport) {
                  const createsContainingBlock =
                    style.transform !== 'none' ||
                    style.filter !== 'none' ||
                    style.perspective !== 'none' ||
                    /paint|layout|strict|content/.test(style.contain) ||
                    /transform|filter|perspective/.test(style.willChange);
                  if (!createsContainingBlock) continue;
                  fixedToViewport = false;
                }
                if (
                  ['auto', 'scroll', 'hidden', 'clip'].includes(style.overflowX)
                ) {
                  const ancestor = at.getBoundingClientRect();
                  left = Math.max(left, ancestor.left + at.clientLeft);
                  right = Math.min(
                    right,
                    ancestor.left + at.clientLeft + at.clientWidth,
                  );
                }
                if (style.position === 'fixed') fixedToViewport = true;
              }
              const css = getComputedStyle(row);
              return {
                left: rect.left,
                right: rect.right,
                cardLeft: card.left,
                cardRight: card.right,
                visibleLeft: left,
                visibleRight: right,
                edgeHits: [rect.left + 1, rect.right - 1].map((x) =>
                  row.contains(
                    document.elementFromPoint(x, rect.top + rect.height / 2),
                  ),
                ),
                radius: [
                  css.borderTopLeftRadius,
                  css.borderTopRightRadius,
                  css.borderBottomRightRadius,
                  css.borderBottomLeftRadius,
                ],
              };
            });
            expect(Math.abs(box.left - box.cardLeft)).toBeLessThanOrEqual(0.5);
            expect(Math.abs(box.right - box.cardRight)).toBeLessThanOrEqual(
              0.5,
            );
            expect(Math.abs(box.visibleLeft - box.left)).toBeLessThanOrEqual(
              0.5,
            );
            expect(Math.abs(box.visibleRight - box.right)).toBeLessThanOrEqual(
              0.5,
            );
            expect(box.radius).toEqual(['12px', '12px', '12px', '12px']);
            expect(box.edgeHits).toEqual([true, true]);
          };
          f.state.sessionListDelay = new Promise<void>((done) => {
            release = done;
          });
          let reads = f.state.sessionListRequests;
          await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
          await expect
            .poll(() => f.state.sessionListRequests)
            .toBeGreaterThan(reads);
          const input = f.page.getByRole('textbox', { name: '给 Rice 的消息' });
          await input.fill('继续整理资料，完成后给我结果。');
          await input.press('Enter');
          await expect.poll(() => f.state.messageInputs.length).toBe(1);
          expect(f.state.messageInputs[0]).toMatchObject({
            text: '继续整理资料，完成后给我结果。',
            deliveryMode: 'follow_up',
          });
          await expect.poll(() => input.isEnabled()).toBe(true);
          await input.fill('接着核对下一份资料。');
          await input.press('Enter');
          await expect.poll(() => f.state.messageInputs.length).toBe(2);
          release();
          f.state.sessionListDelay = null;
          await open();
          await expect.poll(() => ongoing.count()).toBe(1);
          expect(await a.getAttribute('aria-selected')).toBe('true');
          await corners(a);
          await b.click();
          await open();
          expect(await b.getAttribute('aria-selected')).toBe('true');
          expect(await a.getAttribute('aria-selected')).toBe('false');
          expect(await ongoing.count()).toBe(1);
          expect(await b.locator('svg[data-state="ongoing"]').count()).toBe(0);
          await corners(b);
          const first = id(401),
            successor = id(402);
          await expect.poll(() => sidebarStreams(f.page)).toContain(first);
          // A terminal notice while a list read is in flight must start a
          // fresh read. The successor keeps this row running independently.
          f.state.sessionListDelay = new Promise<void>((done) => {
            release = done;
          });
          reads = f.state.sessionListRequests;
          await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
          await expect
            .poll(() => f.state.sessionListRequests)
            .toBeGreaterThan(reads);
          reads = f.state.sessionListRequests;
          f.state.sidebarRunIds[A] = [successor];
          f.state.queue = f.state.queue.filter((item) => item.runId !== first);
          await finishSidebarRun(f.page, first);
          await expect
            .poll(() => f.state.sessionListRequests)
            .toBeGreaterThan(reads);
          release();
          f.state.sessionListDelay = null;
          await expect.poll(() => sidebarStreams(f.page)).toEqual([successor]);
          expect(await ongoing.count()).toBe(1);
          f.state.sidebarRunIds[A] = [];
          f.state.queue = [];
          await finishSidebarRun(f.page, successor);
          await expect.poll(() => ongoing.count()).toBe(0);
          await expect.poll(() => sidebarStreams(f.page)).toEqual([]);
          reads = f.state.sessionListRequests;
          await finishSidebarRun(f.page, successor);
          await f.page.evaluate(() => new Promise(requestAnimationFrame));
          expect(f.state.sessionListRequests).toBe(reads);
          // The same visible record under another viewer cannot retain the
          // previous owner's observer or apply its late terminal callback.
          f.state.sidebarRunIds[A] = [id(403)];
          await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
          await expect.poll(() => sidebarStreams(f.page)).toEqual([id(403)]);
          const employee = sidebar
            .getByRole('region', { name: 'Rice', exact: true })
            .getByRole('treeitem')
            .first();
          await employee.click();
          await expect.poll(() => a.count()).toBe(0);
          await expect.poll(() => sidebarStreams(f.page)).toEqual([]);
          await employee.click();
          await expect.poll(() => sidebarStreams(f.page)).toEqual([id(403)]);
          const identity = f.page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === '/api/v1/workspace',
          );
          f.state.employeeDetailStatus = 403;
          f.state.viewer = id(99);
          await f.page
            .getByRole('button', { name: '查看Rice详情', exact: true })
            .click();
          await (await identity).finished();
          await f.page
            .getByRole('dialog', { name: /员工详情/ })
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          await expect.poll(() => sidebarStreams(f.page)).toEqual([]);
          reads = f.state.sessionListRequests;
          await finishSidebarRun(f.page, id(403));
          await f.page.evaluate(() => new Promise(requestAnimationFrame));
          expect(f.state.sessionListRequests).toBe(reads);
          expect(f.errors).toEqual([]);
        } finally {
          release();
          await f.close();
        }
      });

  it.each([0, 3, 5, 7])(
    'automatically shows up to five employee sessions before offering the rest (%i total)',
    async (total) => {
      const f = await fixture({
        employeeCount: 2,
        employeeHistory: true,
        employeeHistoryCount: 35,
        officeHistoryCount: total,
        running: true,
      });
      try {
        const sidebar = f.page.locator('#chat-sidebar');
        const rice = sidebar.getByRole('region', { name: 'Rice', exact: true });
        const riceRows = rice.locator('[data-row-key^="session:"]');
        await expect.poll(() => riceRows.count()).toBe(5);
        expect(
          await rice.locator(`[data-row-key="session:${id(600)}"]`).count(),
        ).toBe(1);
        f.state.historyRunning = false;
        await f.page.reload();
        await expect.poll(() => riceRows.count()).toBe(5);
        const office = sidebar.getByRole('region', {
          name: 'Office 文档助手',
          exact: true,
        });
        // A first-page failure remains local and must not turn into auto-retry.
        if (total === 7) f.state.sessionPageError = true;
        await office.getByRole('treeitem').first().click();
        if (total === 7) {
          await office.getByRole('alert').waitFor();
          expect(
            f.state.sessionPageRequests.filter((id_) => id_ === id(17)),
          ).toHaveLength(1);
          f.state.sessionPageError = false;
          await office
            .getByRole('button', { name: '加载失败，点击重试' })
            .click();
        }
        const rows = office.locator('[data-row-key^="session:"]');
        await expect.poll(() => rows.count()).toBe(Math.min(5, total));
        if (total > 0)
          await expect
            .poll(() => f.state.sessionPageRequests.includes(id(17)))
            .toBe(true);
        if (total > 5) {
          await office
            .getByRole('button', { name: '展开其余 2 个会话', exact: true })
            .click();
          await expect.poll(() => rows.count()).toBe(7);
          await office
            .getByRole('button', { name: '收起更多会话', exact: true })
            .click();
          await expect.poll(() => rows.count()).toBe(5);
        } else {
          expect(
            await office
              .getByRole('button', { name: /展开其余|展开更多/ })
              .count(),
          ).toBe(0);
        }
      } finally {
        await f.close();
      }
    },
  );

  it('expands older work within its employee, retries locally, and ignores a late page after switching to archives', async () => {
    const f = await fixture({
      employeeCount: 2,
      employeeHistory: true,
      employeeHistoryCount: 65,
    });
    let release!: () => void;
    try {
      const sidebar = f.page.locator('#chat-sidebar');
      const rice = sidebar.getByRole('region', { name: 'Rice', exact: true });
      await rice.getByText('65 个工作', { exact: true }).waitFor();
      expect(
        await sidebar.getByRole('button', { name: '加载更早的工作' }).count(),
      ).toBe(0);
      expect(
        await sidebar.getByText('旧员工（已撤回）', { exact: true }).count(),
      ).toBe(1);
      f.state.sessionPageError = true;
      await rice.getByRole('button', { name: /展开其余/ }).click();
      await rice.getByRole('alert').waitFor();
      expect(
        await rice.getByText('历史工作 1', { exact: true }).isVisible(),
      ).toBe(true);
      f.state.sessionPageError = false;
      await rice.getByRole('button', { name: '加载失败，点击重试' }).click();
      await rice.getByText('历史工作 60', { exact: true }).waitFor();
      await rice.getByRole('button', { name: /展开其余/ }).click();
      await rice.getByText('历史工作 65', { exact: true }).waitFor();
      expect(await rice.getByRole('button', { name: /展开其余/ }).count()).toBe(
        0,
      );
      expect(f.state.sessionPageRequests).toEqual([id(7), id(7), id(7)]);
      const office = sidebar.getByRole('region', {
        name: 'Office 文档助手',
        exact: true,
      });
      f.state.sessionPageDelay = new Promise<void>((done) => {
        release = done;
      });
      await office.getByRole('treeitem').first().click();
      await expect.poll(() => f.state.sessionPageRequests.at(-1)).toBe(id(17));
      await sidebar
        .getByRole('button', { name: '查看归档', exact: true })
        .click();
      const archives = await archiveConversations(f.page);
      await expect
        .poll(() => archives.getByText('65 个工作', { exact: true }).count())
        .toBe(0);
      release();
      f.state.sessionPageDelay = null;
      await f.page.waitForTimeout(100);
      expect(
        await archives.getByRole('treeitem', { name: /研究任务 B/ }).count(),
      ).toBe(0);
      expect(f.errors).toEqual([]);
    } finally {
      release?.();
      await f.close();
    }
  });

  it('keeps loaded employee rows visible through background refresh, failure and archive changes', async () => {
    const f = await fixture({
      employeeCount: 2,
      employeeHistory: true,
      employeeHistoryCount: 35,
      officeHistoryCount: 7,
      sidebarActivity: true,
      controlledStream: true,
    });
    let release!: () => void;
    try {
      const sidebar = f.page.locator('#chat-sidebar');
      const office = sidebar.getByRole('region', {
        name: 'Office 文档助手',
        exact: true,
      });
      f.state.sidebarRunIds[B] = [id(405)];
      await office.getByRole('treeitem').first().click();
      const rows = office.locator('[data-row-key^="session:"]');
      await expect.poll(() => rows.count()).toBe(5);
      await office.getByRole('button', { name: '展开其余 2 个会话' }).click();
      await expect.poll(() => rows.count()).toBe(7);
      await expect.poll(() => sidebarStreams(f.page)).toContain(id(405));
      for (let i = 0; i < 3; i++) {
        f.state.sessionPageDelay = new Promise<void>((done) => {
          release = done;
        });
        const requests = f.state.sessionPageRequests.length;
        await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await expect
          .poll(() => f.state.sessionPageRequests.length)
          .toBeGreaterThan(requests);
        // The global first page contains only Rice. Office must stay mounted
        // while its slower background request is still pending.
        expect(await rows.count()).toBe(7);
        expect(
          await office.getByText('正在加载会话…', { exact: true }).count(),
        ).toBe(0);
        if (i === 0) {
          const pendingReads = f.state.sessionPageRequests.length;
          f.state.sidebarRunIds[B] = [];
          await finishSidebarRun(f.page, id(405));
          await expect
            .poll(() => f.state.sessionPageRequests.length)
            .toBeGreaterThan(pendingReads);
        }
        release();
        f.state.sessionPageDelay = null;
        await f.page.waitForTimeout(100);
        expect(await rows.count()).toBe(7);
        expect(await rows.locator('svg[data-state="ongoing"]').count()).toBe(0);
      }
      f.state.sessionPageError = true;
      await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await sidebar.getByRole('alert').waitFor();
      expect(await rows.count()).toBe(7);
      f.state.sessionPageError = false;
      // Simulate an archive made in another tab. A stable list must still
      // replace stale data and clear it when the employee has no active work.
      f.state.archivedIds.add(B);
      await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect.poll(() => rows.count()).toBe(6);
      for (let n = 1; n < 7; n++) f.state.archivedIds.add(id(7000 + n));
      await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect.poll(() => rows.count()).toBe(0);
      expect(f.errors).toEqual([]);
    } finally {
      release?.();
      await f.close();
    }
  });

  it.each([
    { read: 'direct page', background: false, current: false },
    { read: 'direct page', background: false, current: true },
    { read: 'background reread', background: true, current: false },
    { read: 'background reread', background: true, current: true },
  ])(
    'handles employee $read authentication loss only for the current request (current=$current)',
    async ({ background, current }) => {
      const f = await fixture({
        employeeCount: 2,
        employeeHistory: true,
        employeeHistoryCount: 65,
      });
      const { page } = f;
      let release = () => {};
      const gate = new Promise<void>((done) => {
        release = done;
      });
      try {
        const rice = page
          .locator('#chat-sidebar')
          .getByRole('region', { name: 'Rice', exact: true });
        await rice.getByText('65 个工作', { exact: true }).waitFor();
        const more = rice.getByRole('button', { name: /展开其余/ });
        if (background) {
          await more.click();
          await rice.getByText('历史工作 60', { exact: true }).waitFor();
        }
        const scope = (url: URL) =>
          url.pathname === '/api/v1/sessions' &&
          url.searchParams.get('workspaceId') === workspace &&
          url.searchParams.get('archived') === 'false';
        const employeePage = (url: URL) =>
          scope(url) &&
          url.searchParams.get('employeeInstanceId') === id(7) &&
          url.searchParams.get('cursor') === (background ? null : '30');
        let captured = false;
        await page.route(employeePage, async (route) => {
          if (captured || route.request().method() !== 'GET')
            return route.fallback();
          captured = true;
          await gate;
          return route.fulfill({ status: 401, json: {} });
        });
        const loginRequests: string[] = [];
        await page.route(
          (url) => url.pathname === '/login',
          (route) => {
            loginRequests.push(new URL(route.request().url()).search);
            return route.fulfill({ contentType: 'text/html', body: '登录' });
          },
        );
        const refresh = () =>
          page.evaluate(() => window.dispatchEvent(new Event('focus')));
        if (background) await refresh();
        else await more.click();
        await expect.poll(() => captured).toBe(true);
        const previousUrl = page.url();
        if (!current) {
          const updated = page.waitForResponse((response) => {
            if (
              response.request().method() !== 'GET' ||
              response.status() !== 200
            )
              return false;
            const url = new URL(response.url());
            return background
              ? employeePage(url)
              : scope(url) && !url.searchParams.has('employeeInstanceId');
          });
          await refresh();
          await (await updated).finished();
        }
        const expired = page.waitForResponse(
          (response) =>
            response.status() === 401 && employeePage(new URL(response.url())),
        );
        release();
        await expired;
        if (current) {
          await page.waitForURL(
            (url) =>
              url.pathname === '/login' &&
              url.searchParams.get('next') === '/chatflow',
          );
          expect(loginRequests).toEqual(['?next=/chatflow']);
        } else {
          await page
            .evaluate(
              () =>
                new Promise<void>((done) =>
                  requestAnimationFrame(() =>
                    requestAnimationFrame(() => done()),
                  ),
                ),
            )
            .catch((cause: unknown) => {
              if (!loginRequests.length) throw cause;
            });
          expect(loginRequests).toEqual([]);
          expect(page.url()).toBe(previousUrl);
        }
      } finally {
        release();
        await f.close();
      }
    },
  );

  it.each([1440, 390, 320])(
    'keeps a readable retry notice and cached sessions through failed and successful list refreshes at %ipx',
    async (width) => {
      const f = await fixture({ width, touch: width < 760 });
      let release: (() => void) | undefined;
      try {
        if (width < 760)
          await f.page
            .getByRole('button', { name: '展开侧边栏', exact: true })
            .click();
        const sidebar = f.page.locator('#chat-sidebar');
        const rows = sidebar.locator('[data-row-key^="session:"]');
        await expect.poll(() => rows.count()).toBeGreaterThan(0);
        const ids = await rows.evaluateAll((items) =>
          items.map((item) => item.getAttribute('data-row-key')),
        );
        f.state.sessionListError = true;
        await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
        const notice = sidebar.getByRole('alert', { name: '会话列表状态' });
        await notice.getByText('会话暂未更新', { exact: true }).waitFor();
        expect(await sidebar.getByText('Unknown synthetic route').count()).toBe(
          0,
        );
        expect(await notice.getByText('已保留最近会话').isVisible()).toBe(true);
        const box = await notice.boundingBox();
        const sidebarBox = await sidebar.locator('> div').last().boundingBox();
        expect(box!.x).toBeGreaterThanOrEqual(sidebarBox!.x);
        expect(box!.x + box!.width).toBeLessThanOrEqual(
          sidebarBox!.x + sidebarBox!.width,
        );
        for (const succeeds of [false, true]) {
          f.state.sessionListError = !succeeds;
          f.state.sessionListDelay = new Promise<void>((done) => {
            release = done;
          });
          const before = await rows.first().boundingBox();
          const requests = f.state.sessionListRequests;
          const retry = notice.getByRole('button', {
            name: '重新加载会话列表',
          });
          if (width < 760)
            expect((await retry.boundingBox())!.height).toBeGreaterThanOrEqual(
              44,
            );
          await retry.focus();
          await f.page.keyboard.press('Enter');
          await expect
            .poll(() => f.state.sessionListRequests)
            .toBe(requests + 1);
          await notice.getByText('正在更新会话…', { exact: true }).waitFor();
          expect(await retry.isDisabled()).toBe(true);
          expect(
            Math.abs((await rows.first().boundingBox())!.y - before!.y),
          ).toBeLessThan(1);
          expect(
            await rows.evaluateAll((items) =>
              items.map((item) => item.getAttribute('data-row-key')),
            ),
          ).toEqual(ids);
          release!();
          f.state.sessionListDelay = null;
          if (succeeds) await notice.waitFor({ state: 'detached' });
          else {
            await notice.getByText('会话暂未更新', { exact: true }).waitFor();
            expect(await retry.isEnabled()).toBe(true);
          }
        }
        expect(f.writes).toEqual([]);
        expect(f.errors).toEqual([]);
      } finally {
        release?.();
        await f.close();
      }
    },
    30_000,
  );

  it('finds archives beyond the first page and keeps a failed archive visible', async () => {
    const f = await fixture({ archiveCount: 35 });
    try {
      f.state.archiveError = true;
      const row = f.page.locator(`[data-row-key="session:${A}"]`);
      await row.hover();
      await selectSessionAction(f.page, row, '归档会话');
      await f.page
        .getByRole('alert')
        .filter({ hasText: '测试：归档暂时失败' })
        .waitFor();
      expect(await row.count()).toBe(1);
      await f.page
        .getByRole('button', { name: '查看归档', exact: true })
        .click();
      const archives = await archiveConversations(f.page);
      const more = archives.getByRole('button', {
        name: /展开其余.*个会话/,
      });
      // The archive request completes after the filter click; wait for its
      // pagination control instead of skipping expansion during loading.
      await more.first().waitFor();
      await more.first().click();
      await archives.getByText('归档工作 35', { exact: true }).waitFor();
      expect(f.errors).toEqual([]);
    } finally {
      await f.context.close();
    }
  }, 30_000);
  it('exposes native archive actions on touch screens without hover', async () => {
    const f = await fixture({ width: 390, touch: true });
    try {
      await f.page
        .getByRole('button', { name: '展开侧边栏', exact: true })
        .click();
      const row = f.page.locator(`[data-row-key="session:${A}"]`);
      expect(
        await row.evaluate((node) => getComputedStyle(node).borderRadius),
      ).toBe('12px');
      const menu = row.getByRole('button', { name: /会话.*的操作/ });
      await menu.click();
      expect(
        await f.page
          .getByRole('menu')
          .evaluate((node) => getComputedStyle(node).borderRadius),
      ).toBe('16px');
      const colors = [];
      for (const dark of [false, true]) {
        await f.page.evaluate((enabled) => {
          document.body.toggleAttribute('data-ds-dark-theme', enabled);
        }, dark);
        const appearance = await f.page.getByRole('menu').evaluate((node) => {
          const material = node.querySelector('[class*="material"]');
          return {
            portal: !node.closest('#root'),
            shadow: getComputedStyle(node).boxShadow,
            background: material
              ? getComputedStyle(material).backgroundColor
              : null,
          };
        });
        expect(appearance.portal).toBe(true);
        expect(appearance.shadow).not.toBe('none');
        expect(appearance.background).not.toBeNull();
        expect(appearance.background).not.toBe('rgba(0, 0, 0, 0)');
        colors.push(appearance.background);
      }
      expect(colors[0]).not.toBe(colors[1]);
      await f.page.evaluate(() =>
        document.body.removeAttribute('data-ds-dark-theme'),
      );
      await f.page
        .getByRole('menuitem', { name: '归档会话', exact: true })
        .click();
      await expect.poll(() => f.state.archivedIds.has(A)).toBe(true);
      await f.page
        .getByRole('button', { name: '查看归档', exact: true })
        .click();
      const archives = await archiveConversations(f.page);
      const archivedRow = archives.locator(`[data-row-key="session:${A}"]`);
      await archivedRow.waitFor();
      if (process.env.ALLRICE_ARCHIVE_SCREENSHOTS === '1')
        await f.page.screenshot({ path: '.local/archive-mobile.png' });
      await selectSessionAction(f.page, archivedRow, '取消归档');
      await expect.poll(() => f.state.archivedIds.has(A)).toBe(false);
      expect(f.errors).toEqual([]);
    } finally {
      await f.context.close();
    }
  }, 30_000);
  for (const width of [1440, 390])
    for (const theme of ['light', 'dark'] as const)
      it(`MET-214 says the conversation may be behind after a failed refresh at ${width}px in the ${theme} theme`, async () => {
        const f = await fixture({
          running: true,
          controlledStream: true,
          width,
        });
        try {
          if (theme === 'dark')
            await f.page.evaluate(() =>
              document.body.setAttribute('data-ds-dark-theme', ''),
            );
          await f.page.waitForFunction(
            () => document.documentElement.dataset.streamReady === 'true',
          );
          // The run finishes, but every read of the conversation fails.
          f.state.historyError = true;
          f.state.messageStatus = 'completed';
          const finished: ChatFlowEventEnvelope = {
            schemaVersion: 3,
            eventId: id(9950),
            organizationId: org,
            workspaceId: workspace,
            conversationId: A,
            runId: run,
            generation: 1,
            cursor: `${run}:1`,
            sequence: 1,
            harness: 'dsh',
            occurredAt: now,
            type: 'run.succeeded',
            sourceEvent: null,
            payload: {},
          };
          await f.page.evaluate(
            (body) =>
              window.dispatchEvent(
                new CustomEvent('allrice-test-stream', { detail: body }),
              ),
            `data: ${JSON.stringify(finished)}\n\n`,
          );
          const notice = f.page
            .getByRole('status')
            .filter({ hasText: /对话内容可能不是最新的|刷新未完成/ });
          await notice.getByText('对话内容可能不是最新的').waitFor();
          const look = await notice.evaluate((node) => {
            const text = node.querySelector('span')!;
            let element: Element | null = node;
            let ground = 'rgba(0, 0, 0, 0)';
            while (element && /rgba\(0, 0, 0, 0\)/.test(ground)) {
              ground = getComputedStyle(element).backgroundColor;
              element = element.parentElement;
            }
            const channel = (value: string) =>
              value
                .match(/[\d.]+/g)!
                .slice(0, 3)
                .map((v) => {
                  const c = Number(v) / 255;
                  return c <= 0.04045
                    ? c / 12.92
                    : ((c + 0.055) / 1.055) ** 2.4;
                })
                .reduce(
                  (sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i]!,
                  0,
                );
            const [light, dark] = [
              channel(getComputedStyle(text).color),
              channel(ground),
            ].sort((a, b) => b - a);
            const box = node.getBoundingClientRect();
            return {
              contrast: (light! + 0.05) / (dark! + 0.05),
              inside: box.left >= 0 && box.right <= window.innerWidth,
              overflow:
                document.documentElement.scrollWidth >
                document.documentElement.clientWidth,
            };
          });
          expect(look.contrast).toBeGreaterThanOrEqual(4.5);
          expect(look.inside).toBe(true);
          expect(look.overflow).toBe(false);
          const text = await notice.innerText();
          for (const word of ['History', 'Session', '503', 'failed'])
            expect(text).not.toContain(word);
          // A refresh that fails again says so and stays available.
          await notice
            .getByRole('button', { name: '刷新', exact: true })
            .click();
          await notice.getByText('刷新未完成，请检查网络后再试').waitFor();
          // While the next refresh is on its way the button cannot be pressed twice.
          let release!: () => void;
          f.state.historyDelay = new Promise<void>((done) => (release = done));
          f.state.historyError = false;
          await notice
            .getByRole('button', { name: '刷新', exact: true })
            .click();
          const busy = notice.getByRole('button', {
            name: '正在刷新…',
            exact: true,
          });
          await busy.waitFor();
          expect(await busy.isDisabled()).toBe(true);
          f.state.historyDelay = null;
          release();
          await notice.waitFor({ state: 'detached' });
          // The answer the server stored is on screen now.
          await f.page.getByText('多步研究结果与引用说明').first().waitFor();
        } finally {
          await f.close();
        }
      }, 30_000);
  it.each([
    ['xlsx', 'long', 1440],
    ['csv', 'long', 1440],
    ['xlsx', 'fit', 1440],
    ['csv', 'fit', 1440],
    ['xlsx', 'long', 390],
    ['csv', 'long', 390],
  ] as const)(
    'MET247 ExcelBody private scroll contract chains %s %s at %ipx to delivery actions',
    async (format, length, width) => {
      const f = await fixture({ width });
      const evidence = createFailureEvidence({
        file: import.meta.url,
        test: `MET247 ExcelBody private scroll contract chains ${format} ${length} at ${width}px to delivery actions`,
      });
      evidence.observePage(f.page);
      try {
        const rows = Array.from(
          { length: length === 'long' ? 120 : 2 },
          (_, row) =>
            Array.from(
              { length: length === 'long' ? 12 : 2 },
              (_, col) => `R${row + 1}C${col + 1}`,
            ),
        );
        let base64: string;
        if (format === 'xlsx') {
          const ExcelJS = createRequire(resolve('apps/worker/package.json'))(
            'exceljs',
          );
          const book = new ExcelJS.Workbook();
          book.addWorksheet('滚动验收').addRows(rows);
          base64 = Buffer.from(await book.xlsx.writeBuffer()).toString(
            'base64',
          );
        } else {
          base64 = Buffer.from(
            rows.map((row) => row.join(',')).join('\n'),
          ).toString('base64');
        }
        const file = catalogFile(9691, { fileName: `滚动验收.${format}` });
        f.state.workbenchFiles.push(file);
        f.state.filePreview = { kind: 'spreadsheet', format, base64 };
        await f.page
          .locator('header')
          .getByRole('button', { name: '交付成果', exact: true })
          .click();
        await f.panel
          .getByRole('region', { name: '交付成果', exact: true })
          .getByRole('button', { name: file.fileName, exact: true })
          .click();
        const detail = f.panel.locator(
          `[data-document-id="${file.objectId}"]:visible`,
        );
        const reading = detail.locator('[class*="deliveryReadingArea"]');
        const footer = detail.locator('footer');
        const preview = detail.locator('[data-excel-preview]');
        const grid = preview.locator('.fortune-sheet-container');
        const hit = grid.locator('.fortune-cell-area');
        await hit.waitFor();
        // Deliberately independent of the adapter's selector constants: DSH
        // DOM drift must fail this mounted contract, never silently skip it.
        expect(await preview.count()).toBe(1);
        expect(await grid.count()).toBe(1);
        const x = grid.locator('.luckysheet-scrollbar-x');
        const y = grid.locator('.luckysheet-scrollbar-y');
        expect(await x.count()).toBe(1);
        expect(await y.count()).toBe(1);
        const remaining = () =>
          y.evaluate(
            (node) => node.scrollHeight - node.clientHeight - node.scrollTop,
          );
        if (length === 'long')
          await expect.poll(remaining).toBeGreaterThan(100);
        else await expect.poll(remaining).toBe(0);
        const pointAtTable = async () => {
          const a = (await hit.boundingBox())!,
            b = (await reading.boundingBox())!;
          const top = Math.max(a.y, b.y),
            bottom = Math.min(a.y + a.height, b.y + b.height);
          expect(bottom - top).toBeGreaterThan(20);
          await f.page.mouse.move(
            a.x + Math.min(100, a.width / 2),
            top + Math.min(80, (bottom - top) / 2),
          );
        };
        const initialOuter = await reading.evaluate((node) => node.scrollTop);
        await pointAtTable();
        await f.page.mouse.wheel(0, 180);
        if (length === 'long') {
          await expect
            .poll(() => y.evaluate((node) => node.scrollTop))
            .toBeGreaterThan(0);
          expect(await reading.evaluate((node) => node.scrollTop)).toEqual(
            pixelGeometry(initialOuter),
          );
          await f.page.mouse.wheel(0, 100_000);
          await expect.poll(remaining).toBeLessThanOrEqual(0.5);
          expect(await reading.evaluate((node) => node.scrollTop)).toEqual(
            pixelGeometry(initialOuter),
          );
        } else {
          await expect
            .poll(() => reading.evaluate((node) => node.scrollTop))
            .toBeGreaterThan(initialOuter);
          expect(await y.evaluate((node) => node.scrollTop)).toEqual(
            pixelGeometry(0),
          );
        }
        // The next real wheel stays over the table. No click/scrollIntoView or
        // programmatic outer scrolling is allowed to make the footer visible.
        await pointAtTable();
        await f.page.mouse.wheel(0, 1000);
        await expect
          .poll(async () => {
            const a = (await reading.boundingBox())!,
              b = (await footer.boundingBox())!;
            return b.y >= a.y - 0.5 && b.y + b.height <= a.y + a.height + 0.5;
          })
          .toBe(true);
        for (const name of ['引用到对话', '下载']) {
          expect(
            await footer
              .getByRole('button', { name, exact: true })
              .evaluate((node) => {
                const r = node.getBoundingClientRect();
                return node.contains(
                  document.elementFromPoint(
                    r.x + r.width / 2,
                    r.y + r.height / 2,
                  ),
                );
              }),
          ).toBe(true);
        }
        const bottomOuter = await reading.evaluate((node) => node.scrollTop);
        expect(bottomOuter).toBeGreaterThan(initialOuter);
        await pointAtTable();
        if (length === 'long') {
          await f.page.mouse.wheel(0, -100_000);
          await expect
            .poll(() => y.evaluate((node) => node.scrollTop))
            .toEqual(pixelGeometry(0));
          expect(await reading.evaluate((node) => node.scrollTop)).toEqual(
            pixelGeometry(bottomOuter),
          );
        }
        await f.page.mouse.wheel(0, -1000);
        await expect
          .poll(() => reading.evaluate((node) => node.scrollTop))
          .toEqual(pixelGeometry(0));
        await pointAtTable();
        // This exception must leave modified wheels at the original grid
        // handler. Excel's existing buttons remain the zoom entry point.
        const zoom = preview.locator('.fortune-zoom-ratio');
        const scale = await zoom.innerText();
        for (const modifier of ['Control', 'Meta']) {
          await f.page.keyboard.down(modifier);
          await f.page.mouse.wheel(0, -120);
          await f.page.keyboard.up(modifier);
          expect(await zoom.innerText()).toBe(scale);
        }
        expect(await f.page.evaluate(() => window.visualViewport!.scale)).toBe(
          1,
        );
        await preview
          .getByRole('button', { name: '放大', exact: true })
          .click();
        await expect.poll(() => zoom.innerText()).not.toBe(scale);
        await preview
          .getByRole('button', { name: '缩小', exact: true })
          .click();
        await expect.poll(() => zoom.innerText()).toBe(scale);
        expect(f.errors).toEqual([]);
      } catch (error) {
        await evidence.capture(error);
        throw error;
      } finally {
        evidence.dispose();
        await f.close();
      }
    },
    30_000,
  );
  it.each([
    ['image-fit', 1440],
    ['image-tall', 1440],
    ['image-tall', 390],
    ['pdf', 1440],
    ['docx', 1440],
    ['pptx', 1440],
  ] as const)(
    'MET247 native wheel chaining reaches delivery footer for %s at %ipx',
    async (kind, width) => {
      const f = await fixture({ width });
      let diagnostics:
        Awaited<ReturnType<typeof observeScrollDiagnostics>> | undefined;
      const evidence = createFailureEvidence({
        file: import.meta.url,
        test: `MET247 native wheel chaining reaches delivery footer for ${kind} at ${width}px`,
        collect: () => diagnostics?.read(),
      });
      evidence.observePage(f.page);
      try {
        const file = catalogFile(9690, {
          fileName: `滚动验收.${kind.startsWith('image') ? 'png' : kind}`,
        });
        f.state.workbenchFiles.push(file);
        if (kind.startsWith('image')) {
          const base64 = await f.page.evaluate((tall) => {
            const canvas = document.createElement('canvas');
            canvas.width = 600;
            canvas.height = tall ? 2400 : 100;
            const ctx = canvas.getContext('2d')!;
            ctx.fillStyle = '#3970d9';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            return canvas.toDataURL('image/png').split(',')[1]!;
          }, kind === 'image-tall');
          f.state.filePreview = {
            kind: 'image',
            mediaType: 'image/png',
            base64,
          };
        } else {
          // Word/PPT use the same successful conversion DTO as the real preview endpoint.
          f.state.filePreview = deliverablePdf([], 4);
        }
        await f.page
          .locator('header')
          .getByRole('button', { name: '交付成果', exact: true })
          .click();
        await f.panel
          .getByRole('region', { name: '交付成果', exact: true })
          .getByRole('button', { name: file.fileName, exact: true })
          .click();
        const detail = f.panel.locator(
          `[data-document-id="${file.objectId}"]:visible`,
        );
        const reading = detail.locator('[class*="deliveryReadingArea"]');
        const footer = detail.locator('footer');
        const frame = detail.locator('[data-document-zoom-frame]');
        if (kind.startsWith('image')) {
          await expect
            .poll(() =>
              detail
                .locator('[data-image-preview] img')
                .evaluate((n) => (n as HTMLImageElement).naturalWidth),
            )
            .toBe(600);
        } else {
          await detail
            .getByText('Delivery original preview', { exact: true })
            .waitFor();
        }
        if (kind === 'image-tall') {
          // Keep the fractional edge beyond the geometry matcher's tolerance,
          // even when platform metrics give the reading area an integer height.
          await reading.evaluate((node) => {
            if (node.getBoundingClientRect().height % 1 === 0)
              (node as HTMLElement).style.marginBlockEnd = '0.25px';
          });
        }
        const inner = detail.locator('[data-document-zoom-scrollport]');
        diagnostics = await observeScrollDiagnostics(inner);
        if (kind.startsWith('image')) {
          const geometry = await detail.evaluate((node) => {
            const rect = (selector: string) =>
              node.querySelector(selector)!.getBoundingClientRect().toJSON();
            const frame = node.querySelector<HTMLElement>(
              '[data-document-zoom-frame]',
            )!;
            const parent = frame.parentElement!;
            const parentStyle = getComputedStyle(parent);
            return {
              supported: CSS.supports('height', 'round(down, 100%, 1px)'),
              inner: rect('[data-document-zoom-scrollport]'),
              frame: frame.getBoundingClientRect().toJSON(),
              parent: parent.getBoundingClientRect().toJSON(),
              insetLeft:
                parseFloat(parentStyle.borderLeftWidth) +
                parseFloat(parentStyle.paddingLeft),
              insetRight:
                parseFloat(parentStyle.borderRightWidth) +
                parseFloat(parentStyle.paddingRight),
              host: rect('[class*="deliveryViewport"]'),
              reading: rect('[class*="deliveryReadingArea"]'),
              toolbar: rect('header[aria-label="文件操作"]'),
            };
          });
          await diagnostics.mark('image-scrollport-geometry', geometry);
          expect(geometry.supported).toBe(true);
          expect(geometry.inner.height).toEqual(
            pixelGeometry(Math.floor(geometry.frame.height)),
          );
          expect(geometry.frame.height - geometry.inner.height).toBeLessThan(1);
          expect(geometry.parent).toEqual(pixelGeometry(geometry.host));
          // The native frame fills its parent's content box, including when
          // the image canvas gives that parent inline padding.
          expect(geometry.frame.x).toEqual(
            pixelGeometry(geometry.parent.x + geometry.insetLeft),
          );
          expect(geometry.frame.right).toEqual(
            pixelGeometry(geometry.parent.right - geometry.insetRight),
          );
          expect(geometry.frame.width).toEqual(
            pixelGeometry(
              geometry.parent.width - geometry.insetLeft - geometry.insetRight,
            ),
          );
          expect(geometry.reading.x).toEqual(pixelGeometry(geometry.host.x));
          expect(geometry.reading.y).toEqual(pixelGeometry(geometry.toolbar.y));
          expect(geometry.toolbar.bottom).toEqual(
            pixelGeometry(geometry.host.y),
          );
          expect(geometry.reading.bottom).toEqual(
            pixelGeometry(geometry.host.bottom),
          );
          for (const key of ['y', 'height'] as const)
            expect(geometry.frame[key]).toEqual(
              pixelGeometry(geometry.host[key]),
            );
          // Platforms with non-overlay scrollbars reserve width in the reader.
          expect(geometry.host.right).toBeLessThanOrEqual(
            geometry.reading.right,
          );
          for (const key of ['x', 'y', 'width'] as const)
            expect(geometry.inner[key]).toEqual(
              pixelGeometry(geometry.frame[key]),
            );
          // The real long-image cases retain the fractional outer viewport
          // that exposed the failure; only the inner viewport is rounded.
          if (kind === 'image-tall')
            expect(geometry.frame.height % 1).toBeGreaterThan(0);
        }
        const hit = inner;
        const box = (await hit.boundingBox())!;
        await f.page.mouse.move(
          box.x + box.width / 2,
          box.y + Math.min(box.height / 2, 180),
        );
        const initialOuter = await reading.evaluate((node) => node.scrollTop);
        await diagnostics.mark('before-wheel-180', { initialOuter });
        await f.page.mouse.wheel(0, 180);
        if (kind === 'image-fit') {
          await expect
            .poll(() => reading.evaluate((n) => n.scrollTop))
            .toBeGreaterThan(initialOuter);
          expect(await inner.evaluate((n) => n.scrollTop)).toEqual(
            pixelGeometry(0),
          );
        } else {
          await expect
            .poll(() => inner.evaluate((n) => n.scrollTop))
            .toBeGreaterThan(0);
          expect(await reading.evaluate((n) => n.scrollTop)).toEqual(
            pixelGeometry(initialOuter),
          );
        }
        await diagnostics.mark('after-wheel-180');
        // Use actual browser wheel input, not scrollIntoView or a footer click
        // that could auto-scroll and hide the original regression.
        await diagnostics.mark('before-wheel-100000');
        await f.page.mouse.wheel(0, 100_000);
        await expect
          .poll(() =>
            inner.evaluate(
              (n) => n.scrollHeight - n.clientHeight - n.scrollTop,
            ),
          )
          .toBeLessThanOrEqual(1);
        await diagnostics.mark('after-wheel-100000-inner-bottom');
        if (kind === 'image-tall') {
          // Keep the existing separator before the next independent gesture.
          // The d6 first failures show this interval alone does not repair the
          // fractional inner boundary; no additional wheel input is added.
          // https://chromium.googlesource.com/chromium/src/+/HEAD/content/browser/renderer_host/input/mouse_wheel_phase_handler.h
          await f.page.waitForTimeout(550);
          await diagnostics.mark('after-native-wheel-gesture-interval');
        }
        await diagnostics.mark('before-wheel-1000');
        await f.page.mouse.wheel(0, 1000);
        await diagnostics.mark('after-wheel-1000-dispatched');
        await expect
          .poll(async () => {
            const a = (await reading.boundingBox())!,
              b = (await footer.boundingBox())!;
            return b.y >= a.y - 0.5 && b.y + b.height <= a.y + a.height + 0.5;
          })
          .toBe(true);
        for (const name of ['引用到对话', '下载', '收藏']) {
          const button = footer.getByRole('button', { name, exact: true });
          expect(
            await button.evaluate((n) => {
              const r = n.getBoundingClientRect();
              return n.contains(
                document.elementFromPoint(
                  r.x + r.width / 2,
                  r.y + r.height / 2,
                ),
              );
            }),
          ).toBe(true);
        }
        expect(await footer.innerText()).toContain('我的上传');
        expect(await footer.innerText()).toContain('来自对话');
        if (kind.startsWith('image')) {
          await inner.evaluate((n) => {
            n.scrollTop = 0;
          });
          const visible = (await hit.boundingBox())!;
          await f.page.mouse.move(
            visible.x + visible.width / 2,
            Math.max(visible.y + 80, box.y + 40),
          );
          await f.page.mouse.wheel(0, -1000);
          await expect
            .poll(() => reading.evaluate((n) => n.scrollTop))
            .toEqual(pixelGeometry(0));
        }
        {
          await reading.evaluate((n) => {
            n.scrollTop = 0;
          });
          await inner.evaluate((n) => {
            n.scrollTop = 0;
          });
          const b = (await inner.boundingBox())!;
          await f.page.mouse.move(
            b.x + b.width / 2,
            b.y + Math.min(140, b.height / 2),
          );
          const scale = () =>
            frame.evaluate((n) =>
              Number(n.style.getPropertyValue('--document-zoom')),
            );
          for (const modifier of ['Control', 'Meta']) {
            const before = await scale();
            await f.page.keyboard.down(modifier);
            await f.page.mouse.wheel(0, -120);
            await f.page.keyboard.up(modifier);
            await expect.poll(scale).toBeGreaterThan(before);
          }
          expect(
            await f.page.evaluate(() => window.visualViewport!.scale),
          ).toBe(1);
          await inner.evaluate((n) => {
            n.scrollLeft = 0;
            n.scrollTop = 0;
          });
          // Start on blank document space so native PDF text selection keeps
          // its own pointer behavior while image/PDF/Office overflow can pan.
          await f.page.mouse.move(b.x + 150, b.y + 70);
          await f.page.mouse.down();
          await f.page.mouse.move(b.x + 90, b.y + 35, { steps: 5 });
          await f.page.mouse.up();
          await expect
            .poll(() => inner.evaluate((n) => n.scrollLeft))
            .toBeGreaterThan(0);
        }
        expect(f.errors).toEqual([]);
      } catch (error) {
        await evidence.capture(error);
        throw error;
      } finally {
        evidence.dispose();
        await f.close();
      }
    },
    30000,
  );
});
