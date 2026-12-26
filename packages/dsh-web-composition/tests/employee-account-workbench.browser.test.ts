import type { TestContext } from 'vitest';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { createRequire } from 'node:module';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  chromium,
  errors as playwrightErrors,
  type Page,
  type JSHandle,
  type Locator,
  type APIResponse,
  type Request as PlaywrightRequest,
  type Response as PlaywrightResponse,
  type Route,
} from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';

import { z } from 'zod';
import { bootInjections } from '@deepseek-ai/dsh-client-modules';
import {
  IconListPenOutlineRegular,
  IconUsersOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { resolveAccountModelRoute } from '../../../apps/worker/src/native-web/account-model-selection';
import { renderEmployeeInstructions } from '../../../apps/worker/src/native-web/employee-instructions';
import { createProductionAccountCarrier } from '../../../apps/worker/src/native-web/production-account-carrier';
import { projectAccountCatalog } from '../../../apps/worker/src/native-web/account-carrier/catalog-projection';
import {
  accountDraftSelection,
  accountPublishedModelRevision,
  bindBrowserReply,
} from '../../../apps/web/lib/d-entry/account-workbench-http';
import {
  ACCOUNT_OPENAI_SOL_HIGH,
  decodeEmployeeFileMention,
  accountModelSelectionRevisionHeader,
  accountDraftSkillRevisionsKey,
  accountDraftSkillRevisionsSchema,
  employeeColorPalette,
  materialsSciencePackRelease,
  OfficialSkillViewSchema,
  accountNativeProfileRestrictions,
  dEntryEmployeeAgentPresetId,
  dEntryNewSessionTitle,
  dEntryProjectionChanges,
  dEntrySavedThreadUnavailable,
  isDEntryHostReadingEndpoint,
  accountNativeDraftCatalogSchema,
  type AccountNativeDraftCatalog,
} from '@allrice/contracts';
import type {
  DEntryPageInput,
  DEntryPageNativeCall,
  DEntryPageNativeResult,
  DEntryScopeIssue,
} from '../../d-entry-principal/src/types';
import * as releasedProfile from '../../../apps/worker/src/d-entry/released-profile';
import {
  accountPublicationHeader,
  assertDEntryA2WriteOpen,
  assertDEntryAccountHostReader,
  assertDEntryBrandMediaCutoverAdmission,
  authenticateSession,
  authorizeDEntryAccountPreviewTransaction,
  changeEmployeeInstanceLifecycle,
  claimDEntryEmployeeSessionRoot,
  closeDEntryAuthorityFeeds,
  createChatSession,
  createDEntryAccountHostStore,
  createDEntryCutoverGateStore,
  createDEntryTaskQueue,
  createEmployeeInstance,
  getEmployeeInstance,
  createSession,
  DataAccessError,
  dEntryReleasePolicyKey,
  pinDEntryEmployeeSession,
  publishDEntryBrandMediaBootstrap,
  readDEntryAccountDirectory,
  readDEntryEmployeeSessionOrigin,
  readDEntryAccountModelSelection,
  readLockedPersonVmEmployeeInstructions,
  readPlatformModelSettings,
  requireEmployeePanelsAccess,
  withDEntryAccountModelPoolDispatch,
  subscribeDEntryEmployeeArchive,
  subscribeDEntryTaskWakeups,
  prepareDEntryAccountThread,
  type DEntryAccountPublicationSource,
} from '../../database/src/index';
import * as database from '../../database/src/core/client';
import * as mcpDatabase from '../../database/src/mcp-services/common';
import * as modelGateway from '../../model-gateway/src/index';
import { preparePersonNativeWebRoster } from '../../database/src/employees/native-web-roster';
import { publishBrandMediaReference } from '../../../apps/worker/test/account-brand-media-reference.fixture';
import {
  GET as readEmployeeMarketRoute,
  POST as hireEmployeeMarketRoute,
} from '../../../apps/web/app/api/v1/employee-market/route';
import { createEmployeePanelsHandlers } from '../../../apps/web/lib/d-entry/employee-panels-http';
import { employeePanelsDependencies } from '../../../apps/web/lib/d-entry/employee-panels-context';
import { readVocationalSkills } from '../../../apps/web/lib/d-entry/employee-panels-skill-writes';
import { getMcpServices } from '../../../apps/web/lib/d-entry/mcp-services-http';
import { McpServiceDirectoryResponseSchema } from '@allrice/contracts/mcp-services';
import { createEmployeePanelsHttpClient } from '../../../apps/web/lib/chatflow/employee-panel-data-http';
import { createProductionFileMentionContext } from '../../../apps/worker/src/person-vm/production-file-mentions';
import type {
  GatewayModelInput,
  ModelCallBinding,
} from '@allrice/model-gateway';
import { fixtureSkillPageAuthority } from '../../../apps/worker/test/account-skill-page.fixture';
import { createRunAuthorityFixture } from '../../database/src/run-authority.fixture';
import {
  createRuntimeFixtureDatabase,
  runtimeFixtureStorage,
} from '../../database/src/runtime.fixture';
import * as storage from '../../../apps/web/lib/storage/runtime';
import {
  accountBootstrapSchema,
  accountDirectorySchema,
  accountFramePrefix,
  accountFrameSchema,
  accountSelectReceiptSchema,
  type accountSelectSchema,
  type AccountDirectory,
} from '../../../apps/web/lib/d-entry/account-workbench-wire';
import {
  accountWorkbenchAppearanceMarkup,
  readAccountWorkbenchAppearance,
} from '../../../apps/web/lib/d-entry/account-workbench-appearance';
import {
  accountWorkbenchEntryScript,
  accountWorkbenchLoading,
} from '../../../apps/web/lib/d-entry/account-workbench-loading';
import {
  appearanceScript,
  themeScript,
} from '../../../apps/web/lib/theme/theme-script';
import { createDEntryNativeGateway } from '../../../apps/web/server/d-entry-native.mjs';
import {
  createDEntryAccountWorkbenchHandlers,
  type DEntryAccountDocument,
  type DEntryAccountWorkbenchOwner,
} from '../../../apps/worker/src/d-entry/account-workbench-http';
import { routeDEntryAccountWorkbenchRpc } from '../../../apps/worker/src/d-entry/account-workbench-owner';
import { createAccountTaskRuntime } from '../../../apps/worker/src/native-web/account-task-runtime';
import type {
  DEntryTaskInboxReceipt,
  DEntryTaskNativeInbox,
} from '../../../apps/worker/src/native-web/employee-task-queue';
import {
  buildManagedAccountAssets,
  routeManagedAccountEntry,
} from './managed-account-boot.fixture';
import type { startEmployeeAccountWebEntry } from '../src/employee-account-entry';
import type { EmployeeAccountWorkbenchPort } from '../src/employee-account-workbench';
import { startInstalledProfile } from './installed-profile';
import { recordAutomationSidebar } from './automation-sidebar.browser-cases';
import {
  observeBrandInventory,
  waitForAccountFixture,
} from './fixtures/account-fixture-wait';
import {
  accountReply,
  chooseAccountAppearance,
  chooseAccountLightAppearance,
  expectAccountSurfaceLight,
  expectAccountBootLoading,
  expectFailedAccountEntryModule,
  expectRenamedAccountSession,
  expectStableLightReload,
  expectUncachedAccountSystem,
  renameAccountSessionFromConversation,
} from './account-presentation.browser-cases';
import { createBrowserArtifacts } from './browser-artifacts';
import { accountDraftContinuationKey } from '../../../apps/web/lib/d-entry/account-draft-handoff';
import {
  blankSessionGuide,
  captureNewSessionGuide,
  clearGuideDraft,
  collectGuidePaints,
  composerBottom,
  exerciseGuideDraft,
  exerciseScienceGuide,
  idleNewSessionBudgetMs,
  installGuideBrandMedia,
  nativeConversation,
  verifyDraftComposerParity,
  recordComposerFrames,
  recordFirstPromptComposer,
  clickSidebarNewSession,
  timeIdleNewSessionClick,
  recordGuidePaints,
  readFirstNewSessionFrame,
  expectGuideBackButton,
  verifyComposerFrames,
} from './new-session-guide.browser-cases';
import {
  expectPluginCardLayout,
  exerciseAccountBrandMedia,
  measureAccountBrandMediaOpen,
  serveAccountBrandMedia,
} from './fixtures/account-brand-media-browser';
import { openBrandMediaAiBrowserRunner } from './fixtures/account-brand-media-ai-browser';
import { openBrandMediaBenchmarkOwner } from './fixtures/account-brand-media-benchmark';

import {
  brandMediaModule,
  brandMediaRelease,
  type BrandMediaWorkspaceBootstrapResult,
} from '@allrice/contracts';
import {
  employeePluginDirectoryChanged,
  employeePluginGrantChanged,
} from '../src/employee-plugin-carrier-http';
import { DEntryAccountBrowserRevoked } from '@allrice/database';
import { readDEntryTeamAccess } from '@allrice/database/team-task-plugin';
import { createFileArchive } from '@allrice/file-archives';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as delay } from 'node:timers/promises';

async function placeDraftCaret(editor: Locator, offset: number) {
  await editor.focus();
  await editor.evaluate(async (element, offset) => {
    const text = document
      .createTreeWalker(element, NodeFilter.SHOW_TEXT)
      .nextNode();
    const selection = window.getSelection();
    if (!text || !selection) throw Error('Missing draft selection');
    selection.setBaseAndExtent(text, offset, text, offset);
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    if (
      selection.anchorNode !== text ||
      selection.anchorOffset !== offset ||
      !selection.isCollapsed
    )
      throw Error('Draft caret did not settle');
  }, offset);
}

// Substitute only Next's request-local Cookie transport. The Web routes use
// the real authentication adapter, opaque session token and PostgreSQL rows.
const browserCookie = vi.hoisted(() => ({
  get: (): string | undefined => undefined,
}));
vi.mock('../../../apps/web/node_modules/next/headers.js', () => ({
  async cookies() {
    return {
      get(name: string) {
        const value = browserCookie.get();
        if (name === 'allrice_session' && value) return { value };
        return undefined;
      },
    };
  },
}));
const accountCookie = new AsyncLocalStorage<string>();
browserCookie.get = () => accountCookie.getStore();

type SlowSelectionEvent =
  | { kind: 'focus' }
  | { kind: 'select-response' | 'recheck-response'; status: number }
  | { kind: 'commit'; threadId: string }
  | { kind: 'read'; nativeSessionId: string }
  | { kind: 'read-response'; status: number };

declare global {
  interface Window {
    __a6Sockets: WebSocket[];
    __a6Admission: EmployeeAccountWorkbenchPort;
    __a6AdvanceDelegation(): void;
    __a6PrepareDelegationTarget(): void;
    __a6Revoke(): void;
    __a6RevokeEmployee(employee: 'a' | 'b'): void;
    __a6RevokeReference(employee: 'a' | 'b'): void;
    __a6Runtime: ReturnType<typeof startEmployeeAccountWebEntry>;
    __a6Applied: boolean;
    __a6DelayClose?: Promise<void>;
    __a6ReleaseBlankPublication?: () => void;
    __a6PublicationAborts?: number;
    __a6PeakSockets: number;
    __a6Creation?: {
      count: number;
      receipt: PromiseWithResolvers<string>;
      aborted: string[];
    };
    __a6Observed?: {
      createNativeBlank(workspaceId: string): Promise<string>;
      failNextDraftHistory(nativeId: string): () => boolean;
      draftEvidence(): Promise<{
        draft: string;
        references: string[];
        files: [string, string][];
      }>;
      observeDraftSubmission(nativeId: string): {
        read(): {
          phase: string;
          promptError?: { code: string; message: string };
          notice?: string;
        }[];
        stop(): void;
      };
      toggleSidebar(): void;
      settingsSlots(): {
        shells: number;
        launchers: number;
        teardown: number[];
      };
      selections: { threadId: string; at: number }[];
      setTheme(mode: 'light' | 'dark'): void;
      setTextFontSize(size: number): void;
      clearDraft(): void;
      notifyComposer(text: string): void;
      seedDraftReference(label: string): boolean;
      openMain(): void;
      openFiles(): void;
      openTerminal(): void;
      closeForegroundTabs(): void;
      refreshSessions(): Promise<void>;
      cancelNavigation(): void;
      readModelCatalog(): Promise<boolean>;
      replacementNavigationAborted?: boolean;
      earlyRetainObserved?: boolean;
      replaceNavigationOnPanelReveal(
        earlySession?: string,
        openBrand?: boolean,
      ): void;
      nextSelectionRpc(
        probeRpc?: boolean,
        replaceNativeNavigation?: boolean,
      ): Promise<{
        threadId: string;
        nativeSessionId: string;
        urlThreadId: string | null;
        outcome: string;
      }>;
      inspect(): unknown;
      pendingSidebarEmployee(): string | null | undefined;
      inspectSidebar(
        threadId: string,
        nativeId: string,
      ): {
        openState?: string;
        draft?: { phase: string; draftLength: number };
        native?: { blank: boolean };
        schedule?: { status: string; settled: boolean };
        authorizedCatalog: boolean;
      };
      generation(): number | null;
      catalogsReady(): boolean;
      detailPluginState(
        workspaceId: string,
        employeeId: string,
        ...key: string[]
      ): boolean | undefined;
      watchScheduleRebind(): {
        hide(): void;
        show(): void;
        snapshot(): { granted: boolean; registered: boolean; openings: number };
        dispose(): void;
      };
    };
    __a6SlowSelection?: {
      events: SlowSelectionEvent[];
      firstComposerPaint: Record<
        string,
        { checked: string | null; disabled: boolean }
      >;
      restore(): void;
    };
    __a6SelectionRpc?: ReturnType<
      NonNullable<Window['__a6Observed']>['nextSelectionRpc']
    >;
    __a6ReplacementBrand?: Promise<boolean>;
  }
}

const receipt = z
  .union([
    z.object({
      roots: z
        .array(
          z.object({
            employee: z.enum(['a', 'b']),
            nativeWorkspaceId: z.string().min(1),
            nativeSessionId: z.string().min(1),
            referenceNativeSessionId: z.string().min(1),
            referenceTitle: z.string().min(1),
          }),
        )
        .length(2),
    }),
    z.object({ error: z.string().min(1) }),
  ])
  .transform((value) => {
    if ('error' in value) throw Error(value.error);
    return value;
  });

const rates = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
  };
};

const suite =
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe
    : describe.skip;

suite('Account document presentation', () => {
  it('paints system without storage and keeps confirmed appearance isolated per viewer', async () => {
    const browser = await chromium.launch({
      executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
    });
    try {
      const page = await browser.newPage();
      const origin = 'http://account-appearance.test';
      await page.route(origin + '/**', (route) => {
        const url = new URL(route.request().url());
        const choice = url.searchParams.get('appearance');
        const theme = accountWorkbenchAppearanceMarkup(
          choice === 'dark' || choice === 'light' ? choice : undefined,
          url.searchParams.get('viewer') ?? 'fresh',
        );
        return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: `<!doctype html><html${theme.root}><head>${theme.head}${theme.canvas}</head><body${theme.body}>${theme.beforeApp}</body></html>`,
        });
      });
      async function verify(
        os: 'light' | 'dark',
        source: 'light' | 'dark' | 'system',
        query = '',
      ) {
        await page.emulateMedia({ colorScheme: os });
        await page.goto(origin + '/' + query);
        const dark = (source === 'system' ? os : source) === 'dark';
        expect(
          await page.evaluate(() => ({
            source: document.documentElement.dataset.dsThemeSource,
            scheme: getComputedStyle(document.documentElement).colorScheme,
            dark: document.body.hasAttribute('data-ds-dark-theme'),
            canvas: getComputedStyle(document.body).backgroundColor,
          })),
        ).toEqual({
          source,
          scheme: dark ? 'dark' : 'light',
          dark,
          canvas: dark ? 'rgb(20, 20, 20)' : 'rgb(255, 255, 255)',
        });
      }
      await verify('dark', 'system');
      await verify('light', 'system');
      expect(await page.evaluate(() => localStorage.length)).toBe(0);
      await verify('dark', 'light', '?viewer=a&appearance=light');
      await verify('light', 'dark', '?viewer=b&appearance=dark');
      await verify('dark', 'light', '?viewer=a');
      await verify('light', 'dark', '?viewer=b');
      await verify('dark', 'system', '?viewer=c');
      expect(
        await page.evaluate(() => Object.entries(localStorage).sort()),
      ).toEqual([
        ['allrice:account-workbench-appearance:a', 'light'],
        ['allrice:account-workbench-appearance:b', 'dark'],
      ]);
      await page.addInitScript(() => {
        Object.defineProperty(window, 'localStorage', {
          get() {
            throw new DOMException('Storage blocked', 'SecurityError');
          },
        });
      });
      await verify('dark', 'system', '?viewer=a');
    } finally {
      await browser.close();
    }
  });

  it('paints the approved waiting illustration before native hydration in light and dark', async () => {
    const browser = await chromium.launch({
      executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
    });
    try {
      const page = await browser.newPage({ reducedMotion: 'reduce' });
      const origin = 'http://account-presentation.test';
      const entry = '/managed/employee-account-entry.js';
      const rpc = '/api/v1/d-entry/account/rpc';
      await page.route(origin + '/**', (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === rpc)
          return route.fulfill({ json: { ready: true } });
        if (url.pathname === entry)
          return route.fulfill({
            contentType: 'text/javascript',
            body: `
              const app = document.getElementById('app');
              app.innerHTML = '<div data-dsh-boot>Loading plugins</div>';
              await fetch('${rpc}', { method: 'POST', body: '{"endpoint":"settings/describe"}' });
              app.innerHTML = '<textarea aria-label="会话输入框"></textarea>';
            `,
          });
        const appearance =
          url.searchParams.get('appearance') === 'dark' ? 'dark' : 'light';
        const theme = accountWorkbenchAppearanceMarkup(
          appearance,
          'presentation-fixture',
        );
        return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: `<!doctype html><html lang="zh-CN"${theme.root}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${theme.head}${theme.canvas}${accountWorkbenchLoading.styles}</head><body${theme.body}>${theme.beforeApp}<div id="app"></div>${accountWorkbenchLoading.overlay}${accountWorkbenchEntryScript(entry)}</body></html>`,
        });
      });
      const editor = page.getByRole('textbox', { name: '会话输入框' });
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 844 });
        for (const theme of ['light', 'dark'] as const) {
          await expectAccountBootLoading(
            page,
            () =>
              page.goto(origin + '/?appearance=' + theme, {
                waitUntil: 'commit',
              }),
            editor,
            theme,
          );
          expect(await editor.isEditable()).toBe(true);
        }
      }
    } finally {
      await browser.close();
    }
  }, 30_000);
});

suite('A6 account workbench with the stock DSH AppFrame', () => {
  it(
    'uses one native document and mux, switches real sessions and survives reconnect',
    { timeout: 120_000 },
    async () => {
      const host = await startInstalledProfile(
        new URL('./fixtures/account-workbench-client.js', import.meta.url),
        {
          stockLayout: true,
          hostFixture: {
            source: new URL(
              './fixtures/account-workbench-host.js',
              import.meta.url,
            ),
            patch: [
              {
                id: 'agent-default-model',
                config: {
                  provider: 'account-workbench-fixture',
                  model: 'workbench-model',
                },
              },
            ],
          },
        },
      );
      try {
        const fixture = join(host.root, 'fixture-plugin');
        const native = await vi.waitFor(
          async () => {
            const value: unknown = JSON.parse(
              await readFile(join(fixture, 'account-workbench.json'), 'utf8'),
            );
            return receipt.parse(value);
          },
          { timeout: 15000 },
        );
        const browser = await chromium.launch({
          headless: true,
          executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
        });
        try {
          const login = await browser.newPage();
          await login.goto(host.authUrl);
          const proceed = login.getByRole('button', {
            name: /^(Continue|继续)$/,
          });
          if (await proceed.isVisible()) await proceed.click();
          const storageState = await login.context().storageState();
          await login.close();

          const page = await browser.newPage({
            storageState,
            viewport: { width: 1440, height: 900 },
            reducedMotion: 'reduce',
            deviceScaleFactor: 1,
          });
          page.setDefaultTimeout(7000);
          const errors: string[] = [];
          page.on('pageerror', (error) =>
            errors.push(error.stack ?? error.message),
          );
          const rejectedAssets: string[] = [];
          page.on('response', (response) => {
            if (response.status() >= 400)
              rejectedAssets.push(
                new URL(response.url()).pathname + ' ' + response.status(),
              );
          });
          const docRequests: string[] = [];
          const sockets: string[] = [];
          page.on('websocket', (socket) =>
            sockets.push(new URL(socket.url()).pathname),
          );
          page.on('request', (request) => {
            if (
              request.isNavigationRequest() &&
              request.frame() === page.mainFrame()
            )
              docRequests.push(request.url());
          });
          await page.addInitScript(({ roots }) => {
            window.__a6Sockets = [];
            window.__a6PeakSockets = 0;
            const Socket = window.WebSocket;
            window.WebSocket = class extends Socket {
              constructor(url: string | URL, protocols?: string | string[]) {
                super(url, protocols);
                if (new URL(this.url).pathname !== '/api/remote.mux') return;
                window.__a6Sockets.push(this);
                const owned = window.__a6Sockets.filter(
                  (socket) => socket.readyState !== Socket.CLOSED,
                ).length;
                window.__a6PeakSockets = Math.max(
                  window.__a6PeakSockets,
                  owned,
                );
              }
            };
            const org = '11111111-1111-4111-8111-111111111111';
            const person = '22222222-2222-4222-8222-222222222222';
            const vm = '33333333-3333-4333-8333-333333333333';
            const workspaceId = '44444444-4444-4444-8444-444444444444';
            const controller = new AbortController();
            const authority = {
              a: new AbortController(),
              b: new AbortController(),
            };
            const references = {
              a: new AbortController(),
              b: new AbortController(),
            };
            window.__a6RevokeEmployee = (employee) =>
              authority[employee].abort();
            window.__a6RevokeReference = (employee) =>
              references[employee].abort();
            const zeroSessions =
              new URLSearchParams(location.search).get('draft-fixture') ===
              'zero';
            const serial = (zeroSessions ? [] : roots).flatMap((root) => [
              {
                employee: root.employee,
                threadId: 'thread-' + root.employee,
                title:
                  root.employee === 'a' ? '新品产品方案' : '渠道调研与数据分析',
                nativeSessionId: root.nativeSessionId,
                nativeWorkspaceId: root.nativeWorkspaceId,
              },
              {
                employee: root.employee,
                threadId: 'reference-' + root.employee,
                title: root.referenceTitle,
                nativeSessionId: root.referenceNativeSessionId,
                nativeWorkspaceId: root.nativeWorkspaceId,
              },
            ]);
            const directory = {
              workspace: {
                organizationId: org,
                workspaceId,
                viewerId: person,
                employees: roots.map(({ employee }) => ({
                  id: employee,
                  employeeId: 'profile-' + employee,
                  isDefault: employee === 'a',
                  versions: [],
                  currentVersion: {
                    id: 'version-' + employee,
                    manifest: {
                      name: employee === 'a' ? '产品策划' : '数据分析',
                      appearance: {
                        accentColor: employee === 'a' ? 'amber' : 'teal',
                      },
                    },
                  },
                })),
                sessions: serial.map(({ employee, threadId, title }) => ({
                  id: threadId,
                  title,
                  ownerId: person,
                  employeeAssignmentId: employee,
                  employeeVersionId: 'version-' + employee,
                  visibility: 'private' as const,
                  archivedAt: null,
                  updatedAt: threadId.startsWith('thread-')
                    ? '2026-11-30T10:00:00Z'
                    : '2026-11-29T10:00:00Z',
                })),
                employeeProfiles: [],
                sessionModels: [],
                canAdminister: false,
              },
              roots: serial.map(
                ({
                  employee,
                  nativeSessionId,
                  nativeWorkspaceId,
                  threadId,
                }) => ({
                  target: {
                    nativeSessionId,
                    nativeWorkspaceId,
                    threadId,
                    organizationId: org,
                    personId: person,
                    workspaceId,
                    vmId: vm,
                    employeeInstanceId: employee,
                  },
                  signal: threadId.startsWith('thread-')
                    ? authority[employee].signal
                    : references[employee].signal,
                }),
              ),
            };
            window.__a6Revoke = () => controller.abort();
            let delegationStage = 0;
            let currentDirectory = directory;
            const blanks = new Map<string, (typeof directory.roots)[number]>();
            const listeners = new Set<() => void>();
            window.__a6AdvanceDelegation = () => delegationStage++;
            window.__a6PrepareDelegationTarget = () => {
              currentDirectory = {
                ...directory,
                roots: directory.roots.filter(
                  ({ target }) => target.threadId !== 'reference-b',
                ),
                workspace: {
                  ...directory.workspace,
                  sessions: directory.workspace.sessions.filter(
                    ({ id }) => id !== 'reference-b',
                  ),
                },
              };
              for (const listener of listeners) listener();
            };
            window.__a6Admission = {
              principal: { organizationId: org, personId: person, vmId: vm },
              signal: controller.signal,
              initial: zeroSessions
                ? { mode: 'draft', workspaceId, employeeInstanceId: 'a' }
                : {
                    threadId: 'thread-a',
                    workspaceId,
                    employeeInstanceId: 'a',
                  },
              sidebar: { createEmployee() {}, openEmployeeSettings() {} },
              getDirectory: () => currentDirectory,
              subscribeDirectory(listener) {
                listeners.add(listener);
                return () => listeners.delete(listener);
              },
              async readDelegation(id) {
                if (id !== '55555555-5555-4555-8555-555555555555')
                  throw Error('Unexpected native delegation receipt');
                if (delegationStage === 3)
                  throw Object.assign(Error('Recipient authority withdrawn'), {
                    name: 'DelegationStatusUnavailable',
                  });
                return {
                  id,
                  workspaceId,
                  employeeInstanceId: 'b',
                  threadId: 'reference-b',
                  state:
                    delegationStage === 0
                      ? 'queued'
                      : delegationStage === 1
                        ? 'running'
                        : 'succeeded',
                  ...(delegationStage >= 2 && {
                    result: '同事完成了独立会话中的任务',
                  }),
                };
              },
              async openThread(
                selection,
                { create, draft, onCreationClaimed, signal },
              ) {
                if (!create && selection.threadId === 'reference-b') {
                  if (
                    Object.keys(selection).length !== 3 ||
                    selection.workspaceId !== workspaceId ||
                    selection.employeeInstanceId !== 'b'
                  )
                    throw Error(
                      'Delegation supplied fields outside the selection contract',
                    );
                  currentDirectory = directory;
                  for (const listener of listeners) listener();
                  return 'reference-b';
                }
                if (
                  !create &&
                  currentDirectory.roots.some(
                    ({ target }) =>
                      target.threadId === selection.threadId &&
                      target.workspaceId === selection.workspaceId &&
                      target.employeeInstanceId ===
                        selection.employeeInstanceId,
                  )
                )
                  return selection.threadId!;
                if (!create || !draft) throw Error('Missing draft admission');
                const employee = roots.find(
                  (entry) => entry.employee === selection.employeeInstanceId,
                )!;
                const existing = blanks.get(employee.employee);
                if (existing) return existing.target.threadId;

                const creation = window.__a6Creation;
                const threadId = crypto.randomUUID();
                onCreationClaimed?.(threadId);
                if (creation) {
                  creation.count++;
                  signal.addEventListener(
                    'abort',
                    () => creation.aborted.push(String(signal.reason)),
                    { once: true },
                  );
                  await creation.receipt.promise;
                  signal.throwIfAborted();
                }
                if (!window.__a6Observed) {
                  await new Promise<void>((resolve, reject) => {
                    if (signal.aborted) return reject(signal.reason);
                    window.addEventListener(
                      'allrice-account-fixture-ready',
                      () => resolve(),
                      { once: true, signal },
                    );
                    signal.addEventListener(
                      'abort',
                      () => reject(signal.reason),
                      { once: true },
                    );
                  });
                }
                const nativeSessionId =
                  await window.__a6Observed!.createNativeBlank(
                    employee.nativeWorkspaceId,
                  );
                signal.throwIfAborted();
                const root = {
                  signal: authority[employee.employee].signal,
                  target: {
                    ...selection,
                    threadId,
                    organizationId: org,
                    personId: person,
                    vmId: vm,
                    nativeSessionId,
                    nativeWorkspaceId: employee.nativeWorkspaceId,
                  },
                };
                blanks.set(employee.employee, root);
                currentDirectory = {
                  ...currentDirectory,
                  roots: [...currentDirectory.roots, root],
                  workspace: {
                    ...currentDirectory.workspace,
                    sessions: [
                      ...currentDirectory.workspace.sessions,
                      {
                        id: threadId,
                        title: '新会话',
                        ownerId: person,
                        employeeAssignmentId: employee.employee,
                        employeeVersionId: 'version-' + employee.employee,
                        visibility: 'private' as const,
                        archivedAt: null,
                        updatedAt: '2026-11-30T10:00:00Z',
                        awaitingFirstPrompt: true,
                      },
                    ],
                  },
                };
                for (const listener of listeners) listener();
                return threadId;
              },
            } satisfies EmployeeAccountWorkbenchPort;
          }, native);
          await routeManagedAccountEntry(page, host.origin);
          await page.goto(host.origin);
          await page
            .waitForFunction(() => !!window.__a6Runtime)
            .catch(async (cause: unknown) => {
              const scripts = await page.evaluate(() =>
                [...document.querySelectorAll('script[src]')].map((node) =>
                  node.getAttribute('src'),
                ),
              );
              throw Error(JSON.stringify({ errors, rejectedAssets, scripts }), {
                cause,
              });
            });
          const started = await page.evaluate(
            async () => (await window.__a6Runtime.started).state,
          );
          expect(started).toBe('ready');
          expect(await page.evaluate(() => window.__a6Applied)).toBe(true);
          await page.waitForFunction(() => !!window.__a6Observed);
          const a = native.roots.find(({ employee }) => employee === 'a')!;
          const b = native.roots.find(({ employee }) => employee === 'b')!;
          const editor = (id: string) =>
            page.locator(
              `[data-conversation-session="${id}"] [data-composer-input][contenteditable="true"]`,
            );
          const thread = (employee: 'a' | 'b') =>
            page.locator(`[data-row-key="session:thread-${employee}"]`);
          async function selectThread(employee: 'a' | 'b') {
            const header = page.getByRole('treeitem', {
              name: employee === 'a' ? /^产品策划$/ : /^数据分析$/,
            });
            if ((await header.getAttribute('aria-expanded')) === 'false')
              await header.click();
            await thread(employee).click();
          }
          const send = async (id: string, text: string) => {
            await editor(id)
              .waitFor()
              .catch(async (cause: unknown) => {
                const state = await page.evaluate(() =>
                  window.__a6Observed?.inspect(),
                );
                const selection = await page.evaluate(
                  () => window.__a6Observed?.selections,
                );
                throw Error(
                  JSON.stringify({
                    state,
                    errors,
                    selection,
                    id,
                    ui: await page.locator('body').ariaSnapshot(),
                  }),
                  { cause },
                );
              });
            await editor(id).fill(text);
            await page
              .getByRole('button', { name: '发送消息', exact: true })
              .click();
          };
          const bubble = (id: string) =>
            editor(id).evaluate((input) =>
              getComputedStyle(input)
                .getPropertyValue('--dsw-specific-bubble')
                .trim(),
            );
          const entryDraft = nativeConversation(page);
          await entryDraft.getByRole('textbox').waitFor();
          expect(await entryDraft.getByRole('textbox').textContent()).toBe('');
          await page.getByRole('treeitem', { name: /^产品策划$/ }).waitFor();
          await selectThread('a');
          await editor(a.nativeSessionId)
            .waitFor()
            .catch(async (cause: unknown) => {
              const state = await page.evaluate(() =>
                window.__a6Observed?.inspect(),
              );
              throw Error(
                JSON.stringify({
                  state,
                  errors,
                  ui: await page.locator('body').ariaSnapshot(),
                }),
                { cause },
              );
            });
          const firstBubble = await bubble(a.nativeSessionId);
          const newConversation = page.getByRole('button', {
            name: '和 产品策划 开新会话',
          });
          const originalDraft = '已有会话 A 的草稿';
          await editor(a.nativeSessionId).fill(originalDraft);
          await page.evaluate(() => {
            window.__a6Creation = {
              count: 0,
              receipt: Promise.withResolvers<string>(),
              aborted: [],
            };
          });
          // Keep the row timestamp visible while comparing the history.
          await editor(a.nativeSessionId).hover();
          const beforeDraft = await page
            .getByRole('tree', { name: '员工与工作' })
            .innerText();
          const oldBlankRows = page.getByRole('treeitem', {
            name: /^新建对话|^新会话/,
          });
          const oldBlankCount = await oldBlankRows.count();
          await newConversation.evaluate((button: HTMLButtonElement) => {
            for (let click = 0; click < 20; click++) button.click();
          });
          await expect
            .poll(() => page.evaluate(() => window.__a6Creation!.count))
            .toBe(1)
            .catch(async (cause: unknown) => {
              throw Error(
                JSON.stringify(
                  await page.evaluate(() => ({
                    count: window.__a6Creation!.count,
                    aborted: window.__a6Creation!.aborted,
                    state: window.__a6Observed!.inspect(),
                  })),
                ),
                { cause },
              );
            });
          expect(
            await page.locator('[data-entry-scene="workspace-start"]').count(),
          ).toBe(0);
          expect(
            await nativeConversation(page)
              .and(
                page.locator(
                  `[data-conversation-session="${a.nativeSessionId}"]`,
                ),
              )
              .isVisible(),
          ).toBe(true);
          expect(await editor(a.nativeSessionId).isVisible()).toBe(false);
          await page.evaluate(() => {
            window.__a6Creation!.receipt.resolve('ready');
          });
          const local = nativeConversation(page);
          const draftBox = local.locator(
            '[data-composer-input][contenteditable="true"]',
          );
          await draftBox.waitFor();
          await expect
            .poll(() =>
              page.evaluate(() => window.__a6Observed!.inspect().account),
            )
            .not.toBe('thread-a');
          await expect
            .poll(() =>
              draftBox.evaluate((node) => node === document.activeElement),
            )
            .toBe(true);
          expect(await page.evaluate(() => window.__a6Creation!.count)).toBe(1);
          expect(
            await page.locator('[data-allrice-session-draft]').count(),
          ).toBe(0);
          expect(await oldBlankRows.count()).toBe(oldBlankCount);
          expect(
            await page.getByRole('tree', { name: '员工与工作' }).innerText(),
          ).toBe(beforeDraft);
          await draftBox.fill('这条首问留在草稿');
          await draftBox.dispatchEvent('keydown', {
            key: 'Enter',
            isComposing: true,
          });
          await draftBox.press('End');
          await draftBox.press('Shift+Enter');
          await page.keyboard.insertText('换行内容');
          const draftText = await draftBox.innerText();
          expect(draftText.split(/\n+/)).toEqual([
            '这条首问留在草稿',
            '换行内容',
          ]);

          const blank = await page.evaluate(
            () => window.__a6Observed!.inspect().account,
          );
          await selectThread('b');
          await editor(b.nativeSessionId).waitFor();
          expect(await editor(b.nativeSessionId).textContent()).not.toContain(
            '这条首问',
          );
          await editor(b.nativeSessionId).fill('员工 B 原有的草稿');
          await clickSidebarNewSession(newConversation);
          await page.waitForFunction(
            (id) => window.__a6Observed!.inspect().account === id,
            blank,
          );
          expect((await draftBox.innerText()).split(/\n+/)).toEqual(
            draftText.split(/\n+/),
          );
          expect(await page.evaluate(() => window.__a6Creation!.count)).toBe(1);
          await page.evaluate(() => {
            delete window.__a6Creation;
          });
          await selectThread('a');
          await editor(a.nativeSessionId).waitFor();
          expect(await editor(a.nativeSessionId).textContent()).toBe(
            originalDraft,
          );
          await editor(a.nativeSessionId).fill(
            '用草稿保留尚未开始的员工 A 会话',
          );
          await selectThread('b');
          await editor(b.nativeSessionId).waitFor();
          expect(await bubble(b.nativeSessionId)).not.toBe(firstBubble);
          await selectThread('a');
          await editor(a.nativeSessionId).waitFor();
          await editor(a.nativeSessionId).fill('');
          await page.getByRole('button', { name: '设置', exact: true }).click();
          const settings = page.getByRole('dialog', {
            name: '设置',
            exact: true,
          });
          await settings
            .getByRole('button', { name: '通用设置', exact: true })
            .click();
          const performanceUsage = settings
            .getByText('性能与用量', { exact: true })
            .locator('xpath=../..');
          await performanceUsage
            .getByRole('button', { name: '简洁', exact: true })
            .click();
          await page
            .getByRole('menuitem', { name: '详细', exact: true })
            .click();
          await performanceUsage
            .getByRole('button', { name: '详细', exact: true })
            .click();
          await page
            .getByRole('menuitem', { name: '简洁', exact: true })
            .click();
          await performanceUsage
            .getByRole('button', { name: '简洁', exact: true })
            .waitFor();
          await page.keyboard.press('Escape');
          await settings.waitFor({ state: 'hidden' });
          const emptyBottom = await composerBottom(page);
          const conversation = page.locator(
            `[data-conversation-content][data-conversation-session="${a.nativeSessionId}"]`,
          );
          const header = conversation
            .locator('xpath=ancestor::*[@data-phase][1]')
            .locator('header[data-window-drag]');
          await header.waitFor({ state: 'hidden' });
          const blankHeight = await editor(a.nativeSessionId).evaluate(
            (input) => input.getBoundingClientRect().height,
          );
          expect(Math.abs(blankHeight - 36)).toBeLessThanOrEqual(1);
          const firstSendFrames = await recordComposerFrames(page);
          await send(a.nativeSessionId, '发送给员工 A');
          const modelRequests = async () => {
            try {
              return JSON.parse(
                await readFile(join(fixture, 'model-requests.json'), 'utf8'),
              );
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
                throw error;
              return [];
            }
          };
          // The fixture writes its receipt before streaming this frame.
          await conversation.getByText('A6-a-start', { exact: true }).waitFor();
          expect(await modelRequests()).toEqual(['a']);
          await conversation
            .and(page.locator('[data-content-phase="active"]'))
            .waitFor();
          await header.waitFor({ state: 'visible' });
          const normalHeight = await editor(a.nativeSessionId).evaluate(
            (input) => input.getBoundingClientRect().height,
          );
          expect(Math.abs(blankHeight - normalHeight)).toBeLessThanOrEqual(1);
          await selectThread('b');
          await send(b.nativeSessionId, '发送给员工 B');
          await visibleText(page, 'A6-b-start');
          expect(await modelRequests()).toEqual(['a', 'b']);
          const draftWithReference = async (
            root: (typeof native.roots)[number],
            text: string,
          ) => {
            const input = editor(root.nativeSessionId);
            await input.fill(text);
            await input.press('End');
            await page.keyboard.insertText(' @A6');
            await page
              .getByRole('option', { name: root.referenceTitle })
              .click()
              .catch(async (cause: unknown) => {
                throw Error(
                  JSON.stringify({
                    errors,
                    rejectedAssets,
                    ui: await page.locator('body').ariaSnapshot(),
                  }),
                  { cause },
                );
              });
            const chips = input.locator('[contenteditable="false"]');
            expect(await chips.count()).toBeGreaterThan(0);
            expect(await chips.first().innerText()).toContain(
              root.referenceTitle,
            );
          };
          await draftWithReference(b, '员工 B 的独立草稿');
          await selectThread('a');
          await draftWithReference(a, '员工 A 的独立草稿');

          const timeSwitch = (target: {
            threadId: string;
            nativeSessionId: string;
          }) =>
            page
              .locator(`[data-row-key="session:${target.threadId}"]`)
              .evaluate(async (node, target) => {
                const start = performance.now();
                (node as HTMLElement).click();
                const deadline = start + 5000;
                let visibleSelection: number | undefined;
                let usable: number | undefined;
                for (;;) {
                  const selection = window.__a6Observed?.selections.at(-1);
                  if (
                    node.getAttribute('aria-selected') === 'true' &&
                    node.getClientRects().length
                  )
                    visibleSelection ??= performance.now() - start;
                  const composer = document.querySelector(
                    `[data-conversation-session="${CSS.escape(target.nativeSessionId)}"] [data-composer-input][contenteditable="true"]`,
                  );
                  if (composer?.getClientRects().length)
                    usable ??= performance.now() - start;
                  if (
                    selection?.threadId === target.threadId &&
                    selection.at >= start &&
                    visibleSelection !== undefined &&
                    usable !== undefined
                  )
                    return {
                      selected: selection.at - start,
                      visibleSelection,
                      usable,
                    };
                  if (performance.now() > deadline)
                    throw Error('Native editor did not switch');
                  await new Promise<void>((next) =>
                    requestAnimationFrame(() => next()),
                  );
                }
              }, target);
          const sameEmployeeSwitches: Awaited<ReturnType<typeof timeSwitch>>[] =
            [];
          for (let index = 0; index < 20; index++) {
            const reference = index % 2 === 0;
            sameEmployeeSwitches.push(
              await timeSwitch({
                threadId: reference ? 'reference-a' : 'thread-a',
                nativeSessionId: reference
                  ? a.referenceNativeSessionId
                  : a.nativeSessionId,
              }),
            );
            if (index === 0)
              await editor(a.referenceNativeSessionId).fill(
                '保留参考会话的独立草稿',
              );
          }
          const switches: Awaited<ReturnType<typeof timeSwitch>>[] = [];
          for (let index = 0; index < 20; index++) {
            const next = index % 2 === 0 ? b : a;
            switches.push(
              await timeSwitch({
                threadId: 'thread-' + next.employee,
                nativeSessionId: next.nativeSessionId,
              }),
            );
            expect(await editor(next.nativeSessionId).innerText()).toContain(
              next.employee === 'a' ? '员工 A 的独立草稿' : '员工 B 的独立草稿',
            );
            expect(
              await editor(next.nativeSessionId)
                .locator('[contenteditable="false"]')
                .first()
                .innerText(),
            ).toContain(next.referenceTitle);
          }

          await page.evaluate(() => window.__a6Observed!.openMain());
          await page.getByRole('button', { name: '返回原生对话' }).click();
          expect(await editor(a.nativeSessionId).innerText()).toContain(
            '员工 A 的独立草稿',
          );
          expect(
            await editor(a.nativeSessionId)
              .locator('[contenteditable="false"]')
              .first()
              .innerText(),
          ).toContain(a.referenceTitle);
          await writeFile(join(fixture, 'release-b'), '');
          await writeFile(join(fixture, 'release-a'), '');
          await visibleText(page, 'A6-a-start A6-a-complete');
          const usage = page.locator('[data-composer-stat="usage"]');
          expect(await usage.count()).toBe(0);
          expect(
            await page
              .locator('[data-composer-dock]')
              .evaluate((dock) => dock.getBoundingClientRect().height),
          ).toBeCloseTo(26, 0);
          const composerFrames = (await firstSendFrames()).filter(
            (frame) => frame.sessionId === a.nativeSessionId,
          );
          // This admission omits the guide, so it always exercises the native
          // hero before there can be any guide markup or guide-injected CSS.
          expect(composerFrames[0]).toMatchObject({
            phase: 'hero',
            hasGuide: false,
            hasBrandBox: false,
          });
          const activeFrames = composerFrames.filter(
            ({ phase }) => phase === 'active',
          );
          expect(activeFrames.length).toBeGreaterThan(0);
          expect(activeFrames.every(({ hasStats }) => !hasStats)).toBe(true);
          await verifyComposerFrames(
            composerFrames,
            emptyBottom,
            'first-send-compact',
          );
          await selectThread('b');
          await visibleText(page, 'A6-b-start A6-b-complete');
          expect(await modelRequests()).toEqual(['a', 'b']);
          expect(docRequests).toEqual([host.origin + '/']);
          expect(sockets).toEqual(['/api/remote.mux']);
          expect(await page.locator('iframe').count()).toBe(0);
          expect(page.frames()).toHaveLength(1);

          const generation = await page.evaluate(() =>
            window.__a6Observed!.generation(),
          );
          expect(generation).not.toBeNull();
          await page.evaluate(() =>
            window.__a6Sockets[0]!.close(4000, 'fixture transport drop'),
          );
          await page.waitForFunction((prior) => {
            const current = window.__a6Observed?.generation();
            return (
              current != null &&
              current !== prior &&
              window.__a6Sockets.length === 2 &&
              window.__a6Sockets[0]?.readyState === WebSocket.CLOSED &&
              window.__a6Sockets[1]?.readyState === WebSocket.OPEN
            );
          }, generation);
          await visibleText(page, 'A6-b-start A6-b-complete');
          await send(b.nativeSessionId, '断线恢复后发送');
          await expect.poll(modelRequests).toEqual(['a', 'b', 'b']);
          await page
            .getByText('断线恢复后发送', { exact: true })
            .first()
            .waitFor();
          await selectThread('a');
          expect(await editor(a.nativeSessionId).innerText()).toContain(
            '员工 A 的独立草稿',
          );
          expect(docRequests).toHaveLength(1);

          const guideArtifacts = process.env.ALLRICE_RUN_GUIDE_ARTIFACTS;
          const artifacts = guideArtifacts
            ? await createBrowserArtifacts(
                join(process.env.HOME!, '..', 'evidence', guideArtifacts),
              )
            : resolve(
                process.env.ALLRICE_COMPOSITION_TEST_ARTIFACT_DIR ??
                  join(tmpdir(), 'allrice-a6-evidence'),
              );
          await mkdir(artifacts, { recursive: true });
          for (const width of [1440, 390]) {
            await page.setViewportSize({
              width,
              height: width === 1440 ? 900 : 844,
            });
            if (width === 390) {
              const expand = page.getByRole('button', {
                name: '展开侧边栏',
                exact: true,
              });
              await expand.focus();
              await expand.press('Enter');
              const sidebar = page.getByRole('dialog', { name: '任务与历史' });
              await sidebar.waitFor();
              expect(
                await sidebar.evaluate(
                  (node) => node === document.activeElement,
                ),
              ).toBe(true);
              await page.keyboard.press('Escape');
              await expand.waitFor();
              await expect
                .poll(() =>
                  expand.evaluate((node) => node === document.activeElement),
                )
                .toBe(true);
            }
            for (const theme of ['light', 'dark'] as const) {
              await page.evaluate(
                (mode) => window.__a6Observed!.setTheme(mode),
                theme,
              );
              await page.waitForFunction(
                (mode) =>
                  document.body.hasAttribute('data-ds-dark-theme') ===
                  (mode === 'dark'),
                theme,
              );
              await page.evaluate(() => document.fonts.ready);
              expect(
                await page.evaluate(() => document.documentElement.scrollWidth),
              ).toBe(width);
              await page.screenshot({
                path: join(artifacts, `a6-${width}-${theme}.png`),
                animations: 'disabled',
              });
            }
          }
          const peakSockets = await page.evaluate(() => window.__a6PeakSockets);
          expect(peakSockets).toBe(1);
          const metrics = {
            browser: browser.version(),
            sameEmployeeSelection: rates(
              sameEmployeeSwitches.map(
                ({ visibleSelection }) => visibleSelection,
              ),
            ),
            sameEmployeeSamples: sameEmployeeSwitches,
            selected: rates(switches.map(({ selected }) => selected)),
            usable: rates(switches.map(({ usable }) => usable)),
            topology: {
              documents: docRequests.length,
              peakSockets,
              iframes: 0,
            },
            reconnectSockets: sockets.length,
            samples: switches,
          };
          await page.evaluate(() => window.__a6RevokeReference('a'));
          await page
            .getByRole('button', { name: '发送消息', exact: true })
            .click();
          await page
            .getByText(/这条引用已失效/)
            .first()
            .waitFor();
          expect(await modelRequests()).toEqual(['a', 'b', 'b']);
          await page.evaluate(() => window.__a6PrepareDelegationTarget());
          await send(a.nativeSessionId, '把这一项委派给同事');
          const pendingDelegation = page.getByText('已受理，排队中', {
            exact: true,
          });
          await pendingDelegation.waitFor({ state: 'attached' });
          await page
            .getByText('同事已受理这项委派。', { exact: true })
            .waitFor();
          const turnId = await pendingDelegation.evaluate((node) =>
            node.closest('[data-chat-turn]')?.getAttribute('data-chat-turn'),
          );
          if (!turnId) throw Error('Native tool card was outside its turn');
          const turn = page.locator(`button[data-turn-process="${turnId}"]`);
          await turn.waitFor();
          if ((await turn.getAttribute('aria-expanded')) === 'false')
            await turn.click();
          const step = page
            .locator('[data-step-process]')
            .filter({ has: pendingDelegation });
          if ((await step.count()) && !(await pendingDelegation.isVisible())) {
            const group = step.getByRole('button').first();
            if ((await group.getAttribute('aria-expanded')) === 'false')
              await group.click();
          }
          await pendingDelegation.waitFor();
          await page.evaluate(() => window.__a6AdvanceDelegation());
          await page.getByText('同事处理中', { exact: true }).waitFor();
          await page.evaluate(() => window.__a6AdvanceDelegation());
          const receiptBody = page.getByText('同事完成了独立会话中的任务', {
            exact: true,
          });
          const receiptToggle = page.getByRole('button', {
            name: /^数据分析 · 团队协作/,
          });
          const openDelegation = page.getByRole('button', {
            name: '打开数据分析的会话',
            exact: true,
          });
          await receiptToggle.click();
          await receiptBody.waitFor();
          await page.evaluate(() => window.__a6AdvanceDelegation());
          await openDelegation.click();
          await page.getByText('已失去委派访问权限', { exact: true }).waitFor();
          await receiptBody.waitFor({ state: 'hidden' });
          await page.evaluate(() => {
            window.__a6AdvanceDelegation();
            window.__a6PrepareDelegationTarget();
          });
          const mainUrl = page.url();
          await openDelegation.click();
          await page
            .getByText('暂时无法在右侧打开这段会话。', { exact: true })
            .waitFor();
          expect(page.url()).toBe(mainUrl);
          await editor(a.nativeSessionId).waitFor();
          expect(await editor(b.referenceNativeSessionId).isVisible()).toBe(
            false,
          );
          await page.setViewportSize({ width: 1440, height: 900 });
          await selectThread('a');
          await editor(a.nativeSessionId).waitFor();
          await page.evaluate(() => window.__a6RevokeEmployee('a'));
          await page
            .getByRole('status')
            .filter({ hasText: '当前会话不可用' })
            .waitFor();
          await editor(a.nativeSessionId).waitFor({ state: 'hidden' });
          await page.evaluate(() => window.__a6Observed!.openMain());
          await page.getByRole('button', { name: '返回原生对话' }).click();
          await page
            .getByRole('status')
            .filter({ hasText: '当前会话不可用' })
            .waitFor();
          await editor(a.nativeSessionId).waitFor({ state: 'hidden' });
          expect(await page.locator('iframe').count()).toBe(0);
          const closed = await page.evaluate(async () => {
            const portal = document.createElement('div');
            portal.textContent = 'A6 fixture body portal';
            document.body.append(portal);
            if (!portal.getClientRects().length)
              throw Error('Expected a visible portal outside AppFrame');
            const delay = Promise.withResolvers<void>();
            window.__a6DelayClose = delay.promise;
            window.__a6Revoke();
            if (
              portal.getClientRects().length ||
              !document.documentElement.inert
            )
              throw Error(
                'Account revocation left a portal visible during cleanup',
              );
            delay.resolve();
            return (await window.__a6Runtime.close()).state;
          });
          expect(closed).toBe('closed');
          expect(
            await page.evaluate(() =>
              window.__a6Sockets.every(
                (socket) => socket.readyState === WebSocket.CLOSED,
              ),
            ),
          ).toBe(true);
          expect(
            await page.evaluate(() => window.__ALLRICE_ACCOUNT_WORKBENCH__),
          ).toBeUndefined();
          expect(errors).toEqual([]);
          await writeFile(
            join(artifacts, 'metrics.json'),
            JSON.stringify(metrics, null, 2) + '\n',
          );
          console.log('A6 artifacts:', artifacts);
          console.log('A6 workbench:', JSON.stringify(metrics));
          expect(metrics.sameEmployeeSelection.p95).toBeLessThanOrEqual(650);
          expect(metrics.usable.p95).toBeLessThanOrEqual(150);

          await page.goto(host.origin + '/?draft-fixture=zero');
          await nativeConversation(page).getByRole('textbox').waitFor();
          await page
            .getByRole('treeitem', { name: '产品策划', exact: true })
            .getByText('空闲待命', { exact: true })
            .waitFor();
          expect(await page.locator('[data-row-key^="session:"]').count()).toBe(
            0,
          );
        } finally {
          await browser.close();
        }
      } finally {
        await host.close();
      }
    },
  );
});

function visibleText(page: Page, text: string) {
  return page
    .getByText(text, { exact: true })
    .filter({ visible: true })
    .first()
    .waitFor();
}

suite('Authored Skill cards in the stock DSH AppFrame', () => {
  it(
    'shows native Skill and Team cards in the same conversation and filters all three Skill sources',
    { timeout: 120_000 },
    async () => {
      const host = await startInstalledProfile(
        new URL('./fixtures/account-workbench-client.js', import.meta.url),
        {
          stockLayout: true,
          hostFixture: {
            source: new URL(
              './fixtures/authored-skill-browser-host.js',
              import.meta.url,
            ),
            patch: [
              {
                id: 'agent-default-model',
                config: {
                  provider: 'account-workbench-fixture',
                  model: 'authored-fixture',
                },
              },
            ],
          },
        },
      );
      const artifacts = await createBrowserArtifacts();
      const browser = await chromium
        .launch({
          headless: true,
          executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
        })
        .catch(async (error: unknown) => {
          await host.close();
          throw error;
        });
      try {
        const root = await vi.waitFor(
          async () =>
            z
              .object({
                nativeSessionId: z.string(),
                nativeWorkspaceId: z.string(),
              })
              .parse(
                JSON.parse(
                  await readFile(
                    join(host.root, 'fixture-plugin/authored-skill.json'),
                    'utf8',
                  ),
                ),
              ),
          { timeout: 15_000 },
        );
        const login = await browser.newPage();
        await login.goto(host.authUrl);
        const proceed = login.getByRole('button', {
          name: /^(Continue|继续)$/,
        });
        if (await proceed.isVisible()) await proceed.click();
        const page = await browser.newPage({
          storageState: await login.context().storageState(),
          viewport: { width: 1440, height: 900 },
          reducedMotion: 'reduce',
          deviceScaleFactor: 1,
        });
        await login.close();
        page.setDefaultTimeout(7000);
        const id = (n: number) =>
          `d3010000-0000-4000-8000-${String(n).padStart(12, '0')}`;
        const target = {
          ...root,
          organizationId: id(20),
          personId: id(21),
          workspaceId: id(22),
          employeeInstanceId: id(23),
          threadId: id(24),
          vmId: id(25),
        };
        const other = id(26);
        const loginSessionId = id(27);
        const delegationId = id(90);
        const recipientThread = id(91);
        await page.addInitScript(
          ({
            target,
            other,
            loginSessionId,
            delegationId,
            recipientThread,
          }) => {
            window.__a6Sockets = [];
            const Socket = window.WebSocket;
            window.WebSocket = class extends Socket {
              constructor(url: string | URL, protocols?: string | string[]) {
                super(url, protocols);
                if (new URL(this.url).pathname === '/api/remote.mux')
                  window.__a6Sockets.push(this);
              }
            };
            const lifetime = new AbortController();
            let readAuthority = new AbortController();
            window.addEventListener('fixture-renew-skill-authority', () => {
              const prior = readAuthority;
              readAuthority = new AbortController();
              prior.abort();
            });
            const employees = [
              {
                id: target.employeeInstanceId,
                name: '产品策划',
                accentColor: 'blue',
              },
              { id: other, name: '运营助理', accentColor: 'orange' },
            ].map(({ id, name, accentColor }) => ({
              id,
              instanceId: id,
              employeeId: id,
              isDefault: id === target.employeeInstanceId,
              versions: [],
              currentVersion: {
                id,
                manifest: { name, appearance: { accentColor } },
              },
            }));
            const directory = {
              workspace: {
                viewerId: target.personId,
                organizationId: target.organizationId,
                workspaceId: target.workspaceId,
                canAdminister: false,
                employeeProfiles: [],
                employees,
                sessionModels: [],
                sessions: [
                  {
                    id: target.threadId,
                    title: '技能起草与确认',
                    ownerId: target.personId,
                    employeeAssignmentId: target.employeeInstanceId,
                    employeeVersionId: target.employeeInstanceId,
                    visibility: 'private',
                    archivedAt: null,
                    updatedAt: '2026-12-01T15:00:00Z',
                  },
                ],
              },
              roots: [{ target, signal: lifetime.signal }],
            };
            window.__a6Admission = {
              principal: {
                organizationId: target.organizationId,
                personId: target.personId,
                vmId: target.vmId,
              },
              loginSessionId,
              signal: lifetime.signal,
              initial: target,
              sidebar: { createEmployee() {}, openEmployeeSettings() {} },
              getDirectory: () =>
                directory as unknown as ReturnType<
                  EmployeeAccountWorkbenchPort['getDirectory']
                >,
              subscribeDirectory: () => () => {},
              queryReadAuthority: () => readAuthority.signal,
              async readDelegation(id) {
                if (id !== delegationId) throw Error('Wrong delegation ID');
                return {
                  id,
                  workspaceId: target.workspaceId,
                  employeeInstanceId: other,
                  threadId: recipientThread,
                  state: 'succeeded',
                  result: '同事已完成独立复核。',
                };
              },
              async openThread() {
                throw new Error('Fixture has one Session');
              },
            };
          },
          { target, other, loginSessionId, delegationId, recipientThread },
        );

        let promptRequests = 0;
        const staleShelf = async () =>
          page.clock.setFixedTime(
            (await page.evaluate(() => Date.now())) + 300_500,
          );
        page.on('request', (request) => {
          if (
            request.method() === 'POST' &&
            new URL(request.url()).pathname === '/api/session/prompt'
          )
            promptRequests++;
        });
        let skillCatalogAvailable = true;
        let shelfWorkspaceDenied = false;
        let githubPreviewRequests = 0;
        const githubPreviewReply = Promise.withResolvers<void>();
        const stored = new Map<string, 'installed' | 'upgraded'>();
        const posts: { draftId: string; enabledEmployeeIds: string[] }[] = [];
        const checksum = 'sha256:' + 'a'.repeat(64);
        const receiptTime = '2026-12-03T12:00:00.000Z';
        const file = { originalChecksum: checksum, byteLength: 512 };
        const authored = (draftId: string) => ({
          kind: 'employee_authored',
          draftId,
          employeeInstanceId: target.employeeInstanceId,
          employeeName: '产品策划',
          objectId: id(80),
          fileName: 'SKILL.md',
          ...file,
        });
        const item = (
          n: number,
          name: string,
          title: string,
          source: unknown,
          category?: string,
        ) => ({
          id: id(n),
          name,
          description: '用清晰的步骤整理输入并核对交付结果。',
          card: {
            title,
            version: '1.0.0',
            examples: ['检查本周数据和项目摘要'],
            category,
          },
          revision: 1,
          state: 'installed',
          versionId: id(n + 10),
          version: 1,
          source,
          definitionChecksum: checksum,
          compatibility: 'instruction_format_checked',
          businessVerification: 'not_verified',
          bindings: [],
          createdAt: receiptTime,
          updatedAt: receiptTime,
        });
        const fresh = item(
          31,
          'weekly-report-check',
          '周报核对',
          authored(id(1)),
          '文档办公',
        );
        const github = item(32, 'literature-notes', '文献笔记', {
          kind: 'github',
          requestedUrl: 'https://github.com/example/literature-notes',
          owner: 'example',
          repository: 'literature-notes',
          resolvedRef: 'main',
          commitSha: 'b'.repeat(40),
          treeSha: 'c'.repeat(40),
          sourcePath: '',
          fileName: 'literature-notes.zip',
          ...file,
          license: { status: 'unknown' },
        });
        const zip = item(
          33,
          'table-layout',
          '表格整理',
          {
            kind: 'attachment',
            objectId: id(81),
            fileName: 'table-layout.zip',
            ...file,
          },
          '数据分析',
        );
        const fixtureStates = new Map([
          ['office', 'builtin'],
          ['web-research', 'builtin'],
          ['skill-creator', 'builtin'],
          ['doc-coauthoring', 'installed'],
          ['official-document', 'uninstalled'],
          ['alphaear-stock', 'uninstalled'],
          ['brand-topic', 'uninstalled'],
        ]);
        const { skills: fixtureCatalog } = z
          .object({
            skills: z.array(
              OfficialSkillViewSchema.omit({
                state: true,
                revision: true,
                enabledEmployeeIds: true,
              }).strip(),
            ),
          })
          .parse(
            JSON.parse(
              await readFile(
                new URL(
                  '../../../skills/vocational/catalog.json',
                  import.meta.url,
                ),
                'utf8',
              ),
            ),
          );
        const official = fixtureCatalog.flatMap((skill) => {
          const state = fixtureStates.get(skill.name);
          return state
            ? [{ ...skill, state, revision: 1, enabledEmployeeIds: [] }]
            : [];
        });
        await page.route('**/api/v1/me/native-task-queue?*', (route) =>
          route.fulfill({
            json: { tasks: [], activeLimit: 4, nextCursor: null },
          }),
        );
        await page.route(
          '**/api/v1/employee-instances/*/modules?*',
          (route) => {
            const query = new URL(route.request().url()).searchParams;
            const entry = {
              descriptor: brandMediaModule,
              binding: null,
              available: true,
              enabled: false,
            };
            return route.fulfill({
              json:
                query.get('view') === 'vocational'
                  ? {
                      bindings: query
                        .getAll('employeeId')
                        .map((instanceId) => ({ instanceId, entry })),
                    }
                  : { modules: [entry] },
            });
          },
        );
        await page.route('**/api/v1/d-entry/panels/**', async (route) => {
          const url = new URL(route.request().url());
          const employee = {
            instanceId: target.employeeInstanceId,
            canInstall: true,
            personalSkills: [],
            platformSkills: [],
          };
          if (url.pathname.endsWith('/vocational-skills')) {
            if (shelfWorkspaceDenied)
              return route.fulfill({
                status: 403,
                headers: { 'x-allrice-panel-access-loss': 'workspace' },
                json: {},
              });
            if (route.request().method() === 'HEAD')
              return route.fulfill({ status: 204 });
            await route.fulfill({
              json: {
                employee,
                library: [...(stored.has(id(1)) ? [fresh] : []), github, zip],
                official,
              },
            });
          } else if (url.pathname.endsWith('/skills/preview')) {
            githubPreviewRequests++;
            await githubPreviewReply.promise;
            await route.fulfill({ status: 422, json: {} });
          } else if (url.pathname.endsWith('/subagent-plugin')) {
            await route.fulfill({
              json: {
                revision: 0,
                installed: true,
                enabledEmployeeIds: [target.employeeInstanceId, other],
              },
            });
          } else if (url.pathname.endsWith('/modules')) {
            await route.fulfill({
              json: { instanceId: target.employeeInstanceId, modules: [] },
            });
          } else if (url.pathname.endsWith('/skills')) {
            await route.fulfill(
              skillCatalogAvailable
                ? { json: employee }
                : { status: 503, json: {} },
            );
          } else if (url.pathname.includes('/skills/authored/')) {
            const draftId = url.pathname.split('/').at(-1)!;
            const update = draftId === id(2);
            if (route.request().method() === 'POST') {
              const body = route.request().postDataJSON() as {
                enabledEmployeeIds: string[];
              };
              posts.push({ draftId, ...body });
              const status = update ? 'upgraded' : 'installed';
              stored.set(draftId, status);
              await route.fulfill({
                json: {
                  status,
                  skill: { ...fresh, source: authored(draftId) },
                },
              });
            } else {
              await route.fulfill({
                json: {
                  id: draftId,
                  callId: draftId,
                  operation: update ? 'update' : 'install',
                  name: fresh.name,
                  description: '核对周报中的关键数字并列出差异。',
                  card: { ...fresh.card, version: update ? '1.1.0' : '1.0.0' },
                  employeeName: '产品策划',
                  expiresAt: receiptTime,
                  attachmentCount: 1,
                  status: stored.get(draftId) ?? 'pending',
                  employees: [
                    {
                      id: target.employeeInstanceId,
                      name: '产品策划',
                      enabled: update,
                    },
                    { id: other, name: '运营助理', enabled: false },
                  ],
                  ...(update && {
                    previousVersion: '1.0.0',
                    changeSummary: '增加异常记录和报告模板。',
                  }),
                },
              });
            }
          } else await route.fulfill({ status: 404, json: {} });
        });
        await routeManagedAccountEntry(page, host.origin);
        await page.goto(host.origin);
        await page.waitForFunction(() => !!window.__a6Observed);
        expect(
          await page.evaluate(
            async () => (await window.__a6Runtime.started).state,
          ),
        ).toBe('ready');
        const editor = page.locator(
          `[data-conversation-session="${target.nativeSessionId}"] [data-composer-input][contenteditable="true"]`,
        );
        async function send(text: string) {
          await editor.fill(text);
          await page
            .getByRole('button', { name: '发送消息', exact: true })
            .click();
        }
        async function capture(name: string, section: Locator) {
          for (const width of [1440, 390]) {
            await page.setViewportSize({
              width,
              height: width === 1440 ? 900 : 844,
            });
            for (const theme of ['light', 'dark'] as const) {
              await page.evaluate(
                (theme) => window.__a6Observed!.setTheme(theme),
                theme,
              );
              await page.waitForFunction(
                (dark) =>
                  document.body.hasAttribute('data-ds-dark-theme') === dark,
                theme === 'dark',
              );
              await section.scrollIntoViewIfNeeded();
              await page.evaluate(() => document.fonts.ready);
              expect(
                await page.evaluate(() => document.documentElement.scrollWidth),
              ).toBe(width);
              expect((await section.boundingBox())?.width).toBeLessThanOrEqual(
                width,
              );
              await page.screenshot({
                animations: 'disabled',
                path: join(artifacts, `${name}-${width}-${theme}.png`),
              });
            }
          }
          await page.setViewportSize({ width: 1440, height: 900 });
        }
        await send('请把周报核对写成通用技能。');
        const preview = page.getByRole('region', { name: '技能预览' });
        const install = preview.getByRole('button', { name: '确认安装' });
        const expandNewestTurn = async () => {
          const group = page
            .getByRole('button', { name: /^已完成，用时/ })
            .last();
          await group.waitFor();
          if ((await group.getAttribute('aria-expanded')) === 'false')
            await group.click();
          const tool = page
            .getByRole('button', { name: '已调用工具', exact: true })
            .last();
          if (
            (await tool.isVisible()) &&
            (await tool.getAttribute('aria-expanded')) === 'false'
          )
            await tool.click();
        };
        await expandNewestTurn();
        await install.waitFor().catch(async (error: unknown) => {
          await page.screenshot({ path: join(artifacts, 'missing-card.png') });
          await writeFile(
            join(artifacts, 'missing-card.txt'),
            await page.locator('body').innerText(),
          );
          await readFile(
            join(host.root, 'fixture-plugin/authored-model.json'),
          ).then(
            (bytes) => writeFile(join(artifacts, 'authored-model.json'), bytes),
            () => {},
          );
          throw error;
        });
        expect(posts).toEqual([]);
        await preview.getByRole('checkbox', { name: '产品策划' }).check();
        await capture('preview-install', preview);
        await install.click();
        await preview.getByText('已安装', { exact: true }).waitFor();
        expect(posts).toEqual([
          { draftId: id(1), enabledEmployeeIds: [target.employeeInstanceId] },
        ]);
        await send('请升级技能，增加异常检查。');
        await page
          .getByRole('button', { name: /^已完成，用时/ })
          .nth(1)
          .waitFor();
        await expandNewestTurn();
        const upgradeCard = preview.filter({
          has: page.getByRole('button', { name: '确认升级' }),
        });
        const upgrade = upgradeCard.getByRole('button', { name: '确认升级' });
        await upgrade.waitFor();
        await preview.getByText(/增加异常记录和报告模板/).waitFor();
        await upgradeCard.getByRole('checkbox', { name: '运营助理' }).check();
        await capture('preview-upgrade', upgradeCard);
        await upgrade.click();
        await preview.getByText('已升级', { exact: true }).waitFor();
        expect(posts.at(-1)).toEqual({
          draftId: id(2),
          enabledEmployeeIds: [other],
        });

        await page
          .getByRole('button', { name: '职业技能', exact: true })
          .click();
        const shelf = page.getByRole('region', { name: '职业技能' });
        const typeTabs = shelf.getByRole('tablist', { name: '职业技能类型' });
        for (const label of [
          '通用技能 10',
          '应用插件 2',
          '行业能力 0',
          '员工启停 2',
        ])
          await typeTabs
            .getByRole('tab', { name: label, exact: true })
            .waitFor();
        await typeTabs.getByRole('tab', { name: '员工启停 2' }).click();
        const employeeList = shelf.getByRole('tablist', { name: '员工列表' });
        const selectedEmployee = employeeList.getByRole('tab', {
          name: /^产品策划 /,
        });
        const otherEmployee = employeeList.getByRole('tab', {
          name: /^运营助理 /,
        });
        expect(await selectedEmployee.getAttribute('aria-selected')).toBe(
          'true',
        );
        expect(await otherEmployee.getAttribute('aria-selected')).toBe('false');
        const selectedPanel = shelf.getByRole('region', {
          name: '产品策划',
          exact: true,
        });
        for (const group of ['通用技能', '应用插件']) {
          const region = selectedPanel.getByRole('region', {
            name: group,
            exact: true,
          });
          await region.waitFor();
          expect(
            await region
              .getByRole('button', { name: new RegExp(`^${group} `) })
              .getAttribute('aria-expanded'),
          ).toBe('true');
        }
        await expect.poll(() => selectedPanel.innerText()).toContain('插件 1');
        await expect.poll(() => shelf.getByRole('switch').count()).toBe(5);
        expect(
          await shelf
            .getByRole('switch', { name: '产品策划 · 品牌自媒体', exact: true })
            .count(),
        ).toBe(0);
        for (const title of ['周报核对', '文献笔记', '表格整理']) {
          await shelf
            .getByRole('listitem')
            .getByText(title, { exact: true })
            .waitFor();
          await shelf
            .getByRole('switch', { name: `产品策划 · ${title}`, exact: true })
            .waitFor();
        }
        async function expectSelected(selected: boolean, other: boolean) {
          expect(await selectedEmployee.getAttribute('aria-selected')).toBe(
            String(selected),
          );
          expect(await otherEmployee.getAttribute('aria-selected')).toBe(
            String(other),
          );
        }
        await expectSelected(true, false);

        await otherEmployee.click();
        await expectSelected(false, true);
        await typeTabs.getByRole('tab', { name: '通用技能 10' }).click();
        await typeTabs.getByRole('tab', { name: '员工启停 2' }).click();
        await expectSelected(false, true);
        for (const [tab, accent, fill] of [
          [selectedEmployee, 'blue', '#DBE9FB'],
          [otherEmployee, 'orange', '#FBE1CA'],
        ] as const) {
          const avatar = tab.locator(`svg[data-employee-avatar="${accent}"]`);
          expect(await avatar.textContent()).toBe('');
          expect(await avatar.locator('circle').getAttribute('fill')).toBe(
            fill,
          );
          expect((await avatar.boundingBox())?.width).toBe(24);
        }
        await capture('employee-toggles', shelf);

        const skillsToggle = shelf
          .getByRole('region', { name: '通用技能', exact: true })
          .getByRole('button', { name: /^通用技能 / });
        await skillsToggle.click();
        expect(await skillsToggle.getAttribute('aria-expanded')).toBe('false');
        await selectedEmployee.click();
        await expectSelected(true, false);
        expect(await skillsToggle.getAttribute('aria-expanded')).toBe('false');
        await typeTabs.getByRole('tab', { name: '通用技能 10' }).click();
        await typeTabs.getByRole('tab', { name: '员工启停 2' }).click();
        await expectSelected(true, false);
        expect(await skillsToggle.getAttribute('aria-expanded')).toBe('false');
        await skillsToggle.click();
        expect(await skillsToggle.getAttribute('aria-expanded')).toBe('true');
        await typeTabs.getByRole('tab', { name: '应用插件 2' }).click();
        const pluginFilters = shelf.getByRole('tablist', {
          name: '应用插件筛选',
        });
        expect(await pluginFilters.getByRole('tab').allTextContents()).toEqual([
          '已安装 2',
          '全部插件 2',
          '对话能力 2',
        ]);
        expect(
          await pluginFilters
            .getByRole('tab', { name: '全部插件 2', exact: true })
            .getAttribute('aria-selected'),
        ).toBe('true');
        expect(
          await pluginFilters.locator('[data-starts-group]').allTextContents(),
        ).toEqual(['全部插件 2']);
        expect(
          await pluginFilters
            .locator('[data-starts-group]')
            .evaluate(
              (node) => getComputedStyle(node, '::after').borderBlockStartWidth,
            ),
        ).toBe('1px');
        expect(
          await shelf.getByText('品牌自媒体', { exact: true }).count(),
        ).toBe(0);
        expect(await shelf.getByText(/暂时无法读取.*插件/).count()).toBe(0);
        await capture('plugin-filters', shelf);
        await typeTabs.getByRole('tab', { name: '通用技能 10' }).click();
        const filters = shelf.getByRole('tablist', { name: '通用技能筛选' });
        expect(await filters.getByRole('tab').allTextContents()).toEqual([
          '已安装 7',
          '我的添加 3',
          '全部 10',
          '文档办公 3',
          '研究与证据 1',
          '技能与工作法 1',
          '中文写作与公文 1',
          '数据分析 2',
          '市场营销 1',
          '其他技能 1',
        ]);
        expect(
          await filters
            .getByRole('tab', { name: '全部 10', exact: true })
            .getAttribute('aria-selected'),
        ).toBe('true');
        expect(
          await filters.locator('[data-starts-group]').allTextContents(),
        ).toEqual(['全部 10']);
        expect(
          await filters
            .locator('[data-starts-group]')
            .evaluate(
              (node) => getComputedStyle(node, '::after').borderBlockStartWidth,
            ),
        ).toBe('1px');
        await capture('skill-filters', shelf);
        await filters
          .getByRole('tab', { name: '文档办公 3', exact: true })
          .click();
        expect(await shelf.locator('article').count()).toBe(3);
        await shelf
          .getByRole('article', { name: '周报核对', exact: true })
          .waitFor();
        await filters
          .getByRole('tab', { name: '已安装 7', exact: true })
          .click();
        expect(await shelf.locator('article').count()).toBe(7);
        expect(await shelf.getByText('已内置', { exact: true }).count()).toBe(
          3,
        );
        await shelf
          .getByRole('tab', { name: '我的添加 3', exact: true })
          .click()
          .catch(async (error: unknown) => {
            await page.screenshot({
              path: join(artifacts, 'missing-shelf.png'),
            });
            await writeFile(
              join(artifacts, 'missing-shelf.txt'),
              await page.locator('body').innerText(),
            );
            throw error;
          });
        await shelf
          .getByText('AI 员工创作 · 产品策划', { exact: false })
          .waitFor();
        await shelf.getByText('GitHub 导入', { exact: false }).waitFor();
        await shelf.getByText('ZIP 上传', { exact: false }).waitFor();
        expect(await shelf.locator('article').count()).toBe(3);
        const header = shelf.locator('header').first();
        const add = header.getByRole('button', {
          name: '添加技能',
          exact: true,
        });
        await add.waitFor();
        expect(await header.getByRole('button').count()).toBe(1);
        expect(await add.locator('svg').getAttribute('width')).toBe('16');
        await capture('my-additions', shelf);

        await shelf
          .getByRole('button', { name: '查看周报核对详情', exact: true })
          .click();
        const skillDetail = page.getByRole('dialog', {
          name: '周报核对',
          exact: true,
        });
        await skillDetail
          .getByText('通用技能 · AI 员工创作 · 1.0.0', { exact: true })
          .waitFor();
        expect(
          await skillDetail.getByText('怎么操作', { exact: true }).count(),
        ).toBe(0);
        await skillDetail
          .getByRole('button', { name: '关闭', exact: true })
          .click();

        await add.click();
        const sourceDialog = page.getByRole('dialog', {
          name: '添加技能',
          exact: true,
        });
        const sourceTabs = sourceDialog.getByRole('tablist', {
          name: '技能来源',
        });
        const githubTab = sourceTabs.getByRole('tab', { name: 'GitHub 导入' });
        const zipTab = sourceTabs.getByRole('tab', { name: '上传技能包' });
        const employeeTab = sourceTabs.getByRole('tab', { name: '让员工创建' });
        const githubUrl = sourceDialog.getByLabel('GitHub 仓库地址');
        await githubUrl.waitFor();
        expect(await sourceTabs.getByRole('tab').allTextContents()).toEqual([
          'GitHub 导入',
          '上传技能包',
          '让员工创建',
        ]);
        expect(await githubTab.getAttribute('aria-selected')).toBe('true');
        expect(
          await sourceDialog.evaluate(
            (element) => getComputedStyle(element).width,
          ),
        ).toBe('528px');
        expect(await githubUrl.getAttribute('placeholder')).toBe(
          'https://github.com/组织/仓库',
        );
        expect(
          await githubUrl.evaluate(
            (element) => element === document.activeElement,
          ),
        ).toBe(true);
        await capture('add-skill-github', sourceDialog);
        await zipTab.click();
        await sourceDialog
          .getByRole('button', { name: '选择文件', exact: true })
          .waitFor();
        await capture('add-skill-zip', sourceDialog);
        await employeeTab.click();
        await sourceDialog
          .getByRole('button', { name: '去创建', exact: true })
          .waitFor();
        expect(
          await employeeTab.evaluate((tab) => tab.matches(':focus-visible')),
        ).toBe(false);
        await capture('add-skill-employee', sourceDialog);
        await zipTab.click();
        await zipTab.press('ArrowRight');
        expect(await employeeTab.getAttribute('aria-selected')).toBe('true');
        expect(
          await employeeTab.evaluate((tab) => tab.matches(':focus-visible')),
        ).toBe(true);
        await page.keyboard.press('Escape');
        await sourceDialog.waitFor({ state: 'hidden' });
        expect(
          await add.evaluate((element) => element === document.activeElement),
        ).toBe(true);

        await add.click();
        const repository = 'https://github.com/example/literature-notes';
        await githubUrl.fill(repository);
        const githubRead = page.waitForRequest(
          (request) =>
            new URL(request.url()).pathname.endsWith('/skills/preview') &&
            request.method() === 'POST',
        );
        try {
          await sourceDialog
            .getByRole('button', { name: '读取仓库', exact: true })
            .click();
          expect((await githubRead).postDataJSON()).toMatchObject({
            source: { kind: 'github', url: repository },
          });
          await sourceDialog.getByText('正在读取…', { exact: true }).waitFor();
          expect(
            await sourceDialog.evaluate((dialog) =>
              dialog.contains(document.activeElement),
            ),
          ).toBe(true);
        } finally {
          githubPreviewReply.resolve();
        }
        await sourceDialog.getByRole('alert').waitFor();
        await sourceDialog
          .getByRole('button', { name: '取消', exact: true })
          .click();
        await sourceDialog.waitFor({ state: 'hidden' });

        expect(
          await filters
            .getByRole('tab', { name: '我的添加 3', exact: true })
            .getAttribute('aria-selected'),
        ).toBe('true');
        await shelf
          .getByRole('button', { name: '返回聊天', exact: true })
          .click();
        await shelf.waitFor({ state: 'hidden' });
        skillCatalogAvailable = false;
        await staleShelf();
        await page
          .getByRole('button', { name: '职业技能', exact: true })
          .click();
        await add.click();
        await githubUrl.fill(repository);
        await sourceDialog
          .getByRole('button', { name: '读取仓库', exact: true })
          .click();
        await sourceDialog
          .getByText('技能读取失败，请重试。', { exact: true })
          .waitFor();
        expect(githubPreviewRequests).toBe(1);
        expect(promptRequests).toBe(2);
        await employeeTab.click();
        await sourceDialog
          .getByRole('button', { name: '去创建', exact: true })
          .click();
        await shelf.waitFor({ state: 'hidden' });
        await expect
          .poll(async () =>
            (await editor.locator(':scope > p').allTextContents()).join('\n'),
          )
          .toBe(
            '请帮我做一个技能。它要完成的工作是：\n我会提供：\n我希望得到：',
          );
        expect(posts).toHaveLength(2);
        expect(promptRequests).toBe(2);

        skillCatalogAvailable = true;
        await staleShelf();
        github.card.title = fresh.card.title;
        zip.card.title = '周报核对 · @weekly-report-check';
        await page
          .getByRole('button', { name: '职业技能', exact: true })
          .click();
        await typeTabs.getByRole('tab', { name: '员工启停 2' }).click();
        expect(await selectedEmployee.getAttribute('aria-selected')).toBe(
          'true',
        );
        for (const label of [
          '周报核对 · @weekly-report-check（2）',
          '周报核对 · @literature-notes',
          '周报核对 · @weekly-report-check',
        ]) {
          const row = shelf.getByRole('listitem').filter({ hasText: label });
          await row.getByText(label, { exact: true }).waitFor();
          await row
            .getByRole('switch', { name: `产品策划 · ${label}`, exact: true })
            .waitFor();
        }
        expect(
          await typeTabs.getByRole('tab', { name: /^工作流程/ }).count(),
        ).toBe(0);
        shelfWorkspaceDenied = true;
        await staleShelf();
        await typeTabs.getByRole('tab', { name: '通用技能 10' }).click();
        await shelf
          .getByText('当前账号或员工的面板权限已变化。', { exact: true })
          .waitFor();
        expect(await shelf.getByRole('article').count()).toBe(0);
        expect(
          await shelf
            .getByRole('button', { name: '重试', exact: true })
            .count(),
        ).toBe(0);
        await shelf
          .getByRole('button', { name: '返回聊天', exact: true })
          .click();
        await shelf.waitFor({ state: 'hidden' });
        await page
          .getByRole('button', { name: '职业技能', exact: true })
          .click();
        await shelf
          .getByText('当前账号或员工的面板权限已变化。', { exact: true })
          .waitFor();
        expect(await shelf.getByRole('article').count()).toBe(0);
        await shelf
          .getByRole('button', { name: '返回聊天', exact: true })
          .click();
        await shelf.waitFor({ state: 'hidden' });
        const completedTurns = page.getByRole('button', {
          name: /^已完成，用时/,
        });
        const turnsBeforeDelegating = await completedTurns.count();
        await send('把复核交给同事。');
        await completedTurns.nth(turnsBeforeDelegating).waitFor();
        expect(await completedTurns.count()).toBe(turnsBeforeDelegating + 1);
        expect(promptRequests).toBe(3);
        await expandNewestTurn();
        await page
          .getByRole('button', { name: '打开运营助理的会话', exact: true })
          .waitFor();
        await page
          .getByRole('button', { name: /^运营助理 · 团队协作/ })
          .click();
        await page.getByText('同事已完成独立复核。', { exact: true }).waitFor();
        const upgradeTurn = completedTurns.nth(turnsBeforeDelegating - 1);
        if ((await upgradeTurn.getAttribute('aria-expanded')) === 'false')
          await upgradeTurn.click();
        for (const tool of await page
          .getByRole('button', { name: '已调用工具', exact: true })
          .all()) {
          if ((await tool.getAttribute('aria-expanded')) === 'false')
            await tool.click();
        }
        await preview.getByText('已升级', { exact: true }).waitFor();
        // Verify 4.0 Account Workbench upgrades native DSH schedule_create
        // card typography via pure CSS scope (immune to React className
        // rewrites, works in light/dark themes, and cleans up on scope exit).
        const scheduleCardTypography = await page.evaluate(() => {
          const styleTag = document.querySelector(
            'style[data-plugin="@deepseek-ai/dsh-client-ui-schedule"][data-path$="/ScheduleCreateCard.module.css"]',
          );
          const cssText = styleTag?.textContent ?? '';
          const titleClass =
            /\.([A-Za-z0-9_-]+_title)\{/.exec(cssText)?.[1] ?? '';
          const frequencyClass =
            /\.([A-Za-z0-9_-]+_frequency)\{/.exec(cssText)?.[1] ?? '';
          const statusClass =
            /\.([A-Za-z0-9_-]+_status)\{/.exec(cssText)?.[1] ?? '';
          const cardClass =
            /\.([A-Za-z0-9_-]+_card)\{/.exec(cssText)?.[1] ?? '';
          const rowClass = /\.([A-Za-z0-9_-]+_row)\{/.exec(cssText)?.[1] ?? '';
          const leadingClass =
            /\.([A-Za-z0-9_-]+_leading)\{/.exec(cssText)?.[1] ?? '';
          const bodyClass =
            /\.([A-Za-z0-9_-]+_body)\{/.exec(cssText)?.[1] ?? '';

          const hostEl = document.createElement('div');
          hostEl.dataset.tool = 'schedule_create';
          hostEl.className = cardClass;
          const row = document.createElement('div');
          row.className = rowClass;
          const leading = document.createElement('span');
          leading.className = leadingClass;
          const body = document.createElement('span');
          body.className = bodyClass;
          const title = document.createElement('span');
          title.className = titleClass;
          title.textContent = '每日播报';
          const subtitle = document.createElement('span');
          subtitle.className = frequencyClass;
          subtitle.textContent = '已删除';
          body.append(title, subtitle);
          row.append(leading, body);
          hostEl.append(row);
          document.body.append(hostEl);

          const probe = document.createElement('span');
          probe.style.color = 'var(--dsw-alias-label-secondary)';
          document.body.append(probe);

          const measure = () => {
            const ts = getComputedStyle(title);
            const ss = getComputedStyle(subtitle);
            return {
              titleFontSize: ts.fontSize,
              titleLineHeight: ts.lineHeight,
              subtitleFontSize: ss.fontSize,
              subtitleLineHeight: ss.lineHeight,
              subtitleColorMatchesSecondary:
                ss.color === getComputedStyle(probe).color,
            };
          };

          const lightFrequency = measure();
          // Simulate React rewriting className on card and subtitle (.status).
          hostEl.className = cardClass;
          subtitle.className = statusClass || frequencyClass;
          const afterReactRewrite = measure();

          // Switch to dark theme and verify typography + secondary color update.
          const hadDark = document.body.hasAttribute('data-ds-dark-theme');
          document.body.setAttribute('data-ds-dark-theme', '');
          const darkTheme = measure();
          if (!hadDark) document.body.removeAttribute('data-ds-dark-theme');

          // Remove the scheduleCardScope class to confirm clean unmount revert.
          subtitle.className = frequencyClass;
          const scopeClasses = [...document.body.classList];
          document.body.className = '';
          const afterUnmount = measure();
          document.body.classList.add(...scopeClasses);

          hostEl.remove();
          probe.remove();
          return {
            hasNativeStyleTag: Boolean(
              styleTag && titleClass && frequencyClass,
            ),
            lightFrequency,
            afterReactRewrite,
            darkTheme,
            afterUnmount,
          };
        });
        expect(scheduleCardTypography.hasNativeStyleTag).toBe(true);
        for (const sample of [
          scheduleCardTypography.lightFrequency,
          scheduleCardTypography.afterReactRewrite,
          scheduleCardTypography.darkTheme,
        ]) {
          expect(sample).toEqual({
            titleFontSize: '14px',
            titleLineHeight: '20px',
            subtitleFontSize: '12px',
            subtitleLineHeight: '18px',
            subtitleColorMatchesSecondary: true,
          });
        }
        expect(scheduleCardTypography.afterUnmount.titleFontSize).toBe('13px');
        expect(scheduleCardTypography.afterUnmount.subtitleFontSize).toBe(
          '10px',
        );
        expect(posts).toHaveLength(2);
        console.info('Authored Skill screenshots ' + artifacts);
        await writeFile(
          join(artifacts, 'BROWSER.json'),
          JSON.stringify({
            chromium: browser.version(),
            dpr: 1,
            headless: true,
          }) + '\n',
        );
      } finally {
        try {
          await browser.close();
        } finally {
          await host.close();
        }
      }
    },
  );
});

suite.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'A8 managed account transport with the pinned DSH and PostgreSQL',
  () => {
    const brandMediaBenchmark =
      process.env.ALLRICE_RUN_BRAND_MEDIA_BENCHMARK === '1';
    const runAccountFixture =
      (
        selectedScenario?:
          | 'cold-draft'
          | 'market-native-session'
          | 'appearance-no-storage'
          | 'settings-lifetime'
          | 'automations-navigation'
          | 'composer-parity'
          | 'draft-native-menus'
          | 'composer-handoff-overlay'
          | 'composer-handoff-classic'
          | 'timeout'
          | 'background'
          | 'root'
          | 'root-edited'
          | 'root-next-rejected'
          | 'tabs'
          | 'tabs-rejected'
          | 'tabs-rejected-retry'
          | 'retired'
          | 'renew'
          | 'renew-plus'
          | 'renew-other-employee'
          | 'renew-other-published'
          | 'legacy-draft-handoff'
          | 'old-version-withdrawal'
          | 'early-native-send'
          | 'early-native-history'
          | 'early-native-publication-retry'
          | 'early-native-publication-reload'
          | 'early-native-publication-unavailable'
          | 'employee'
          | 'login',
      ) =>
      async ({ onTestFinished }: TestContext) => {
        let hostOpening: ReturnType<typeof startInstalledProfile> | undefined;
        let browserOpening: ReturnType<typeof chromium.launch> | undefined;
        let databaseOpening:
          ReturnType<typeof createRuntimeFixtureDatabase> | undefined;
        let carrierOpening:
          | ReturnType<ReturnType<typeof createProductionAccountCarrier>>
          | undefined;
        let secondCarrierOpening: typeof carrierOpening;
        let webListening: Promise<void> | undefined;
        let workerListening: Promise<void> | undefined;
        const listener = createServer();
        const workerListener = createServer();
        const lifetime = new AbortController();
        const serverSockets = new Set<Socket>();
        for (const server of [listener, workerListener]) {
          server.on('connection', (socket) => {
            if (lifetime.signal.aborted) {
              socket.destroy();
              return;
            }
            serverSockets.add(socket);
            socket.once('close', () => serverSockets.delete(socket));
          });
        }
        let gateway: ReturnType<typeof createDEntryNativeGateway> | undefined;
        let worker:
          ReturnType<typeof createDEntryAccountWorkbenchHandlers> | undefined;
        let databaseMock: { mockRestore(): void } | undefined;
        let mcpDatabaseMock: { mockRestore(): void } | undefined;
        let storageMock: { mockRestore(): void } | undefined;
        let brandAi:
          Awaited<ReturnType<typeof openBrandMediaAiBrowserRunner>> | undefined;
        let benchmarkOwner:
          Awaited<ReturnType<typeof openBrandMediaBenchmarkOwner>> | undefined;
        let taskRuntime:
          ReturnType<typeof createAccountTaskRuntime> | undefined;
        let modelCarrier:
          | Awaited<
              ReturnType<ReturnType<typeof createProductionAccountCarrier>>
            >
          | undefined;
        const assertOpen = () => lifetime.signal.throwIfAborted();
        const closeAcquired = <T>(
          opening: Promise<T> | undefined,
          dispose: (resource: T) => Promise<unknown>,
        ) => opening?.then(dispose, () => {});
        const allowReconnect = Promise.withResolvers<void>();
        const bodyFinished = Promise.withResolvers<void>();
        let bodyExited = false;
        const databaseShutdown = new AbortController();
        const webRequests = new Set<Promise<void>>();
        const fixtureEnded = Promise.withResolvers<never>();
        void fixtureEnded.promise.catch(() => {});
        const whileFixtureOpen = <T>(pending: Promise<T>) =>
          Promise.race([pending, fixtureEnded.promise]);
        const listen = (server: typeof listener) =>
          new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => {
              server.off('error', reject);
              resolve();
            });
          });
        async function closeListener(
          server: typeof listener,
          listening: Promise<void> | undefined,
        ) {
          await listening?.catch(() => {});
          if (server.listening)
            await new Promise<void>((resolve, reject) => {
              server.close((error) => (error ? reject(error) : resolve()));
            });
        }
        let cleanup: Promise<void> | undefined;
        const close = () =>
          (cleanup ??= (async () => {
            allowReconnect.resolve();
            const reason = Error('Account browser fixture closed');
            lifetime.abort(reason);
            fixtureEnded.reject(reason);
            if (!bodyExited) databaseShutdown.abort(reason);
            const webClosed = closeListener(listener, webListening);
            const workerClosed = closeListener(workerListener, workerListening);
            for (const socket of serverSockets) socket.destroy();
            try {
              const network = await Promise.allSettled([
                closeAcquired(browserOpening, (browser) => browser.close()),
                closeAcquired(carrierOpening, (carrier) => carrier.close()),
                closeAcquired(secondCarrierOpening, (carrier) =>
                  carrier.close(),
                ),
                gateway?.close(),
                worker?.close(),
                webClosed,
                workerClosed,
              ]);
              const errors = network.flatMap((result) =>
                result.status === 'rejected' ? [result.reason] : [],
              );
              if (errors.length)
                throw new AggregateError(
                  errors,
                  'Account browser fixture close',
                );
            } finally {
              try {
                await closeAcquired(hostOpening, (host) => host.close());
              } finally {
                try {
                  await brandAi?.close();
                  await taskRuntime?.close();
                } finally {
                  // Closing a socket does not join its async request handler.
                  await bodyFinished.promise;
                  await Promise.allSettled([...webRequests]);
                  try {
                    try {
                      await benchmarkOwner?.close();
                    } finally {
                      await closeDEntryAuthorityFeeds();
                    }
                  } finally {
                    try {
                      await closeAcquired(databaseOpening, (database) =>
                        database.close(),
                      );
                    } finally {
                      vi.unstubAllEnvs();
                      storageMock?.mockRestore();
                      mcpDatabaseMock?.mockRestore();
                      databaseMock?.mockRestore();
                    }
                  }
                }
              }
            }
          })());
        // Vitest can stop awaiting the test body before its finally runs.
        onTestFinished(close);
        try {
          const host = await (hostOpening = startInstalledProfile(
            new URL('./fixtures/account-workbench-client.js', import.meta.url),
            {
              stockLayout: true,
              hostFixture: {
                source: new URL(
                  './fixtures/account-workbench-host.js',
                  import.meta.url,
                ),
                patch: [
                  ...(selectedScenario === 'draft-native-menus'
                    ? [
                        {
                          id: 'composition-test-fixture',
                          config: { firstPromptDraftSkill: true },
                        },
                      ]
                    : []),
                  ...(selectedScenario?.startsWith('composer-handoff-')
                    ? [
                        {
                          id: 'composition-test-fixture',
                          config: { composerGeometry: true },
                        },
                      ]
                    : []),
                  ...accountNativeProfileRestrictions.filter(
                    (entry) =>
                      'insert' in entry ||
                      entry.id === 'cordis-client-runner' ||
                      entry.id === 'ui-cordis',
                  ),
                  {
                    id: 'agent-default-model',
                    config: {
                      provider: 'openai-codex',
                      model: 'gpt-6.2-sol',
                    },
                  },
                ],
              },
            },
          ));
          assertOpen();
          const { roots } = await vi.waitFor(
            async () =>
              receipt.parse(
                JSON.parse(
                  await readFile(
                    join(host.root, 'fixture-plugin', 'account-workbench.json'),
                    'utf8',
                  ),
                ),
              ),
            { timeout: 15000 },
          );
          assertOpen();
          const browser = await (browserOpening = chromium.launch({
            headless: true,
            executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
            ...(selectedScenario === 'composer-handoff-overlay' && {
              args: ['--enable-features=OverlayScrollbar'],
              ignoreDefaultArgs: ['--hide-scrollbars'],
            }),
          }));
          assertOpen();
          const browserOptions = {
            viewport: { width: 1440, height: 900 },
            colorScheme: 'light',
            reducedMotion: 'reduce',
            acceptDownloads: true,
            timezoneId: 'UTC',
          } as const;
          const page =
            !selectedScenario ||
            selectedScenario.startsWith('tabs') ||
            selectedScenario === 'legacy-draft-handoff'
              ? await (await browser.newContext(browserOptions)).newPage()
              : await browser.newPage(browserOptions);
          // rc.2 has a rename shortcut for Windows Web, but no Linux Web
          // binding. Use the same supported platform on every test runner.
          await page.addInitScript(() => {
            Object.defineProperty(navigator, 'platform', { value: 'Win32' });
          });
          page.setDefaultTimeout(7000);
          await page.goto(host.authUrl);
          const proceed = page.getByRole('button', {
            name: /^(Continue|继续)$/,
          });
          if (await proceed.isVisible()) await proceed.click();
          const index = await (await page.request.get(host.origin)).text();
          const graph = JSON.parse(
            index.match(
              /<script>globalThis\["__DSH_BOOT__"\] = ([^<]+)<\/script>/,
            )![1]!,
          );
          const remote = index.match(
            /<script>globalThis\["__DSH_REMOTE_ACCESS__"\] = ([^<]+)<\/script>/,
          );
          const injections = [...bootInjections(graph)];
          if (remote)
            injections.push({
              kind: 'global',
              name: '__DSH_REMOTE_ACCESS__',
              value: JSON.parse(remote[1]!),
            });
          const cookies = (await page.context().cookies(host.origin))
            .map(({ name, value }) => name + '=' + value)
            .join('; ');
          const nativeConnect = createRequire(
            new URL('../../../apps/web/package.json', import.meta.url),
          )('ws');
          let wire: InstanceType<typeof nativeConnect> | undefined;
          let authorityStatus = 200;
          let holdReconnect = false;
          const exchanges: string[] = [];
          const nativeEventFrames: unknown[] = [];
          const browserEventFrames: unknown[] = [];
          const directoryWatchErrors: string[] = [];
          let terminalOutput = '';
          const terminalClosed = Promise.withResolvers<void>();
          assertOpen();
          await (webListening = listen(listener));
          assertOpen();
          const port = (listener.address() as AddressInfo).port;
          const origin = 'http://localhost:' + port;
          const idlePath = '/__account-fixture-idle';
          await (workerListening = listen(workerListener));
          assertOpen();
          const workerAddress =
            '127.0.0.1:' + (workerListener.address() as AddressInfo).port;
          gateway = createDEntryNativeGateway({
            port,
            probe: async () => {
              exchanges.push('web admission');
              if (holdReconnect) await allowReconnect.promise;
              return new Response(null, { status: 204 });
            },
            connect: (target, options) => {
              const workerSocket = new nativeConnect(
                'ws://' + workerAddress + target.pathname + target.search,
                options,
              );
              workerSocket.on('open', () => exchanges.push('worker open'));
              workerSocket.on('error', (error: Error) =>
                exchanges.push(error.message),
              );
              workerSocket.on(
                'unexpected-response',
                (_request: unknown, response: { statusCode: number }) =>
                  exchanges.push('worker HTTP ' + response.statusCode),
              );
              return workerSocket;
            },
          });
          const relay = gateway;
          listener.on('upgrade', (request, socket, head) => {
            exchanges.push(
              'web upgrade · cookie ' + Boolean(request.headers.cookie),
            );
            void relay.upgrade(request, socket, head);
          });
          assertOpen();
          const isolated = await (databaseOpening =
            createRuntimeFixtureDatabase({
              ownSchemaOnly: true,
              signal: databaseShutdown.signal,
            }));
          assertOpen();
          const db = isolated.db;
          expect(
            await db`
            select e.extname, n.nspname as schema
            from pg_extension e join pg_namespace n on n.oid = e.extnamespace
            where e.extname in ('vector', 'pg_trgm') order by e.extname
          `,
          ).toEqual([
            { extname: 'pg_trgm', schema: 'public' },
            { extname: 'vector', schema: 'public' },
          ]);
          assertOpen();
          storageMock = vi
            .spyOn(storage, 'getStorageAdapter')
            .mockReturnValue(runtimeFixtureStorage(db));
          vi.stubEnv('DATABASE_URL', process.env.ALLRICE_TEST_DATABASE_URL);
          vi.stubEnv(
            'ALLRICE_STORAGE_SIGNING_SECRET',
            randomUUID() + randomUUID(),
          );
          databaseMock = vi.spyOn(database, 'getDatabase').mockReturnValue(db);
          mcpDatabaseMock = vi
            .spyOn(mcpDatabase, 'mcpDatabase')
            .mockReturnValue(db);
          const {
            configuration: { connectionId },
          } = await readPlatformModelSettings(db);
          await db`update allrice_model_connections set status='ready' where id=${connectionId}`;
          const seeded = await db`
            update allrice_model_catalog_entries m set default_reasoning_effort='medium'
            from allrice_model_connections c
            where c.id=${connectionId} and c.provider_id=m.provider_id and m.model='gpt-6.2-sol'
            returning m.reasoning_efforts
          `;
          expect(seeded).toEqual([
            { reasoning_efforts: ['low', 'medium', 'high', 'xhigh'] },
          ]);
          await db`update allrice_model_catalog_entries set enabled=false where model='gpt-6-luna'`;
          const tenant = await createRunAuthorityFixture(db, {
            configure: false,
          });
          assertOpen();
          const {
            org: organizationId,
            user: viewerId,
            workspace: workspaceId,
          } = tenant;
          const vmId = randomUUID();
          const vmInstanceId = randomUUID();
          const login = await createSession(viewerId);
          const context = await authenticateSession(login.token, {
            organizationId,
            workspaceId,
          });
          if (!context) throw Error('Missing queue fixture login');
          await db`insert into allrice_settings(scope_type,key,value)
          values ('system',${dEntryReleasePolicyKey},${db.json({
            revision: randomUUID(),
            defaultGeneration: '3.x',
            selections: [{ organizationId, personId: viewerId }],
          })})`;
          await db`insert into person_virtual_machines
            (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt,verified_web_slot_capacity)
            values (${viewerId},${vmId},${organizationId},'running','warm',true,${vmInstanceId},1,'{}',20)`;
          const directory = {
            revision: 1,
            workspace: {
              organizationId,
              viewerId,
              workspaceId,
              employees: [],
              sessions: [],
            },
            roots: [],
          } as AccountDirectory;
          for (const native of roots) {
            const name = native.employee === 'a' ? '产品策划' : '数据分析';
            const employee = await createEmployeeInstance(context, {
              expectedOwnerId: viewerId,
              workspaceId,
              requestId: randomUUID(),
              profile: {
                name,
                ...(native.employee === 'b' && {
                  appearance: { accentColor: 'teal' as const },
                }),
              },
            });
            const employeeInstanceId = employee.id;
            const version = {
              id: employee.source.employeeVersionId,
              manifest: { name, appearance: employee.profile.appearance },
            };
            directory.workspace.employees.push({
              id: employeeInstanceId,
              instanceId: employeeInstanceId,
              employeeId: employeeInstanceId,
              isDefault: native.employee === 'a',
              currentVersion: version,
              versions: [version],
            });
            const { id: threadId } = await createChatSession(
              context,
              {
                workspaceId,
                employeeInstanceId,
                title: name,
              },
              { executionGeneration: '4.0' },
            );
            if (native.employee === 'b')
              await db.begin(async (tx) => {
                const [assignment] = await tx<{ employee_id: string }[]>`
                  select a.employee_id from allrice_chat_sessions t
                  join allrice_employee_assignments a on t.employee_assignment_id=a.id
                  where t.id=${threadId}`;
                const policy =
                  await tx`insert into allrice_employee_model_policies
                  (employee_id, organization_id, workspace_id, connection_id,
                    model_catalog_entry_id, reasoning_effort, updated_by,
                    fallback_policy, fallback_targets, fallback_on)
                  select ${assignment!.employee_id}, ${organizationId}, ${workspaceId},
                    c.id, m.id, 'high', ${viewerId}, 'explicit',
                    jsonb_build_array(jsonb_build_object('connectionId', c.id,
                      'modelCatalogEntryId', fallback.id, 'reasoningEffort', 'high')),
                    '["timeout"]'::jsonb
                  from allrice_model_connections c
                  join allrice_model_catalog_entries m
                    on c.provider_id=m.provider_id and m.model='gpt-6.2-sol'
                  join allrice_model_catalog_entries fallback
                    on c.provider_id=fallback.provider_id and fallback.model='gpt-6.1-sol'
                  where c.id=${connectionId}
                  returning employee_id`;
                expect(policy).toHaveLength(1);
              });
            const target = {
              organizationId,
              workspaceId,
              personId: viewerId,
              employeeInstanceId,
              threadId,
              vmId,
              nativeWorkspaceId: native.nativeWorkspaceId,
              cwd: '/work/employees/' + employeeInstanceId,
            };
            const preset = {
              agentPreset: dEntryEmployeeAgentPresetId(
                employeeInstanceId,
                employee.revision,
                version.id,
              ),
              employeeRevision: employee.revision,
              employeeVersionId: version.id,
            };
            // The isolated rc.2 fixture has already created the native IDs.
            const claim = await db.begin(async (tx) => {
              const profile = await readLockedPersonVmEmployeeInstructions(tx, {
                employeeInstanceId,
                employeeVersionId: version.id,
              });
              return claimDEntryEmployeeSessionRoot(tx, target, {
                ...preset,
                instructions: renderEmployeeInstructions(profile),
              });
            });
            expect(claim).toBeTruthy();
            await db.begin((tx) =>
              pinDEntryEmployeeSession(tx, {
                ...target,
                nativeSessionId: native.nativeSessionId,
                parentNativeSessionId: null,
                preset,
              }),
            );
            directory.workspace.sessions.push({
              id: threadId,
              ownerId: viewerId,
              title: version.manifest.name,
              employeeAssignmentId: employeeInstanceId,
              employeeInstanceId,
              employeeVersionId: version.id,
              visibility: 'private',
              archivedAt: null,
              updatedAt: '2026-11-30T06:00:00Z',
            });
            directory.roots.push({
              nativeSessionId: native.nativeSessionId,
              nativeWorkspaceId: native.nativeWorkspaceId,
              organizationId,
              personId: viewerId,
              vmId,
              workspaceId,
              employeeInstanceId,
              threadId,
            });
          }
          const newEmployeeName = '尚无会话的员工';
          const newEmployee =
            selectedScenario === 'cold-draft'
              ? await createEmployeeInstance(context, {
                  expectedOwnerId: viewerId,
                  workspaceId,
                  requestId: randomUUID(),
                  profile: { name: newEmployeeName },
                })
              : undefined;
          if (newEmployee) {
            const version = {
              id: newEmployee.source.employeeVersionId,
              manifest: { name: newEmployeeName },
            };
            directory.workspace.employees.push({
              id: newEmployee.id,
              instanceId: newEmployee.id,
              employeeId: newEmployee.id,
              isDefault: false,
              currentVersion: version,
              versions: [version],
            });
          }
          const archivedEmployeeName = '已归档测试员工';
          const archivedEmployee = await createEmployeeInstance(context, {
            expectedOwnerId: viewerId,
            workspaceId,
            requestId: randomUUID(),
            profile: { name: archivedEmployeeName },
          });
          const archiveReceipt = await changeEmployeeInstanceLifecycle(
            context,
            archivedEmployee.id,
            {
              operation: 'archive',
              workspaceId,
              requestId: randomUUID(),
              expectedRevision: archivedEmployee.revision,
            },
          );
          expect(archiveReceipt.archivedAt).toBeTruthy();
          const { threadId, employeeInstanceId } = directory.roots[0]!;
          const jobId = randomUUID();
          const hostKey = {
            organizationId,
            personId: viewerId,
            vmId,
            instanceId: vmInstanceId,
            leaseEpoch: 1,
            generation: randomUUID(),
          };
          await db`insert into allrice_d_entry_account_hosts
            (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
            values (${viewerId},${organizationId},${vmId},${hostKey.instanceId},1,${hostKey.generation},'running',${jobId},clock_timestamp())`;
          const gate = createDEntryCutoverGateStore(db);
          const plan = {
            cutoverId: randomUUID(),
            generation: '41',
            fence: randomUUID(),
            plan: 'b'.repeat(64),
          };
          const signed = 'c'.repeat(64);
          await gate.freeze(plan);
          await gate.openOnce(plan, signed, async () => signed);
          const accountStore = createDEntryAccountHostStore(db, undefined, {
            requireCutover: true,
          });
          const taskQueue = createDEntryTaskQueue(db, accountStore, {
            requireCutover: true,
          });
          await taskQueue.configureAccount(viewerId, 1);
          const address = (nativeSessionId: string) => ({
            organizationId,
            personId: viewerId,
            vmId,
            nativeSessionId,
          });
          const active = lifetime.signal;
          const mentionScope = { workspaceId, employeeInstanceId, threadId };
          const readMentionDirectory = () =>
            readDEntryAccountDirectory(context, mentionScope, vmId, active, {
              allowArchivedAnchor: true,
            });
          const workspaceRoles = await db<
            { id: string; role: 'admin' | 'member' | 'viewer' }[]
          >`select id,role from allrice_memberships where user_id=${viewerId}
            and organization_id=${organizationId} and active`;
          expect(workspaceRoles.length).toBeGreaterThan(0);
          try {
            await db`update allrice_memberships set role='viewer'
              where id in ${db(workspaceRoles.map(({ id }) => id))}`;
            expect((await readMentionDirectory()).workspace.writable).toBe(
              false,
            );
          } finally {
            await db.begin(async (tx) => {
              for (const { id, role } of workspaceRoles)
                await tx`update allrice_memberships set role=${role} where id=${id}`;
            });
          }
          const mentionWorkspace = (await readMentionDirectory()).workspace;
          expect(
            mentionWorkspace.employees
              .map(({ instanceId }) => instanceId)
              .sort(),
          ).toEqual(
            directory.workspace.employees
              .map(({ instanceId }) => instanceId)
              .sort(),
          );
          expect(
            mentionWorkspace.employees.some(
              ({ instanceId }) => instanceId === archivedEmployee.id,
            ),
          ).toBe(false);
          directory.workspace.writable = mentionWorkspace.writable;
          expect(directory.workspace.writable).toBe(true);
          await taskQueue.enqueuePrompt(
            context,
            address(directory.roots[0]!.nativeSessionId),
            { requestId: randomUUID(), input: {} },
            active,
          );
          // Seed one in-flight A task, so any B prompt must wait and can be cancelled before dispatch.
          const reserved = (await taskQueue.reserve(hostKey))!;
          const armed = (await taskQueue.arm(hostKey, reserved, 'dispatch'))!;
          await taskQueue.accepted(hostKey, armed, {
            kind: 'accepted',
            executionId: armed.id,
            attemptId: armed.attempt!.attemptId,
            receiptId: randomUUID(),
            messageId: armed.attempt!.attemptId,
            cursor: 1,
          });
          const pendingB = directory.roots[1]!;
          let attachmentStage = 'before-authority';
          let nativeAttachmentResponse:
            { status: number; error?: unknown } | undefined;
          const queued = await taskQueue.enqueuePrompt(
            context,
            address(pendingB.nativeSessionId),
            { requestId: randomUUID(), input: {} },
            active,
          );
          const unexpected = vi.fn(async () => {
            throw Error('An occupied account must not dispatch this fixture');
          });
          const observed = new Map<string, Set<string | undefined>>();
          async function authorizeFixturePrompt(
            next: typeof context,
            sessionId: string,
          ) {
            if (next.sessionId !== context.sessionId)
              throw Error('Mismatched browser login');
            const origin = await readDEntryEmployeeSessionOrigin(
              address(sessionId),
              db,
            );
            if (!origin) throw Error('Missing fixture origin');
            return origin.binding;
          }
          assertOpen();
          const runtime = (taskRuntime = createAccountTaskRuntime({
            host: hostKey,
            lifetime: active,
            store: accountStore,
            authorizePrompt: authorizeFixturePrompt,
            businessProof: {
              assertSource: unexpected,
              assertBuiltinModule: unexpected,
              assertScheduleAdmission: unexpected,
            },
            ports: {
              sessionAuthority: { dispatch: unexpected },
              sessionNative: {
                ensurePreset: unexpected,
                create: unexpected,
                inspect: unexpected,
                selectBlankPreset: unexpected,
              },
              recoveryAuthority: { withCurrent: unexpected },
              nativeInbox: {
                send: unexpected,
                async observe(task) {
                  // The headless authority may observe the existing A attempt,
                  // but neither task queued by B may dispatch or be observed.
                  const attempts = observed.get(task.id) ?? new Set();
                  attempts.add(task.attempt?.attemptId);
                  observed.set(task.id, attempts);
                  return { kind: 'unknown' };
                },
                resume: unexpected,
              },
            },
          }));
          let taskForBrowserRpc = runtime;
          const stamp = 'a'.repeat(64);
          const state = {
            loginSessionId: context.sessionId,
            assets: {
              root: '/_next/static/dsh-profile/' + stamp + '/',
              bundles: [],
            },
            bootstrap: accountBootstrapSchema.parse({
              accountId: randomUUID(),
              vmId,
              initial: { threadId, employeeInstanceId, workspaceId },
              directory,
              profile: { manifestSha256: stamp, graph, injections },
            }),
          };
          const token = login.token;
          await page
            .context()
            .addCookies([
              { name: 'allrice_session', value: token, url: origin },
            ]);
          vi.stubEnv('ALLRICE_WORKER_INTERNAL_URL', 'http://' + workerAddress);
          const revoked = new AbortController();
          const heldAppearance: {
            current?: {
              loginId: string;
              acquired: () => void;
              release: Promise<void>;
            };
          } = {};
          const guestStatuses: { method: string; status: number }[] = [];
          const guestSettingsFaults: { code?: string; message: string }[] = [];
          async function guestRpc(method: string, args: object) {
            const rpcId = randomUUID();
            const result = await fetch(host.origin + '/api/' + method, {
              method: 'POST',
              body: JSON.stringify({
                type: 'client-request',
                rpcId,
                method,
                payload: { args },
              }),
              headers: {
                origin: host.origin,
                cookie: cookies,
                'content-type': 'application/json',
              },
              signal: active,
            }).catch((error: unknown) => {
              if (method === 'settings/describe' && error instanceof Error)
                guestSettingsFaults.push({
                  message:
                    error.message.split('\n', 1)[0]?.slice(0, 160) ??
                    error.name,
                });
              throw error;
            });
            guestStatuses.push({ method, status: result.status });
            expect(result.status).toBe(200);
            const response = await result.json();
            if (method === 'settings/describe' && response.result?.ok === false)
              guestSettingsFaults.push({
                code: String(response.result.error?.code),
                message: String(response.result.error?.message).slice(0, 160),
              });
            expect(response).toMatchObject({
              type: 'server-response',
              rpcId,
              result: { ok: true },
            });
            return response.result.value;
          }
          const guestSessions = async () =>
            z
              .object({ items: z.array(z.object({ sessionId: z.string() })) })
              .parse(await guestRpc('session/list', { _request: {} }))
              .items.map(({ sessionId }) => sessionId)
              .sort();
          const originalGuestSessions = await guestSessions();
          let pendingNativeTitle:
            | {
                sessionId: string;
                received(title: string): void;
                release: Promise<void>;
              }
            | undefined;
          function holdNativeTitle(sessionId: string, title: unknown) {
            const pending = pendingNativeTitle;
            if (
              pending?.sessionId === sessionId &&
              typeof title === 'string' &&
              title.trim() &&
              title !== dEntryNewSessionTitle
            ) {
              pending.received(title);
              return whileFixtureOpen(pending.release);
            }
          }
          const nativeRpcProbe = new AsyncLocalStorage<
            DEntryPageNativeCall[]
          >();
          const sendNativeRpc = vi.fn(
            async (
              call: DEntryPageNativeCall,
              signal: AbortSignal,
            ): Promise<DEntryPageNativeResult> => {
              nativeRpcProbe.getStore()?.push(call);
              signal.throwIfAborted();
              const value = await guestRpc(call.endpoint, call.args);
              const target = pendingNativeTitle?.sessionId;
              if (call.endpoint === 'session/list' && target) {
                const row = value.items.find(
                  ({ sessionId }: { sessionId: string }) =>
                    sessionId === target,
                );
                await holdNativeTitle(
                  target,
                  row?.projections?.values?.title ?? row?.title,
                );
                signal.throwIfAborted();
              }
              return {
                kind: 'page',
                endpoint: call.endpoint,
                value,
                attachments: [],
              };
            },
          );
          let emitScheduleChange: (() => void) | undefined;
          let scheduledTasks: Array<{
            id: string;
            target: { kind: 'session'; sessionId: string };
            involvedSessionIds: string[];
            title: string;
            prompt: string;
            kind: 'rrule';
            rrule: string;
            scheduledAt: string;
            status: 'active' | 'ended';
          }> = [];
          let emitNativeStatus:
            ((sessionId: string, running: boolean) => void) | undefined;
          async function* streamNative(
            call: { scopeId: string; endpoint: string; args: unknown },
            signal: AbortSignal,
          ) {
            const native = new nativeConnect(
              host.origin.replace('http:', 'ws:') + '/api/remote.mux',
              {
                headers: { cookie: cookies, origin: host.origin },
              },
            );
            const streamId = randomUUID();
            try {
              const replies = on(native, 'message', {
                signal,
                close: ['close'],
              });
              await once(native, 'open', { signal });
              native.send(
                JSON.stringify({
                  type: 'open',
                  streamId,
                  endpoint: call.endpoint,
                  payload: { args: call.args },
                }),
              );
              for await (const [bytes] of replies) {
                const frame = JSON.parse(bytes.toString('utf8'));
                if (frame.streamId !== streamId) continue;
                if (frame.type === 'error')
                  throw Error('Native fixture stream denied');
                if (frame.type === 'end') return;
                if (frame.type === 'item') {
                  const value = frame.value;
                  const target = pendingNativeTitle?.sessionId;
                  if (target && call.endpoint === 'session/control') {
                    if (value.type === 'projection') {
                      const title = dEntryProjectionChanges
                        .parse(value.changes)
                        .find(({ key }) => key === 'title');
                      if (title)
                        await holdNativeTitle(value.sessionId, title.val);
                    }
                    if (value.type === 'baseline')
                      await holdNativeTitle(
                        target,
                        value.value.projections[target]?.values.title,
                      );
                    signal.throwIfAborted();
                  }
                  if (
                    call.endpoint === '$events' &&
                    frame.value.type === 'ready'
                  ) {
                    nativeEventFrames.push(frame.value);
                    const emit = (event: string, args: unknown[]) => {
                      native.emit(
                        'message',
                        Buffer.from(
                          JSON.stringify({
                            type: 'item',
                            streamId,
                            value: { type: 'emit', event, args },
                          }),
                        ),
                      );
                    };
                    emitNativeStatus = (sessionId, running) =>
                      emit('api-session/status', [sessionId, running]);
                    emitScheduleChange = () => emit('schedule/changed', []);
                  }
                  yield { scopeId: call.scopeId, value: frame.value };
                }
              }
            } finally {
              if (native.readyState === nativeConnect.CONNECTING)
                native.once('error', () => {});
              native.terminate();
            }
          }
          type NativeOpen = Parameters<
            typeof createProductionAccountCarrier
          >[0];
          // Use the actual carrier and database authority with the fixture's
          // published artifact and authenticated rc.2 Guest transport.
          const seal = vi
            .spyOn(releasedProfile, 'readWorkerEmployeeWebSeal')
            .mockResolvedValue({
              directory: host.root,
              manifestSha256: stamp,
            });
          const published = vi
            .spyOn(releasedProfile, 'holdReleasedProfile')
            .mockResolvedValue({
              ...state.bootstrap.profile,
              revoked: revoked.signal,
              assertCurrent: async (signal) => signal.throwIfAborted(),
              readReference: async () => {
                throw Error('Unexpected fixture bundle read');
              },
              readStatic: async () => {
                throw Error('Unexpected fixture asset read');
              },
            });
          let holdTeamRenewal:
            { until: Promise<void>; sessionId: string } | undefined;
          let holdVocationalCatalog: Promise<void> | undefined;
          const guideBrandStreamPath = `/api/v1/d-entry/panels/${employeeInstanceId}/brand-media/workspace/events`;
          let guideBrandStreamStatus: 200 | 503 | undefined;
          type GuideDirectoryReply = { status: number; body: string };
          let guideDirectory:
            | {
                path: string;
                started: () => void;
                resume: Promise<GuideDirectoryReply | undefined>;
              }
            | undefined;
          function holdGuideDirectory(
            employeeId: string,
            type: 'modules' | 'brand-installation' = 'modules',
          ) {
            const requested = Promise.withResolvers<void>();
            const response = Promise.withResolvers<
              GuideDirectoryReply | undefined
            >();
            const held = {
              path:
                type === 'brand-installation'
                  ? `/api/v1/employee-instances/${employeeId}/modules`
                  : `/api/v1/d-entry/panels/${employeeId}/${type}`,
              started: requested.resolve,
              resume: response.promise,
            };
            guideDirectory = held;
            return {
              get requested() {
                return waitForAccountFixture(
                  `the held ${type} request`,
                  whileFixtureOpen(requested.promise),
                );
              },
              release(reply?: GuideDirectoryReply) {
                if (guideDirectory === held) guideDirectory = undefined;
                response.resolve(reply);
              },
            };
          }
          let offerOfficialApi = true;
          const modelSelection = {
            connectionId,
            openAiSolHigh: () => offerOfficialApi,
          };
          async function authorizeFixturePreview(
            login: typeof context,
            id: string,
            { path }: { path: string },
            signal: AbortSignal,
          ) {
            const root = directory.roots.find(
              ({ nativeSessionId }) => nativeSessionId === id,
            );
            const loginSessionId = login.sessionId;
            const name = basename(path);
            const absolute = join(
              host.root,
              'fixture-plugin',
              'employee-a',
              name,
            );
            if (
              !root ||
              id !== roots[0]!.nativeSessionId ||
              !loginSessionId ||
              path !== absolute ||
              !['second-note.txt', 'pixel.png'].includes(name)
            )
              throw new DataAccessError('authorization_denied');
            signal.throwIfAborted();
            const { sources } = await db.begin((tx) =>
              authorizeDEntryAccountPreviewTransaction(
                tx,
                {
                  organizationId,
                  workspaceId,
                  personId: viewerId,
                  loginSessionId,
                  rootEmployeeInstanceId: root.employeeInstanceId,
                  rootThreadId: root.threadId,
                  rootNativeSessionId: root.nativeSessionId,
                  employeeIds: [root.employeeInstanceId],
                },
                signal,
              ),
            );
            return { absolute, sources };
          }
          try {
            assertOpen();
            const openCarrier = createProductionAccountCarrier(
              async () =>
                ({
                  host: hostKey,
                  adapter: {
                    provider: 'openai-codex',
                    model: 'gpt-6.2-sol',
                    accountModelSelection: modelSelection,
                  },
                  jobId,
                  revoked: revoked.signal,
                  assertCurrent: async (
                    _context: typeof context,
                    signal: AbortSignal,
                  ) => signal.throwIfAborted(),
                  task: runtime,
                  async readTeamAccess(
                    _login: typeof context,
                    id: string,
                    signal: AbortSignal,
                  ) {
                    if (holdTeamRenewal?.sessionId === id)
                      await whileFixtureOpen(holdTeamRenewal.until);
                    signal.throwIfAborted();
                    return db.begin(async (tx) => {
                      const origin = await readDEntryEmployeeSessionOrigin(
                        { ...hostKey, nativeSessionId: id },
                        tx,
                      );
                      if (
                        !origin ||
                        origin.binding.parentNativeSessionId !== null
                      )
                        throw new DataAccessError('authorization_denied');
                      const { epoch } = await readDEntryTeamAccess(
                        tx,
                        origin.binding,
                      );
                      return { epoch };
                    });
                  },
                  async listWorkspaceDirectory(
                    _login: typeof context,
                    id: string,
                    path: string,
                    signal: AbortSignal,
                  ) {
                    signal.throwIfAborted();
                    const row = roots.find(
                      ({ nativeSessionId }) => nativeSessionId === id,
                    );
                    if (!row) throw Error('Unexpected file listing root');
                    const result = await sendNativeRpc(
                      {
                        kind: 'page',
                        scopeId: randomUUID(),
                        endpoint: 'workspaceFiles/list',
                        args: { workspaceFileScopeId: id, path },
                      },
                      signal,
                    );
                    return result.value;
                  },
                  authorizePreview: authorizeFixturePreview,
                  async readWorkspacePreview(
                    login: typeof context,
                    id: string,
                    { path, mode }: { path: string; mode: string },
                    signal: AbortSignal,
                    options?: {
                      onAuthorized?: (
                        sources: readonly DEntryAccountPublicationSource[],
                      ) => void;
                    },
                  ) {
                    const input = await authorizeFixturePreview(
                      login,
                      id,
                      { path },
                      signal,
                    );
                    options?.onAuthorized?.(input.sources);
                    const absolutePath = input.absolute;
                    const bytes = await readFile(absolutePath, { signal });
                    const header = Buffer.from(
                      JSON.stringify({
                        bytes: bytes.length,
                        version: 'fixture-version',
                        eof: true,
                        lines: mode === 'text' ? 1 : 0,
                      }) + '\n',
                    );
                    return {
                      absolutePath,
                      data:
                        mode === 'stat'
                          ? header
                          : Buffer.concat([header, bytes]),
                    };
                  },
                  async assertAttachmentAccess(
                    _login: typeof context,
                    id: string,
                    signal: AbortSignal,
                  ) {
                    attachmentStage = 'checking-authority';
                    signal.throwIfAborted();
                    await db.begin(async (tx) => {
                      const origin = await readDEntryEmployeeSessionOrigin(
                        { ...hostKey, nativeSessionId: id },
                        tx,
                      );
                      if (
                        !origin ||
                        origin.binding.parentNativeSessionId !== null
                      )
                        throw new DataAccessError('authorization_denied');
                      await assertDEntryA2WriteOpen(tx, origin.binding);
                    });
                    signal.throwIfAborted();
                    attachmentStage = 'authority-checked';
                  },
                  async uploadAttachment(
                    _login: typeof context,
                    {
                      sessionId,
                      name,
                      mediaType,
                    }: {
                      sessionId: string;
                      name?: string;
                      mediaType?: string;
                    },
                    data: (intake: AbortSignal) => AsyncIterable<Uint8Array>,
                    signal: AbortSignal,
                  ) {
                    attachmentStage = 'reading-body';
                    const chunks: Uint8Array[] = [];
                    for await (const chunk of data(signal)) chunks.push(chunk);
                    signal.throwIfAborted();
                    const url = new URL(
                      '/api/session/uploadFileBinary',
                      host.origin,
                    );
                    url.searchParams.set('sessionId', sessionId);
                    if (name !== undefined) url.searchParams.set('name', name);
                    if (mediaType !== undefined)
                      url.searchParams.set('mediaType', mediaType);
                    attachmentStage = 'native-upload';
                    const reply = await fetch(url, {
                      method: 'POST',
                      headers: {
                        connection: 'close',
                        cookie: cookies,
                        'content-type': 'application/octet-stream',
                        origin: host.origin,
                      },
                      body: Buffer.concat(chunks),
                      signal,
                    });
                    attachmentStage = 'native-receipt';
                    nativeAttachmentResponse = {
                      status: reply.status,
                      ...(reply.ok
                        ? {}
                        : { error: await reply.json().catch(() => undefined) }),
                    };
                    expect(reply.status).toBe(200);
                    return reply.json();
                  },

                  owner: {
                    async runSchedule(
                      endpoint: string,
                      _args: unknown,
                      assertCurrent: (signal: AbortSignal) => Promise<void>,
                      signal: AbortSignal,
                    ) {
                      expect(endpoint).toBe('schedule/catalog');
                      await assertCurrent(signal);
                      return { ok: true, value: scheduledTasks };
                    },
                    acquirePrincipal(
                      issue: DEntryScopeIssue,
                      lifetime: AbortSignal,
                      login: typeof context,
                    ) {
                      const skills = fixtureSkillPageAuthority(
                        db,
                        issue.identity,
                        login.sessionId,
                        AbortSignal.any([lifetime, revoked.signal]),
                      );
                      const hold =
                        heldAppearance.current?.loginId === login.sessionId
                          ? heldAppearance.current
                          : undefined;
                      return {
                        run: async () => {
                          hold?.acquired();
                          if (hold) await whileFixtureOpen(hold.release);
                          return {
                            revoked: revoked.signal,
                            pinSkillPublication: skills.pinSkillPublication,
                            invokePage(
                              call: DEntryPageNativeCall,
                              signal: AbortSignal,
                            ) {
                              return call.endpoint === 'skills/list'
                                ? skills.seal(signal, () =>
                                    sendNativeRpc(call, signal),
                                  )
                                : sendNativeRpc(call, signal);
                            },
                            streamPage(
                              call: DEntryPageNativeCall,
                              signal: AbortSignal,
                            ) {
                              if (call.endpoint !== 'terminal/attach')
                                return streamNative(call, signal);
                              const native = new nativeConnect(
                                host.origin.replace('http:', 'ws:') +
                                  '/api/remote.mux',
                                {
                                  headers: {
                                    cookie: cookies,
                                    origin: host.origin,
                                  },
                                },
                              );
                              const streamId = randomUUID();
                              return {
                                send(command: DEntryPageInput) {
                                  native.send(
                                    JSON.stringify(
                                      command.type === 'input-end'
                                        ? { type: 'end', streamId }
                                        : {
                                            type: 'item',
                                            streamId,
                                            value: command.value,
                                          },
                                    ),
                                  );
                                },
                                async *[Symbol.asyncIterator]() {
                                  const stop = () => native.terminate();
                                  signal.addEventListener('abort', stop, {
                                    once: true,
                                  });
                                  try {
                                    signal.throwIfAborted();
                                    const replies = on(native, 'message', {
                                      signal,
                                      close: ['close'],
                                    });
                                    await once(native, 'open', { signal });
                                    native.send(
                                      JSON.stringify({
                                        type: 'open',
                                        streamId,
                                        endpoint: call.endpoint,
                                        payload: { args: call.args },
                                      }),
                                    );
                                    for await (const [raw] of replies) {
                                      const frame = JSON.parse(raw.toString());
                                      if (frame.streamId !== streamId) continue;
                                      if (frame.type === 'end') return;
                                      if (frame.type === 'error')
                                        throw frame.error;
                                      if (frame.type !== 'item') continue;
                                      if (typeof frame.value?.data === 'string')
                                        terminalOutput += frame.value.data;
                                      yield {
                                        scopeId: call.scopeId,
                                        value: frame.value,
                                      };
                                    }
                                  } finally {
                                    signal.removeEventListener('abort', stop);
                                    if (
                                      native.readyState !== nativeConnect.CLOSED
                                    ) {
                                      const closed = new Promise<void>(
                                        (resolve) =>
                                          native.once('close', resolve),
                                      );
                                      native.terminate();
                                      await closed;
                                    }
                                    terminalClosed.resolve();
                                  }
                                },
                              };
                            },
                            stream: (
                              call: {
                                scopeId: string;
                                payload: { args: unknown };
                              },
                              signal: AbortSignal,
                            ) =>
                              streamNative(
                                {
                                  scopeId: call.scopeId,
                                  endpoint: '$events',
                                  args: call.payload.args,
                                },
                                signal,
                              ),
                          };
                        },
                        close: async () => skills.close(),
                      };
                    },
                  },
                }) as unknown as Awaited<ReturnType<NativeOpen>>,
            );
            const carrierInput = {
              host: hostKey,
              jobId,
              context,
              workspaceId,
              signal: active,
              ...(selectedScenario === 'cold-draft'
                ? { draftEmployeeInstanceId: employeeInstanceId }
                : { initial: directory.roots[0]! }),
            };
            carrierOpening = openCarrier(carrierInput);
            if (selectedScenario?.startsWith('tabs'))
              secondCarrierOpening = openCarrier(carrierInput);
            modelCarrier = await carrierOpening;
            await secondCarrierOpening;
            assertOpen();
          } finally {
            published.mockRestore();
            seal.mockRestore();
          }
          const explicitCreates: Array<(typeof directory.roots)[number]> = [];
          const warmFixtureTiming: { checkpoint: string; elapsedMs: number }[] =
            [];
          let warmDraftCatalog:
            | {
                sessionId?: string;
                resume: Promise<void>;
                frames: Set<string>;
                staleWorkspace?: ReturnType<typeof projectAccountCatalog>;
              }
            | undefined;
          let heldDraftHistory:
            | {
                sessionId?: string;
                arrived: PromiseWithResolvers<void>;
                resume: PromiseWithResolvers<void>;
              }
            | undefined;
          async function addFixtureRoot(
            target: (typeof directory.roots)[number],
            prepareThread: () => Promise<string>,
            draft = false,
            targetEmployee = target.employeeInstanceId,
            readNativeDraft?: (
              sessionId: string,
              workspaceId: string,
            ) => Promise<void>,
          ) {
            const startedAt = performance.now();
            const measure = (checkpoint: string) => {
              if (phase === 'warm-idle-new-session')
                warmFixtureTiming.push({
                  checkpoint,
                  elapsedMs: Math.round(performance.now() - startedAt),
                });
            };
            const source = await readDEntryEmployeeSessionOrigin(target);
            if (!source) throw Error('Missing fixture root binding');
            measure('source');
            const sameEmployee = targetEmployee === target.employeeInstanceId;
            const employee = sameEmployee
              ? undefined
              : await getEmployeeInstance(context, targetEmployee);
            const previous = directory.workspace.sessions.find(
              ({ id }) => id === target.threadId,
            )!;
            const cwd = sameEmployee
              ? source.binding.cwd
              : '/work/employees/' + targetEmployee;
            let nativeWorkspaceId = target.nativeWorkspaceId;
            if (!sameEmployee) {
              const path = join(host.root, 'fixture-plugin', targetEmployee);
              await mkdir(path, { recursive: true });
              const { workspace } = z
                .object({
                  workspace: z.object({ workspaceId: z.uuid() }),
                })
                .parse(
                  await guestRpc('workspace/create', { request: { path } }),
                );
              nativeWorkspaceId = workspace.workspaceId;
            }
            const { sessionId } = z.object({ sessionId: z.string() }).parse(
              await guestRpc('session/create', {
                request: {
                  workspaceId: nativeWorkspaceId,
                  agentPreset: 'standard',
                },
              }),
            );
            if (draft && warmDraftCatalog)
              warmDraftCatalog.sessionId = sessionId;
            if (draft && heldDraftHistory)
              heldDraftHistory.sessionId = sessionId;
            measure('native-created');
            const [threadId] = await Promise.all([
              prepareThread(),
              readNativeDraft?.(sessionId, nativeWorkspaceId),
            ]);
            measure('thread-prepared');
            const root = {
              ...target,
              threadId,
              employeeInstanceId: targetEmployee,
              nativeWorkspaceId,
              nativeSessionId: sessionId,
            };
            const employeeVersionId =
              employee?.source.employeeVersionId ??
              source.preset.employeeVersionId;
            await db.begin(async (tx) => {
              const preset = employee
                ? {
                    agentPreset: dEntryEmployeeAgentPresetId(
                      targetEmployee,
                      employee.revision,
                      employeeVersionId,
                    ),
                    employeeRevision: employee.revision,
                    employeeVersionId,
                    instructions: renderEmployeeInstructions(
                      await readLockedPersonVmEmployeeInstructions(tx, {
                        employeeInstanceId: targetEmployee,
                        employeeVersionId,
                      }),
                    ),
                  }
                : source.preset;
              const claimed = await claimDEntryEmployeeSessionRoot(
                tx,
                { ...root, cwd },
                preset,
              );
              expect(claimed).toBeTruthy();
              await pinDEntryEmployeeSession(tx, {
                ...root,
                cwd,
                preset: {
                  agentPreset: preset.agentPreset,
                  employeeRevision: preset.employeeRevision,
                  employeeVersionId: preset.employeeVersionId,
                },
                parentNativeSessionId: null,
              });
            });
            measure('root-pinned');
            directory.workspace.sessions.push({
              id: threadId,
              ownerId: viewerId,
              employeeAssignmentId:
                employee?.assignmentId ?? previous.employeeAssignmentId,
              employeeInstanceId: targetEmployee,
              employeeVersionId,
              title: dEntryNewSessionTitle,
              visibility: 'private',
              updatedAt: new Date().toISOString(),
              archivedAt: null,
              ...(draft && { awaitingFirstPrompt: true as const }),
            });
            directory.roots.push(root);
            // A draft is still hidden from directory reads until the
            // selection publishes it. Reserve its revision at publication.
            if (!draft) directory.revision++;
            return root;
          }
          const localeRevisions: number[] = [];
          const modelProjections: unknown[] = [];
          let publishFixtureDirectory:
            Parameters<DEntryAccountDocument['mux']>[0]['publish'] | undefined;
          let refreshFixtureTitles: (() => Promise<void>) | undefined;
          let pendingDraftPublication: Promise<void> | undefined;
          let beforeDraftPublication:
            | ((draftThreadId: string) => Promise<void | (() => Promise<void>)>)
            | undefined;
          let captureFixtureRefresh: (() => () => Promise<void>) | undefined;
          const draftRosterRevisions = new Map<string, number>();
          let unlistedThread: string | undefined;
          const unloadedTitle = '员工会话待载入';
          let fixtureHostThread = directory.roots[0]!.threadId;
          const browserDirectory = (
            selected = fixtureHostThread,
            retainedDraft?: string,
          ): AccountDirectory => {
            const sessions = directory.workspace.sessions
              .filter(
                (row) =>
                  !row.awaitingFirstPrompt ||
                  row.id === selected ||
                  row.id === retainedDraft,
              )
              .map((row) =>
                row.id === unlistedThread
                  ? { ...row, title: unloadedTitle }
                  : row,
              );
            const ids = new Set(sessions.map(({ id }) => id));
            return {
              ...directory,
              workspace: { ...directory.workspace, sessions },
              roots: directory.roots.filter(
                (root) =>
                  ids.has(root.threadId) && root.threadId !== unlistedThread,
              ),
            };
          };
          const fixtureCarriers = new WeakMap<
            DEntryAccountDocument,
            NonNullable<typeof modelCarrier>
          >();
          const carrierFor = (document?: DEntryAccountDocument) =>
            (document && fixtureCarriers.get(document)) ?? modelCarrier!;
          const focusFixtureRoot = (
            root: (typeof directory.roots)[number],
            document?: DEntryAccountDocument,
            revision = directory.revision,
            admittedDirectory?: AccountDirectory,
          ) => {
            const carrier = carrierFor(document);
            if (carrier === modelCarrier) fixtureHostThread = root.threadId;
            const draft = directory.workspace.sessions.some(
              (row) => row.id === root.threadId && row.awaitingFirstPrompt,
            );
            if (draft)
              carrier.setSelection?.(
                root,
                revision,
                root.threadId,
                admittedDirectory,
              );
            else carrier.setSelection?.(root, revision);
          };
          const fixtureAnchors = new WeakMap<DEntryAccountDocument, string>();
          const fixtureAnchor = (document: DEntryAccountDocument) =>
            fixtureAnchors.get(document) ?? fixtureHostThread;
          let benchmarkDocument: DEntryAccountDocument | undefined;
          let fixtureMuxSignal: AbortSignal | undefined;
          let setSettingsAccess:
            ((allowed: boolean) => Promise<void>) | undefined;
          let grantFixturePrompt:
            ((sessionId: string) => Promise<void>) | undefined;
          const settingsAccessReady = Promise.withResolvers<void>();
          let recordBenchmarkReceipt:
            ((receipt: BrandMediaWorkspaceBootstrapResult) => void) | undefined;
          const accountDocument: DEntryAccountDocument = {
            scope: {
              accountId: state.bootstrap.accountId,
              organizationId,
              workspaceId,
            },
            personId: viewerId,
            loginSessionId: state.loginSessionId,
            vmId,
            revoked: revoked.signal,
            async assertCurrent(next, signal, observe) {
              if (benchmarkDocument)
                return benchmarkDocument.assertCurrent(next, signal, observe);
              signal.throwIfAborted();
            },
            async directory(login, signal, query) {
              const anchor = fixtureAnchor(this);
              const refreshMarket =
                selectedScenario === 'market-native-session' && !query;
              if (!query && !refreshMarket) return browserDirectory(anchor);
              const revision = refreshMarket
                ? ++directory.revision
                : directory.revision;
              const snapshot = await readDEntryAccountDirectory(
                login,
                mentionScope,
                vmId,
                signal,
                {
                  allowArchivedAnchor: true,
                  activeDraftThreadId: directory.workspace.sessions.some(
                    (row) => row.id === anchor && row.awaitingFirstPrompt,
                  )
                    ? anchor
                    : undefined,
                  ...query,
                },
              );
              if (refreshMarket)
                directory.workspace.employees = snapshot.workspace.employees;
              return { revision, ...snapshot };
            },
            async select(next, request, signal, publish) {
              if (benchmarkDocument) {
                return benchmarkDocument.select(
                  next,
                  request,
                  signal,
                  async (receipt, commit) => {
                    const revision = directory.revision + 1;
                    await publish!(
                      {
                        ...receipt,
                        directory: { ...receipt.directory, revision },
                      },
                      () => {
                        commit();
                        directory.revision = revision;
                      },
                    );
                  },
                );
              }
              const { selection, operationId } = request;
              const retainedDraft =
                selectedScenario === 'automations-navigation'
                  ? fixtureAnchor(this)
                  : undefined;
              const existing =
                operationId &&
                directory.roots.find(
                  (root) =>
                    root.threadId === operationId &&
                    root.employeeInstanceId === selection.employeeInstanceId,
                );
              const target =
                existing ||
                directory.roots.find(
                  (root) =>
                    root.employeeInstanceId === selection.employeeInstanceId &&
                    (!selection.threadId ||
                      root.threadId === selection.threadId),
                );
              if (!target && !operationId)
                throw Error('Missing fixture session');
              if (target && (!operationId || existing)) {
                const reveal = target.threadId === unlistedThread;
                const revision = ++directory.revision;
                const receipt = {
                  threadId: target.threadId,
                  directory: {
                    ...(reveal
                      ? directory
                      : browserDirectory(target.threadId, retainedDraft)),
                    revision,
                  },
                };
                await publish!(receipt, () => {
                  if (reveal) unlistedThread = undefined;
                  if (fixtureAnchors.has(this))
                    fixtureAnchors.set(this, target.threadId);
                  focusFixtureRoot(target, this, revision);
                });
                return receipt;
              }
              let nativeDraft: AccountNativeDraftCatalog | undefined;
              const root = await addFixtureRoot(
                target ?? directory.roots[0]!,
                async () => {
                  return request.draft
                    ? (
                        await prepareDEntryAccountThread(
                          next,
                          selection,
                          operationId,
                          signal,
                          undefined,
                          'draft',
                        )
                      ).chosen.threadId
                    : (
                        await createChatSession(
                          context,
                          {
                            workspaceId,
                            employeeInstanceId: selection.employeeInstanceId,
                            title: dEntryNewSessionTitle,
                          },
                          {
                            executionGeneration: '4.0',
                            sessionId: operationId,
                          },
                        )
                      ).id;
                },
                request.draft === true,
                selection.employeeInstanceId,
                request.draft
                  ? async (sessionId, workspaceId) => {
                      const stream = streamNative(
                        {
                          scopeId: randomUUID(),
                          endpoint: 'workspace/follow',
                          args: {},
                        },
                        signal,
                      );
                      for await (const frame of stream) {
                        const workspace = frame.value.value.items.find(
                          (row: {
                            workspaceId: string;
                            sessionIds: string[];
                          }) =>
                            row.workspaceId === workspaceId &&
                            row.sessionIds.includes(sessionId),
                        );
                        if (!workspace)
                          throw Error('Fixture native draft was not attached');
                        if (warmDraftCatalog?.sessionId === sessionId) {
                          warmDraftCatalog.staleWorkspace =
                            projectAccountCatalog(
                              'workspace/follow',
                              { type: 'upsert', workspace },
                              browserDirectory(),
                            );
                        }
                        const { path, title, createdAt, updatedAt } = workspace;
                        nativeDraft = accountNativeDraftCatalogSchema.parse({
                          session: {
                            sessionId,
                            updatedAt: Date.parse(updatedAt),
                            agentAvailable: true,
                            blank: true,
                            running: false,
                          },
                          workspace: {
                            workspaceId,
                            path,
                            title,
                            createdAt,
                            updatedAt,
                          },
                        });
                        return;
                      }
                    }
                  : undefined,
              );
              const { threadId } = root;
              explicitCreates.push(root);
              const settleOlderRefresh = request.draft
                ? await beforeDraftPublication?.(threadId)
                : undefined;
              if (request.draft && beforeDraftPublication)
                await refreshFixtureTitles!();
              while (request.draft && pendingDraftPublication)
                await pendingDraftPublication;
              signal.throwIfAborted();
              const publication = request.draft
                ? Promise.withResolvers<void>()
                : undefined;
              if (publication) pendingDraftPublication = publication.promise;
              try {
                if (request.draft) {
                  if (beforeDraftPublication)
                    draftRosterRevisions.set(threadId, directory.revision);
                  directory.revision++;
                }
                const snapshot = browserDirectory(threadId, retainedDraft);
                const receipt = {
                  threadId,
                  directory: snapshot,
                  ...(nativeDraft && { nativeDraft }),
                };
                await settleOlderRefresh?.();
                await publish!(receipt, () => {
                  if (fixtureAnchors.has(this))
                    fixtureAnchors.set(this, root.threadId);
                  focusFixtureRoot(
                    root,
                    this,
                    snapshot.revision,
                    request.draft ? snapshot : undefined,
                  );
                });
                return receipt;
              } finally {
                if (publication) {
                  pendingDraftPublication = undefined;
                  publication.resolve();
                }
              }
            },
            async brandMediaBootstrap(next, request, signal, publish) {
              if (benchmarkDocument)
                return benchmarkDocument.brandMediaBootstrap!(
                  next,
                  request,
                  signal,
                  (receipt, assertLive) => {
                    publish(receipt, assertLive);
                    recordBenchmarkReceipt?.(receipt);
                  },
                );
              const { selection, calendar } = request;
              const target = directory.roots.find(
                (root) =>
                  root.employeeInstanceId === selection.employeeInstanceId &&
                  (!selection.threadId || selection.threadId === root.threadId),
              );
              if (!target) throw new DataAccessError('authorization_denied');
              await publishDEntryBrandMediaBootstrap(
                next,
                target,
                calendar,
                signal,
                async (tx) => {
                  await assertDEntryBrandMediaCutoverAdmission(tx);
                  await assertDEntryAccountHostReader(tx, hostKey, jobId);
                },
                (view, assertFresh) =>
                  publish(view, () => {
                    signal.throwIfAborted();
                    assertFresh();
                    if (unlistedThread === target.threadId) {
                      unlistedThread = undefined;
                      directory.revision++;
                    }
                    if (fixtureHostThread !== target.threadId)
                      focusFixtureRoot(target);
                  }),
                db,
              );
            },
            rpc(...args) {
              const carrier = carrierFor(this);
              return routeDEntryAccountWorkbenchRpc({
                task: {
                  prompt: (...promptArgs) =>
                    taskForBrowserRpc.prompt(...promptArgs),
                },
                async rpc(login, input, signal) {
                  // Keep the same publication proof as the production owner.
                  if (
                    input.endpoint === 'models/catalog' ||
                    input.endpoint === 'session/selectModel'
                  )
                    await carrier.assertCurrent(login, signal);
                  return carrier.rpc(login, input, signal);
                },
              })(...args);
            },
            uploadAttachment(...args) {
              return carrierFor(this).uploadAttachment!(...args);
            },
            async bundle({ reference }) {
              const result = await page.request.get(
                host.origin + '/' + reference,
              );
              if (!result.ok())
                throw Error('Native fixture bundle unavailable');
              return new Uint8Array(await result.body());
            },
            async mux(socket) {
              const { incoming, send, signal } = socket;
              const publish: typeof socket.publish = (snapshot) =>
                socket.publish(
                  fixtureAnchors.has(this) && !snapshot.taskStatusFor
                    ? {
                        ...browserDirectory(fixtureAnchor(this)),
                        revision: snapshot.revision,
                      }
                    : snapshot,
                );
              fixtureMuxSignal = signal;
              publishFixtureDirectory = publish;
              captureFixtureRefresh = () => {
                directory.revision++;
                const snapshot = structuredClone(
                  browserDirectory(fixtureAnchor(this)),
                );
                return async () => {
                  await socket.publish(snapshot);
                };
              };
              let titleReads = Promise.resolve();
              const publishTitles = () => {
                const read = titleReads.then(async () => {
                  const titles = await db<{ id: string; title: string }[]>`
                    select id, title from allrice_chat_sessions
                    where id in ${db(directory.roots.map((root) => root.threadId))}
                  `;
                  // A private draft reserves the next directory revision at
                  // the selection receipt. Publish title changes against the
                  // committed selection so they cannot steal that revision.
                  while (pendingDraftPublication) await pendingDraftPublication;
                  const previous = directory.workspace.sessions;
                  const sessions = previous.map((session) => {
                    const title =
                      titles.find(({ id }) => id === session.id)?.title ??
                      session.title;
                    return title === session.title
                      ? session
                      : { ...session, title };
                  });
                  // Preparing a private draft also sends a roster notification.
                  // A no-op title read must not consume the select receipt's revision.
                  if (
                    sessions.every(
                      (session, index) => session === previous[index],
                    )
                  )
                    return;
                  directory.workspace.sessions = sessions;
                  directory.revision++;
                  await publish(browserDirectory(fixtureAnchor(this)));
                });
                titleReads = read.catch(() => {});
                return read;
              };
              refreshFixtureTitles = publishTitles;
              const unsubscribe = await subscribeDEntryEmployeeArchive(
                { organizationId, personId: viewerId },
                async () => {},
                signal,
                publishTitles,
                publishTitles,
              );
              const stopReceipts = subscribeDEntryTaskWakeups(viewerId, {
                receive: ({ acceptedThreadId }) => {
                  if (!acceptedThreadId) return;
                  void (async () => {
                    while (pendingDraftPublication)
                      await pendingDraftPublication;
                    const row = directory.workspace.sessions.find(
                      ({ id }) => id === acceptedThreadId,
                    );
                    if (!row?.awaitingFirstPrompt || signal.aborted) return;
                    delete row.awaitingFirstPrompt;
                    directory.revision++;
                    await publish(browserDirectory(fixtureAnchor(this)));
                  })().catch(() => {});
                },
                rescan() {},
              });
              const ownedFrames = new PassThrough({ objectMode: true });
              const streams = new Set<string>();
              const eventStreams = new Set<string>();
              const accessStreams = new Set<string>();
              const directoryWatchStreams = new Set<string>();
              const accessFollows = new Set<string>();
              let heldHistoryStream: string | undefined;
              let historyDownlink = Promise.resolve();
              let workspaceFollow: string | undefined;
              function holdDraftAccess(frame: {
                streamId: string;
                value?: {
                  type?: string;
                  grant?: { resource?: { kind?: string; id?: string } };
                };
              }) {
                const held = warmDraftCatalog;
                const resource = frame.value?.grant?.resource;
                if (
                  held?.sessionId &&
                  accessFollows.has(frame.streamId) &&
                  frame.value?.type === 'upsert' &&
                  resource?.kind === 'session' &&
                  resource.id === held.sessionId
                ) {
                  held.frames.add('remoteAccess/follow');
                  return whileFixtureOpen(held.resume);
                }
              }
              const controlled = carrierFor(this).mux({
                ...socket,
                publish,
                incoming: ownedFrames,
                async send(text, assertObserved) {
                  const frame = JSON.parse(text);
                  // This bridge sends some streams directly to the stock Host.
                  // The Worker's release receipts cover only its own streams.
                  if (frame.streamId === 'allrice-account-mux-seats-v1') return;
                  const value = frame.value;
                  const held = warmDraftCatalog;
                  if (held?.sessionId) {
                    const endpoint =
                      value?.event === 'api-session/added' &&
                      value.args?.[0]?.sessionId === held.sessionId
                        ? '$events'
                        : value?.type === 'upsert' &&
                            value.workspace?.sessionIds?.includes(
                              held.sessionId,
                            )
                          ? 'workspace/follow'
                          : undefined;
                    if (endpoint) {
                      held.frames.add(endpoint);
                      await whileFixtureOpen(held.resume);
                    }
                    const grant = holdDraftAccess(frame);
                    if (grant) await grant;
                  }
                  if (
                    value?.type === 'projection' &&
                    dEntryProjectionChanges
                      .parse(value.changes)
                      .some(({ key }) => key === 'modelSelection')
                  )
                    modelProjections.push(value);
                  if (
                    frame.type === 'error' &&
                    directoryWatchStreams.has(frame.streamId)
                  )
                    directoryWatchErrors.push(frame.error.code);
                  if (
                    frame.type === 'item' &&
                    eventStreams.has(frame.streamId)
                  ) {
                    if (value?.type === 'ready') browserEventFrames.push(value);
                    if (
                      value?.event === 'settings/document-updated' &&
                      value.args[0] === 'locale'
                    )
                      localeRevisions.push(value.args[1]);
                  }
                  await send(text, assertObserved);
                },
              });
              void controlled.catch(() => {});
              const native = new nativeConnect(
                host.origin.replace('http:', 'ws:') + '/api/remote.mux',
                { headers: { cookie: cookies, origin: host.origin } },
              );
              wire = native;
              const closed = Promise.withResolvers<void>();
              const stop = () => native.terminate();
              signal.addEventListener('abort', stop, { once: true });
              try {
                const replies = on(native, 'message', {
                  signal,
                  close: ['close'],
                });
                await once(native, 'open', { signal });
                const write = async () => {
                  for await (const frame of incoming) {
                    if (frame.type === 'open') {
                      if (frame.endpoint === '$events')
                        eventStreams.add(frame.streamId);
                      if (frame.endpoint === 'remoteAccess/follow')
                        accessFollows.add(frame.streamId);
                      const held = warmDraftCatalog;
                      if (frame.endpoint === 'workspace/follow')
                        workspaceFollow = frame.streamId;
                      if (
                        heldDraftHistory?.sessionId &&
                        frame.endpoint === 'session/follow' &&
                        JSON.stringify(frame.payload).includes(
                          heldDraftHistory.sessionId,
                        )
                      ) {
                        heldHistoryStream = frame.streamId;
                      }
                      if (
                        held?.sessionId &&
                        held.staleWorkspace &&
                        workspaceFollow &&
                        frame.endpoint === 'session/follow' &&
                        JSON.stringify(frame.payload).includes(held.sessionId)
                      ) {
                        const value = held.staleWorkspace;
                        delete held.staleWorkspace;
                        held.frames.add('pre-selection workspace projection');
                        await send(
                          JSON.stringify({
                            type: 'item',
                            streamId: workspaceFollow,
                            value,
                          }),
                        );
                      }
                      if (
                        (selectedScenario === 'settings-lifetime' ||
                          selectedScenario === 'automations-navigation') &&
                        frame.endpoint === 'remoteAccess/follow'
                      )
                        accessStreams.add(frame.streamId);
                      if (frame.endpoint === 'workspaceFiles/changes')
                        directoryWatchStreams.add(frame.streamId);
                      if (
                        frame.endpoint === '$events' ||
                        frame.endpoint === 'workspace/follow' ||
                        frame.endpoint === 'session/control' ||
                        frame.endpoint === 'workspaceFiles/changes' ||
                        isDEntryHostReadingEndpoint(frame.endpoint) ||
                        frame.endpoint.startsWith('terminal/')
                      )
                        streams.add(frame.streamId);
                    }
                    if (streams.has(frame.streamId)) {
                      ownedFrames.write(frame);
                      continue;
                    }
                    await new Promise<void>((resolve, reject) =>
                      native.send(JSON.stringify(frame), (error?: Error) =>
                        error ? reject(error) : resolve(),
                      ),
                    );
                  }
                };
                const read = async () => {
                  for await (const [bytes, binary] of replies) {
                    if (binary || !Buffer.isBuffer(bytes))
                      throw Error('Unexpected native frame');
                    const text = bytes.toString('utf8');
                    if (heldDraftHistory && heldHistoryStream) {
                      const frame = JSON.parse(text);
                      if (frame.streamId === heldHistoryStream) {
                        const history = heldDraftHistory;
                        if (frame.type === 'item') history.arrived.resolve();
                        historyDownlink = historyDownlink
                          .then(() => whileFixtureOpen(history.resume.promise))
                          .then(() => send(text))
                          .catch(() => {});
                        continue;
                      }
                    }
                    if (warmDraftCatalog?.sessionId) {
                      const grant = holdDraftAccess(JSON.parse(text));
                      if (grant) {
                        void grant.then(() => send(text)).catch(() => {});
                        continue;
                      }
                    }
                    if (accessStreams.size) {
                      const frame = JSON.parse(text);
                      if (
                        accessStreams.has(frame.streamId) &&
                        frame.type === 'item' &&
                        frame.value?.type === 'baseline'
                      ) {
                        const grant = (allowed: boolean) => ({
                          resource: { kind: 'global' },
                          actions: [
                            'settings/read',
                            'settings/mutate',
                            ...(allowed ||
                            selectedScenario === 'automations-navigation'
                              ? ['settings/describe']
                              : []),
                            ...(allowed &&
                            selectedScenario === 'automations-navigation'
                              ? ['schedule/catalog']
                              : []),
                          ],
                        });
                        setSettingsAccess = (allowed) =>
                          Promise.resolve(
                            send(
                              JSON.stringify({
                                ...frame,
                                value: {
                                  type: 'upsert',
                                  grant: grant(allowed),
                                },
                              }),
                            ),
                          );
                        grantFixturePrompt = (sessionId) =>
                          Promise.resolve(
                            send(
                              JSON.stringify({
                                ...frame,
                                value: {
                                  type: 'upsert',
                                  grant: {
                                    resource: {
                                      kind: 'session',
                                      id: sessionId,
                                    },
                                    actions: ['session/prompt'],
                                  },
                                },
                              }),
                            ),
                          );
                        await send(
                          JSON.stringify({
                            ...frame,
                            value: {
                              type: 'baseline',
                              owner: false,
                              grants: [
                                grant(
                                  selectedScenario !== 'automations-navigation',
                                ),
                              ],
                            },
                          }),
                        );
                        settingsAccessReady.resolve();
                        continue;
                      }
                    }
                    await send(text);
                  }
                };
                await Promise.race([write(), read()]);
              } finally {
                ownedFrames.end();
                signal.removeEventListener('abort', stop);
                await new Promise<void>((resolve) => {
                  if (native.readyState === nativeConnect.CLOSED)
                    return resolve();
                  native.once('close', resolve);
                  native.terminate();
                });
                try {
                  await controlled;
                } finally {
                  try {
                    await stopReceipts();
                    await unsubscribe();
                  } finally {
                    closed.resolve();
                  }
                }
              }
            },
          };
          const fixtureDocuments = new Map([
            [accountDocument.scope.accountId, accountDocument],
          ]);
          let isolatedDocumentEmployee: string | undefined;
          let tabDocuments = 0;
          const owner: DEntryAccountWorkbenchOwner = {
            startBrandMediaAi(login, ticket, signal) {
              if (!brandAi)
                throw Error('Browser BrandMedia runner has not started');
              return brandAi.start(login, ticket, signal);
            },
            bootstrap: async (login, selection, signal) => {
              const isolate =
                selectedScenario?.startsWith('tabs') ||
                isolatedDocumentEmployee === selection.employeeInstanceId;
              const accountId = isolate
                ? randomUUID()
                : state.bootstrap.accountId;
              if (isolatedDocumentEmployee === selection.employeeInstanceId)
                isolatedDocumentEmployee = undefined;
              if (!fixtureDocuments.has(accountId)) {
                const document = {
                  ...accountDocument,
                  scope: { ...accountDocument.scope, accountId },
                };
                fixtureAnchors.set(
                  document,
                  'threadId' in selection ? selection.threadId : threadId,
                );
                if (
                  selectedScenario?.startsWith('tabs') &&
                  ++tabDocuments === 2
                ) {
                  const carrier = await secondCarrierOpening;
                  if (carrier) fixtureCarriers.set(document, carrier);
                }
                fixtureDocuments.set(accountId, document);
              }
              if ('mode' in selection && selection.mode === 'draft') {
                const snapshot = await readDEntryAccountDirectory(
                  login,
                  selection,
                  vmId,
                  signal,
                  { draftStartup: true },
                );
                return {
                  ...state.bootstrap,
                  accountId,
                  initial: selection,
                  directory: { ...snapshot, revision: directory.revision },
                };
              }
              const initial = {
                ...selection,
                threadId:
                  'threadId' in selection ? selection.threadId : threadId,
              };
              const snapshot = await readDEntryAccountDirectory(
                login,
                initial,
                vmId,
                signal,
                { allowArchivedAnchor: true },
              );
              return {
                ...state.bootstrap,
                accountId,
                initial,
                directory: { ...snapshot, revision: directory.revision },
              };
            },
            lookup: (id: string) => fixtureDocuments.get(id),
          };
          assertOpen();
          worker = createDEntryAccountWorkbenchHandlers(lifetime.signal, {
            owner: () => owner,
            assertOpen: async () => {},
            authenticate: async (presented, options) =>
              presented === token
                ? authenticateSession(login.token, options)
                : null,
          });
          const workerHandlers = worker;
          workerListener.on('request', (request, response) => {
            void workerHandlers.handle(request, response).then((handled) => {
              if (!handled) response.writeHead(404).end();
            });
          });
          workerListener.on('upgrade', (request, socket, head) => {
            void workerHandlers.upgrade(request, socket, head);
          });
          function workerPost(
            operation: string,
            input: object,
            session: string,
            signal?: AbortSignal,
          ) {
            return fetch(
              'http://' +
                workerAddress +
                '/internal/d-entry/account/' +
                operation,
              {
                method: 'POST',
                headers: {
                  authorization: 'Bearer ' + session,
                  'content-type': 'application/json',
                  ...(operation === 'rpc' &&
                    'endpoint' in input &&
                    (input.endpoint === 'session/selectModel' ||
                      input.endpoint === 'models/catalog') && {
                      [accountPublicationHeader]: '1',
                    }),
                },
                body: JSON.stringify({ organizationId, ...input }),
                signal,
              },
            );
          }
          const statusInput = {
            accountId: state.bootstrap.accountId,
            workspaceId,
          };
          expect(
            (await workerPost('status', statusInput, 'other_browser_session'))
              .status,
          ).toBe(401);
          expect(
            (
              await workerPost(
                'status',
                { ...statusInput, workspaceId: randomUUID() },
                token,
              )
            ).status,
          ).toBe(404);
          const managed = await buildManagedAccountAssets();
          const deviceAppearanceKey =
            'allrice:account-workbench-appearance:' + viewerId;
          const styles = [...index.matchAll(/href="([^"]+\.css)"/g)]
            .map(([, path]) => new URL(path!, host.origin).pathname)
            .filter((path) => path.startsWith('/assets/'));
          let heldBrandAuthority:
            | {
                path: string;
                threadId: string;
                entered(): void;
                release: Promise<void>;
              }
            | undefined;
          const draftPanelHandlers = createEmployeePanelsHandlers({
            ...employeePanelsDependencies,
            storage: () => runtimeFixtureStorage(db),
          });
          listener.on('request', (request, response) => {
            if (lifetime.signal.aborted) {
              response.destroy();
              return;
            }
            const requestPhase = phase;
            const disconnected = new AbortController();
            response.once('close', () => disconnected.abort());
            const send = (
              body: string | Buffer,
              type: string,
              status = 200,
            ) => {
              response.writeHead(status, { 'content-type': type }).end(body);
            };
            const serve = async () => {
              const url = new URL(request.url!, origin);
              if (url.pathname === idlePath)
                return send('<!doctype html>', 'text/html; charset=utf-8');
              const session =
                request.headers.cookie
                  ?.split(';')
                  .map((value) => value.trim())
                  .find((value) => value.startsWith('allrice_session='))
                  ?.slice('allrice_session='.length) ?? '';
              if (
                session === token &&
                requestPhase === 'appearance-cold-wait'
              ) {
                if (url.pathname === '/' && !url.searchParams.has('prepare')) {
                  url.searchParams.set('prepare', '1');
                  response.writeHead(307, { location: '/' + url.search }).end();
                  return;
                }
                if (url.pathname === '/') {
                  // Set the fixture's cold-storage precondition in the new
                  // document. The previous rc.2 form can still publish its
                  // confirmed appearance until that document is replaced.
                  return send(
                    `<!doctype html><html lang="zh-CN"><body><script>localStorage.removeItem(${JSON.stringify(deviceAppearanceKey)});</script><script>${themeScript}</script><script>${appearanceScript({ choice: 'system', viewer: viewerId })}</script><main role="status">正在打开工作台</main></body></html>`,
                    'text/html; charset=utf-8',
                  );
                }
              }
              if (url.pathname === '/') {
                const opened = await workerPost(
                  'bootstrap',
                  {
                    selection: {
                      workspaceId:
                        url.searchParams.get('workspaceId') ?? workspaceId,
                      employeeInstanceId:
                        url.searchParams.get('employeeInstanceId') ??
                        employeeInstanceId,
                      ...(url.searchParams.get('mode') === 'draft'
                        ? { mode: 'draft' }
                        : {
                            threadId:
                              url.searchParams.get('threadId') ?? threadId,
                          }),
                    },
                  },
                  session,
                );
                if (!opened.ok)
                  return send('{}', 'application/json', opened.status);
                const bootstrap = accountBootstrapSchema.parse(
                  await opened.json(),
                );
                const appearance =
                  requestPhase === 'appearance-no-storage' ||
                  requestPhase === 'cold-draft'
                    ? undefined
                    : await readAccountWorkbenchAppearance(
                        bootstrap.accountId,
                        async (rpc) => {
                          const result = await workerPost(
                            'rpc',
                            { ...rpc, workspaceId },
                            session,
                          );
                          if (result.ok) return result.json();
                          await result.body?.cancel();
                        },
                      );
                const theme = accountWorkbenchAppearanceMarkup(
                  appearance,
                  viewerId,
                );
                return send(
                  `<!doctype html><html lang="zh-CN"${theme.root}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${theme.head}${styles.map((src) => `<link rel="stylesheet" href="${src}">`).join('')}<link rel="stylesheet" href="/managed/employee-account-entry.css">${theme.canvas}${accountWorkbenchLoading.styles}</head><body${theme.body}>${theme.beforeApp}<div id="app" style="height:100%"></div>${accountWorkbenchLoading.overlay}<script id="allrice-account-bootstrap" type="application/json">${JSON.stringify({ ...state, bootstrap }).replaceAll('<', '\\u003c')}</script>${accountWorkbenchEntryScript('/managed/employee-account-entry.js')}</body></html>`,
                  'text/html; charset=utf-8',
                );
              }
              if (url.pathname.startsWith('/managed/')) {
                const data = managed.get(basename(url.pathname));
                return data
                  ? send(
                      Buffer.from(data),
                      url.pathname.endsWith('.css')
                        ? 'text/css'
                        : 'text/javascript',
                    )
                  : send('', 'text/plain', 404);
              }
              const forward = async (reply: APIResponse) =>
                send(
                  await reply.body(),
                  reply.headers()['content-type'] ?? 'application/octet-stream',
                  reply.status(),
                );
              if (url.pathname.startsWith('/assets/'))
                return forward(
                  await page.request.get(host.origin + url.pathname),
                );
              if (
                url.pathname === '/api/v1/me/mcp-services' &&
                request.method === 'GET'
              ) {
                const headers = new Headers();
                for (
                  let index = 0;
                  index < request.rawHeaders.length;
                  index += 2
                )
                  headers.append(
                    request.rawHeaders[index]!,
                    request.rawHeaders[index + 1]!,
                  );
                const reply = await accountCookie.run(session, () =>
                  getMcpServices(
                    new Request(url, { headers, signal: disconnected.signal }),
                  ),
                );
                for (const [key, value] of reply.headers)
                  response.setHeader(key, value);
                return send(
                  Buffer.from(await reply.arrayBuffer()),
                  'application/json',
                  reply.status,
                );
              }
              if (url.pathname === '/api/v1/me/native-task-queue') {
                if (
                  request.headers['x-allrice-expected-viewer-id'] !==
                    viewerId ||
                  request.headers['x-allrice-expected-session-id'] !==
                    state.loginSessionId ||
                  request.headers['x-allrice-expected-workspace-id'] !==
                    workspaceId
                )
                  return send('{}', 'application/json', 409);
                if (request.method === 'DELETE') {
                  const id = z.uuid().parse(url.searchParams.get('id'));
                  return send(
                    JSON.stringify({
                      outcome: await taskQueue.cancel(context, id),
                    }),
                    'application/json',
                  );
                }
                const receiptThreadId = url.searchParams.get('threadId');
                const receiptRequestId = url.searchParams.get('requestId');
                if (request.method === 'POST') {
                  expect(url.searchParams.get('action')).toBe(
                    'retire-unrecorded',
                  );
                  await taskQueue.retireUnrecordedPrompt(
                    context,
                    z.uuid().parse(receiptThreadId),
                    z.string().min(1).parse(receiptRequestId),
                  );
                }
                if (receiptThreadId && receiptRequestId)
                  return send(
                    JSON.stringify({
                      receipt: await taskQueue.readPromptReceipt(
                        context,
                        receiptThreadId,
                        receiptRequestId,
                      ),
                    }),
                    'application/json',
                  );
                return send(
                  JSON.stringify(
                    await taskQueue.read(
                      context,
                      url.searchParams.get('after') ?? undefined,
                      url.searchParams.get('threadId') ?? undefined,
                    ),
                  ),
                  'application/json',
                );
              }
              if (url.pathname === '/api/v1/d-entry/account/attachment') {
                const target = new URL(
                  '/internal/d-entry/account/attachment',
                  'http://' + workerAddress,
                );
                target.search = url.search;
                target.searchParams.append('organizationId', organizationId);
                const upload = await fetch(target, {
                  method: 'POST',
                  headers: {
                    authorization: 'Bearer ' + session,
                    'content-type': 'application/octet-stream',
                  },
                  body: request,
                  duplex: 'half',
                } as RequestInit);
                return send(
                  Buffer.from(await upload.arrayBuffer()),
                  'application/json',
                  upload.status,
                );
              }
              if (
                request.method === 'GET' &&
                guideDirectory?.path === url.pathname
              ) {
                guideDirectory.started();
                const reply = await whileFixtureOpen(guideDirectory.resume);
                if (response.destroyed) return;
                if (reply)
                  return send(reply.body, 'application/json', reply.status);
              }
              if (request.method === 'GET' && holdVocationalCatalog) {
                if (url.pathname.endsWith('/vocational-skills')) {
                  await whileFixtureOpen(holdVocationalCatalog);
                  if (response.destroyed) return;
                }
              }
              if (
                guideBrandStreamStatus &&
                url.pathname === guideBrandStreamPath
              ) {
                return guideBrandStreamStatus === 200
                  ? send('data: {}\n\n', 'text/event-stream')
                  : send('{}', 'application/json', 503);
              }
              const authorityGate = heldBrandAuthority;
              if (
                authorityGate &&
                request.method === 'GET' &&
                authorityGate.path === url.pathname &&
                authorityGate.threadId === url.searchParams.get('threadId') &&
                request.headers['x-allrice-expected-session-id'] === login.id
              ) {
                authorityGate.entered();
                await whileFixtureOpen(authorityGate.release);
                if (response.destroyed) return;
              }
              if (
                selectedScenario === 'draft-native-menus' ||
                selectedScenario === 'market-native-session'
              ) {
                const panel = `/api/v1/d-entry/panels/${employeeInstanceId}/`;
                const handler =
                  url.pathname === '/api/v1/employee-market'
                    ? request.method === 'POST'
                      ? hireEmployeeMarketRoute
                      : readEmployeeMarketRoute
                    : url.pathname === panel + 'materials'
                      ? draftPanelHandlers.queryMaterials
                      : url.pathname === panel + 'deliverables'
                        ? request.method === 'POST'
                          ? draftPanelHandlers.uploadDeliverable
                          : draftPanelHandlers.listDeliverables
                        : url.pathname === panel + 'vocational-skills'
                          ? readVocationalSkills
                          : undefined;
                if (handler) {
                  const headers = new Headers();
                  for (
                    let index = 0;
                    index < request.rawHeaders.length;
                    index += 2
                  )
                    headers.append(
                      request.rawHeaders[index]!,
                      request.rawHeaders[index + 1]!,
                    );
                  const chunks: Buffer[] = [];
                  if (request.method === 'POST')
                    for await (const chunk of request) chunks.push(chunk);
                  const reply = await accountCookie.run(session, () =>
                    handler(
                      new Request(url, {
                        method: request.method,
                        headers,
                        signal: disconnected.signal,
                        ...(request.method === 'POST' && {
                          body: Buffer.concat(chunks).toString('utf8'),
                        }),
                      }),
                      {
                        params: Promise.resolve({
                          panelEmployeeInstanceId: employeeInstanceId,
                        }),
                      },
                    ),
                  );
                  for (const [key, value] of reply.headers)
                    response.setHeader(key, value);
                  return send(
                    Buffer.from(await reply.arrayBuffer()),
                    reply.headers.get('content-type') ?? 'application/json',
                    reply.status,
                  );
                }
              }
              if (
                await accountCookie.run(session, () =>
                  serveAccountBrandMedia(url, request, response),
                )
              )
                return;
              if (url.pathname.startsWith('/api/v1/d-entry/account/')) {
                const operation = url.pathname.slice(
                  '/api/v1/d-entry/account/'.length,
                );
                if (operation === 'status' && authorityStatus !== 200)
                  return send('{}', 'application/json', authorityStatus);
                const input: Buffer[] = [];
                for await (const chunk of request) input.push(chunk);
                const fields = JSON.parse(
                  Buffer.concat(input).toString('utf8'),
                );
                const forwarded =
                  operation === 'select'
                    ? accountDraftSelection(fields, request.headers.cookie)
                    : fields;
                const rpcSignal =
                  operation === 'rpc' ? disconnected.signal : undefined;
                const result = await workerPost(
                  operation,
                  forwarded,
                  session,
                  rpcSignal,
                );
                const bytes = Buffer.from(await result.arrayBuffer());
                // The real Web route forwards request.signal and checks it
                // while buffering the reply. Record only replies sent to Chromium.
                rpcSignal?.throwIfAborted();
                const contentType =
                  result.headers.get('content-type') ??
                  'application/octet-stream';
                if (operation === 'rpc')
                  await recordRpc(
                    fields,
                    result.status,
                    bytes,
                    contentType,
                    requestPhase,
                  );
                if (
                  operation === 'rpc' &&
                  fields.endpoint === 'session/selectModel' &&
                  result.ok
                ) {
                  const proof = bindBrowserReply(
                    new Request(url),
                    result,
                    { context },
                    fields,
                  );
                  const revision = accountPublishedModelRevision(
                    proof,
                    fields.envelope,
                  );
                  if (revision)
                    response.setHeader(
                      accountModelSelectionRevisionHeader,
                      String(revision),
                    );
                }
                if (
                  operation === 'rpc' &&
                  fields.endpoint === 'models/catalog' &&
                  result.ok &&
                  recordReply.safeParse(JSON.parse(bytes.toString('utf8'))).data
                    ?.result.ok
                ) {
                  browserModelPublication = bindBrowserReply(
                    new Request(url),
                    result,
                    { context },
                    fields,
                  );
                }
                return send(bytes, contentType, result.status);
              }
              return send('{}', 'application/json', 403);
            };
            const serving = serve().catch((error: Error) => {
              if (disconnected.signal.aborted && error.name === 'AbortError')
                return;
              exchanges.push(error.message);
              if (response.destroyed) return;
              if (!response.headersSent) send('', 'text/plain', 500);
              else response.destroy(error);
            });
            webRequests.add(serving);
            const finished = () => webRequests.delete(serving);
            void serving.then(finished, finished);
          });
          const sockets: string[] = [];
          let lastBrandCheckpoint: string | undefined;
          page.on('websocket', (socket) => {
            sockets.push(new URL(socket.url()).pathname);
          });
          const errors: string[] = [];
          const consoleErrors: string[] = [];
          let phase = 'first';
          const calls: Array<{
            phase: string;
            method: string;
            status: number;
            details?: unknown;
            wireOk?: boolean;
            wireFailure?: string;
            wireFailureMessage?: string;
          }> = [];
          const recordReply = z.object({
            type: z.literal('server-response'),
            rpcId: z.string(),
            result: z.object({
              ok: z.boolean(),
              value: z.unknown().optional(),
              error: z
                .object({ code: z.string(), message: z.string() })
                .optional(),
            }),
          });
          let browserModelCatalog: unknown;
          let browserModelPublication: ReturnType<typeof bindBrowserReply>;
          const binaryPreviewReply = z.object({
            attachments: z.tuple([
              z.object({
                path: z.tuple([z.literal('data')]),
                codec: z.literal('bytes'),
                part: z.string().min(1),
              }),
            ]),
            result: z.object({
              ok: z.literal(true),
              value: z.object({
                bytes: z.int().nonnegative(),
                offset: z.int().nonnegative(),
                eof: z.boolean(),
              }),
            }),
          });
          async function recordRpc(
            { endpoint, envelope }: { endpoint: string; envelope: string },
            status: number,
            bytes: Buffer,
            contentType: string,
            requestPhase: string,
          ) {
            const request = JSON.parse(envelope);
            let details: unknown;
            if (endpoint === 'settings/mutate') {
              const { ns, ops } = request.payload.args;
              details = {
                ns,
                paths: ops.map(({ path }: { path: string[] }) => path),
              };
            }
            if (endpoint === 'session/create')
              details = Object.keys(request.payload.args.request);
            if (endpoint === 'allrice-delegation/access')
              details = { sessionId: request.payload.args.sessionId };
            const call: (typeof calls)[number] = {
              phase: requestPhase,
              method: endpoint,
              status,
              details,
            };
            calls.push(call);
            if (status !== 200) return;
            // Read the exact bytes sent to Chromium. CDP may discard a body
            // after a navigation even though this HTTP reply completed.
            let wireEnvelope: unknown;
            if (contentType.startsWith('multipart/form-data; boundary=')) {
              const form = await new Response(new Uint8Array(bytes), {
                headers: { 'content-type': contentType },
              }).formData();
              const header = form.get('metadata');
              wireEnvelope =
                typeof header === 'string' ? JSON.parse(header) : null;
              const binary = binaryPreviewReply.safeParse(wireEnvelope);
              if (endpoint !== 'workspaceFiles/readBytes' || !binary.success) {
                call.wireFailure = 'bad-attachment';
                return;
              }
              const attachment = form.get(binary.data.attachments[0].part);
              const { bytes: total, offset, eof } = binary.data.result.value;
              const range = request.payload.args.options.range;
              if (
                !(attachment instanceof Blob) ||
                offset !== (range?.offset ?? 0) ||
                attachment.size >
                  Math.min(
                    range?.length ?? total,
                    Math.max(0, total - offset),
                  ) ||
                eof !== offset + attachment.size >= total
              ) {
                call.wireFailure = 'bad-attachment';
                return;
              }
            } else wireEnvelope = JSON.parse(bytes.toString('utf8'));
            const reply = recordReply.safeParse(wireEnvelope);
            if (endpoint === 'allrice-delegation/access' && reply.success) {
              call.details = {
                sessionId: request.payload.args.sessionId,
                epoch: z
                  .object({ epoch: z.uuid().nullable() })
                  .safeParse(reply.data.result.value).data?.epoch,
              };
            }
            if (endpoint === 'models/catalog' && reply.success)
              browserModelCatalog = reply.data.result;
            if (!reply.success) call.wireFailure = 'bad-envelope';
            else if (!reply.data.result.ok) {
              call.wireFailure = reply.data.result.error?.code;
              if (
                endpoint === 'session/list' ||
                endpoint === 'models/catalog' ||
                endpoint === 'settings/describe'
              )
                call.wireFailureMessage =
                  reply.data.result.error?.message.slice(0, 160);
            }
            call.wireOk =
              reply.success &&
              reply.data.rpcId === request.rpcId &&
              (endpoint === 'session/prompt' && requestPhase === 'switch'
                ? !reply.data.result.ok &&
                  reply.data.result.error?.code === 'gateway/cancelled' &&
                  reply.data.result.error.message === 'ENTRY_TASK_CANCELLED'
                : reply.data.result.ok) &&
              (endpoint !== 'session/create' ||
                z
                  .object({
                    sessionId: z.literal(
                      request.payload.args.request.sessionId,
                    ),
                  })
                  .safeParse(reply.data.result.value).success);
          }
          page.on('pageerror', (error) => errors.push(error.message));
          const failedResponses: { status: number; path: string }[] = [];
          const bootWarnings: string[] = [];
          const warmBrowserTiming: {
            checkpoint: string;
            elapsedMs: number;
            longTaskMs?: number;
          }[] = [];
          page.on('response', (response) => {
            if (response.status() >= 400)
              failedResponses.push({
                status: response.status(),
                path: new URL(response.url()).pathname,
              });
          });
          page.on('console', (message) => {
            if (
              (phase === 'warm-idle-new-session' ||
                phase === 'native-first-receipt-early-native-history') &&
              message.text().startsWith('[d-entry.client-timing]')
            ) {
              const entry = JSON.parse(
                message.text().slice('[d-entry.client-timing]'.length),
              );
              if (entry.phase === 'action' && entry.stage === 'browser') {
                const { checkpoint, elapsedMs, longTaskMs } = entry;
                warmBrowserTiming.push({ checkpoint, elapsedMs, longTaskMs });
              }
            }
            if (message.type() === 'error') consoleErrors.push(message.text());
            if (
              message.type() === 'warning' &&
              message.text().startsWith('web boot:')
            )
              bootWarnings.push(message.text());
          });
          await guestRpc('session/selectModel', {
            request: {
              sessionId: roots[0]!.nativeSessionId,
              provider: 'openai-codex',
              model: 'gpt-6.1-sol',
            },
          });
          const composer = (native: { nativeSessionId: string }) =>
            page.locator(
              `[data-conversation-session="${native.nativeSessionId}"] [data-composer-input]`,
            );
          const editor = (native: { nativeSessionId: string }) =>
            composer(native).and(page.locator('[contenteditable="true"]'));
          async function waitForFocusedRoot(
            root: {
              threadId: string;
              nativeSessionId: string;
            },
            tab = page,
          ) {
            // A remounted editor can be visible before the Host acknowledges
            // the selection. Check both sides before acting on that root.
            const expected = {
              threadId: root.threadId,
              nativeSessionId: root.nativeSessionId,
            };
            try {
              await tab.waitForFunction(
                ({ threadId, nativeSessionId }) => {
                  const selected = window.__a6Observed?.inspect() as
                    { active?: string; account?: string } | undefined;
                  const port = window.__ALLRICE_ACCOUNT_WORKBENCH__;
                  const bound = port
                    ?.getDirectory()
                    ?.roots.find((root) => root.target.threadId === threadId);
                  return (
                    selected?.active === nativeSessionId &&
                    selected.account === threadId &&
                    bound?.target.nativeSessionId === nativeSessionId &&
                    !bound.signal.aborted &&
                    port?.isHostSelectionCurrent?.(bound.target) === true
                  );
                },
                expected,
                { timeout: 7_000 },
              );
            } catch (cause) {
              const observed = await tab
                .evaluate(({ threadId, nativeSessionId }) => {
                  const view = window.__a6Observed;
                  const port = window.__ALLRICE_ACCOUNT_WORKBENCH__;
                  const bound = port
                    ?.getDirectory()
                    ?.roots.find(({ target }) => target.threadId === threadId);
                  const snapshot = view?.inspect() as
                    | {
                        active?: string;
                        account?: string;
                        workspaces?: {
                          workspaceId: string;
                          sessionIds: string[];
                        }[];
                      }
                    | undefined;
                  const sidebar = view?.inspectSidebar(
                    threadId,
                    nativeSessionId,
                  );
                  return {
                    active: snapshot?.active,
                    account: snapshot?.account,
                    bound: bound?.target.nativeSessionId,
                    aborted: bound?.signal.aborted,
                    hostCurrent:
                      !!bound &&
                      port?.isHostSelectionCurrent?.(bound.target) === true,
                    member: snapshot?.workspaces?.some(
                      (workspace) =>
                        workspace.workspaceId ===
                          bound?.target.nativeWorkspaceId &&
                        workspace.sessionIds.includes(nativeSessionId),
                    ),
                    catalog: sidebar?.authorizedCatalog,
                    openState: sidebar?.openState,
                    selection: port?.selectionDiagnostics?.(),
                  };
                }, expected)
                .catch(String);
              throw Error(
                'Workbench did not finish selecting the authorized session ' +
                  JSON.stringify({
                    expected,
                    observed,
                    failures: failedResponses.slice(-5),
                    timing: warmBrowserTiming.slice(-12),
                    errors: errors.slice(-3),
                  }),
                { cause },
              );
            }
          }
          const employeeHeader = (name: RegExp) =>
            page.getByRole('treeitem', { name });
          const sessionRow = (id: string) =>
            page.locator(`[data-row-key="session:${id}"]`);
          async function clickSidebarSession(name: RegExp, threadId: string) {
            const row = sessionRow(threadId);
            const expandSidebar = page.getByRole('button', {
              name: '展开侧边栏',
              exact: true,
            });
            const deadline = performance.now() + 7_000;
            const remaining = () =>
              Math.max(1, Math.ceil(deadline - performance.now()));
            while (performance.now() < deadline) {
              if (await expandSidebar.isVisible())
                await expandSidebar.click({ timeout: remaining() });
              if (!(await row.isVisible())) {
                const group = employeeHeader(name);
                if ((await group.getAttribute('aria-expanded')) === 'false')
                  await group.click({ timeout: remaining() });
              }
              const handle = await row
                .elementHandle({ timeout: remaining() })
                .catch(async (cause: unknown) => {
                  const sidebar = page.locator('#chat-sidebar');
                  const listed = await page.evaluate(
                    (id) =>
                      window.__ALLRICE_ACCOUNT_WORKBENCH__
                        ?.getDirectory()
                        ?.workspace.sessions.some(
                          (session) => session.id === id,
                        ),
                    threadId,
                  );
                  throw new Error(
                    `Sidebar session ${threadId}; listed: ${listed}\n${await sidebar.ariaSnapshot()}`,
                    { cause },
                  );
                });
              try {
                // Resolve the row again when scrolling remounts the directory.
                await handle.click({ timeout: remaining() });
                return;
              } catch (error) {
                if (
                  !(error instanceof Error) ||
                  !error.message.includes(
                    'Element is not attached to the DOM',
                  ) ||
                  performance.now() >= deadline
                )
                  throw error;
              } finally {
                await handle.dispose();
              }
            }
            throw Error(`Sidebar session ${threadId} did not stay mounted`);
          }
          const waitForThreadAddress = (threadId: string) =>
            page.waitForURL(
              (url) => url.searchParams.get('threadId') === threadId,
            );
          if (selectedScenario === 'market-native-session') {
            phase = selectedScenario;
            const saved = directory.roots[0]!;
            await writeFile(join(host.root, 'fixture-plugin', 'release-a'), '');
            await expect(
              guestRpc('session/prompt', {
                request: {
                  sessionId: saved.nativeSessionId,
                  requestId: randomUUID(),
                  mode: 'queue',
                  content: [{ type: 'text', text: '员工市场历史会话验收' }],
                },
              }),
            ).resolves.toEqual({ accepted: true });
            await expect
              .poll(
                async () =>
                  (await guestRpc('session/list', { _request: {} })).items.find(
                    ({ sessionId }: { sessionId: string }) =>
                      sessionId === saved.nativeSessionId,
                  )?.blank,
              )
              .toBe(false);
            await page.addInitScript(() => {
              const nativeSessionStorage = window.sessionStorage;
              const setItem = Storage.prototype.setItem;
              Storage.prototype.setItem = function (name, value) {
                if (
                  this === nativeSessionStorage &&
                  name.startsWith('allrice.employee-market.request/') &&
                  !document.documentElement?.hasAttribute(
                    'data-market-storage-allowed',
                  )
                )
                  throw new DOMException(
                    'Storage is full',
                    'QuotaExceededError',
                  );
                setItem.call(this, name, value);
              };
            });
            let catalogReads = 0;
            let catalogReplies = 0;
            const marketPath = '/api/v1/employee-market';
            page.on('response', (response) => {
              if (
                response.request().method() === 'GET' &&
                new URL(response.url()).pathname === marketPath &&
                response.ok()
              )
                catalogReplies++;
            });
            let hiringRequests = 0;
            page.on('request', (request) => {
              if (
                request.method() === 'POST' &&
                new URL(request.url()).pathname === marketPath
              )
                hiringRequests++;
              if (
                request.method() === 'GET' &&
                new URL(request.url()).pathname === marketPath
              )
                catalogReads++;
            });
            await page.goto(origin, { waitUntil: 'domcontentloaded' });
            await waitForFocusedRoot(directory.roots[0]!);
            await expect.poll(() => catalogReplies).toBeGreaterThan(0);
            const prefetched = catalogReads;
            await page.evaluate(async () => {
              window.dispatchEvent(new Event('focus'));
              await new Promise<void>((resolve) =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => resolve()),
                ),
              );
            });
            expect(catalogReads).toBe(prefetched);
            const desktopViewport = page.viewportSize()!;
            await page.setViewportSize({ width: 390, height: 844 });
            const shortcut = page
              .locator('#chat-sidebar[data-mobile-page]')
              .getByRole('button', { name: '新员工', exact: true });
            const mobileDirectory = page.locator(
              '#chat-sidebar[data-mobile-page]',
            );
            if (!(await mobileDirectory.isVisible()))
              await page
                .getByRole('button', { name: '展开侧边栏', exact: true })
                .click();
            await shortcut.click();
            const employeeCreator = page.getByRole('dialog', {
              name: '创建 AI 员工',
              exact: true,
            });
            await employeeCreator.waitFor();
            await employeeCreator.getByRole('button', { name: '关闭' }).click();
            await employeeCreator.waitFor({ state: 'hidden' });
            await shortcut.waitFor();
            await page.setViewportSize(desktopViewport);
            await page
              .getByRole('button', { name: '员工市场', exact: true })
              .click();
            await page
              .getByRole('button', { name: '市场团队', exact: true })
              .click();
            const dialog = page.getByRole('dialog', {
              name: '市场团队',
              exact: true,
            });
            await dialog
              .getByRole('button', { name: '招聘团队', exact: true })
              .click();
            const confirm = page.getByRole('button', {
              name: '确认招聘',
              exact: true,
            });
            await confirm.click();
            await page
              .getByText(
                '当前浏览器无法保存招聘请求，请允许保存网站数据后重试。',
                { exact: true },
              )
              .waitFor();
            expect(hiringRequests).toBe(0);
            await page.evaluate(() =>
              document.documentElement.setAttribute(
                'data-market-storage-allowed',
                '',
              ),
            );
            await confirm.click();
            await page
              .getByText('已招聘市场团队 · 2 位员工', { exact: true })
              .waitFor();
            expect(hiringRequests).toBe(1);
            const hires = await db<
              { role_id: string; employee_instance_id: string }[]
            >`
              select role_id, employee_instance_id from allrice_employee_market_hires
              where organization_id=${organizationId} and workspace_id=${workspaceId} and owner_id=${viewerId}
              order by position`;
            expect(hires.map(({ role_id }) => role_id)).toEqual([
              'mkt-media',
              'mkt-brand',
            ]);
            expect(explicitCreates).toHaveLength(0);

            const media = page.getByRole('treeitem', {
              name: '自媒体内容官',
              exact: true,
            });
            const avatar = media.locator('svg[data-employee-avatar]');
            await avatar.waitFor();
            expect(await avatar.getAttribute('data-employee-avatar')).toBe(
              'rose',
            );
            await media.hover();
            const plus = page.getByRole('button', {
              name: '和 自媒体内容官 开新会话',
              exact: true,
            });
            const release = Promise.withResolvers<void>();
            const requested = Promise.withResolvers<void>();
            const selectUrl = origin + '/api/v1/d-entry/account/select';
            const resumeCatalog = Promise.withResolvers<void>();
            const held: NonNullable<typeof warmDraftCatalog> = {
              resume: resumeCatalog.promise,
              frames: new Set(),
            };
            warmDraftCatalog = held;
            const readbacks: string[] = [];
            const delayCreation = async (route: Route) => {
              const { operationId, draft, selection } = route
                .request()
                .postDataJSON();
              if (!operationId) {
                if (draft && selection.threadId)
                  readbacks.push(selection.threadId);
                return route.fallback();
              }
              requested.resolve();
              await release.promise;
              const response = await route.fetch();
              const receipt = accountSelectReceiptSchema.parse(
                await response.json(),
              );
              if (!receipt.nativeDraft)
                throw Error('Missing native catalog in creation receipt');
              // This employee had no workspace members before the first draft.
              held.staleWorkspace = {
                type: 'upsert',
                workspace: { ...receipt.nativeDraft.workspace, sessionIds: [] },
              };
              // Send a newer authorized directory while the creation receipt
              // is still in flight. The real Guest catalog stays suspended.
              const title = '市场会话准备期间的目录刷新';
              const source = directory.workspace.sessions[0]!;
              source.title = title;
              const admitted = page.waitForFunction(
                ({ threadId, title }) => {
                  const published =
                    window.__ALLRICE_ACCOUNT_WORKBENCH__?.getDirectory();
                  return (
                    published?.roots.some(
                      ({ target }) => target.threadId === threadId,
                    ) &&
                    published.workspace.sessions.some(
                      (row) => row.title === title,
                    )
                  );
                },
                { threadId: receipt.threadId, title },
              );
              void admitted.catch(() => {});
              directory.revision++;
              await publishFixtureDirectory!(
                browserDirectory(receipt.threadId),
              );
              await admitted;
              await route.fulfill({ response });
            };
            await page.route(selectUrl, delayCreation);
            try {
              await clickSidebarNewSession(plus);
              const scene = page.getByRole('heading', {
                name: '正在启动工作空间',
                exact: true,
              });
              await waitForAccountFixture(
                'new conversation request for the recruited employee',
                requested.promise,
              );
              expect(await scene.count()).toBe(0);
              release.resolve();
              await expect.poll(() => explicitCreates.length).toBe(1);
              const root = explicitCreates[0]!;
              expect(root.employeeInstanceId).toBe(
                hires[0]!.employee_instance_id,
              );
              await waitForFocusedRoot(root);
              expect(await sessionRow(root.threadId).count()).toBe(0);
              const input = editor(root);
              await input.waitFor();
              expect(readbacks).toEqual([root.threadId]);
              expect(held.frames).toContain(
                'pre-selection workspace projection',
              );
              expect(await input.isEditable()).toBe(true);
              await expect
                .poll(() =>
                  input.evaluate((node) => node === document.activeElement),
                )
                .toBe(true);
              const snapshot = browserDirectory(root.threadId);
              const draft = snapshot.workspace.sessions.find(
                ({ id }) => id === root.threadId,
              )!;
              expect(draft.awaitingFirstPrompt).toBe(true);
              const updatedAt = new Date(
                Date.parse(draft.updatedAt) + 1,
              ).toISOString();
              await publishFixtureDirectory!({
                ...snapshot,
                revision: ++directory.revision,
                workspace: {
                  ...snapshot.workspace,
                  sessions: snapshot.workspace.sessions.map((row) =>
                    row.id === draft.id ? { ...row, updatedAt } : row,
                  ),
                },
              });
              await page.waitForFunction(
                ({ threadId, updatedAt }) =>
                  window.__ALLRICE_ACCOUNT_WORKBENCH__
                    ?.getDirectory()
                    ?.workspace.sessions.some(
                      (row) =>
                        row.id === threadId && row.updatedAt === updatedAt,
                    ),
                { threadId: root.threadId, updatedAt },
              );
              warmDraftCatalog = undefined;
              resumeCatalog.resolve();
              await input.press('@');
              await input.pressSequentially('品牌');
              const candidate = page
                .locator('[data-trigger-menu]')
                .getByRole('option', { name: '品牌策划师', exact: true });
              await candidate.waitFor();
              expect(
                await candidate
                  .locator('svg[data-employee-avatar]')
                  .getAttribute('data-employee-avatar'),
              ).toBe('orange');
              expect(
                await db`select id from allrice_d_entry_task_queue where thread_id=${root.threadId}`,
              ).toEqual([]);
              await input.press('Escape');
              await clickSidebarSession(/^产品策划$/, saved.threadId);
              await waitForFocusedRoot(saved);
            } finally {
              release.resolve();
              warmDraftCatalog = undefined;
              resumeCatalog.resolve();
              await page.unroute(selectUrl, delayCreation);
            }

            await page
              .getByRole('button', { name: '员工市场', exact: true })
              .click();
            await page
              .getByRole('region', { name: '员工市场', exact: true })
              .getByRole('tab', { name: /^团队招聘 \d/ })
              .waitFor();
            await page.route('**/api/v1/employee-market?*', (route) =>
              route.fulfill({ status: 401, json: {} }),
            );
            const denied = page.waitForResponse(
              (response) =>
                new URL(response.url()).pathname === marketPath &&
                response.status() === 401,
            );
            void denied.catch(() => {});
            await page.evaluate(() => window.dispatchEvent(new Event('focus')));
            await denied;
            await page.waitForFunction(
              () =>
                window.__ALLRICE_ACCOUNT_WORKBENCH__?.signal.reason ===
                'sign-in',
            );
            await page.locator('#chat-sidebar').waitFor({ state: 'hidden' });
            expect(new URL(page.url()).pathname).not.toBe('/login');
            return;
          }
          if (selectedScenario === 'automations-navigation') {
            phase = selectedScenario;
            const first = directory.roots[0]!;
            const historyTitle = '历史会话恢复验收';
            // Both sidebar targets are history. A native empty root can lose
            // its provisional queue badge and disappear from the sidebar.
            for (const [employee, root] of [
              ['a', first],
              ['b', pendingB],
            ] as const) {
              await writeFile(
                join(host.root, 'fixture-plugin', `release-${employee}`),
                '',
              );
              await expect(
                guestRpc('session/prompt', {
                  request: {
                    sessionId: root.nativeSessionId,
                    requestId: randomUUID(),
                    mode: 'queue',
                    content: [{ type: 'text', text: historyTitle }],
                  },
                }),
              ).resolves.toEqual({ accepted: true });
              await expect
                .poll(
                  async () =>
                    (
                      await guestRpc('session/list', { _request: {} })
                    ).items.find(
                      ({ sessionId }: { sessionId: string }) =>
                        sessionId === root.nativeSessionId,
                    )?.blank,
                )
                .toBe(false);
            }
            const taskTitle = '重新核权前的自动化任务';
            scheduledTasks = [
              {
                id: randomUUID(),
                target: { kind: 'session', sessionId: first.nativeSessionId },
                involvedSessionIds: [first.nativeSessionId],
                title: taskTitle,
                prompt: '核对目录',
                kind: 'rrule',
                rrule: 'DTSTART:20280101T000000Z\nRRULE:FREQ=MINUTELY',
                scheduledAt: '2028-01-01T00:00:00.000Z',
                status: 'active',
              },
            ];
            const rpc = origin + '/api/v1/d-entry/account/rpc';
            const initialList = Promise.withResolvers<void>();
            const releaseList = Promise.withResolvers<void>();
            const finalRead = Promise.withResolvers<PlaywrightRequest>();
            const releaseRead = Promise.withResolvers<void>();
            const managerReads: PlaywrightRequest[] = [];
            const passiveReads: PlaywrightRequest[] = [];
            let delayManager = false;
            const holdReads = async (route: Route) => {
              const request = route.request();
              const body = request.postDataJSON();
              if (body?.endpoint === 'session/list') {
                initialList.resolve();
                await releaseList.promise;
              }
              if (body?.endpoint === 'schedule/catalog') {
                if (JSON.parse(body.envelope).payload.args.includeUnopened) {
                  managerReads.push(request);
                  if (delayManager) {
                    finalRead.resolve(request);
                    await releaseRead.promise;
                  }
                } else {
                  passiveReads.push(request);
                }
              }
              await route.fallback().catch(() => {});
            };
            await page.route(rpc, holdReads);
            await page.goto(origin, { waitUntil: 'domcontentloaded' });
            await waitForAccountFixture(
              'native schedule access baseline',
              settingsAccessReady.promise,
            );
            await waitForAccountFixture(
              'initial history catalog',
              initialList.promise,
            );
            await page.waitForFunction(() => !!window.__a6Observed);
            const sidebar = page.locator('#chat-sidebar');
            const automations = sidebar.getByRole('button', {
              name: '自动化任务',
              exact: true,
            });
            const skills = sidebar.getByRole('button', {
              name: '职业技能',
              exact: true,
            });
            const panel = page.getByTestId('task-manager-page');
            const binding = await page.evaluateHandle(() =>
              window.__a6Observed!.watchScheduleRebind(),
            );
            const snapshot = () =>
              binding.evaluate((value) => value.snapshot());
            const show = () => binding.evaluate((value) => value.show());
            const hide = async () => {
              await binding.evaluate((value) => value.hide());
              await expect
                .poll(async () => (await snapshot()).registered)
                .toBe(false);
            };
            const focused = (control: Locator) =>
              control.evaluate((node) => node === document.activeElement);
            const witness = await recordAutomationSidebar(page);
            try {
              await automations.click();
              await setSettingsAccess!(true);
              await expect
                .poll(async () => (await snapshot()).granted)
                .toBe(true);
              await show();
              expect((await snapshot()).openings).toBe(0);
              expect(managerReads).toHaveLength(0);

              await hide();
              await automations.click();
              await automations.click();
              expect(managerReads).toHaveLength(0);
              releaseList.resolve();
              // A late title publication invalidates the catalog while the
              // manager is open. Finish seeding both titles before opening it.
              await page.waitForFunction(
                ({ ids, title }) => {
                  const sessions =
                    window.__ALLRICE_ACCOUNT_WORKBENCH__?.getDirectory()
                      ?.workspace.sessions;
                  return (
                    window.__a6Observed?.catalogsReady() &&
                    ids.every((id) =>
                      sessions?.some(
                        (row) => row.id === id && row.title === title,
                      ),
                    )
                  );
                },
                {
                  ids: [first.threadId, pendingB.threadId],
                  title: historyTitle,
                },
                { timeout: 7_000 },
              );
              await show();
              await panel.getByText(taskTitle, { exact: true }).waitFor();
              expect((await snapshot()).openings).toBe(1);
              expect(managerReads).toHaveLength(1);

              await clickSidebarSession(/^产品策划$/, first.threadId);
              await waitForFocusedRoot(first);
              await hide();
              await automations.click();
              await skills.click();
              const vocational = page.getByRole('region', { name: '职业技能' });
              await vocational.waitFor();
              await skills.focus();
              await show();
              expect(await vocational.isVisible()).toBe(true);
              expect(await focused(skills)).toBe(true);
              expect((await snapshot()).openings).toBe(1);

              await hide();
              await automations.click();
              await clickSidebarSession(/^数据分析$/, pendingB.threadId);
              await waitForFocusedRoot(pendingB);
              const chat = editor(pendingB);
              await chat.focus();
              await show();
              expect(await focused(chat)).toBe(true);
              expect((await snapshot()).openings).toBe(1);

              for (const [label, name] of [
                ['创建员工', '创建 AI 员工'],
                ['员工详情', '数据分析员工详情'],
                ['设置', '设置'],
              ] as const) {
                await hide();
                await automations.click();
                if (label === '员工详情') {
                  await clickEmployeeDetails(page, '数据分析');
                } else if (label === '创建员工') {
                  await sidebar
                    .getByRole('button', { name: '员工市场', exact: true })
                    .click();
                  await page
                    .getByRole('region', { name: '员工市场', exact: true })
                    .getByRole('button', { name: label, exact: true })
                    .click();
                } else {
                  await sidebar
                    .getByRole('button', { name: label, exact: true })
                    .click();
                }
                const dialog = page.getByRole('dialog', { name, exact: true });
                await dialog.waitFor();
                const hasFocus = () =>
                  dialog.evaluate((node) =>
                    node.contains(document.activeElement),
                  );
                await expect.poll(hasFocus).toBe(true);
                await show();
                expect(await hasFocus()).toBe(true);
                expect((await snapshot()).openings).toBe(1);
                expect(managerReads).toHaveLength(1);
                await page.keyboard.press('Escape');
                await dialog.waitFor({ state: 'hidden' });
              }

              // Establish a manager snapshot from the acknowledged session
              // before proving that a grant withdrawal retires it.
              await automations.click();
              await panel
                .getByRole('button', { name: '全部', exact: true })
                .click();
              await panel.getByText(taskTitle, { exact: true }).waitFor();
              expect(managerReads).toHaveLength(2);

              await hide();
              await panel.waitFor({ state: 'hidden' });
              const passiveBeforeRebind = passiveReads.length;
              await show();
              await expect
                .poll(async () => (await snapshot()).registered)
                .toBe(true);
              expect(passiveReads).toHaveLength(passiveBeforeRebind);
              await hide();
              await automations.click();
              expect(passiveReads).toHaveLength(passiveBeforeRebind);
              expect(managerReads).toHaveLength(2);
              await setSettingsAccess!(false);
              await expect
                .poll(async () => (await snapshot()).granted)
                .toBe(false);
              expect(
                await page.evaluate(() =>
                  Reflect.get(
                    document,
                    Symbol.for('allrice.d-entry.schedule-directory'),
                  ),
                ),
              ).toBeNull();
              scheduledTasks = [];
              await setSettingsAccess!(true);
              await expect
                .poll(async () => (await snapshot()).granted)
                .toBe(true);
              await chat.focus();
              await show();
              expect(await focused(chat)).toBe(true);
              expect((await snapshot()).openings).toBe(2);
              expect(managerReads).toHaveLength(2);

              delayManager = true;
              await automations.click();
              const read = await waitForAccountFixture(
                'reauthorized manager catalog',
                finalRead.promise,
              );
              await panel.waitFor();
              expect(
                await panel.getByText(taskTitle, { exact: true }).count(),
              ).toBe(0);
              releaseRead.resolve();
              const response = await read.response();
              expect(response?.ok()).toBe(true);
              expect(await response?.finished()).toBeNull();
              await page.waitForFunction(() => {
                const view = Reflect.get(
                  document,
                  Symbol.for('allrice.d-entry.schedule-directory'),
                );
                return (
                  view?.catalog?.manager === true &&
                  view.catalog.records.length === 0
                );
              });
              expect((await snapshot()).openings).toBe(3);
              expect(managerReads).toHaveLength(3);
              expect(errors).toEqual([]);
              await witness();

              await clickSidebarSession(/^数据分析$/, pendingB.threadId);
              await waitForFocusedRoot(pendingB);
              const desktop = page.viewportSize()!;
              await page.setViewportSize({ width: 390, height: 720 });
              const expand = page.getByRole('button', {
                name: '展开侧边栏',
                exact: true,
              });
              if (await expand.isVisible()) await expand.click();
              await hide();
              await automations.click();
              await sidebar
                .getByRole('button', {
                  name: '收起侧边栏',
                  exact: true,
                })
                .click();
              await show();
              expect((await snapshot()).openings).toBe(3);
              expect(managerReads).toHaveLength(3);
              await panel.waitFor({ state: 'hidden' });
              await page.setViewportSize(desktop);

              // A newer automation click owns navigation even before the
              // native schedule slot registers or the create reply arrives.
              const previousDrafts = explicitCreates.length;
              await clickSidebarNewSession(
                sidebar.getByRole('button', { name: '和 产品策划 开新会话' }),
              );
              await expect
                .poll(() => explicitCreates.length)
                .toBe(previousDrafts + 1);
              const originalDraft = explicitCreates.at(-1)!;
              await waitForFocusedRoot(originalDraft);
              await grantFixturePrompt!(originalDraft.nativeSessionId);
              expect(await sessionRow(originalDraft.threadId).count()).toBe(0);
              const selectUrl = origin + '/api/v1/d-entry/account/select';
              const createReceived = Promise.withResolvers<void>();
              const releaseCreate = Promise.withResolvers<void>();
              const focusReceived = Promise.withResolvers<void>();
              const releaseFocus = Promise.withResolvers<void>();
              let restoringFocus = false;
              const isDraftCreate = (request: PlaywrightRequest) =>
                request.url() === selectUrl &&
                request.postDataJSON()?.draft === true &&
                typeof request.postDataJSON()?.operationId === 'string';
              const holdCreate = async (route: Route) => {
                const selection = route.request().postDataJSON();
                if (
                  restoringFocus &&
                  selection.selection?.threadId === originalDraft.threadId
                ) {
                  expect(selection.draft).toBe(true);
                  const reply = await route.fetch();
                  focusReceived.resolve();
                  await releaseFocus.promise;
                  await route.fulfill({ response: reply });
                  return;
                }
                if (!isDraftCreate(route.request())) return route.fallback();
                const reply = await route.fetch();
                createReceived.resolve();
                await releaseCreate.promise;
                await route.fulfill({ response: reply }).catch(() => {});
              };
              await page.route(selectUrl, holdCreate);
              try {
                await hide();
                const text = '切换期间保留的消息';
                await editor(originalDraft).fill(text);
                const readComposer = () =>
                  composer(originalDraft).evaluate((input) => {
                    const card = input.closest('[data-composer-card]');
                    return {
                      text: input.textContent,
                      editable: (input as HTMLElement).isContentEditable,
                      controls: [
                        ...(card?.querySelectorAll('button[aria-label]') ?? []),
                      ].map((button) => ({
                        label: button.getAttribute('aria-label'),
                        enabled: button.matches('button:enabled'),
                      })),
                    };
                  });
                const submit = /^(发送消息|排队发送|插话发送)$/;
                const ready = {
                  text,
                  editable: true,
                  controls: expect.arrayContaining([
                    { label: expect.stringMatching(submit), enabled: true },
                  ]),
                };
                await expect.poll(readComposer).toMatchObject(ready);
                await clickSidebarNewSession(
                  sidebar.getByRole('button', { name: '和 数据分析 开新会话' }),
                );
                await waitForAccountFixture(
                  'Host received the pending native create',
                  createReceived.promise,
                );
                const cancelled = page.waitForEvent('requestfailed', {
                  predicate: isDraftCreate,
                  timeout: 7_000,
                });
                void cancelled.catch(() => {});
                restoringFocus = true;
                await automations.click();
                await cancelled;
                releaseCreate.resolve();
                await waitForAccountFixture(
                  'automation cancellation reconfirms the original Host root',
                  focusReceived.promise,
                );
                expect(await composer(originalDraft).isVisible()).toBe(true);
                const blocked = await readComposer();
                expect(blocked).toMatchObject({ text, editable: false });
                expect(
                  blocked.controls.some(
                    ({ label, enabled }) =>
                      label && submit.test(label) && enabled,
                  ),
                ).toBe(false);
                expect(await panel.isVisible()).toBe(false);
                releaseFocus.resolve();
                await waitForFocusedRoot(originalDraft);
                await expect.poll(readComposer).toMatchObject(ready);
                await clearGuideDraft(editor(originalDraft));
                await show();
                await panel.waitFor();
                expect((await snapshot()).openings).toBe(4);
                expect(await editor(explicitCreates.at(-1)!).count()).toBe(0);
              } finally {
                releaseCreate.resolve();
                releaseFocus.resolve();
                await page.unroute(selectUrl, holdCreate);
              }

              await clickSidebarSession(/^数据分析$/, pendingB.threadId);
              await waitForFocusedRoot(pendingB);
              await waitForThreadAddress(pendingB.threadId);
              const previous = new URL(page.url());
              previous.searchParams.set('threadId', first.threadId);
              previous.searchParams.set(
                'employeeInstanceId',
                first.employeeInstanceId,
              );
              await page.evaluate((previousAddress) => {
                const current = location.href;
                history.pushState(null, '', previousAddress);
                history.pushState(null, '', current);
              }, previous.href);
              await hide();
              await automations.click();
              await page.evaluate(() => history.back());
              await waitForFocusedRoot(first);
              await show();
              await panel.waitFor({ state: 'hidden' });
              expect((await snapshot()).openings).toBe(4);
              await page.evaluate(() => history.forward());
              await waitForFocusedRoot(pendingB);

              const returnAddress = page.url();
              await clickSidebarNewSession(
                sidebar.getByRole('button', { name: '和 产品策划 开新会话' }),
              );
              await waitForFocusedRoot(originalDraft);
              unlistedThread = first.threadId;
              directory.revision++;
              await publishFixtureDirectory!(browserDirectory());
              await sidebar.getByText(unloadedTitle, { exact: true }).waitFor();
              const historyReceived = Promise.withResolvers<void>();
              const releaseHistory = Promise.withResolvers<void>();
              const isHistoricalSelection = (request: PlaywrightRequest) =>
                request.url() === selectUrl &&
                request.postDataJSON()?.selection?.threadId === first.threadId;
              const holdHistory = async (route: Route) => {
                if (!isHistoricalSelection(route.request()))
                  return route.fallback();
                const reply = await route.fetch();
                historyReceived.resolve();
                await releaseHistory.promise;
                await route.fulfill({ response: reply }).catch(() => {});
              };
              await page.route(selectUrl, holdHistory);
              try {
                await hide();
                await clickSidebarSession(/^产品策划$/, first.threadId);
                await waitForAccountFixture(
                  'deferred historical select',
                  historyReceived.promise,
                );
                const cancelled = page.waitForEvent('requestfailed', {
                  predicate: isHistoricalSelection,
                  timeout: 7_000,
                });
                void cancelled.catch(() => {});
                await automations.click();
                await cancelled;
                releaseHistory.resolve();
                await show();
                await panel.waitFor();
                expect((await snapshot()).openings).toBe(5);
              } finally {
                releaseHistory.resolve();
                await page.unroute(selectUrl, holdHistory);
              }
              await page.evaluate((address) => {
                history.pushState(null, '', address);
                window.dispatchEvent(new PopStateEvent('popstate'));
              }, returnAddress);
              await waitForFocusedRoot(pendingB);
            } finally {
              releaseList.resolve();
              releaseRead.resolve();
              await page.unroute(rpc, holdReads);
              await binding.evaluate((value) => value.dispose());
              await binding.dispose();
            }

            // Exercise the actual grant listener order with the registration
            // interceptor removed and the manager closed.
            await clickSidebarSession(/^数据分析$/, pendingB.threadId);
            await waitForFocusedRoot(pendingB);
            const scheduleAddress = {
              threadId: pendingB.threadId,
              nativeId: pendingB.nativeSessionId,
            };
            await setSettingsAccess!(false);
            await page.waitForFunction(({ threadId, nativeId }) => {
              const state = window.__a6Observed?.inspectSidebar(
                threadId,
                nativeId,
              );
              return (
                state?.schedule === undefined &&
                state?.authorizedCatalog === false
              );
            }, scheduleAddress);
            const passiveReply = page.waitForResponse((response) => {
              if (response.url() !== rpc) return false;
              const body = response.request().postDataJSON();
              return (
                body?.endpoint === 'schedule/catalog' &&
                !JSON.parse(body.envelope).payload.args.includeUnopened
              );
            });
            void passiveReply.catch(() => {});
            await setSettingsAccess!(true);
            await page.waitForFunction(({ threadId, nativeId }) => {
              const schedule = window.__a6Observed?.inspectSidebar(
                threadId,
                nativeId,
              ).schedule;
              return schedule?.settled === true || schedule?.status === 'error';
            }, scheduleAddress);
            expect(
              await page.evaluate(
                ({ threadId, nativeId }) =>
                  window.__a6Observed!.inspectSidebar(threadId, nativeId),
                scheduleAddress,
              ),
            ).toMatchObject({
              schedule: { status: 'ready', settled: true },
              authorizedCatalog: true,
            });
            const reply = await passiveReply;
            expect(reply.ok()).toBe(true);
            expect(await reply.finished()).toBeNull();
            expect(await panel.count()).toBe(0);
            return;
          }
          const nativeModelMenu = page.locator('[data-model-menu]');
          const modelTrigger = (conversation = nativeConversation(page)) =>
            conversation.locator(
              '[data-slot="conversation.input.model"] button[aria-haspopup="menu"]',
            );
          async function openDraftModelChoices() {
            await nativeModelMenu.waitFor();
            const openModels = nativeModelMenu.getByRole('menuitem', {
              name: /^模型/,
            });
            if (await openModels.isVisible()) await openModels.click();
            await nativeModelMenu.getByRole('menuitemradio').first().waitFor();
            return nativeModelMenu;
          }
          if (selectedScenario === 'draft-native-menus') {
            phase = selectedScenario;
            const root = directory.roots[0]!;
            const selection = { workspaceId, employeeInstanceId };
            const material = await publishBrandMediaReference(
              isolated,
              context,
              {
                fileName: '首发企业资料.txt',
                text: 'MANAGED_DRAFT_MATERIAL_MARKER',
              },
            );
            const panel = createEmployeePanelsHttpClient(selection, {
              expectedViewerId: viewerId,
              expectedLoginSessionId: login.id,
              fetch: (input, init = {}) => {
                const headers = new Headers(init.headers);
                headers.set('cookie', 'allrice_session=' + token);
                headers.set('origin', origin);
                return fetch(new URL(String(input), origin), {
                  ...init,
                  headers,
                });
              },
            });
            const deliveryName = '本人交付文件.md';
            const delivery = await panel.uploadDeliverable(
              {
                workspaceId,
                requestId: randomUUID(),
                fileName: deliveryName,
                mediaType: 'text/markdown',
                contentBase64: Buffer.from(
                  'MANAGED_DRAFT_DELIVERY_MARKER',
                ).toString('base64'),
              },
              active,
            );
            await db`insert into allrice_deliverable_versions
              (id,organization_id,workspace_id,owner_id,object_id,series_id,version,session_id,file_name,format)
              values (${randomUUID()},${organizationId},${workspaceId},${viewerId},
                ${delivery.objectId},${randomUUID()},1,${root.threadId},${deliveryName},'markdown')`;
            const rpcUrl = origin + '/api/v1/d-entry/account/rpc';
            const historicalCatalogs = new Set([
              'commands/list',
              'skills/list',
            ]);
            const historicalReads: PlaywrightRequest[] = [];
            const recordHistoricalRead = (request: PlaywrightRequest) => {
              if (
                request.url() === rpcUrl &&
                request.method() === 'POST' &&
                historicalCatalogs.has(request.postDataJSON().endpoint)
              )
                historicalReads.push(request);
            };
            page.on('request', recordHistoricalRead);
            await page.goto(
              origin +
                '/?' +
                new URLSearchParams({ ...selection, threadId: root.threadId }),
            );
            await page.waitForFunction(
              () => window.__a6Observed?.generation() != null,
            );
            await waitForFocusedRoot(root);
            const historicalAddress = {
              threadId: root.threadId,
              nativeSessionId: root.nativeSessionId,
            };
            await page.waitForFunction(
              ({ threadId, nativeSessionId }) =>
                window.__a6Observed?.inspectSidebar(threadId, nativeSessionId)
                  .openState === 'open',
              historicalAddress,
            );
            // Trigger the original composer so both browser-side catalog
            // caches settle, including a retry of any failed initial warmup.
            const historicalEditor = composer(root).and(
              page.locator('[contenteditable="true"]'),
            );
            const historicalMenu = page
              .locator('[data-trigger-menu]')
              .getByRole('listbox');
            await historicalEditor.fill('/');
            await historicalMenu
              .getByRole('option', { name: /模型|model/i })
              .first()
              .waitFor();
            await historicalMenu
              .getByRole('option', { name: /office/ })
              .waitFor();
            for (const method of historicalCatalogs)
              expect(
                calls.some(
                  (call) => call.method === method && call.wireOk === true,
                ),
                method,
              ).toBe(true);
            await historicalEditor.press('Escape');
            await historicalEditor.fill('');
            await historicalMenu.waitFor({ state: 'hidden' });
            const nativeBefore = await guestSessions();
            const savedThreads = () => db`select id from allrice_chat_sessions
              where owner_id=${viewerId} and workspace_id=${workspaceId} order by id`;
            const instance = () =>
              db`select instance_id,lease_epoch,vm_id from person_virtual_machines where person_id=${viewerId}`;
            const before = {
              threads: await savedThreads(),
              vm: await instance(),
            };
            const preSendRpc: string[] = [];
            const recordDraftRpc = (request: PlaywrightRequest) => {
              if (request.url() === rpcUrl && request.method() === 'POST')
                preSendRpc.push(request.postDataJSON().endpoint);
            };
            const plus = page.getByRole('button', {
              name: /和 产品策划 开新会话/,
            });
            await plus.focus();
            await waitForAccountFixture(
              'historical composer requests to finish',
              (async () => {
                for (const request of historicalReads)
                  await (await request.response())?.finished();
                await Promise.allSettled([...webRequests]);
              })(),
            );
            page.off('request', recordHistoricalRead);
            page.on('request', recordDraftRpc);
            const draftRpcUrl = origin + '/api/v1/d-entry/account/rpc';
            const isSkillRead = (request: PlaywrightRequest) => {
              if (request.url() !== draftRpcUrl || request.method() !== 'POST')
                return false;
              const fields = request.postDataJSON();
              return (
                fields.endpoint === 'skills/list' &&
                JSON.parse(fields.envelope).payload.args.request.sessionId ===
                  explicitCreates[0]?.nativeSessionId
              );
            };
            let skillRevision: string | undefined = 'fixture-alpha-v1';
            const catalogArrived = Promise.withResolvers<void>();
            const releaseCatalog = Promise.withResolvers<void>();
            let holdCatalog = true;
            let catalogNavigation = 0;
            const changingCatalog = async (route: Route) => {
              if (!isSkillRead(route.request())) return route.fallback();
              const navigation = catalogNavigation;
              const response = await route.fetch();
              if (!response.ok()) return route.fulfill({ response });
              const frame = await response.json();
              if (frame.result.ok) {
                const value = frame.result.value;
                if (!skillRevision)
                  value.skills = value.skills.filter(
                    ({ name }: { name: string }) => name !== 'alphaear-stock',
                  );
                value[accountDraftSkillRevisionsKey] = [
                  { name: 'office', revision: 'fixture-office-v1' },
                  ...(skillRevision
                    ? [{ name: 'alphaear-stock', revision: skillRevision }]
                    : []),
                ];
              }
              const held = holdCatalog;
              if (held) {
                holdCatalog = false;
                catalogArrived.resolve();
                await releaseCatalog.promise;
              }
              await route.fulfill({ response, json: frame }).catch((error) => {
                if (
                  navigation === catalogNavigation ||
                  !String(error).includes('Route is already handled')
                )
                  throw error;
              });
            };
            await page.route(draftRpcUrl, changingCatalog);
            await plus.evaluate((button: HTMLButtonElement) => {
              for (let count = 0; count < 20; count++) button.click();
            });
            await expect.poll(() => explicitCreates.length).toBe(1);
            const admitted = explicitCreates[0]!;
            await waitForFocusedRoot(admitted);
            const local = nativeConversation(page);
            const field = editor(admitted);
            await field.waitFor();
            const other = directory.roots.find(
              ({ employeeInstanceId: id }) => id !== employeeInstanceId,
            )!;
            try {
              await waitForAccountFixture(
                'first native skill catalog',
                catalogArrived.promise,
              );
              catalogNavigation++;
              await clickSidebarSession(/^数据分析$/, other.threadId);
              await waitForFocusedRoot(other);
            } finally {
              releaseCatalog.resolve();
            }
            await clickSidebarNewSession(plus);
            await waitForFocusedRoot(admitted);
            expect(explicitCreates).toHaveLength(1);
            expect(
              await page.locator('[data-allrice-session-draft]').count(),
            ).toBe(0);
            const menu = page.locator('[data-trigger-menu]');
            const choose = (name: string | RegExp) =>
              menu.getByRole('option', { name }).click();
            async function chooseOffice() {
              await clearGuideDraft(field);
              await field.press('/');
              await field.pressSequentially('office');
              await choose(/office/i);
            }
            await field.pressSequentially('撤销这段输入');
            await field.press('Control+z');
            await expect.poll(() => field.innerText()).toBe('');
            await chooseOffice();
            await field.press('End');
            await field.press('/');
            await field.pressSequentially('alphaear-stock');
            await menu
              .getByRole('option', { name: /alphaear-stock/i })
              .waitFor();
            await field.press('Enter');
            await expect
              .poll(() => field.innerText())
              .toMatch(/\/office.*\/alphaear-stock/s);
            skillRevision = 'fixture-alpha-v2';
            catalogNavigation++;
            await page.reload({ waitUntil: 'domcontentloaded' });
            await waitForFocusedRoot(admitted);
            await expect
              .poll(() => field.innerText())
              .toMatch(/\/office.*\/alphaear-stock/s);
            const send = local.getByRole('button', {
              name: '发送消息',
              exact: true,
            });
            for (const revision of ['fixture-alpha-v2', undefined]) {
              skillRevision = revision;
              const checked = page.waitForResponse((response) =>
                isSkillRead(response.request()),
              );
              await send.click();
              expect((await checked).status()).toBe(200);
              await page
                .getByText('所选技能已变更，请重新选择。')
                .first()
                .waitFor();
            }
            expect(preSendRpc).not.toContain('session/prompt');
            expect(await sessionRow(admitted.threadId).count()).toBe(0);
            catalogNavigation++;
            await page.unroute(draftRpcUrl, changingCatalog);
            const skillCatalog = page.waitForResponse((response) =>
              isSkillRead(response.request()),
            );
            void skillCatalog.catch(() => {});
            await page.reload({ waitUntil: 'domcontentloaded' });
            await waitForFocusedRoot(admitted);
            await clearGuideDraft(field);
            await local.locator('input[type="file"]').setInputFiles({
              name: '首发附件.txt',
              mimeType: 'text/plain',
              buffer: Buffer.from('test file'),
            });
            for (const origin of ['paste', 'drop'] as const) {
              const fileName = `${origin}-attachment.txt`;
              await local.evaluate(
                (target, { origin, fileName }) => {
                  const data = new DataTransfer();
                  data.items.add(
                    new File(['native attachment'], fileName, {
                      type: 'text/plain',
                    }),
                  );
                  target.dispatchEvent(
                    origin === 'paste'
                      ? new ClipboardEvent('paste', {
                          clipboardData: data,
                          bubbles: true,
                          cancelable: true,
                        })
                      : new DragEvent('drop', {
                          dataTransfer: data,
                          bubbles: true,
                          cancelable: true,
                        }),
                  );
                },
                { origin, fileName },
              );
              const remove = local.getByRole('button', {
                name: '移除文件 ' + fileName,
                exact: true,
              });
              await remove.click();
              await remove.waitFor({ state: 'detached' });
            }
            await modelTrigger().click();
            const models = await openDraftModelChoices();
            await models
              .getByRole('menuitemradio', { name: /OpenAI API/ })
              .click();
            await expect
              .poll(() => modelTrigger().innerText())
              .toMatch(/OpenAI API.*High/s);
            const pinnedModel = await readDEntryAccountModelSelection(
              admitted,
              db,
            );
            expect(pinnedModel?.selected).toEqual({
              provider: 'openai',
              model: 'gpt-6.2-sol',
              reasoningEffort: 'high',
            });

            const append = async (text: string) => {
              await field.press('End');
              await field.pressSequentially(text);
            };
            await chooseOffice();
            const skillReply = await skillCatalog;
            expect(skillReply.status()).toBe(200);
            const availableSkills = (await skillReply.json()).result.value;
            expect(availableSkills.skills).toEqual(
              expect.arrayContaining([
                expect.objectContaining({ name: 'office' }),
              ]),
            );
            expect(
              accountDraftSkillRevisionsSchema.parse(
                availableSkills[accountDraftSkillRevisionsKey],
              ),
            ).toEqual([]);
            await append('请核对 @');
            await choose('企业资料');
            await choose(material.fileName);
            await append('和 @');
            await choose(deliveryName);
            await append('后通知 @');
            await choose('数据分析');
            expect(
              await local
                .getByRole('button', { name: '移除文件 首发附件.txt' })
                .count(),
            ).toBe(1);
            expect(await savedThreads()).toEqual(
              expect.arrayContaining([
                ...before.threads,
                { id: admitted.threadId },
              ]),
            );
            expect(await savedThreads()).toHaveLength(
              before.threads.length + 1,
            );
            expect(await guestSessions()).toHaveLength(nativeBefore.length + 1);
            expect(await instance()).toEqual(before.vm);
            expect(await sessionRow(admitted.threadId).count()).toBe(0);
            expect(
              await db`select id from allrice_d_entry_task_queue where thread_id=${admitted.threadId}`,
            ).toEqual([]);
            expect(
              await db`select run_id from allrice_employee_runs where session_id=${admitted.threadId}`,
            ).toEqual([]);
            page.off('request', recordDraftRpc);
            expect(preSendRpc).not.toContain('session/prompt');
            expect(preSendRpc).toContain('session/selectModel');

            await runtime.close();
            expect(await taskQueue.cancel(context, queued.id)).toBe(
              'cancelled',
            );
            await taskQueue.configureAccount(viewerId, 2);
            const loaded =
              Promise.withResolvers<
                Parameters<DEntryTaskNativeInbox['send']>[0]
              >();
            const draftRuntime = startDraftPromptRuntime(async (task) => {
              // The production inbox synchronizes the admitted root's saved
              // route before the Guest offer. This fixture owns the offer.
              const route = await resolveAccountModelRoute(
                admitted,
                modelSelection,
                {
                  provider: 'openai-codex',
                  model: 'gpt-6.2-sol',
                },
              );
              expect(route?.selected).toEqual({
                provider: 'openai',
                model: 'gpt-6.2-sol',
                reasoningEffort: 'high',
              });
              expect(
                await guestRpc('session/selectModel', {
                  request: {
                    sessionId: task.nativeSessionId,
                    ...route!.selected,
                  },
                }),
              ).toMatchObject({ selected: route!.selected });
              loaded.resolve(task);
            });
            try {
              await local
                .getByRole('button', { name: '发送消息', exact: true })
                .click();
              const task = await waitForAccountFixture(
                'native structured first prompt',
                loaded.promise,
                12_000,
              );
              expect(explicitCreates).toHaveLength(1);
              expect(task.threadId).toBe(admitted.threadId);
              expect(task.input.draftModelExpectation).toEqual({
                ...pinnedModel!.selected,
                revision: pinnedModel!.revision,
              });
              expect(task.input.draftSkillsExpectation).toBeUndefined();
              const content = z
                .object({
                  content: z.array(
                    z.object({ type: z.string(), text: z.string().optional() }),
                  ),
                })
                .parse(task.input.request).content;
              expect(content.some(({ type }) => type === 'file')).toBe(true);
              const text = content.find(({ type }) => type === 'text')?.text;
              expect(text).toContain('/office');
              expect(text).toContain('@数据分析');
              expect(
                text
                  ?.split('\n')
                  .map(decodeEmployeeFileMention)
                  .filter(Boolean),
              ).toEqual([
                expect.objectContaining({
                  threadId: task.threadId,
                  label: material.fileName,
                  pin: expect.objectContaining({
                    kind: 'material',
                    sourceId: material.pin.sourceId,
                  }),
                }),
                expect.objectContaining({
                  threadId: task.threadId,
                  label: deliveryName,
                  pin: expect.objectContaining({
                    kind: 'deliverable',
                    objectId: delivery.objectId,
                  }),
                }),
              ]);
              await waitForThreadAddress(task.threadId);
              const native = await vi
                .waitFor(
                  async () => {
                    const payload = JSON.parse(
                      await readFile(
                        join(
                          host.root,
                          'fixture-plugin',
                          'draft-model-input.json',
                        ),
                        'utf8',
                      ),
                    ) as Pick<
                      GatewayModelInput,
                      'messages' | 'reasoningEffort'
                    > & { sessionId: string; provider: string; model: string };
                    expect(payload.sessionId).toBe(task.nativeSessionId);
                    return payload;
                  },
                  { timeout: 8_000 },
                )
                .catch(async (cause: unknown) => {
                  const nativeTurn = await readFile(
                    join(
                      host.root,
                      'fixture-plugin',
                      'draft-turn-' + task.nativeSessionId + '.json',
                    ),
                    'utf8',
                  ).catch(() => '');
                  throw Error(
                    'Native first prompt did not reach the model ' + nativeTurn,
                    { cause },
                  );
                });
              expect(native).toMatchObject({
                provider: 'openai',
                model: 'gpt-6.2-sol',
                reasoningEffort: 'high',
              });
              expect(native.messages).toEqual(
                expect.arrayContaining([
                  expect.objectContaining({
                    source: expect.objectContaining({
                      kind: 'skill-invocation',
                      name: 'office',
                    }),
                    content: expect.arrayContaining([
                      expect.objectContaining({
                        text: expect.stringContaining(
                          'DRAFT_NATIVE_SKILL_INJECTION_MARKER',
                        ),
                      }),
                    ]),
                  }),
                ]),
              );
              const human = native.messages.find(
                (message) =>
                  message.role === 'user' &&
                  message.source?.kind === 'user' &&
                  message.content.some(
                    (part) => part.type === 'text' && part.text === text,
                  ),
              );
              expect(human?.id).toBeTypeOf('string');
              const identity = await requireEmployeePanelsAccess(context, {
                ...selection,
                threadId: task.threadId,
              });
              const prepare = createProductionFileMentionContext(
                runtimeFixtureStorage(db),
              );
              const references = await prepare(
                {
                  provider: native.provider,
                  context,
                  employeeInstanceId,
                  employeeRelease: identity.employeeVersionId,
                  allriceThreadRef: task.threadId,
                } as ModelCallBinding,
                native.messages,
                new Set([human!.id!]),
                active,
              );
              expect(JSON.stringify(references?.messages)).toContain(
                material.text,
              );
              expect(JSON.stringify(references?.messages)).toContain(
                'MANAGED_DRAFT_DELIVERY_MARKER',
              );
              const dispatch = vi.fn(async () => {});
              await references!.withCurrent(active, undefined, dispatch);
              expect(dispatch).toHaveBeenCalledOnce();
            } finally {
              await draftRuntime.close();
            }
            return;
          }
          if (selectedScenario === 'composer-parity') {
            const root = directory.roots[0]!;
            const previous = directory.roots[1]!.nativeSessionId;
            await page.addInitScript(
              ({ previous, loginSessionId, workspaceId }) => {
                const saved = JSON.stringify({ sessionId: previous });
                localStorage.setItem('dsh.sessions.current', saved);
                sessionStorage.setItem(
                  `allrice:d-entry:conversation:v1:${loginSessionId}/${workspaceId}/dsh.sessions.current`,
                  saved,
                );
                function scan() {
                  const oldInput = document.querySelector(
                    `[data-conversation-variant="main"][data-conversation-session="${previous}"] [data-composer-input]`,
                  );
                  if (
                    oldInput?.getClientRects().length &&
                    getComputedStyle(oldInput).visibility === 'visible'
                  ) {
                    document.documentElement.dataset.previousComposerPaint = '';
                  }
                  requestAnimationFrame(scan);
                }
                requestAnimationFrame(scan);
              },
              { previous, loginSessionId: state.loginSessionId, workspaceId },
            );
            await page.goto(
              origin +
                '/?' +
                new URLSearchParams({
                  workspaceId,
                  employeeInstanceId,
                  threadId: root.threadId,
                }),
            );
            await waitForFocusedRoot(root);
            await page
              .locator(
                `[data-conversation-variant="main"][data-conversation-session="${root.nativeSessionId}"] [data-composer-input]`,
              )
              .waitFor();
            expect(
              await page.evaluate(() => ({
                current: JSON.parse(
                  localStorage.getItem('dsh.sessions.current') ?? '{}',
                ).sessionId,
                previousPaint: document.documentElement.hasAttribute(
                  'data-previous-composer-paint',
                ),
              })),
            ).toEqual({ current: root.nativeSessionId, previousPaint: false });
            const savedMessage = '量测已有会话的真实原生编辑器';
            await guestRpc('session/prompt', {
              request: {
                sessionId: root.nativeSessionId,
                requestId: randomUUID(),
                mode: 'queue',
                content: [{ type: 'text', text: savedMessage }],
              },
            });
            await page.getByText(savedMessage, { exact: true }).waitFor();
            await verifyDraftComposerParity(page, {
              nativeAccent: employeeColorPalette.blue.value,
              draftAccent: employeeColorPalette.blue.value,
              async openDraft() {
                const expand = page.getByRole('button', {
                  name: '展开侧边栏',
                  exact: true,
                });
                if (await expand.isVisible()) await expand.click();
                await clickSidebarNewSession(
                  page.getByRole('button', { name: /和 产品策划 开新会话/ }),
                );
                await expect.poll(() => explicitCreates.length).toBe(1);
                const draft = explicitCreates[0]!;
                await waitForFocusedRoot(draft);
                await editor(draft).waitFor();
                await page.waitForURL(
                  (url) => url.searchParams.get('mode') === 'draft',
                );
              },
              async openNative() {
                await clickSidebarSession(/^产品策划$/, root.threadId);
                await waitForFocusedRoot(root);
                await waitForThreadAddress(root.threadId);
              },
              async setTheme(mode) {
                await page.evaluate(
                  (theme) => window.__a6Observed!.setTheme(theme),
                  mode,
                );
              },
            });
            return;
          }
          if (
            selectedScenario === 'composer-handoff-overlay' ||
            selectedScenario === 'composer-handoff-classic'
          ) {
            phase = selectedScenario;
            const overlayScrollbar =
              selectedScenario === 'composer-handoff-overlay';
            const root = directory.roots[0]!;
            await page.goto(
              origin +
                '/?' +
                new URLSearchParams({
                  workspaceId,
                  employeeInstanceId,
                  threadId: root.threadId,
                }),
            );
            await waitForFocusedRoot(root);
            beforeDraftPublication = async (draftThreadId) => {
              if (explicitCreates.length === 1) {
                await page.waitForFunction((id) => {
                  const heading = document.querySelector(
                    `[data-employee-heading="${CSS.escape(id)}"]`,
                  );
                  return (
                    window.__a6Observed?.pendingSidebarEmployee() === id &&
                    heading?.getAttribute('data-active') === 'true'
                  );
                }, employeeInstanceId);
              }
              // Deliver a directory refresh before the select reply, while
              // the prepared draft is still private to the selection.
              const title = '交接前的目录 ' + explicitCreates.length;
              const refresh = await page.evaluateHandle(
                ({ threadId, title, draftThreadId }) => {
                  const port = window.__ALLRICE_ACCOUNT_WORKBENCH__!;
                  const seen = Promise.withResolvers<{
                    hasDraftSession: boolean;
                    hasDraftRoot: boolean;
                  }>();
                  const unsubscribe = port.subscribeDirectory(() => {
                    const directory = port.getDirectory();
                    if (
                      directory?.workspace.sessions.some(
                        (row) => row.id === threadId && row.title === title,
                      )
                    )
                      seen.resolve({
                        hasDraftSession: directory.workspace.sessions.some(
                          ({ id }) => id === draftThreadId,
                        ),
                        hasDraftRoot: directory.roots.some(
                          ({ target }) => target.threadId === draftThreadId,
                        ),
                      });
                  });
                  return { seen: seen.promise, unsubscribe };
                },
                { threadId: root.threadId, title, draftThreadId },
              );
              try {
                await db`update allrice_chat_sessions set title = ${title} where id = ${root.threadId}`;
                await refreshFixtureTitles!();
                expect(
                  await waitForAccountFixture(
                    'the directory refresh before draft selection',
                    refresh.evaluate(({ seen }) => seen),
                    5_000,
                  ),
                ).toEqual({ hasDraftSession: false, hasDraftRoot: false });
              } finally {
                await refresh
                  .evaluate(({ unsubscribe }) => unsubscribe())
                  .catch(() => {});
                await refresh.dispose();
              }
              // Hold a refresh for the old anchor until the draft reserves its revision.
              if (explicitCreates.length === 2) return captureFixtureRefresh!();
            };
            if (overlayScrollbar) {
              await page.addStyleTag({
                content:
                  '[data-conversation-scroll]{scrollbar-width:thin!important}',
              });
            }
            await runtime.close();
            expect(await taskQueue.cancel(context, queued.id)).toBe(
              'cancelled',
            );
            await taskQueue.configureAccount(viewerId, 2);
            let releaseIntake: PromiseWithResolvers<void> | undefined;
            const draftRuntime = startDraftPromptRuntime(async () => {
              await releaseIntake?.promise;
            });
            const local = nativeConversation(page);
            const mobile = {
              width: 390,
              height: 720,
              theme: overlayScrollbar ? 'light' : 'dark',
              preference: undefined,
            } as const;
            const scenarios = [
              {
                width: 1440,
                height: 900,
                theme: 'light',
                preference: undefined,
                fontSize: 14,
                lines: 1,
                file: false,
              },
              {
                width: 1281,
                height: 800,
                theme: 'dark',
                preference: '760.25',
                fontSize: 14,
                lines: 4,
                file: false,
              },
              { ...mobile, fontSize: 14, lines: 14, file: true },
              ...[10, 13, 22].map((fontSize) => ({
                ...mobile,
                fontSize,
                lines: 2,
                file: false,
              })),
            ] as const;
            try {
              for (const sample of scenarios) {
                const {
                  width,
                  height,
                  theme,
                  preference,
                  fontSize,
                  lines,
                  file,
                } = sample;
                const name = [
                  selectedScenario,
                  width,
                  theme,
                  fontSize + 'px',
                ].join('-');
                await page.setViewportSize({ width, height });
                await page.evaluate(
                  async ({ theme, preference, fontSize }) => {
                    const key = 'dsh.conversation.contentWidth';
                    if (preference === undefined) localStorage.removeItem(key);
                    else localStorage.setItem(key, preference);
                    window.__a6Observed!.setTheme(theme);
                    window.__a6Observed!.setTextFontSize(fontSize);
                    await document.fonts.ready;
                  },
                  { theme, preference, fontSize },
                );
                const expand = page.getByRole('button', {
                  name: '展开侧边栏',
                  exact: true,
                });
                if (await expand.isVisible()) await expand.click();
                const sidebarFrames =
                  overlayScrollbar && width === 1440
                    ? await recordAutomationSidebar(page)
                    : undefined;
                const createdCount = explicitCreates.length;
                const creationRequest = page.waitForRequest((request) => {
                  return (
                    request.url() ===
                      origin + '/api/v1/d-entry/account/select' &&
                    typeof request.postDataJSON()?.operationId === 'string'
                  );
                });
                void creationRequest.catch(() => {});
                await clickSidebarNewSession(
                  page.getByRole('button', { name: /和 产品策划 开新会话/ }),
                );
                const reply = await (await creationRequest).response();
                expect(reply?.status()).toBe(200);
                const receipt = accountSelectReceiptSchema.parse(
                  await reply!.json(),
                );
                expect(draftRosterRevisions.get(receipt.threadId)).toBe(
                  receipt.directory.revision - 1,
                );
                await expect
                  .poll(() => explicitCreates.length)
                  .toBe(createdCount + 1);
                const input = local.getByRole('textbox');
                const admitted = explicitCreates.at(-1)!;
                expect(admitted.threadId).toBe(receipt.threadId);
                await waitForFocusedRoot(admitted);
                const model = modelTrigger(local);
                await expect
                  .poll(() => model.innerText(), { timeout: 7_000 })
                  .toMatch(/Codex OAuth.*High/s);
                if (fontSize === 14 && width === 1440) {
                  expect(
                    await model.evaluate((button) => {
                      const { blockSize, padding, fontSize, lineHeight } =
                        getComputedStyle(button);
                      return { blockSize, padding, fontSize, lineHeight };
                    }),
                  ).toEqual({
                    blockSize: '28px',
                    padding: '0px 4px 0px 8px',
                    fontSize: '13px',
                    lineHeight: '20px',
                  });
                }

                await expect
                  .poll(() =>
                    input.evaluate((node) =>
                      getComputedStyle(node)
                        .getPropertyValue('--dsh-content-font-size')
                        .trim(),
                    ),
                  )
                  .toBe(fontSize + 'px');
                const message = Array.from(
                  { length: lines },
                  (_, line) =>
                    '核对交接 ' + width + '，第 ' + (line + 1) + ' 行',
                ).join('\n');
                await input.fill(message);
                if (file)
                  await local.locator('input[type="file"]').setInputFiles({
                    name: 'composer-handoff.png',
                    mimeType: 'image/png',
                    buffer: Buffer.from(
                      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
                      'base64',
                    ),
                  });
                releaseIntake = Promise.withResolvers<void>();
                const request = page.waitForRequest((request) => {
                  if (
                    !request.url().endsWith('/api/v1/d-entry/account/rpc') ||
                    request.method() !== 'POST'
                  )
                    return false;
                  return request.postDataJSON().endpoint === 'session/prompt';
                });
                const readFrames = await recordFirstPromptComposer(page);
                try {
                  const send = local
                    .getByRole('button', { name: '发送消息' })
                    .click();
                  await request;
                  expect(await sessionRow(admitted.threadId).count()).toBe(0);
                  releaseIntake.resolve();
                  await send;
                  const content = page.locator(
                    '[data-conversation-session="' +
                      admitted.nativeSessionId +
                      '"][data-content-phase=active]',
                  );
                  const nativeCard = content.locator('[data-composer-card]');
                  await nativeCard.waitFor();
                  await waitForThreadAddress(admitted.threadId);
                  await waitForFocusedRoot(admitted);
                  await content
                    .getByText(message.split('\n').at(-1)!, { exact: false })
                    .first()
                    .waitFor();
                  expect(
                    await nativeCard.evaluate((node) =>
                      getComputedStyle(node)
                        .getPropertyValue('--dsh-content-font-size')
                        .trim(),
                    ),
                  ).toBe(fontSize + 'px');
                  await readFrames(
                    name,
                    overlayScrollbar ? 'overlay' : 'classic',
                  );
                  await sidebarFrames?.();
                  // Settle the current prompt's directory publication before
                  // preparing another draft and staging its directory refresh.
                  await page.waitForFunction(
                    (threadId) =>
                      window.__ALLRICE_ACCOUNT_WORKBENCH__
                        ?.getDirectory()
                        ?.workspace.sessions.some(
                          (row) =>
                            row.id === threadId && !row.awaitingFirstPrompt,
                        ),
                    admitted.threadId,
                  );
                  const scrollport = content.locator(
                    '[data-conversation-scroll]',
                  );
                  await expect
                    .poll(() =>
                      scrollport.evaluate(
                        (port) =>
                          port.scrollHeight -
                          port.clientHeight -
                          port.scrollTop,
                      ),
                    )
                    .toBeLessThanOrEqual(1);
                  expect(
                    await content
                      .locator(
                        '[data-allrice-first-prompt-height], [data-allrice-first-prompt-model]',
                      )
                      .count(),
                  ).toBe(0);
                  await editor(admitted).pressSequentially('next');
                  expect(await editor(admitted).innerText()).toBe('next');
                } catch (cause) {
                  throw new Error(
                    name +
                      ' ' +
                      JSON.stringify({
                        url: page.url(),
                        failures: failedResponses.slice(-5),
                        exchanges: exchanges.slice(-5),
                        draft: await local.allTextContents(),
                        focus: await page.evaluate(() =>
                          window.__a6Observed?.inspect(),
                        ),
                      }),
                    { cause },
                  );
                } finally {
                  releaseIntake.resolve();
                }
              }
              expect(explicitCreates).toHaveLength(scenarios.length);
              expect(errors).toEqual([]);
            } finally {
              await draftRuntime.close();
            }
            return;
          }
          if (selectedScenario === 'appearance-no-storage') {
            phase = 'appearance-no-storage';
            await page.addInitScript(() => {
              Object.defineProperty(window, 'localStorage', {
                configurable: true,
                get() {
                  throw new DOMException('Storage blocked', 'SecurityError');
                },
              });
            });
            await page.emulateMedia({ colorScheme: 'dark' });
            const root = directory.roots[0]!;
            await expectAccountBootLoading(
              page,
              () => page.goto(origin, { waitUntil: 'commit' }),
              editor(root),
              'dark',
              await createBrowserArtifacts(),
            );
            await waitForFocusedRoot(root);
            expect(
              await page.evaluate(() => ({
                source: document.documentElement.dataset.dsThemeSource,
                scheme: document.documentElement.style.colorScheme,
                dark: document.body.hasAttribute('data-ds-dark-theme'),
              })),
            ).toEqual({ source: 'system', scheme: 'dark', dark: true });
            await page.emulateMedia({ colorScheme: 'light' });
            await expectAccountSurfaceLight(page);
            expect(errors).toEqual([]);
            return;
          }
          if (selectedScenario === 'cold-draft') {
            phase = 'cold-draft';
            const coldContinuation = {
              loginSessionId: context.sessionId,
              organizationId,
              personId: viewerId,
              workspaceId,
              employeeInstanceId,
              employeeVersionId: directory.workspace.employees.find(
                ({ instanceId }) => instanceId === employeeInstanceId,
              )!.currentVersion.id,
              operationId: randomUUID(),
              prompt: '冷启动时选中的推荐内容',
            };
            await page.addInitScript(
              ({ key, continuation }) => {
                if (sessionStorage.getItem(key)) return;
                sessionStorage.setItem(key, JSON.stringify(continuation));
                const scope = [
                  continuation.loginSessionId,
                  continuation.personId,
                  continuation.organizationId,
                  continuation.workspaceId,
                  continuation.employeeInstanceId,
                  'draft-first-prompt',
                ];
                localStorage.setItem(
                  'allrice:account-new:' + JSON.stringify(scope),
                  JSON.stringify({
                    id: continuation.operationId,
                    employeeVersionId: continuation.employeeVersionId,
                    phase: 'empty',
                  }),
                );
              },
              {
                key: accountDraftContinuationKey,
                continuation: coldContinuation,
              },
            );
            await page.addInitScript(() => {
              localStorage.setItem('dsh.sessionPanel.pinned', 'true');
            });
            const query = new URLSearchParams({
              workspaceId,
              employeeInstanceId,
              mode: 'draft',
            });
            const draftEditor = nativeConversation(page).getByRole('textbox');
            await expectUncachedAccountSystem(
              page,
              () => page.goto(origin + '/?' + query, { waitUntil: 'commit' }),
              draftEditor,
              viewerId,
            );
            const target = await draftEditor.evaluate((element) => {
              const nativeId = element
                .closest('[data-conversation-session]')
                ?.getAttribute('data-conversation-session');
              return window.__ALLRICE_ACCOUNT_WORKBENCH__
                ?.getDirectory()
                ?.roots.find(
                  ({ target }) => target.nativeSessionId === nativeId,
                )?.target;
            });
            expect(target?.employeeInstanceId).toBe(employeeInstanceId);
            await waitForFocusedRoot(target!);
            await expect.poll(() => browserEventFrames.length).toBe(1);
            expect(target?.threadId).toBe(coldContinuation.operationId);
            await expect
              .poll(() => draftEditor.innerText())
              .toContain(coldContinuation.prompt);
            const readContinuation = () =>
              page.evaluate(
                (key) =>
                  JSON.parse(sessionStorage.getItem(key) ?? 'null') as
                    typeof coldContinuation | null,
                accountDraftContinuationKey,
              );
            await expect
              .poll(async () => {
                const pointer = await readContinuation();
                return (
                  pointer && {
                    operationId: pointer.operationId,
                    prompt: pointer.prompt,
                  }
                );
              })
              .toEqual({
                operationId: coldContinuation.operationId,
                prompt: undefined,
              });
            const edited = '恢复推荐词后由用户改写的草稿';
            await draftEditor.fill(edited);
            await page.reload({ waitUntil: 'domcontentloaded' });
            await draftEditor.waitFor();
            await expect.poll(() => draftEditor.innerText()).toBe(edited);
            await expect.poll(() => browserEventFrames.length).toBe(2);
            const settings = page.getByRole('button', {
              name: '设置',
              exact: true,
            });
            await settings.waitFor();
            await chooseAccountAppearance(page, '深色', '跟随系统');
            await chooseAccountAppearance(page, '浅色');
            await draftEditor.fill('跨面板保留的草稿');
            await page
              .getByRole('button', { name: '自动化任务', exact: true })
              .click();
            await page.getByTestId('task-manager-page').waitFor();
            await settings.waitFor();
            await page
              .getByRole('button', { name: '职业技能', exact: true })
              .click();
            await page.getByRole('region', { name: '职业技能' }).waitFor();
            await settings.waitFor();
            await page
              .getByRole('button', { name: '返回聊天', exact: true })
              .click();
            await expect
              .poll(() => draftEditor.innerText())
              .toBe('跨面板保留的草稿');
            const draftCount = explicitCreates.length;
            await page
              .getByRole('button', { name: '自动化任务', exact: true })
              .click();
            await page
              .getByTestId('schedule-recommendations')
              .getByRole('button', { name: '每日简报', exact: true })
              .click();
            await page
              .getByRole('dialog', { name: '选择员工' })
              .getByRole('button', { name: '产品策划', exact: true })
              .click();
            await expect
              .poll(() => draftEditor.innerText())
              .toMatch(/^跨面板保留的草稿\s*\S+/);
            expect(explicitCreates).toHaveLength(draftCount);
            expect(new URL(page.url()).searchParams.get('threadId')).toBeNull();
            expect(browserEventFrames).toEqual(nativeEventFrames);
            const settingsCalls = calls.filter(
              ({ method }) =>
                method === 'settings/describe' || method === 'settings/mutate',
            );
            expect(settingsCalls.map(({ method }) => method)).toEqual(
              expect.arrayContaining(['settings/describe', 'settings/mutate']),
            );
            expect(
              settingsCalls.every(
                ({ status, wireOk }) => status === 200 && wireOk,
              ),
            ).toBe(true);
            const selectErrors: number[] = [];
            page.on('response', (response) => {
              if (
                new URL(response.url()).pathname ===
                  '/api/v1/d-entry/account/select' &&
                response.status() >= 400
              )
                selectErrors.push(response.status());
            });
            await clickEmployeeDetails(page, newEmployeeName);
            await page
              .getByRole('dialog', { name: newEmployeeName + '员工详情' })
              .getByRole('button', { name: '团队协作', exact: true })
              .click();
            await page
              .getByRole('dialog', { name: '团队协作', exact: true })
              .waitFor();
            expect(
              Object.fromEntries(new URL(page.url()).searchParams),
            ).toEqual({
              mode: 'draft',
              workspaceId,
              employeeInstanceId: newEmployee!.id,
            });
            const team = page.getByRole('dialog', {
              name: '团队协作',
              exact: true,
            });
            const example = await team.locator('blockquote').innerText();
            const zero = explicitCreates.at(-1)!;
            expect(zero.employeeInstanceId).toBe(newEmployee!.id);
            await team
              .getByRole('button', { name: '填入示例到对话', exact: true })
              .click();
            await expect
              .poll(async () => (await editor(zero).innerText()).trimEnd())
              .toBe(example);
            expect(await sessionRow(zero.threadId).count()).toBe(0);
            expect(
              await db`select id from allrice_chat_sessions where employee_instance_id=${newEmployee!.id} and archived_at is null`,
            ).toEqual([{ id: zero.threadId }]);
            expect(
              await db`select id from allrice_d_entry_task_queue where thread_id=${zero.threadId}`,
            ).toEqual([]);
            expect(
              await db`select run_id from allrice_employee_runs where session_id=${zero.threadId}`,
            ).toEqual([]);
            expect(
              await db`select l.id from allrice_model_usage_ledger l join allrice_route_decisions d on d.id=l.route_decision_id join allrice_employee_runs r on r.run_id=d.run_id where r.session_id=${zero.threadId}`,
            ).toEqual([]);
            await clickSidebarSession(/^产品策划$/, threadId);
            await waitForFocusedRoot(directory.roots[0]!);
            await settings.waitFor();
            await expectAccountSurfaceLight(page);
            expect(
              await page
                .locator('[data-session-panel-section="environment"]:visible')
                .count(),
            ).toBe(0);
            expect(
              await page.getByText(/缓存命中\s+\d+%|\d+\s+tok\/s/).count(),
            ).toBe(0);
            const size = page.viewportSize()!;
            for (const width of [1440, 390]) {
              await page.setViewportSize({ ...size, width });
              expect(
                await page
                  .locator('html')
                  .getAttribute('data-allrice-account-workbench'),
              ).not.toBeNull();
              for (const selector of [
                '[data-session-panel-toggle]',
                '[data-session-panel]',
                '[data-session-panel-probe]',
              ])
                expect(
                  await page.locator(selector).count(),
                  `${width} ${selector}`,
                ).toBe(0);
            }
            await page.setViewportSize(size);
            expect(selectErrors).toEqual([]);
            expect(errors).toEqual([]);
            return;
          }
          if (selectedScenario === 'settings-lifetime') {
            phase = 'settings-lifetime';
            await page.goto(origin);
            const first = directory.roots[0]!;
            const other = directory.roots.find(
              (root) => root.employeeInstanceId !== first.employeeInstanceId,
            )!;
            const trigger = page.locator('#chat-sidebar').getByRole('button', {
              name: '设置',
              exact: true,
            });
            const modal = page.locator('[data-shortcut-modal="settings"]');
            const slots = () =>
              page.evaluate(() => window.__a6Observed?.settingsSlots());
            await waitForAccountFixture(
              'native settings access baseline',
              settingsAccessReady.promise,
              10_000,
            );
            await expect.poll(() => trigger.isEnabled()).toBe(true);
            await expect
              .poll(slots)
              .toEqual({ shells: 1, launchers: 1, teardown: [] });
            await trigger.click();
            await modal.waitFor();
            const originalSize = page.viewportSize()!;
            for (const width of [1440, 390]) {
              await page.setViewportSize({
                width,
                height: width === 390 ? 844 : 900,
              });
              if (!(await modal.isVisible())) {
                await page
                  .getByRole('button', { name: '展开侧边栏', exact: true })
                  .click();
                await trigger.click();
                await modal.waitFor();
              }
              await modal
                .getByRole('button', { name: '账号管理', exact: true })
                .click();
              await modal
                .getByRole('heading', { name: '修改登录密码', exact: true })
                .waitFor();
              expect(await modal.locator('input[type=password]').count()).toBe(
                3,
              );
              expect(
                await modal
                  .getByRole('button', { name: '修改登录密码', exact: true })
                  .count(),
              ).toBe(0);
              await modal
                .getByRole('button', { name: '归档', exact: true })
                .click();
              await modal
                .getByRole('tab', { name: '已归档会话', exact: true })
                .waitFor();
              expect(await modal.getByRole('dialog').count()).toBe(0);
              expect(
                await page
                  .getByRole('dialog', { name: '已归档', exact: true })
                  .count(),
              ).toBe(0);
              expect(
                await page
                  .locator('#chat-sidebar')
                  .getByRole('button', { name: '查看归档', exact: true })
                  .count(),
              ).toBe(0);
              if (width === 390) {
                const tabs = await modal
                  .locator('nav button')
                  .evaluateAll((buttons) =>
                    buttons.map((button) => {
                      const box = button.getBoundingClientRect();
                      return {
                        x: box.x,
                        w: box.width,
                        label: button.textContent?.trim(),
                      };
                    }),
                  );
                expect(tabs.map(({ label }) => label)).toEqual([
                  '通用设置',
                  '账号管理',
                  '归档',
                ]);
                expect(tabs[0]!.w).toBeGreaterThan(75);
                expect(
                  Math.max(...tabs.map(({ w }) => w)) -
                    Math.min(...tabs.map(({ w }) => w)),
                ).toBeLessThanOrEqual(0.5);
                expect(
                  tabs[1]!.x - tabs[0]!.x - tabs[0]!.w,
                ).toBeGreaterThanOrEqual(3);
              }
            }
            await page.setViewportSize(originalSize);
            await page.keyboard.press('Escape');
            await modal.waitFor({ state: 'detached' });

            const footerFrames = () =>
              page.locator('#chat-sidebar').evaluateHandle((sidebar) => {
                const foot = sidebar.querySelector(
                  '[data-sidebar-footer]',
                )?.parentElement;
                const region = foot?.previousElementSibling;
                if (!foot || !region)
                  throw new Error('Settings footer is missing');
                const frames: number[][] = [];
                let frame = 0;
                const pick = (element: Element) => {
                  const { x, y, width, height } =
                    element.getBoundingClientRect();
                  return [x, y, width, height];
                };
                const sample = () => {
                  const button = sidebar.querySelector(
                    '[data-slot="sidebar.settings"] button[aria-label="设置"]',
                  );
                  frames.push(
                    button
                      ? [...pick(foot), ...pick(region), ...pick(button)]
                      : [],
                  );
                  frame = requestAnimationFrame(sample);
                };
                sample();
                return () => {
                  cancelAnimationFrame(frame);
                  return frames;
                };
              });
            const fallback = page.locator('[data-sidebar-settings-fallback]');

            await waitForFocusedRoot(first);
            for (const root of [other, first, other, first]) {
              await clickSidebarSession(
                root === first ? /^产品策划$/ : /^数据分析$/,
                root.threadId,
              );
              await waitForFocusedRoot(root);
            }
            for (const collapsed of [false, true]) {
              if (collapsed)
                await page.evaluate(() => window.__a6Observed!.toggleSidebar());
              await trigger.click();
              await modal.waitFor();
              const frames = await footerFrames();
              await setSettingsAccess!(false);
              await modal.waitFor({ state: 'detached' });
              await fallback.waitFor();
              expect(await fallback.getAttribute('inert')).not.toBeNull();
              await expect
                .poll(slots)
                .toMatchObject({ shells: 0, launchers: 0 });
              await page.evaluate(
                () =>
                  new Promise((resolve) =>
                    requestAnimationFrame(() => requestAnimationFrame(resolve)),
                  ),
              );
              await setSettingsAccess!(true);
              await fallback.waitFor({ state: 'detached' });
              await expect.poll(() => trigger.isEnabled()).toBe(true);
              const samples = await frames.evaluate((stop) => stop());
              await frames.dispose();
              expect(samples.length).toBeGreaterThan(2);
              expect(samples[0]).toHaveLength(12);
              for (const sample of samples) {
                expect(sample).toHaveLength(12);
                for (let index = 0; index < sample.length; index++)
                  expect(
                    Math.abs(sample[index]! - samples[0]![index]!),
                  ).toBeLessThanOrEqual(0.5);
              }
            }
            await expect
              .poll(slots)
              .toEqual({ shells: 1, launchers: 1, teardown: [0, 0] });
            await page.evaluate(() => window.__a6Observed!.toggleSidebar());
            await trigger.click();
            await modal.waitFor();

            expect(
              await page.evaluate(() => {
                window.dispatchEvent(
                  new PageTransitionEvent('pagehide', { persisted: true }),
                );
                return document.querySelectorAll(
                  '[data-shortcut-modal="settings"]',
                ).length;
              }),
            ).toBe(0);
            await page.waitForFunction(
              () => document.querySelector('#app')?.childElementCount === 0,
            );
            await Promise.all([
              page.waitForEvent('load'),
              page.evaluate(() =>
                window.dispatchEvent(
                  new PageTransitionEvent('pageshow', { persisted: true }),
                ),
              ),
            ]);
            await trigger.waitFor();
            await expect
              .poll(slots)
              .toEqual({ shells: 1, launchers: 1, teardown: [] });
            expect(await modal.count()).toBe(0);
            expect(
              consoleErrors.filter((message) =>
                message.includes('disposed registration'),
              ),
            ).toEqual([]);
            expect(errors).toEqual([]);
            return;
          }
          if (selectedScenario) {
            phase = 'native-first-receipt-' + selectedScenario;
            const scenario = selectedScenario;
            const initial = directory.roots[0]!;
            const rootRetirement =
              scenario === 'root' ||
              scenario === 'root-edited' ||
              scenario === 'root-next-rejected';
            let rotateMux: (() => void) | undefined;
            if (
              rootRetirement ||
              scenario === 'renew-other-employee' ||
              scenario === 'renew-other-published'
            ) {
              let generation = randomUUID();
              await page.routeWebSocket(
                /\/api\/v1\/d-entry\/account-mux\?/,
                (socket) => {
                  const upstream = socket.connectToServer();
                  const generationAtConnect = generation;
                  socket.onMessage((data) => upstream.send(data));
                  upstream.onMessage((data) => {
                    const wire = data.toString();
                    if (!wire.startsWith(accountFramePrefix))
                      return socket.send(data);
                    const frame = accountFrameSchema.parse(
                      JSON.parse(wire.slice(accountFramePrefix.length)),
                    );
                    if (frame.type !== 'directory') return socket.send(data);
                    socket.send(
                      accountFramePrefix +
                        JSON.stringify({
                          ...frame,
                          hostGeneration: generationAtConnect,
                        }),
                    );
                  });
                  rotateMux = () => {
                    generation = randomUUID();
                    socket.close({
                      code: 1012,
                      reason: 'fixture host replaced',
                    });
                  };
                },
              );
            }
            const retryPublication =
              scenario === 'early-native-publication-retry';
            const unavailablePublication =
              scenario === 'early-native-publication-unavailable';
            const reloadPublication =
              scenario === 'early-native-publication-reload' ||
              unavailablePublication;
            if (
              scenario === 'early-native-history' ||
              retryPublication ||
              reloadPublication
            ) {
              await page.addInitScript(
                (abortBudget) => {
                  const put = IDBObjectStore.prototype.put;
                  IDBObjectStore.prototype.put = function (
                    this: IDBObjectStore,
                    value,
                    key,
                  ) {
                    const write = put.call(this, value, key);
                    const first = Array.isArray(value) ? value[0] : undefined;
                    const transaction = this.transaction;
                    const complete = transaction.oncomplete;
                    if (
                      transaction.db.name === 'allrice-account-new' &&
                      this.name === 'intents' &&
                      (first?.phase === 'empty' || first?.phase === 'draft') &&
                      first.published === true &&
                      first.viewOwners?.length === 1 &&
                      complete &&
                      !window.__a6ReleaseBlankPublication
                    ) {
                      const failures = window.__a6PublicationAborts ?? 0;
                      if (failures < abortBudget) {
                        window.__a6PublicationAborts = failures + 1;
                        transaction.abort();
                        return write;
                      }
                      if (abortBudget) return write;
                      transaction.oncomplete = (event) => {
                        window.__a6ReleaseBlankPublication = () => {
                          window.__a6ReleaseBlankPublication = () => {};
                          complete.call(transaction, event);
                        };
                      };
                    }
                    return write;
                  };
                },
                retryPublication ? 2 : reloadPublication ? 1 : 0,
              );
            }
            await page.goto(origin + '/');
            await waitForFocusedRoot(initial);
            await runtime.close();
            expect(await taskQueue.cancel(context, queued.id)).toBe(
              'cancelled',
            );
            await taskQueue.configureAccount(viewerId, 2);
            const openSidebar = async () => {
              const trigger = page.getByRole('button', {
                name: '展开侧边栏',
                exact: true,
              });
              if (await trigger.isVisible()) await trigger.click();
            };
            const plus = (name: string, tab = page) =>
              tab.getByRole('button', {
                name: '和 ' + name + ' 开新会话',
                exact: true,
              });
            const newVisible = async (employee: string) => {
              await openSidebar();
              const count = explicitCreates.length;
              await clickSidebarNewSession(plus(employee));
              await expect.poll(() => explicitCreates.length).toBe(count + 1);
              const root = explicitCreates.at(-1)!;
              await waitForFocusedRoot(root);
              await editor(root).waitFor();
              expect(await sessionRow(root.threadId).count()).toBe(0);
              return root;
            };
            const text = '保留原始首发与附件';
            const file = 'retained-original.txt';
            const attachment = (tab = page, name = file) =>
              nativeConversation(tab).getByRole('button', {
                name: '移除文件 ' + name,
                exact: true,
              });
            const input = async (
              root: typeof initial,
              value = text,
              name = file,
              contents = 'original attachment',
            ) => {
              await editor(root).fill(value);
              await nativeConversation(page)
                .locator('input[type=file]')
                .setInputFiles({
                  name,
                  mimeType: 'text/plain',
                  buffer: Buffer.from(contents),
                });
              await attachment(page, name).waitFor();
            };
            const currentRequest = (threadId: string) =>
              page.evaluate((threadId) => {
                const workbench = window.__ALLRICE_ACCOUNT_WORKBENCH__!;
                const root = workbench
                  .getDirectory()
                  ?.roots.find(({ target }) => target.threadId === threadId);
                return root && workbench.firstPrompt?.read(root);
              }, threadId);
            if (scenario === 'legacy-draft-handoff') {
              const id = randomUUID();
              const legacyText = text + '\n@甲方案.txt 和 @乙说明.txt 以及 @残';
              const references = [
                {
                  displayed: '@残',
                  fileName: '原始引用.txt',
                  invalid: true as const,
                },
                { displayed: '@乙说明.txt', fileName: '乙说明.txt' },
                { displayed: '@甲方案.txt', fileName: '甲方案.txt' },
              ].map(({ displayed, fileName, invalid }) => ({
                start: legacyText.indexOf(displayed),
                end: legacyText.indexOf(displayed) + displayed.length,
                invalid,
                target: {
                  fileName,
                  pin: {
                    kind: 'deliverable',
                    objectId: randomUUID(),
                    checksum: 'sha256:' + 'b'.repeat(64),
                  },
                },
              }));
              await page.evaluate(
                async ({
                  id,
                  workspaceId,
                  employeeInstanceId,
                  text,
                  file,
                  references,
                }) => {
                  const loginSessionId =
                    window.__ALLRICE_ACCOUNT_WORKBENCH__!.loginSessionId!;
                  const key = 'allrice:account-draft-handoff:v1';
                  const database = await new Promise<IDBDatabase>(
                    (resolve, reject) => {
                      const read = indexedDB.open('allrice-account-new', 1);
                      read.onupgradeneeded = () =>
                        read.result.createObjectStore('intents');
                      read.onsuccess = () => resolve(read.result);
                      read.onerror = () => reject(read.error);
                    },
                  );
                  await new Promise<void>((resolve, reject) => {
                    const transaction = database.transaction(
                      'intents',
                      'readwrite',
                    );
                    transaction.objectStore('intents').put(
                      {
                        text,
                        references,
                        model: {
                          provider: 'openai-codex',
                          model: 'gpt-6.2-sol',
                          reasoningEffort: 'high',
                        },
                        files: [
                          new File(['legacy attachment'], file, {
                            type: 'text/plain',
                          }),
                        ],
                      },
                      `${key}:${id}`,
                    );
                    transaction.oncomplete = () => resolve();
                    transaction.onabort = () => reject(transaction.error);
                  });
                  database.close();
                  sessionStorage.setItem(
                    key,
                    JSON.stringify({
                      id,
                      loginSessionId,
                      workspaceId,
                      employeeInstanceId,
                    }),
                  );
                },
                {
                  id,
                  workspaceId,
                  employeeInstanceId,
                  text: legacyText,
                  file,
                  references,
                },
              );
              const competingTab = await page.context().newPage();
              let draft: typeof initial;
              try {
                const reserve = origin + '/draft-custody-fixture';
                await competingTab.route(reserve, (route) =>
                  route.fulfill({
                    contentType: 'text/html',
                    body: '<title>Draft custody fixture</title>',
                  }),
                );
                await competingTab.goto(reserve);
                await competingTab.evaluate(
                  (id) =>
                    new Promise<void>((ready, reject) => {
                      void navigator.locks
                        .request(
                          'allrice:account-draft-handoff:v2:' + id,
                          async () => {
                            ready();
                            await new Promise(() => {});
                          },
                        )
                        .catch(reject);
                    }),
                  id,
                );
                await page.goto(
                  origin +
                    '/?' +
                    new URLSearchParams({
                      workspaceId,
                      employeeInstanceId,
                      mode: 'draft',
                    }),
                );
                await expect
                  .poll(() => explicitCreates.length, { timeout: 7_000 })
                  .toBe(1);
                draft = explicitCreates[0]!;
                await waitForFocusedRoot(draft);
                await editor(draft).waitFor();
                expect(await editor(draft).innerText()).toBe('');
                expect(await attachment().count()).toBe(0);
                expect(
                  await page.evaluate(() =>
                    sessionStorage.getItem('allrice:account-draft-handoff:v1'),
                  ),
                ).not.toBeNull();
              } finally {
                await competingTab.close();
              }
              await page.reload({ waitUntil: 'domcontentloaded' });
              await waitForFocusedRoot(draft);
              await expect
                .poll(() =>
                  page.evaluate(() => window.__a6Observed!.draftEvidence()),
                )
                .toEqual({
                  draft: legacyText,
                  references: ['甲方案.txt', '乙说明.txt', '原始引用.txt'],
                  files: [[file, 'legacy attachment']],
                });
              await expect(
                readDEntryAccountModelSelection(draft, db),
              ).resolves.toMatchObject({
                selected: {
                  provider: 'openai-codex',
                  model: 'gpt-6.2-sol',
                  reasoningEffort: 'high',
                },
              });
              await attachment().waitFor();
              await nativeConversation(page)
                .getByRole('button', { name: '发送消息', exact: true })
                .click();
              await page
                .getByText(/引用已失效/)
                .first()
                .waitFor();
              expect(await sessionRow(draft.threadId).count()).toBe(0);
              expect(
                await page.evaluate(() =>
                  sessionStorage.getItem('allrice:account-draft-handoff:v1'),
                ),
              ).toBeNull();
              expect(
                await db`select id from allrice_d_entry_task_queue where thread_id=${draft.threadId}`,
              ).toEqual([]);
              await page.reload({ waitUntil: 'domcontentloaded' });
              await waitForFocusedRoot(draft);
              await expect
                .poll(() =>
                  page.evaluate(() => window.__a6Observed!.draftEvidence()),
                )
                .toMatchObject({
                  draft: legacyText,
                  references: ['甲方案.txt', '乙说明.txt', '原始引用.txt'],
                });
              await nativeConversation(page)
                .getByRole('button', { name: '发送消息', exact: true })
                .click();
              await page
                .getByText(/引用已失效/)
                .first()
                .waitFor();
              expect(explicitCreates).toHaveLength(1);
              expect(
                await db`select id from allrice_d_entry_task_queue where thread_id=${draft.threadId}`,
              ).toEqual([]);
              return;
            }
            if (scenario === 'old-version-withdrawal') {
              const prior = await newVisible('产品策划');
              await newVisible('数据分析');
              const requestId = randomUUID();
              await page.evaluate(
                async ({ prior, requestId, version }) => {
                  const login =
                    window.__ALLRICE_ACCOUNT_WORKBENCH__!.loginSessionId!;
                  const scope = [
                    login,
                    prior.personId,
                    prior.organizationId,
                    prior.workspaceId,
                    prior.employeeInstanceId,
                    'draft-first-prompt',
                  ];
                  const key = 'allrice:account-new:' + JSON.stringify(scope);
                  const database = await new Promise<IDBDatabase>(
                    (resolve, reject) => {
                      const open = indexedDB.open('allrice-account-new', 1);
                      open.onsuccess = () => resolve(open.result);
                      open.onerror = () => reject(open.error);
                    },
                  );
                  try {
                    await new Promise<void>((resolve, reject) => {
                      const transaction = database.transaction(
                        'intents',
                        'readwrite',
                      );
                      const store = transaction.objectStore('intents');
                      const read = store.get(key);
                      read.onsuccess = () => {
                        const entries = read.result as { id: string }[];
                        if (!entries?.some(({ id }) => id === prior.threadId))
                          return transaction.abort();
                        store.put(
                          entries.map((entry) =>
                            entry.id === prior.threadId
                              ? {
                                  ...entry,
                                  employeeVersionId: version,
                                  phase: 'sending',
                                  requestId,
                                  draftOwners: [
                                    sessionStorage.getItem(
                                      'allrice:account-new:tab',
                                    ),
                                  ],
                                }
                              : entry,
                          ),
                          key,
                        );
                      };
                      transaction.oncomplete = () => resolve();
                      transaction.onabort = () => reject(transaction.error);
                    });
                  } finally {
                    database.close();
                  }
                },
                { prior, requestId, version: randomUUID() },
              );
              const attempts: string[] = [];
              page.on('request', (request) => {
                const url = new URL(request.url());
                if (
                  url.pathname === '/api/v1/me/native-task-queue' &&
                  url.searchParams.get('threadId') === prior.threadId &&
                  url.searchParams.get('requestId') === requestId
                )
                  attempts.push(request.method());
              });
              await openSidebar();
              await clickSidebarNewSession(plus('产品策划'));
              const withdraw = page.getByRole('button', {
                name: '撤销尚未受理的提交',
                exact: true,
              });
              await withdraw.waitFor();
              expect(attempts).toEqual(['GET']);
              expect(explicitCreates).toHaveLength(2);
              await withdraw.click();
              await expect
                .poll(() =>
                  taskQueue.readPromptReceipt(
                    context,
                    prior.threadId,
                    requestId,
                  ),
                )
                .toMatchObject({ state: 'cancelled', nativeNotAccepted: true });
              expect(attempts).toEqual(['GET', 'POST']);
              expect(await sessionRow(prior.threadId).count()).toBe(0);
              return;
            }
            const replaceDocument = async (root: typeof initial) => {
              const received = page.waitForNavigation({
                waitUntil: 'domcontentloaded',
              });
              if (rotateMux) rotateMux();
              else
                await page.evaluate((threadId) => {
                  const workbench = window.__ALLRICE_ACCOUNT_WORKBENCH__!;
                  const root = workbench
                    .getDirectory()
                    ?.roots.find(({ target }) => target.threadId === threadId);
                  if (!root) throw Error('Expected an authorized draft root');
                  workbench.replaceNativeDocument!(root.target);
                }, root.threadId);
              await received;
              await waitForFocusedRoot(root);
              await editor(root).waitFor();
            };
            const rawDraftPrompt = (nativeSessionId: string) =>
              page.evaluate(async (sessionId) => {
                const transport = (
                  window as Window & {
                    __DSH_TRANSPORT__?: {
                      fetch(
                        input: string,
                        options: RequestInit,
                      ): Promise<Response>;
                    };
                  }
                ).__DSH_TRANSPORT__;
                if (!transport) throw Error('Missing account transport');
                const response = await transport.fetch('api/session/prompt', {
                  method: 'POST',
                  body: JSON.stringify({
                    type: 'client-request',
                    method: 'session/prompt',
                    rpcId: crypto.randomUUID(),
                    payload: {
                      args: {
                        request: {
                          sessionId,
                          requestId: crypto.randomUUID(),
                          mode: 'queue',
                          content: [
                            {
                              type: 'text',
                              text: '首发门禁期间的直接调用',
                            },
                          ],
                        },
                      },
                    },
                  }),
                });
                return response.status;
              }, nativeSessionId);
            if (reloadPublication) {
              const root = await newVisible('产品策划');
              await page.waitForFunction(
                () => window.__a6PublicationAborts === 1,
              );
              const message = '存储回执中止后用于恢复的草稿';
              await input(root, message);
              expect(
                await page.evaluate(
                  () => history.state?.allriceOpenedDraft?.threadId,
                ),
              ).toBe(root.threadId);

              const selectUrl = origin + '/api/v1/d-entry/account/select';
              const queueUrl = '**/api/v1/me/native-task-queue?*';
              const queueRead = Promise.withResolvers<void>();
              const allowQueue = Promise.withResolvers<void>();
              const holdQueue = async (route: Route) => {
                const params = new URL(route.request().url()).searchParams;
                if (
                  route.request().method() === 'GET' &&
                  params.get('threadId') === root.threadId &&
                  !params.has('requestId')
                ) {
                  queueRead.resolve();
                  await allowQueue.promise;
                }
                await route.fallback();
              };
              const restored: { threadId?: string; operationId?: string }[] =
                [];
              const restore = async (route: Route) => {
                const { operationId, selection } = route
                  .request()
                  .postDataJSON();
                restored.push({ threadId: selection.threadId, operationId });
                if (unavailablePublication)
                  await route.fulfill({
                    status: 404,
                    json: { error: { code: dEntrySavedThreadUnavailable } },
                  });
                else if (restored.length === 1)
                  await route.fulfill({
                    status: 503,
                    json: { error: 'Retry the exact draft' },
                  });
                else await route.fallback();
              };
              await page.route(selectUrl, restore);
              await page.route(queueUrl, holdQueue);
              const sentPrompts: PlaywrightRequest[] = [];
              const observePrompt = (request: PlaywrightRequest) => {
                if (
                  new URL(request.url()).pathname !==
                    '/api/v1/d-entry/account/rpc' ||
                  request.method() !== 'POST'
                )
                  return;
                const body = request.postDataJSON();
                if (body?.endpoint === 'session/prompt' && !body.promptReceipt)
                  sentPrompts.push(request);
              };
              page.on('request', observePrompt);
              const accepted =
                Promise.withResolvers<
                  Parameters<DEntryTaskNativeInbox['send']>[0]
                >();
              let executions = 0;
              const worker = startDraftPromptRuntime(async (task) => {
                executions++;
                accepted.resolve(task);
              });
              try {
                if (unavailablePublication) {
                  await page.reload({ waitUntil: 'domcontentloaded' });
                  await page
                    .getByText('当前会话不可用', { exact: true })
                    .waitFor();
                  expect(
                    await page
                      .getByRole('button', { name: '重试', exact: true })
                      .count(),
                  ).toBe(0);
                  expect(restored).toEqual([
                    { threadId: root.threadId, operationId: undefined },
                  ]);
                  expect(explicitCreates).toHaveLength(1);
                  expect(await editor(root).count()).toBe(0);
                  return;
                }
                const reopened = page.waitForNavigation({
                  waitUntil: 'domcontentloaded',
                });
                await page.evaluate((threadId) => {
                  const workbench = window.__ALLRICE_ACCOUNT_WORKBENCH__!;
                  const bound = workbench
                    .getDirectory()
                    ?.roots.find(({ target }) => target.threadId === threadId);
                  if (!bound) throw Error('Missing authorized draft to renew');
                  workbench.replaceNativeDocument!(bound.target);
                }, root.threadId);
                await reopened;
                const retry = page.getByRole('button', {
                  name: '重试',
                  exact: true,
                });
                await retry.click();
                await page.waitForFunction(
                  () => window.__a6PublicationAborts === 1,
                );
                expect(await editor(root).count()).toBe(0);
                const failedHistory = await page.evaluateHandle(
                  (id) => window.__a6Observed!.failNextDraftHistory(id),
                  root.nativeSessionId,
                );
                try {
                  await retry.click();
                  await page.waitForFunction(
                    (failed) => failed(),
                    failedHistory,
                  );
                } finally {
                  await failedHistory.dispose();
                }
                await retry.click();
                await waitForFocusedRoot(root);
                await expect
                  .poll(() => editor(root).textContent())
                  .toContain(message);
                await attachment().waitFor();
                expect(
                  await page.evaluate(() =>
                    window.__a6Observed!.draftEvidence(),
                  ),
                ).toMatchObject({ files: [[file, 'original attachment']] });
                await waitForAccountFixture(
                  'recovered draft task queue read',
                  queueRead.promise,
                  7_000,
                );
                expect(
                  await page.evaluate(
                    ({ threadId, nativeSessionId }) =>
                      window.__a6Observed?.inspectSidebar(
                        threadId,
                        nativeSessionId,
                      ).openState,
                    root,
                  ),
                ).toBe('open');
                expect(await rawDraftPrompt(root.nativeSessionId)).toBe(409);
                expect(sentPrompts).toHaveLength(0);
                expect(executions).toBe(0);
                expect(
                  await db`select id from allrice_d_entry_task_queue where thread_id=${root.threadId}`,
                ).toEqual([]);
                expect(explicitCreates).toHaveLength(1);
                expect(restored).toEqual(
                  Array.from({ length: 4 }, () => ({
                    threadId: root.threadId,
                    operationId: undefined,
                  })),
                );
                await nativeConversation(page)
                  .getByRole('button', { name: '发送消息', exact: true })
                  .click({ timeout: 7_000 });
                allowQueue.resolve();
                const task = await waitForAccountFixture(
                  'recovered draft first task',
                  accepted.promise,
                  10_000,
                ).catch(async (cause) => {
                  throw Error(
                    'Recovered draft did not submit ' +
                      JSON.stringify({
                        sent: sentPrompts.length,
                        calls: calls
                          .filter(({ method }) => method === 'session/prompt')
                          .slice(-5),
                        failedResponses,
                        view: await page.evaluate(
                          ({ threadId, nativeSessionId }) => ({
                            selection:
                              window.__ALLRICE_ACCOUNT_WORKBENCH__?.selectionDiagnostics?.(),
                            sidebar: window.__a6Observed?.inspectSidebar(
                              threadId,
                              nativeSessionId,
                            ),
                          }),
                          root,
                        ),
                      }),
                    { cause },
                  );
                });
                expect(sentPrompts).toHaveLength(1);
                const { request } = JSON.parse(
                  sentPrompts[0]!.postDataJSON().envelope,
                ).payload.args;
                expect(request.content).toEqual(
                  expect.arrayContaining([
                    { type: 'text', text: message },
                    expect.objectContaining({ type: 'file' }),
                  ]),
                );
                expect(task.threadId).toBe(root.threadId);
                expect(task.requestId).toBe(request.requestId);
                await expect
                  .poll(
                    () =>
                      taskQueue.readPromptReceipt(
                        context,
                        root.threadId,
                        request.requestId,
                      ),
                    { timeout: 10_000 },
                  )
                  .toMatchObject({ nativeAccepted: true });
                expect(executions).toBe(1);
              } finally {
                page.off('request', observePrompt);
                allowQueue.resolve();
                await page.unroute(queueUrl, holdQueue);
                await page.unroute(selectUrl, restore);
                await worker.close();
              }
              return;
            }
            if (
              scenario === 'early-native-send' ||
              scenario === 'early-native-history' ||
              retryPublication
            ) {
              const history =
                scenario === 'early-native-history'
                  ? {
                      arrived: Promise.withResolvers<void>(),
                      resume: Promise.withResolvers<void>(),
                    }
                  : undefined;
              heldDraftHistory = history;
              const reading = Promise.withResolvers<void>();
              const ready = Promise.withResolvers<void>();
              const accepted =
                Promise.withResolvers<
                  Parameters<DEntryTaskNativeInbox['send']>[0]
                >();
              const queueUrl = '**/api/v1/me/native-task-queue?*';
              const hold = async (route: Route) => {
                const params = new URL(route.request().url()).searchParams;
                if (
                  params.get('threadId') === explicitCreates[0]?.threadId &&
                  !params.has('requestId')
                ) {
                  reading.resolve();
                  if (!history) await ready.promise;
                }
                await route.fallback();
              };
              await page.route(queueUrl, hold);
              let executions = 0;
              const worker = startDraftPromptRuntime(async (task) => {
                executions++;
                accepted.resolve(task);
              });
              try {
                let root: typeof initial;
                if (history) {
                  await waitForFocusedRoot(initial);
                  await editor(initial).waitFor();
                  await page.waitForFunction(() =>
                    window.__a6Observed?.catalogsReady(),
                  );
                  await openSidebar();
                  const elapsed = await timeIdleNewSessionClick(
                    page,
                    plus('产品策划'),
                    {
                      differentFrom: initial.nativeSessionId,
                    },
                  ).finally(() => {
                    console.info(
                      'Native draft selection timing while history was held',
                      warmBrowserTiming,
                    );
                  });
                  console.info(
                    'Native draft focused while history was held (ms)',
                    Math.round(elapsed),
                  );
                  await expect
                    .poll(() =>
                      warmBrowserTiming.some(
                        ({ checkpoint }) => checkpoint === 'intentPreclaimed',
                      ),
                    )
                    .toBe(true);
                  expect(explicitCreates).toHaveLength(1);
                  root = explicitCreates[0]!;
                  await waitForFocusedRoot(root);
                  await page.waitForFunction(
                    () => !!window.__a6ReleaseBlankPublication,
                  );
                  directory.revision++;
                  await publishFixtureDirectory!(
                    browserDirectory(root.threadId),
                  );
                  await page.waitForFunction(
                    (revision) =>
                      window.__ALLRICE_ACCOUNT_WORKBENCH__?.selectionDiagnostics?.()
                        .directoryRevision === revision,
                    directory.revision,
                  );
                  await waitForAccountFixture(
                    'first native history frame',
                    history.arrived.promise,
                    7_000,
                  );
                  expect(
                    await page.evaluate(
                      ({ threadId, nativeSessionId }) =>
                        window.__a6Observed?.inspectSidebar(
                          threadId,
                          nativeSessionId,
                        ).openState,
                      root,
                    ),
                  ).toBe('loading');
                  expect(
                    await page.evaluate(async (root) => {
                      const key =
                        'allrice:account-new:' +
                        JSON.stringify([
                          window.__ALLRICE_ACCOUNT_WORKBENCH__!.loginSessionId,
                          root.personId,
                          root.organizationId,
                          root.workspaceId,
                          root.employeeInstanceId,
                          'draft-first-prompt',
                        ]);
                      const open = indexedDB.open('allrice-account-new', 1);
                      const database = await new Promise<IDBDatabase>(
                        (resolve, reject) => {
                          open.onsuccess = () => resolve(open.result);
                          open.onerror = () => reject(open.error);
                        },
                      );
                      try {
                        const read = database
                          .transaction('intents')
                          .objectStore('intents')
                          .get(key);
                        return await new Promise<number | undefined>(
                          (resolve, reject) => {
                            read.onsuccess = () => {
                              const entries = read.result as
                                | { id: string; viewOwners?: unknown[] }[]
                                | undefined;
                              resolve(
                                entries?.find(({ id }) => id === root.threadId)
                                  ?.viewOwners?.length,
                              );
                            };
                            read.onerror = () => reject(read.error);
                          },
                        );
                      } finally {
                        database.close();
                      }
                    }, root),
                  ).toBe(1);
                } else root = await newVisible('产品策划');
                await waitForAccountFixture(
                  'initial task queue read',
                  reading.promise,
                  7_000,
                );
                const message = retryPublication
                  ? '存储失败后保留的原始首发'
                  : history
                    ? '历史首帧尚未到达时输入的原始首发'
                    : '队列首次读取期间的原生首发';
                const composerInput = editor(root);
                if (retryPublication) {
                  await page.waitForFunction(
                    ({ threadId, nativeSessionId }) =>
                      window.__a6PublicationAborts === 1 &&
                      window.__a6Observed?.inspectSidebar(
                        threadId,
                        nativeSessionId,
                      ).openState === 'open',
                    root,
                  );
                  await input(root, message);
                  ready.resolve();
                } else await composerInput.fill(message);
                const submission = await page.evaluateHandle(
                  (id) => window.__a6Observed?.observeDraftSubmission(id),
                  root.nativeSessionId,
                );
                let dispatched = false;
                const prompt = page.waitForRequest(
                  (request) =>
                    new URL(request.url()).pathname ===
                      '/api/v1/d-entry/account/rpc' &&
                    request.method() === 'POST' &&
                    request.postDataJSON()?.endpoint === 'session/prompt',
                );
                void prompt.then(
                  () => {
                    dispatched = true;
                  },
                  () => {},
                );
                const sendButton = nativeConversation(page).getByRole(
                  'button',
                  {
                    name: '发送消息',
                    exact: true,
                  },
                );
                if (retryPublication) {
                  await sendButton.click();
                  await page.waitForFunction(
                    ({ threadId, nativeSessionId }) =>
                      window.__a6PublicationAborts === 2 &&
                      window.__a6Observed?.inspectSidebar(
                        threadId,
                        nativeSessionId,
                      ).draft?.phase === 'plain',
                    root,
                  );
                  expect(await composerInput.textContent()).toContain(message);
                  expect(await attachment().isVisible()).toBe(true);
                } else if (history) {
                  await composerInput.press('Enter');
                  await page.waitForFunction(
                    ({ threadId, nativeSessionId }) =>
                      window.__a6Observed?.inspectSidebar(
                        threadId,
                        nativeSessionId,
                      ).draft?.phase === 'sending',
                    root,
                  );
                  // DSH freezes the editor while the original send waits.
                  expect(await composer(root).textContent()).toContain(message);
                  expect(await rawDraftPrompt(root.nativeSessionId)).toBe(409);
                } else {
                  await sendButton.click();
                }
                expect(
                  await db`select id from allrice_d_entry_task_queue where thread_id=${root.threadId}`,
                ).toEqual([]);
                expect(await sessionRow(root.threadId).count()).toBe(0);
                expect(executions).toBe(0);
                expect(dispatched).toBe(false);
                if (retryPublication) await sendButton.click();
                history?.resume.resolve();
                ready.resolve();
                if (history) {
                  await page.waitForFunction(
                    ({ threadId, nativeSessionId }) =>
                      window.__a6Observed?.inspectSidebar(
                        threadId,
                        nativeSessionId,
                      ).openState === 'open',
                    root,
                  );
                  expect(executions).toBe(0);
                  expect(dispatched).toBe(false);
                  expect(await rawDraftPrompt(root.nativeSessionId)).toBe(409);
                  await page.evaluate(() =>
                    window.__a6ReleaseBlankPublication?.(),
                  );
                }
                const [sent, task] = await Promise.all([
                  prompt,
                  waitForAccountFixture(
                    'early native first task',
                    accepted.promise,
                    10_000,
                  ),
                ])
                  .catch(async (cause) => {
                    const [events, view] = await Promise.all([
                      submission.evaluate((value) => value?.read()),
                      page.evaluate(
                        ({ threadId, nativeSessionId }) => ({
                          sidebar: window.__a6Observed?.inspectSidebar(
                            threadId,
                            nativeSessionId,
                          ),
                          selection:
                            window.__ALLRICE_ACCOUNT_WORKBENCH__?.selectionDiagnostics?.(),
                        }),
                        root,
                      ),
                    ]);
                    throw Error(
                      'First prompt did not dispatch after readiness ' +
                        JSON.stringify({
                          events,
                          view,
                          failedResponses,
                          warmBrowserTiming: warmBrowserTiming.slice(-20),
                        }),
                      { cause },
                    );
                  })
                  .finally(async () => {
                    await submission.evaluate((value) => value?.stop());
                    await submission.dispose();
                  });
                const { request } = JSON.parse(sent.postDataJSON().envelope)
                  .payload.args;
                expect(request.content).toContainEqual({
                  type: 'text',
                  text: message,
                });
                expect(task.threadId).toBe(root.threadId);
                expect(task.requestId).toBe(request.requestId);
                if (retryPublication)
                  expect(request.content).toContainEqual(
                    expect.objectContaining({ type: 'file' }),
                  );
                expect(executions).toBe(1);
              } finally {
                heldDraftHistory = undefined;
                history?.resume.resolve();
                if (history) {
                  await page
                    .evaluate(() => window.__a6ReleaseBlankPublication?.())
                    .catch(() => {});
                }
                ready.resolve();
                await page.unroute(queueUrl, hold);
                await worker.close();
              }
              return;
            }
            if (scenario === 'renew-other-published') {
              await input(initial, '已发布历史会话的未发草稿');
              const other = await newVisible('数据分析');
              await replaceDocument(other);
              await openSidebar();
              await clickSidebarSession(/^产品策划$/, initial.threadId);
              await waitForFocusedRoot(initial);
              await expect
                .poll(() => editor(initial).innerText())
                .toBe('已发布历史会话的未发草稿');
              await attachment().waitFor();
              expect(explicitCreates).toHaveLength(1);
              return;
            }
            if (
              scenario === 'renew-plus' ||
              scenario === 'renew-other-employee'
            ) {
              const a = await newVisible('产品策划');
              await input(a);
              let focused = a;
              const otherFile = 'employee-b.txt';
              const evidence = () =>
                page.evaluate(() => window.__a6Observed!.draftEvidence());
              let expectedEvidence:
                Awaited<ReturnType<typeof evidence>> | undefined;
              let originalEvidence: typeof expectedEvidence;
              if (scenario === 'renew-other-employee') {
                expect(
                  await page.evaluate(() =>
                    window.__a6Observed!.seedDraftReference('A 自己的引用'),
                  ),
                ).toBe(true);
                originalEvidence = await evidence();
                focused = await newVisible('数据分析');
                expect(await editor(focused).innerText()).toBe('');
                expect(await attachment().count()).toBe(0);
                await input(
                  focused,
                  'B 员工自己的草稿',
                  otherFile,
                  'only employee B',
                );
                expect(
                  await page.evaluate(() =>
                    window.__a6Observed!.seedDraftReference('B 自己的引用'),
                  ),
                ).toBe(true);
                expectedEvidence = await evidence();
                await openSidebar();
                await page.waitForFunction(({ threadId, nativeSessionId }) => {
                  const view = window.__a6Observed?.inspectSidebar(
                    threadId,
                    nativeSessionId,
                  );
                  return (
                    view?.authorizedCatalog &&
                    view.schedule?.status === 'ready' &&
                    view.schedule.settled
                  );
                }, focused);
                const rpcUrl = origin + '/api/v1/d-entry/account/rpc';
                const enteredCatalog = Promise.withResolvers<void>();
                const failCatalog = Promise.withResolvers<void>();
                let catalogReads = 0;
                const holdCatalog = async (route: Route) => {
                  if (
                    route.request().postDataJSON()?.endpoint !==
                      'schedule/catalog' ||
                    ++catalogReads > 1
                  )
                    return route.fallback();
                  enteredCatalog.resolve();
                  await failCatalog.promise;
                  await route.fulfill({ status: 503 }).catch((error) => {
                    if (!String(error).includes('Route is already handled'))
                      throw error;
                  });
                };
                await page.route(rpcUrl, holdCatalog);
                try {
                  await clickSidebarNewSession(plus('产品策划'));
                  await waitForAccountFixture(
                    'schedule read for the reselected draft',
                    enteredCatalog.promise,
                  );
                  await waitForFocusedRoot(a);
                  await expect.poll(evidence).toEqual(originalEvidence);
                  failCatalog.resolve();
                } finally {
                  failCatalog.resolve();
                  await page.unroute(rpcUrl, holdCatalog);
                }
                await expect.poll(evidence).toEqual(originalEvidence);
                await attachment().waitFor();
                await page.evaluate(() => {
                  const schedule = new AbortController();
                  window.__ALLRICE_ACCOUNT_WORKBENCH__!
                    .bindNativeScheduleGrant!(schedule.signal);
                  schedule.abort();
                });
                await page.waitForFunction(({ threadId, nativeSessionId }) => {
                  const view = window.__a6Observed?.inspectSidebar(
                    threadId,
                    nativeSessionId,
                  );
                  return (
                    view?.authorizedCatalog === false &&
                    window.__ALLRICE_ACCOUNT_WORKBENCH__?.signal.aborted ===
                      false
                  );
                }, a);
                await openSidebar();
                await clickSidebarNewSession(plus('数据分析'));
                await waitForFocusedRoot(focused);
                await expect.poll(evidence).toEqual(expectedEvidence);
              }
              await replaceDocument(focused);
              if (expectedEvidence)
                expect(await evidence()).toEqual(expectedEvidence);
              else expect(await editor(focused).innerText()).toBe(text);
              await attachment(
                page,
                expectedEvidence ? otherFile : file,
              ).waitFor();
              expect(await sessionRow(focused.threadId).count()).toBe(0);
              expect(
                await db`select id from allrice_d_entry_task_queue where thread_id=${focused.threadId}`,
              ).toEqual([]);
              expect(
                new Set(explicitCreates.map(({ threadId }) => threadId)).size,
              ).toBe(scenario === 'renew-plus' ? 1 : 2);
              if (scenario === 'renew-other-employee') {
                await openSidebar();
                await clickSidebarNewSession(plus('产品策划'));
                await waitForFocusedRoot(a);
                await expect.poll(evidence).toEqual(originalEvidence);
                await attachment().waitFor();
                expect(explicitCreates).toHaveLength(2);
              }
              return;
            }

            let other: Page | undefined;
            if (scenario.startsWith('tabs')) {
              other = await page.context().newPage();
              other.setDefaultTimeout(7_000);
              await other.goto(origin + '/');
              await nativeConversation(other).getByRole('textbox').waitFor();
            }
            const original = await newVisible('产品策划');
            await input(original);
            const checkModel = scenario === 'retired' || scenario === 'renew';
            if (checkModel) {
              await modelTrigger().click();
              const option = (await openDraftModelChoices()).getByRole(
                'menuitemradio',
                { name: /OpenAI API/ },
              );
              await accountReply(page, 'session/selectModel', () =>
                option.click(),
              );
              await expect
                .poll(() => modelTrigger().innerText(), { timeout: 7_000 })
                .toMatch(/OpenAI API.*High/s);
            }
            const definiteRejection =
              scenario === 'tabs-rejected' ||
              scenario === 'tabs-rejected-retry';
            const unrecorded = [
              'retired',
              'renew',
              'employee',
              'login',
            ].includes(scenario);
            const offer = Promise.withResolvers<void>();
            const entered = Promise.withResolvers<string>();
            const endLookup = Promise.withResolvers<void>();
            const decoded = Promise.withResolvers<void>();
            const releaseDecoded = Promise.withResolvers<void>();
            const revokedRead = Promise.withResolvers<void>();
            const withdrawAuthority =
              scenario === 'employee' || scenario === 'login';
            if (withdrawAuthority) {
              await page.exposeFunction('holdDraftReceipt', () => {
                decoded.resolve();
                return releaseDecoded.promise;
              });
              await page.exposeFunction(
                'draftReceiptRevoked',
                revokedRead.resolve,
              );
              await page.evaluate(() => {
                const send = window.fetch.bind(window);
                window.fetch = async (input, init) => {
                  const response = await send(input, init);
                  const address = new URL(
                    input instanceof Request ? input.url : input,
                    location.href,
                  );
                  if (
                    init?.method !== 'GET' ||
                    address.pathname !== '/api/v1/me/native-task-queue' ||
                    !address.searchParams.has('requestId')
                  )
                    return response;
                  const read = response.json.bind(response);
                  response.json = async () => {
                    const value = await read();
                    if (value.receipt?.state === 'succeeded') {
                      const revoked = () =>
                        Reflect.get(window, 'draftReceiptRevoked')();
                      if (init?.signal?.aborted) revoked();
                      else
                        init?.signal?.addEventListener('abort', revoked, {
                          once: true,
                        });
                      await Reflect.get(window, 'holdDraftReceipt')();
                    }
                    return value;
                  };
                  return response;
                };
              });
            }
            const worker = startDraftPromptRuntime(async () => offer.promise);
            const endpoint = origin + '/api/v1/d-entry/account/rpc';
            const receiptUrl = (url: URL) =>
              url.pathname === '/api/v1/me/native-task-queue';
            const promptIds: string[] = [];
            const nextRejection = Promise.withResolvers<string>();
            const reads: string[] = [];
            let allowRetire = false;
            let allowRetry = false;
            let revealReceipt = false;
            let startedAt: number | undefined;
            const nativeTitle = Promise.withResolvers<string>();
            pendingNativeTitle = {
              sessionId: original.nativeSessionId,
              received: nativeTitle.resolve,
              release: Promise.resolve(),
            };
            const intercept = async (route: Route) => {
              const body = route.request().postDataJSON();
              if (body?.endpoint !== 'session/prompt') return route.fallback();
              const envelope = JSON.parse(body.envelope);
              const { request } = envelope.payload.args;
              if (request.sessionId !== original.nativeSessionId)
                return route.fallback();
              if (
                body.promptReceipt &&
                scenario === 'timeout' &&
                !revealReceipt
              ) {
                reads.push(request.requestId);
                await endLookup.promise;
                await route.abort().catch(() => {});
                return;
              }
              if (body.promptReceipt && !revealReceipt)
                return route.fulfill({ status: 503 });
              if (body.promptReceipt) {
                reads.push(request.requestId);
                return route.fallback();
              }
              promptIds.push(request.requestId);
              if (scenario === 'root-next-rejected' && promptIds.length === 2) {
                await route.fulfill({
                  status: 422,
                  json: {
                    type: 'server-response',
                    rpcId: envelope.rpcId,
                    result: {
                      ok: false,
                      error: {
                        code: 'gateway/unavailable',
                        message: 'A8 rejected the new submission',
                        details: {},
                      },
                    },
                  },
                });
                nextRejection.resolve(request.requestId);
                return;
              }
              if (promptIds.length === 1 && (definiteRejection || unrecorded)) {
                entered.resolve(request.requestId);
                return route.fulfill({ status: definiteRejection ? 422 : 503 });
              }
              if (allowRetry) return route.fallback();
              startedAt = performance.now();
              const response = await route.fetch();
              expect([200, 202]).toContain(response.status());
              entered.resolve(request.requestId);
              // Lose the POST acknowledgement after the real durable enqueue.
              await route.fulfill({ status: 503 });
            };
            const observeReceipt = async (route: Route) => {
              const url = new URL(route.request().url());
              const id = url.searchParams.get('requestId');
              if (url.searchParams.get('threadId') !== original.threadId || !id)
                return route.fallback();
              if (route.request().method() === 'POST') {
                expect(id).toBe(promptIds[0]);
                if (!allowRetire) return route.fulfill({ status: 503 });
              } else {
                reads.push(id);
                if (withdrawAuthority)
                  return route.fulfill({
                    json: {
                      receipt: {
                        requestId: id,
                        state: 'succeeded',
                        nativeAccepted: true,
                      },
                    },
                  });
                if (!revealReceipt)
                  return route.fulfill({ json: { receipt: null } });
              }
              await route.fallback();
            };
            const countTasks = () => db<{ request_id: string }[]>`
              select request_id from allrice_d_entry_task_queue
              where thread_id=${original.threadId} order by position`;
            const send = () =>
              nativeConversation(page)
                .getByRole('button', { name: '发送消息', exact: true })
                .click();
            await page.route(endpoint, intercept);
            await page.route(receiptUrl, observeReceipt);
            const expired =
              scenario === 'timeout'
                ? page.waitForEvent('requestfailed', {
                    timeout: 28_000,
                    predicate: (call) => {
                      if (call.url() !== endpoint || call.method() !== 'POST')
                        return false;
                      const input = call.postDataJSON();
                      return (
                        input?.endpoint === 'session/prompt' &&
                        Boolean(input.promptReceipt) &&
                        JSON.parse(input.envelope).payload.args.request
                          .requestId === promptIds[0]
                      );
                    },
                  })
                : undefined;
            void expired?.catch(() => {});
            try {
              await send();
              const id = await waitForAccountFixture(
                'native first prompt POST',
                entered.promise,
              );
              expect(await sessionRow(original.threadId).count()).toBe(0);
              expect(await countTasks()).toEqual(
                definiteRejection || unrecorded ? [] : [{ request_id: id }],
              );
              if (definiteRejection) {
                await expect
                  .poll(
                    async () =>
                      (await currentRequest(original.threadId))?.phase,
                  )
                  .toBe('rejected');
                expect(await editor(original).innerText()).toBe(text);
                await attachment().waitFor();
              } else {
                await expect
                  .poll(
                    async () =>
                      (await currentRequest(original.threadId))?.phase,
                    { timeout: 6_000 },
                  )
                  .toBe('checking');
              }
              if (other) {
                const showSidebar = other.getByRole('button', {
                  name: '展开侧边栏',
                  exact: true,
                });
                if (await showSidebar.isVisible()) await showSidebar.click();
                const createsBefore = explicitCreates.length;
                await clickSidebarNewSession(plus('产品策划', other));
                await expect
                  .poll(() => explicitCreates.length)
                  .toBe(createsBefore + 1);
                const otherRoot = explicitCreates.at(-1)!;
                await waitForFocusedRoot(otherRoot, other);
                const otherBox = nativeConversation(other).locator(
                  '[data-composer-input][contenteditable="true"]',
                );
                await otherBox.waitFor();
                expect(await otherBox.innerText()).toBe('');
                expect(await attachment(other).count()).toBe(0);
                expect(otherRoot.threadId).not.toBe(original.threadId);
                const otherDraft = '另一标签页自己输入的草稿';
                await otherBox.fill(otherDraft);
                expect(await countTasks()).toHaveLength(
                  definiteRejection ? 0 : 1,
                );
                expect(await sessionRow(original.threadId).count()).toBe(0);
                if (scenario === 'tabs-rejected') return;
                if (scenario === 'tabs') {
                  await page
                    .getByRole('button', {
                      name: '撤销尚未受理的提交',
                      exact: true,
                    })
                    .click();
                  await page
                    .getByText('暂时无法确认任务是否取消。', { exact: true })
                    .waitFor();
                  expect(
                    (await currentRequest(original.threadId))?.requestId,
                  ).toBe(id);
                  await attachment().waitFor();
                  expect(await otherBox.innerText()).toBe(otherDraft);
                }
                if (scenario === 'tabs-rejected-retry') {
                  await openSidebar();
                  await clickSidebarNewSession(plus('产品策划'));
                  await waitForFocusedRoot(original);
                  allowRetry = true;
                  revealReceipt = true;
                  offer.resolve();
                  await send();
                  await waitForThreadAddress(original.threadId);
                  expect(promptIds).toHaveLength(2);
                  expect(promptIds[1]).not.toBe(id);
                  expect(await countTasks()).toEqual([
                    { request_id: promptIds[1] },
                  ]);
                  await waitForFocusedRoot(otherRoot, other);
                  expect(await otherBox.innerText()).toBe(otherDraft);
                  expect(
                    await db`select id from allrice_d_entry_task_queue where thread_id=${otherRoot.threadId}`,
                  ).toEqual([]);
                  return;
                }
              }
              if (scenario === 'retired' || scenario === 'renew') {
                if (scenario === 'renew') {
                  await replaceDocument(original);
                  expect(
                    (await currentRequest(original.threadId))?.requestId,
                  ).toBe(id);
                  await attachment().waitFor();
                }
                const withdraw = page.getByRole('button', {
                  name: '撤销尚未受理的提交',
                  exact: true,
                });
                await withdraw.click();
                await page
                  .getByText('暂时无法确认任务是否取消。', { exact: true })
                  .waitFor();
                expect(
                  (await currentRequest(original.threadId))?.requestId,
                ).toBe(id);
                expect(await countTasks()).toEqual([]);
                allowRetire = true;
                revealReceipt = true;
                const retirement = page.waitForResponse((response) => {
                  const url = new URL(response.url());
                  return (
                    receiptUrl(url) &&
                    url.searchParams.get('action') === 'retire-unrecorded' &&
                    response.ok()
                  );
                });
                await withdraw.click();
                await retirement;
                await expect
                  .poll(() => editor(original).innerText())
                  .toBe(text);
                await attachment().waitFor();
                await expect
                  .poll(() => modelTrigger().innerText())
                  .toMatch(/OpenAI API.*High/s);
                await expect(
                  taskQueue.readPromptReceipt(context, original.threadId, id),
                ).resolves.toMatchObject({
                  state: 'cancelled',
                  nativeAccepted: false,
                });
                expect(await sessionRow(original.threadId).count()).toBe(0);
                expect(promptIds).toEqual([id]);
                return;
              }
              if (withdrawAuthority) {
                await waitForAccountFixture(
                  'decode of the original accepted receipt',
                  decoded.promise,
                );
                if (scenario === 'employee') {
                  const roster = directory.workspace.employees;
                  directory.workspace = {
                    ...directory.workspace,
                    employees: roster.filter(
                      ({ instanceId }) => instanceId !== employeeInstanceId,
                    ),
                  };
                  directory.revision++;
                  await publishFixtureDirectory!(browserDirectory());
                } else {
                  const replacement = await createSession(viewerId);
                  await page.context().addCookies([
                    {
                      name: 'allrice_session',
                      value: replacement.token,
                      url: origin,
                    },
                  ]);
                  await db`update allrice_sessions set revoked_at=clock_timestamp() where id=${login.id}`;
                  revoked.abort(new DEntryAccountBrowserRevoked());
                }
                await waitForAccountFixture(
                  'receipt authority withdrawal',
                  revokedRead.promise,
                );
                releaseDecoded.resolve();
                await editor(original).waitFor({ state: 'hidden' });
                expect(await attachment().count()).toBe(0);
                expect(await sessionRow(original.threadId).count()).toBe(0);
                expect(
                  new URL(page.url()).searchParams.get('threadId'),
                ).not.toBe(original.threadId);
                expect(
                  await page.getByText(text, { exact: true }).count(),
                ).toBe(0);
                expect(await countTasks()).toEqual([]);
                return;
              }
              if (scenario === 'background') {
                await clickSidebarSession(/^数据分析$/, pendingB.threadId);
                await waitForFocusedRoot(pendingB);
                expect(await attachment().count()).toBe(0);
              } else if (rootRetirement) {
                await replaceDocument(original);
                if (scenario === 'root-edited') {
                  await editor(original).fill('改写中');
                  await attachment().click();
                  await input(
                    original,
                    text,
                    'new-first-prompt-draft.txt',
                    'replacement file',
                  );
                  await replaceDocument(original);
                }
                expect(
                  (await currentRequest(original.threadId))?.requestId,
                ).toBe(id);
              } else if (scenario === 'timeout') {
                await expired;
                expect(performance.now() - startedAt!).toBeGreaterThanOrEqual(
                  18_000,
                );
                endLookup.resolve();
                await clickSidebarSession(/^数据分析$/, pendingB.threadId);
                await waitForFocusedRoot(pendingB);
                await openSidebar();
                await clickSidebarNewSession(plus('产品策划'));
                await waitForFocusedRoot(original);
                expect(explicitCreates).toHaveLength(1);
              }
              offer.resolve();
              revealReceipt = true;
              await expect
                .poll(
                  async () =>
                    (
                      await taskQueue.readPromptReceipt(
                        context,
                        original.threadId,
                        id,
                      )
                    )?.nativeAccepted,
                )
                .toBe(true);
              if (scenario === 'root' || scenario === 'root-next-rejected') {
                await expect
                  .poll(async () => (await editor(original).innerText()).trim())
                  .toBe('');
                await attachment().waitFor({ state: 'hidden' });
              }
              if (scenario === 'root-edited') {
                await expect
                  .poll(async () => (await editor(original).innerText()).trim())
                  .toBe(text);
                await attachment(page, 'new-first-prompt-draft.txt').waitFor();
                expect(await attachment().count()).toBe(0);
              }
              expect(await countTasks()).toEqual([{ request_id: id }]);
              expect(promptIds).toEqual([id]);
              const title = await waitForAccountFixture(
                'native first prompt title',
                nativeTitle.promise,
              );
              if (scenario === 'background') await waitForFocusedRoot(pendingB);
              await clickSidebarSession(/^产品策划$/, original.threadId);
              await waitForFocusedRoot(original);
              await waitForThreadAddress(original.threadId);
              await sessionRow(original.threadId)
                .getByText(title, { exact: true })
                .waitFor();
              expect(await sessionRow(original.threadId).count()).toBe(1);
              if (scenario === 'root-next-rejected') {
                const nextText = '首条消息受理后新写的草稿';
                const nextFile = 'second-prompt.txt';
                await nativeConversation(page)
                  .getByRole('button', { name: '停止生成', exact: true })
                  .waitFor({ state: 'hidden' });
                const uploaded = page.waitForResponse(
                  (response) =>
                    new URL(response.url()).pathname ===
                      '/api/v1/d-entry/account/attachment' &&
                    response.request().method() === 'POST',
                );
                void uploaded.catch(() => {});
                await input(
                  original,
                  nextText,
                  nextFile,
                  'second prompt attachment',
                );
                expect((await uploaded).status()).toBe(200);
                const trace = await page.evaluateHandle(
                  (id) => window.__a6Observed!.observeDraftSubmission(id),
                  original.nativeSessionId,
                );
                const rejection = page.waitForResponse((response) => {
                  if (response.url() !== endpoint || response.status() !== 422)
                    return false;
                  const body = response.request().postDataJSON();
                  return (
                    body?.endpoint === 'session/prompt' && !body.promptReceipt
                  );
                });
                void rejection.catch(() => {});
                await send();
                const [rejectedId, reply] = await Promise.all([
                  waitForAccountFixture(
                    'the rejected prompt after the accepted first receipt',
                    nextRejection.promise,
                  ),
                  rejection,
                ]).catch(async (cause: unknown) => {
                  throw Error(
                    JSON.stringify({
                      promptIds,
                      native: await page.evaluate(() =>
                        window.__a6Observed?.inspect(),
                      ),
                      receipt: await currentRequest(original.threadId),
                      retired: await page.evaluate((threadId) => {
                        const port = window.__ALLRICE_ACCOUNT_WORKBENCH__!;
                        const root = port
                          .getDirectory()
                          ?.roots.find(
                            ({ target }) => target.threadId === threadId,
                          );
                        return (
                          root && port.firstPrompt?.readAuthority(root).aborted
                        );
                      }, original.threadId),
                      composer: await nativeConversation(page).ariaSnapshot(),
                      notices: await page.getByRole('alert').allTextContents(),
                      submission: await trace.evaluate((probe) => probe.read()),
                      recent: calls
                        .slice(-12)
                        .map(({ method, status, wireOk }) => ({
                          method,
                          status,
                          wireOk,
                        })),
                    }),
                    { cause },
                  );
                });
                expect(rejectedId).not.toBe(id);
                expect(reply.status()).toBe(422);
                await expect
                  .poll(() =>
                    trace.evaluate((probe) =>
                      probe
                        .read()
                        .some(
                          ({ phase, promptError }) =>
                            phase === 'plain' &&
                            /422|A8 rejected/.test(promptError?.message ?? ''),
                        ),
                    ),
                  )
                  .toBe(true);
                await trace.evaluate((probe) => probe.stop());
                await trace.dispose();
                await expect
                  .poll(() =>
                    nativeConversation(page)
                      .getByRole('button', { name: '发送消息', exact: true })
                      .isEnabled(),
                  )
                  .toBe(true);
                await expect
                  .poll(async () => (await editor(original).innerText()).trim())
                  .toBe(nextText);
                await attachment(page, nextFile).waitFor();
              }
              await page.reload({ waitUntil: 'domcontentloaded' });
              await waitForFocusedRoot(original);
              expect(await countTasks()).toEqual([{ request_id: id }]);
            } finally {
              endLookup.resolve();
              releaseDecoded.resolve();
              offer.resolve();
              await other?.close();
              await page.unroute(endpoint, intercept);
              await page.unroute(receiptUrl, observeReceipt);
              await worker.close();
            }
            return;
          }
          const guide = blankSessionGuide(page);
          const guideCard = guide.getByRole('button', { name: /^使用指南/ });
          const appsCard = guide.getByRole('button', { name: /^应用插件/ });
          const doubleGuide = {
            cards: ['apps', 'guide'],
            subtitle: '看一个接近手头工作的例子，或直接写下任务。',
          };
          await page.addInitScript(recordGuidePaints);
          const firstDirectory = holdGuideDirectory(
            employeeInstanceId,
            'brand-installation',
          );
          try {
            await page.goto(origin + '/');
            await editor(roots[0]!)
              .waitFor()
              .catch(async (cause: unknown) => {
                throw Error(
                  JSON.stringify({
                    errors,
                    consoleErrors,
                    bootWarnings,
                    failedResponses,
                    ui: await page.locator('body').ariaSnapshot(),
                    hasAccountFixture: await page.evaluate(() =>
                      Boolean(window.__a6Observed),
                    ),
                    sockets,
                    exchanges,
                  }),
                  { cause },
                );
              });
            await firstDirectory.requested;
            await guideCard.waitFor();
            await installGuideBrandMedia(page, {
              organizationId,
              workspaceId,
              viewerId,
              employeeInstanceId,
              threadId,
            });
            await delay(8_100);
            await guideCard.waitFor();
          } finally {
            firstDirectory.release();
          }
          await guide.locator('[data-guide-pages="2"]').waitFor();
          const initialGuidePaints = (
            await collectGuidePaints(page, roots[0]!.nativeSessionId)
          ).home;
          expect(
            initialGuidePaints.every((paint) => paint.cards.includes('guide')),
          ).toBe(true);
          expect(initialGuidePaints.at(-1)).toEqual(doubleGuide);
          const mentionEditor = editor(roots[0]!);
          const mentionMenu = page.locator('[data-trigger-menu]');
          const mentionArtifacts = await createBrowserArtifacts();
          const dataEmployee = mentionMenu.getByRole('option', {
            name: '数据分析',
            exact: true,
          });
          const swatch = dataEmployee.locator('svg[data-employee-avatar]');
          const background = (element: Locator) =>
            element.locator('circle').first().getAttribute('fill');
          const sidebarAvatar = employeeHeader(/^数据分析$/).locator(
            'svg[data-employee-avatar]',
          );
          async function exerciseMentionDirectory() {
            const publish = publishFixtureDirectory;
            if (!publish) throw Error('Missing account directory publisher');
            const snapshot = await readMentionDirectory();
            const roster = snapshot.workspace.employees;
            const originalWorkspace = directory.workspace;
            const publishEmployees = (
              employees: AccountDirectory['workspace']['employees'],
              writable: AccountDirectory['workspace']['writable'],
            ) => {
              // The PG title feed also publishes this directory. Keep both
              // publishers on the same roster during the mention assertions.
              directory.workspace = {
                ...directory.workspace,
                employees,
                writable,
              };
              directory.revision++;
              return publish(browserDirectory());
            };
            const outdated = mentionMenu.getByRole('option', {
              name: '员工名单已更新',
              exact: true,
            });
            const highlighted = page.locator('[aria-selected="true"]');
            try {
              const materials = mentionMenu.getByRole('option', {
                name: /^企业资料/,
              });
              await materials.hover();
              await materials.and(highlighted).waitFor();
              const originalColor = await background(swatch);
              await publishEmployees(
                roster.filter(
                  ({ instanceId }) =>
                    instanceId !== pendingB.employeeInstanceId,
                ),
                true,
              );
              await dataEmployee.waitFor({ state: 'hidden' });
              await outdated.waitFor();
              await materials.and(highlighted).waitFor();
              expect(await mentionEditor.innerText()).toBe('@');
              const recolored = roster.map((employee) =>
                employee.instanceId === pendingB.employeeInstanceId
                  ? {
                      ...employee,
                      currentVersion: {
                        ...employee.currentVersion,
                        manifest: {
                          ...employee.currentVersion.manifest,
                          appearance: { accentColor: 'orange' as const },
                        },
                      },
                    }
                  : employee,
              );
              await publishEmployees(recolored, true);
              await expect.poll(() => background(swatch)).toBe('#FBE1CA');
              await materials.and(highlighted).waitFor();
              await publishEmployees(roster, true);
              await expect.poll(() => background(swatch)).toBe(originalColor);
              await page.keyboard.insertText('数据');
              await dataEmployee.hover();
              await dataEmployee.and(highlighted).waitFor();
              const renamed = roster.map((employee) =>
                employee.instanceId === pendingB.employeeInstanceId
                  ? {
                      ...employee,
                      currentVersion: {
                        ...employee.currentVersion,
                        manifest: {
                          ...employee.currentVersion.manifest,
                          name: '数据分析新名字',
                        },
                      },
                    }
                  : employee,
              );
              await publishEmployees(renamed, true);
              await employeeHeader(/^数据分析新名字$/).waitFor();
              await dataEmployee.waitFor({ state: 'hidden' });
              const renamedEmployee = mentionMenu.getByRole('option', {
                name: '数据分析新名字',
                exact: true,
              });
              await renamedEmployee.waitFor();
              await outdated.and(highlighted).waitFor();
              await mentionEditor.press('Enter');
              await mentionMenu.waitFor({ state: 'hidden' });
              expect(await mentionEditor.innerText()).toBe('@数据');
              // Changing the query takes a new snapshot in the native picker.
              await page.keyboard.insertText('分');
              await renamedEmployee.waitFor();
              await dataEmployee.waitFor({ state: 'hidden' });
              expect(await mentionEditor.innerText()).toBe('@数据分');
              await publishEmployees(renamed, false);
              await page.waitForFunction(
                () =>
                  window.__ALLRICE_ACCOUNT_WORKBENCH__?.getDirectory()
                    ?.workspace.writable === false,
              );
              await renamedEmployee.waitFor({ state: 'hidden' });
              await outdated.and(highlighted).waitFor();
              await mentionEditor.press('Backspace');
              await mentionMenu.waitFor({ state: 'hidden' });
              expect(await mentionEditor.innerText()).toBe('@数据');
            } finally {
              await publishEmployees(
                originalWorkspace.employees,
                originalWorkspace.writable,
              );
            }
            await page.waitForFunction(
              () =>
                window.__ALLRICE_ACCOUNT_WORKBENCH__?.getDirectory()?.workspace
                  .writable === true,
            );
            await page.keyboard.insertText('分析');
            await dataEmployee.waitFor();
          }
          phase = 'employee-mention';
          await page.setViewportSize({ width: 1440, height: 900 });
          try {
            for (const theme of ['dark', 'light'] as const) {
              await page.emulateMedia({ colorScheme: theme });
              await page.waitForFunction(
                (dark) =>
                  document.body.hasAttribute('data-ds-dark-theme') === dark,
                theme === 'dark',
              );
              // Reset the native draft before typing. Playwright fill('') can
              // dispatch Delete before Lexical commits the select-all range.
              await clearGuideDraft(mentionEditor);
              await mentionEditor.press('@');
              await expect.poll(() => mentionEditor.innerText()).toBe('@');
              await dataEmployee.waitFor();
              await mentionMenu
                .getByText('文件与文件夹', { exact: true })
                .waitFor();
              const headings = await mentionMenu
                .locator('[role=presentation]')
                .allTextContents();
              expect(headings[0]).toBe('AI 员工');
              expect(headings.slice(1)).toContain('文件与文件夹');
              expect(
                await mentionMenu
                  .getByRole('option', { name: '产品策划', exact: true })
                  .count(),
              ).toBe(1);
              expect(
                await mentionMenu
                  .getByRole('option', {
                    name: archivedEmployeeName,
                    exact: true,
                  })
                  .count(),
              ).toBe(0);
              expect(await dataEmployee.innerText()).toBe('数据分析');
              expect(await swatch.textContent()).toBe('');
              expect(await background(swatch)).toBe(
                await background(sidebarAvatar),
              );
              // The popup can flip sides as the viewport settles. Measure
              // both parts of this row in the same layout snapshot.
              const { colorBox, nameBox } = await dataEmployee.evaluate(
                (option) => {
                  const color = option.querySelector(
                    'svg[data-employee-avatar]',
                  );
                  const label = [...option.querySelectorAll('span')].find(
                    (span) =>
                      span.textContent === '数据分析' && !span.children.length,
                  );
                  if (!color || !label)
                    throw Error('Incomplete employee mention row');
                  return {
                    colorBox: color.getBoundingClientRect().toJSON(),
                    nameBox: label.getBoundingClientRect().toJSON(),
                  };
                },
              );
              expect(colorBox.width).toBeCloseTo(14);
              expect(colorBox.height).toBeCloseTo(14);
              expect(nameBox.x - colorBox.x - colorBox.width).toBeCloseTo(6);
              expect(colorBox.y + colorBox.height / 2).toBeCloseTo(
                nameBox.y + nameBox.height / 2,
              );
              await page.screenshot({
                path: join(
                  mentionArtifacts,
                  'employee-mention-1440-' + theme + '.png',
                ),
                animations: 'disabled',
              });
              await page.setViewportSize({ width: 390, height: 844 });
              await dataEmployee.waitFor({ state: 'visible' });
              await page.screenshot({
                path: join(
                  mentionArtifacts,
                  'employee-mention-390-' + theme + '.png',
                ),
                animations: 'disabled',
              });
              await page.setViewportSize({ width: 1440, height: 900 });
              if (theme === 'light') {
                await exerciseMentionDirectory();
                await dataEmployee.click();
              } else {
                await page.keyboard.insertText('数据');
                await expect
                  .poll(() => mentionMenu.getByRole('option').allTextContents())
                  .toEqual([expect.stringContaining('数据分析')]);
                await mentionEditor.press('Enter');
              }
              await mentionMenu.waitFor({ state: 'hidden' });
              await page.keyboard.insertText('汇总结果');
              expect(
                (await mentionEditor.innerText()).replaceAll('\u00a0', ' '),
              ).toBe('@数据分析 汇总结果');
            }
          } finally {
            await page.setViewportSize({ width: 1440, height: 900 });
            await page.emulateMedia({ colorScheme: 'light' });
          }
          await clearGuideDraft(mentionEditor);
          await expectAccountSurfaceLight(page);
          phase = 'first';
          console.info(
            'AI employee mention Chromium evidence:',
            mentionArtifacts,
            browser.version(),
          );
          const originalGuideCard = await guideCard.boundingBox();
          const otherId = directory.roots[1]!.employeeInstanceId;
          await page.evaluate(recordGuidePaints);
          const otherModuleReply = page.waitForResponse((reply) => {
            const url = new URL(reply.url());
            return (
              reply.ok() &&
              url.pathname ===
                `/api/v1/employee-instances/${otherId}/modules` &&
              url.searchParams.get('view') === 'vocational'
            );
          });
          void otherModuleReply.catch(() => {});
          await clickSidebarSession(/^数据分析$/, pendingB.threadId);
          await editor(roots[1]!).waitFor();
          await otherModuleReply;
          await guide.locator('[data-guide-pages="2"]').waitFor();
          const otherGuidePaints = (
            await collectGuidePaints(page, roots[1]!.nativeSessionId)
          ).home;
          expect(
            otherGuidePaints.every((paint) => paint.cards.includes('guide')),
          ).toBe(true);
          expect(otherGuidePaints.at(-1)).toEqual(doubleGuide);
          await editor(roots[1]!).fill('供后续切换与分页验收的独立草稿');
          await page.evaluate(recordGuidePaints);
          const brandTopic = employeePluginGrantChanged({
            organizationId,
            workspaceId,
            personId: viewerId,
            employeeInstanceId,
            threadId,
          });
          const refreshBrandGuide = () =>
            page.evaluate(
              (topic) => window.dispatchEvent(new Event(topic)),
              brandTopic,
            );
          const reopened = holdGuideDirectory(employeeInstanceId);
          const brandRow = guide.getByRole('button', { name: /^品牌自媒体/ });
          const backToGuideHome = guide.getByRole('button', {
            name: '返回新会话',
            exact: true,
          });
          try {
            await page.evaluate(() => history.back());
            await editor(roots[0]!).waitFor();
            await guide.locator('[data-guide-pages="2"]').waitFor();
            expect(await guideCard.boundingBox()).toEqual(originalGuideCard);
            expect(
              (await collectGuidePaints(page, roots[0]!.nativeSessionId)).home,
            ).toEqual([doubleGuide]);
            await refreshBrandGuide();
            await reopened.requested;
            await appsCard.click();
            await guide.locator('[data-guide-detail="apps"]').waitFor();
            expect(await brandRow.count()).toBe(0);
            await backToGuideHome.click();
            await page.evaluate(recordGuidePaints);
            const conflict = page.waitForResponse(
              (reply) =>
                reply.status() === 409 &&
                new URL(reply.url()).pathname ===
                  `/api/v1/d-entry/panels/${employeeInstanceId}/modules`,
            );
            reopened.release({ status: 409, body: '{}' });
            await conflict;
            expect(
              (await collectGuidePaints(page, roots[0]!.nativeSessionId)).home,
            ).toEqual([doubleGuide]);
          } finally {
            reopened.release();
          }
          await appsCard.click();
          const appsPage = guide.locator('[data-guide-detail="apps"]');
          await appsPage.waitFor();
          for (const status of [503, 200] as const) {
            const openingStream = holdGuideDirectory(employeeInstanceId);
            guideBrandStreamStatus = status;
            try {
              await refreshBrandGuide();
              await openingStream.requested;
              expect(await brandRow.count()).toBe(0);
              await page.evaluate(recordGuidePaints);
              const stream = page.waitForResponse(
                (reply) =>
                  reply.status() === status &&
                  new URL(reply.url()).pathname === guideBrandStreamPath,
              );
              openingStream.release();
              await (await stream).finished();
              const paints = await collectGuidePaints(
                page,
                roots[0]!.nativeSessionId,
              );
              expect(paints.showedBrandAction, `grant HTTP ${status}`).toBe(
                false,
              );
              expect(await appsPage.isVisible()).toBe(true);
              expect(await brandRow.count()).toBe(0);
            } finally {
              openingStream.release();
              guideBrandStreamStatus = undefined;
            }
          }
          await backToGuideHome.click();
          await refreshBrandGuide();
          await guide.locator('[data-guide-pages="2"]').waitFor();
          const sidebar = page.locator('#chat-sidebar');
          async function noGlobalPlugins() {
            expect(
              await sidebar.getByRole('region', { name: '应用插件' }).count(),
            ).toBe(0);
            expect(
              await sidebar
                .getByRole('region', { name: '应用插件快捷区' })
                .count(),
            ).toBe(0);
          }
          const detailsFor = (employee: string) =>
            page.getByRole('dialog', {
              name: `${employee}员工详情`,
              exact: true,
            });
          const detailEntry = (employee: string, plugin: string) =>
            detailsFor(employee).getByRole('button', {
              name: plugin,
              exact: true,
            });
          async function clickEmployeeDetails(surface: Page, employee: string) {
            const tree = surface.getByRole('tree', { name: '员工与工作' });
            await tree
              .getByRole('treeitem', { name: employee, exact: true })
              .hover();
            await tree
              .getByRole('button', {
                name: `${employee}的员工操作`,
                exact: true,
              })
              .click();
            await surface
              .getByRole('menuitem', { name: '员工详情', exact: true })
              .click();
          }
          async function openDetails(employee: string) {
            const dialog = detailsFor(employee);
            if (!(await dialog.isVisible()))
              await clickEmployeeDetails(page, employee);
            await dialog
              .getByRole('region', { name: '应用插件', exact: true })
              .waitFor();
            return dialog;
          }
          async function closeDetails(employee: string) {
            const dialog = detailsFor(employee);
            await dialog
              .getByRole('button', { name: '关闭', exact: true })
              .click();
            await dialog.waitFor({ state: 'hidden' });
          }
          async function invalidateBrandPanelLease(employeeId: string) {
            // Returning to chat can retain the active stream. Invalidate its
            // lease before the user starts navigation for a fresh handshake.
            await page.evaluate(
              (topic) => window.dispatchEvent(new Event(topic)),
              employeePluginGrantChanged({
                organizationId,
                workspaceId,
                personId: viewerId,
                employeeInstanceId: employeeId,
              }),
            );
          }
          async function holdBrandPanelOpening(employeeId: string) {
            const requested = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            const events = (url: URL) =>
              url.pathname ===
              `/api/v1/d-entry/panels/${employeeId}/brand-media/workspace/events`;
            const hold = async (route: Route) => {
              if (!route.request().headers()['x-allrice-expected-session-id'])
                return route.fallback();
              requested.resolve();
              await release.promise;
              await route.fallback().catch(() => {});
            };
            await page.route(events, hold);
            return {
              get requested() {
                return whileFixtureOpen(requested.promise);
              },
              async release() {
                release.resolve();
                await page.unroute(events, hold);
              },
            };
          }
          const teamGuide = page.getByRole('dialog', {
            name: '团队协作',
            exact: true,
          });
          const composerTeam = page.getByRole('switch', {
            name: '当前会话的团队协作',
            exact: true,
          });
          async function openTeamGuide(employee = '产品策划') {
            await openDetails(employee);
            await detailEntry(employee, '团队协作').click();
            await teamGuide.waitFor();
          }
          async function closeTeamGuide(employee = '产品策划') {
            await teamGuide
              .getByRole('button', { name: '返回员工详情', exact: true })
              .click();
            await teamGuide.waitFor({ state: 'hidden' });
            await closeDetails(employee);
          }
          const pluginEvidence =
            process.env.ALLRICE_RUN_PLUGIN_QUICK_DOCK_SCREENSHOTS === '1'
              ? await createBrowserArtifacts()
              : undefined;
          if (pluginEvidence)
            console.info(
              'Employee detail plugin Chromium evidence:',
              pluginEvidence,
              browser.version(),
            );
          await captureNewSessionGuide(page, browser.version(), 'double');
          await appsCard.click();
          await guide.getByRole('button', { name: /^品牌自媒体/ }).waitFor();
          await captureNewSessionGuide(page, browser.version(), 'apps');
          const brandGuideEntry = guide.getByRole('button', {
            name: /^品牌自媒体/,
          });
          await brandGuideEntry.click();
          const brandExample = page.getByRole('dialog', { name: '品牌自媒体' });
          const brandExampleAction = brandExample.getByRole('button', {
            name: '打开品牌自媒体',
          });
          expect(await brandExampleAction.getAttribute('data-slot')).toBe(
            'workbench-button',
          );
          const closeExample = brandExample.getByRole('button', {
            name: '关闭示例',
            exact: true,
          });
          await closeExample.press('Escape');
          await brandExample.waitFor({ state: 'hidden' });
          await expect
            .poll(() =>
              brandGuideEntry.evaluate(
                (entry) => entry === document.activeElement,
              ),
            )
            .toBe(true);
          await brandGuideEntry.click();
          const screenshotLabel =
            process.env.ALLRICE_RUN_GUIDE_DIALOG_ARTIFACTS;
          if (screenshotLabel) {
            const screenshots = await createBrowserArtifacts(
              join(tmpdir(), screenshotLabel),
            );
            const viewport = page.viewportSize()!;
            const colorScheme = await page.evaluate(() =>
              matchMedia('(prefers-color-scheme: dark)').matches
                ? 'dark'
                : 'light',
            );
            try {
              for (const width of [1440, 390]) {
                await page.setViewportSize({ width, height: 900 });
                for (const mode of ['light', 'dark'] as const) {
                  await page.emulateMedia({ colorScheme: mode });
                  await page.waitForFunction(
                    (dark) =>
                      document.body.hasAttribute('data-ds-dark-theme') === dark,
                    mode === 'dark',
                  );
                  await brandExample.screenshot({
                    path: join(screenshots, `guide-brand-${width}-${mode}.png`),
                    animations: 'disabled',
                  });
                }
              }
            } finally {
              await page.setViewportSize(viewport);
              await page.emulateMedia({ colorScheme });
            }
            console.info(
              'Guide BrandMedia dialog Chromium evidence:',
              screenshots,
            );
          }
          const brandOpening = page.locator(
            '[data-allrice-plugin-pending] [data-employee-brand-media-opening]',
          );
          const guideBootstrap = (url: URL) =>
            url.pathname ===
              `/api/v1/d-entry/panels/${employeeInstanceId}/brand-media/workspace` &&
            url.searchParams.get('operation') === 'bootstrap';
          const guideRequested = Promise.withResolvers<void>();
          const releaseGuideBootstrap = Promise.withResolvers<void>();
          const holdGuideBootstrap = async (route: Route) => {
            guideRequested.resolve();
            await releaseGuideBootstrap.promise;
            await route.abort().catch(() => {});
          };
          await page.route(guideBootstrap, holdGuideBootstrap, { times: 1 });
          try {
            await closeExample.focus();
            await brandExampleAction.evaluate((button) => {
              button.addEventListener(
                'mousedown',
                (event) => {
                  event.preventDefault();
                },
                { once: true },
              );
            });
            await brandExampleAction.click();
            await waitForAccountFixture(
              'BrandMedia bootstrap from the new session guide',
              guideRequested.promise,
            );
            await brandOpening
              .getByRole('button', { name: '返回聊天' })
              .click();
            await brandOpening.waitFor({ state: 'hidden' });
            await expect
              .poll(() =>
                brandExampleAction.evaluate(
                  (button) => button === document.activeElement,
                ),
              )
              .toBe(true);
          } finally {
            releaseGuideBootstrap.resolve();
            await page.unroute(guideBootstrap, holdGuideBootstrap);
          }
          const firstBrandBootstrap = page.waitForResponse(
            (reply) =>
              reply.request().method() === 'POST' &&
              guideBootstrap(new URL(reply.url())),
          );
          void firstBrandBootstrap.catch(() => {});
          await brandExampleAction.click();
          const firstBrandReply = await firstBrandBootstrap;
          expect(firstBrandReply.status()).toBe(200);
          const brandWorkspace = page.locator('[data-employee-brand-media]');
          await brandWorkspace
            .getByRole('button', { name: '返回聊天' })
            .click();
          await appsCard.waitFor();
          await appsCard.click();
          await guide.getByRole('button', { name: /^品牌自媒体/ }).click();
          await brandExample.waitFor();
          expect(
            await db`update allrice_employee_module_bindings
            set revoked_at=clock_timestamp(),revision=revision+1
            where organization_id=${organizationId} and workspace_id=${workspaceId}
              and owner_id=${viewerId} and instance_id=${employeeInstanceId}
              and module_id=${brandMediaRelease.moduleId}
            returning revision`,
          ).toEqual([{ revision: 2 }]);
          await brandExample.waitFor({ state: 'hidden' });
          if (await backToGuideHome.isVisible()) await backToGuideHome.click();
          await guideCard.waitFor();
          await noGlobalPlugins();
          const persona = await openDetails('产品策划');
          await persona
            .getByRole('button', { name: '编辑员工', exact: true })
            .press('Enter');
          const editingPersona = page.getByRole('dialog', {
            name: '编辑人设',
            exact: true,
          });
          await editingPersona.locator('input').first().waitFor();
          await page.keyboard.press('Escape');
          await persona.waitFor();
          const personaClose = persona.getByRole('button', {
            name: '关闭',
            exact: true,
          });
          await expect
            .poll(() =>
              personaClose.evaluate((node) => node === document.activeElement),
            )
            .toBe(true);
          await closeDetails('产品策划');
          await sidebar
            .getByRole('button', { name: '收起侧边栏', exact: true })
            .click();
          const avatar = sidebar.getByLabel('产品策划', { exact: true });
          await avatar.focus();
          await sidebar
            .getByRole('group', { name: '产品策划的工作', exact: true })
            .getByRole('button', { name: '查看员工详情', exact: true })
            .press('Enter');
          await persona.waitFor();
          await page.keyboard.press('Escape');
          await persona.waitFor({ state: 'hidden' });
          await expect
            .poll(() =>
              avatar.evaluate((node) => node === document.activeElement),
            )
            .toBe(true);
          await sidebar
            .getByRole('button', { name: '展开侧边栏', exact: true })
            .click();
          await exerciseGuideDraft(page, editor(roots[0]!));
          expect(
            calls.filter(({ method }) => method === 'session/prompt'),
          ).toEqual([]);
          await guideCard.click();
          await captureNewSessionGuide(page, browser.version(), 'guide');
          const guideBack = guide.getByRole('button', {
            name: '返回新会话',
            exact: true,
          });
          await expectGuideBackButton(page);
          expect(await guideBack.getAttribute('data-slot')).toBe(
            'workbench-button',
          );
          await guideBack.click();
          await exerciseScienceGuide(page, editor(roots[0]!), {
            organizationId,
            workspaceId,
            viewerId,
            employeeInstanceId,
          });
          expect(
            calls.filter(({ method }) => method === 'session/prompt'),
          ).toEqual([]);
          const nativeTeam = page.getByRole('button', {
            name: /团队协作|Agent Team/,
          });
          const teamRpcUrl = origin + '/api/v1/d-entry/account/rpc';
          const isRetiredTeamRequest = (request: PlaywrightRequest) =>
            new URL(request.url()).pathname.endsWith('/team-task-plugin') ||
            (request.url() === teamRpcUrl &&
              request.method() === 'POST' &&
              String(request.postDataJSON()?.endpoint).startsWith(
                'allrice-ant-collab/',
              ));
          const retiredTeamRequests: string[] = [];
          const teamAccessSession = (request: PlaywrightRequest) => {
            if (request.url() !== teamRpcUrl || request.method() !== 'POST')
              return undefined;
            const body = request.postDataJSON();
            if (body?.endpoint !== 'allrice-delegation/access')
              return undefined;
            return z
              .string()
              .parse(JSON.parse(body.envelope).payload.args.sessionId);
          };
          page.on('request', (request) => {
            if (isRetiredTeamRequest(request))
              retiredTeamRequests.push(request.url());
          });
          const vocational = page.getByRole('region', { name: '职业技能' });
          const teamCard = vocational.getByRole('article', {
            name: '团队协作',
            exact: true,
          });
          async function openTeamCatalog() {
            await page
              .getByRole('button', { name: '职业技能', exact: true })
              .click();
            await vocational
              .getByRole('tab', { name: /^应用插件(?: \d+)?$/u })
              .click();
            await teamCard.waitFor();
          }
          {
            expect(await composerTeam.count()).toBe(0);
            await noGlobalPlugins();
            await openTeamCatalog();
            const subagent = vocational.getByRole('article', {
              name: '子智能体',
              exact: true,
            });
            const subagentBehindDialog = page
              .getByRole('region', { name: '职业技能', includeHidden: true })
              .getByRole('article', {
                name: '子智能体',
                exact: true,
                includeHidden: true,
              });
            const subagentEnabled = subagent.getByText(/^DSH 原生 · \d/);
            await subagentEnabled.waitFor();
            await expect
              .poll(() =>
                subagent
                  .getByRole('button', { name: '已安装', exact: true })
                  .count(),
              )
              .toBe(1);
            expect(
              await subagent
                .getByRole('button', { name: '去对话使用', exact: true })
                .count(),
            ).toBe(0);
            const pluginTab = vocational.getByRole('tab', {
              name: '应用插件 3',
              exact: true,
            });
            const employeeTab = vocational.getByRole('tab', {
              name: /^员工启停 /u,
            });
            const employeeChoiceTab = (name: string) =>
              vocational
                .getByRole('tablist', { name: '员工列表' })
                .getByRole('tab', { name: new RegExp(`^${name} `) });
            const employeeGroup = vocational.getByRole('region', {
              name: '应用插件',
              exact: true,
            });
            const subagentSwitch = (name: string) =>
              employeeGroup.getByRole('switch', {
                name: `${name} · 子智能体`,
                exact: true,
              });
            const subagentLabel = process.env.ALLRICE_RUN_SUBAGENT_ARTIFACTS;
            const subagentArtifacts = subagentLabel
              ? await createBrowserArtifacts(
                  join(process.env.HOME!, '..', 'evidence', subagentLabel),
                )
              : undefined;
            if (subagentArtifacts)
              console.info(
                'Native subagent plugin Chromium evidence:',
                subagentArtifacts,
                browser.version(),
              );
            const subagentDetails = page.getByRole('dialog', {
              name: '子智能体',
              exact: true,
            });
            const manage = subagentDetails;
            const employeeSwitch = (dialog: Locator) =>
              dialog.getByRole('switch', { name: '产品策划', exact: true });
            const configureSubagent = subagent.getByRole('button', {
              name: '已安装',
              exact: true,
            });
            const closeSubagentDialog = (dialog: Locator) =>
              dialog.getByRole('button', { name: '关闭', exact: true }).click();
            let mcpDirectoryVerified = false;
            async function openEmployeeSettings() {
              if (mcpDirectoryVerified) {
                await employeeTab.click();
                return;
              }
              const [reply] = await Promise.all([
                page.waitForResponse(
                  (response) =>
                    new URL(response.url()).pathname ===
                    '/api/v1/me/mcp-services',
                ),
                employeeTab.click(),
              ]);
              expect(reply.status(), await reply.text()).toBe(200);
              expect(
                McpServiceDirectoryResponseSchema.parse(
                  await reply.json(),
                ).services.map(({ appKey }) => appKey),
              ).toEqual(['notion', 'github', 'linear', 'gmail']);
              mcpDirectoryVerified = true;
            }
            for (const theme of ['light', 'dark'] as const) {
              if (!subagentArtifacts) break;
              await page.setViewportSize({ width: 1440, height: 900 });
              await page.emulateMedia({ colorScheme: theme });
              await page.waitForFunction(
                (dark) =>
                  document.body.hasAttribute('data-ds-dark-theme') === dark,
                theme === 'dark',
              );
              await subagent.scrollIntoViewIfNeeded();
              await page.screenshot({
                path: join(subagentArtifacts, 'plugin-' + theme + '.png'),
                animations: 'disabled',
              });
              await subagent
                .getByRole('button', { name: '查看子智能体详情', exact: true })
                .click();
              await subagentDetails
                .getByRole('button', { name: '卸载', exact: true })
                .waitFor();
              await page.screenshot({
                path: join(
                  subagentArtifacts,
                  'plugin-details-' + theme + '.png',
                ),
                animations: 'disabled',
              });
              await employeeSwitch(subagentDetails)
                .and(page.locator('[aria-checked="true"]'))
                .waitFor();
              await page.screenshot({
                path: join(
                  subagentArtifacts,
                  'plugin-employees-' + theme + '.png',
                ),
                animations: 'disabled',
              });
              await closeSubagentDialog(manage);
              await openEmployeeSettings();
              await subagentSwitch('产品策划').waitFor();
              await page.screenshot({
                path: join(subagentArtifacts, `plugin-matrix-${theme}.png`),
                animations: 'disabled',
              });
              await pluginTab.click();
              await subagentEnabled.waitFor();
            }
            await page.emulateMedia({ colorScheme: null });
            await openEmployeeSettings();
            const currentSwitch = subagentSwitch('产品策划');
            await currentSwitch.waitFor();
            const [currentRow, peerRow] = await employeeChoiceTab('产品策划')
              .or(employeeChoiceTab('数据分析'))
              .evaluateAll((rows) =>
                rows.map((row) => {
                  const { x, y } = row.getBoundingClientRect();
                  return { x, y };
                }),
              );
            expect(currentRow!.x).toBe(peerRow!.x);
            expect(currentRow!.y).toBeLessThan(peerRow!.y);
            expect(await currentSwitch.getAttribute('aria-checked')).toBe(
              'true',
            );
            await currentSwitch.click();
            await expect
              .poll(() => currentSwitch.getAttribute('aria-checked'))
              .toBe('false');
            await employeeChoiceTab('数据分析').click();
            expect(
              await subagentSwitch('数据分析').getAttribute('aria-checked'),
            ).toBe('true');
            await pluginTab.click();
            await subagentEnabled.waitFor();
            await configureSubagent.waitFor();
            await configureSubagent.click();
            expect(
              await employeeSwitch(manage).getAttribute('aria-checked'),
            ).toBe('false');
            await employeeSwitch(manage).click();
            await manage
              .getByRole('button', { name: '保存', exact: true })
              .click();
            await subagentDetails.waitFor();
            await expect
              .poll(() =>
                subagentDetails.getByRole('switch', { checked: true }).count(),
              )
              .toBe(2);
            await subagentDetails
              .getByRole('button', { name: '卸载', exact: true })
              .click();
            const removal = page.getByRole('dialog', {
              name: '卸载子智能体？',
              exact: true,
            });
            await removal
              .getByRole('button', { name: '确认卸载', exact: true })
              .click();
            await subagentBehindDialog
              .getByRole('button', {
                name: '安装',
                exact: true,
                includeHidden: true,
              })
              .waitFor();
            async function installSubagent() {
              await subagentDetails
                .getByRole('button', { name: '安装', exact: true })
                .click();
              const install = page.getByRole('dialog', {
                name: '安装子智能体',
                exact: true,
              });
              await employeeSwitch(install).click();
              await install
                .getByRole('switch', { name: '数据分析', exact: true })
                .click();
              await install
                .getByRole('button', { name: '确认安装', exact: true })
                .click();
              await expect
                .poll(() =>
                  subagentDetails
                    .getByRole('switch', { checked: true })
                    .count(),
                )
                .toBe(2);
            }
            await installSubagent();
            await subagentDetails
              .getByRole('button', { name: '卸载', exact: true })
              .click();
            await page.evaluate((topic) => {
              const original = window.fetch;
              const channel = new BroadcastChannel(topic);
              channel.onmessage = () => {
                document.body.dataset.subagentUninstallNotified = 'true';
                channel.close();
              };
              let lost = false;
              window.fetch = async (input, init) => {
                if (!String(input).includes('/subagent-plugin?'))
                  return original(input, init);
                if (init?.method === 'POST') {
                  const reply = await original(input, init);
                  if (
                    reply.ok &&
                    JSON.parse(String(init.body)).operation === 'uninstall'
                  ) {
                    lost = true;
                    throw Error('Fixture lost the uninstall reply');
                  }
                  return reply;
                }
                if (lost) {
                  window.fetch = original;
                  document.body.dataset.subagentReconciliationFailed = 'true';
                  throw Error('Fixture lost the reconciliation reply');
                }
                return original(input, init);
              };
              window.addEventListener('pagehide', () => channel.close(), {
                once: true,
              });
            }, `allrice.subagent-plugin:${organizationId}:${viewerId}`);
            await removal
              .getByRole('button', { name: '确认卸载', exact: true })
              .click();
            await page
              .locator('body[data-subagent-reconciliation-failed="true"]')
              .waitFor();
            await removal
              .getByRole('alert')
              .getByText('暂时无法确认操作结果，请重新读取。')
              .waitFor();
            const uninstallNotified = page.locator(
              'body[data-subagent-uninstall-notified="true"]',
            );
            expect(await uninstallNotified.count()).toBe(0);
            await closeSubagentDialog(removal);
            await vocational
              .getByRole('tab', { name: /^行业能力(?: \d+)?$/u })
              .click();
            await subagent.waitFor({ state: 'hidden' });
            await pluginTab.click();
            await subagent
              .getByRole('button', { name: '安装', exact: true })
              .waitFor();
            await uninstallNotified.waitFor();
            await subagent
              .getByRole('button', { name: '查看子智能体详情', exact: true })
              .click();
            await installSubagent();
            await closeSubagentDialog(subagentDetails);
            await teamCard
              .getByRole('button', { name: '查看团队协作详情', exact: true })
              .click();
            await teamGuide.getByText('委派进度', { exact: true }).waitFor();
            expect(await teamGuide.getByRole('switch').count()).toBe(0);
            expect(
              await teamGuide
                .getByRole('button', { name: /^(安装|卸载|保存)$/u })
                .count(),
            ).toBe(0);
            await teamGuide
              .getByRole('button', { name: '关闭', exact: true })
              .click();
            await vocational
              .getByRole('button', { name: '返回聊天', exact: true })
              .click();

            const draft = editor(roots[0]!);
            await draft.fill('前后');
            await placeDraftCaret(draft, 1);
            const otherEditor = page.getByRole('textbox', {
              name: '其他编辑区',
              includeHidden: true,
            });
            await page.evaluate(() => {
              const element = document.createElement('div');
              element.contentEditable = 'true';
              element.setAttribute('role', 'textbox');
              element.setAttribute('aria-label', '其他编辑区');
              element.textContent = '另一处编辑内容';
              document.body.append(element);
            });
            try {
              await placeDraftCaret(otherEditor, 1);
              await openTeamGuide();
              expect(await teamGuide.getByRole('switch').count()).toBe(0);
              const sends = calls.filter(
                ({ method }) => method === 'session/prompt',
              ).length;
              await teamGuide
                .getByRole('button', { name: '填入示例到对话', exact: true })
                .click();
              await teamGuide.waitFor({ state: 'hidden' });
              await expect
                .poll(() => draft.innerText())
                .toMatch(/^前\s*先看看有哪些同事[\s\S]*后$/u);
              expect(await otherEditor.innerText()).toBe('另一处编辑内容');
              await expect
                .poll(() =>
                  draft.evaluate((el) => el === document.activeElement),
                )
                .toBe(true);
              expect(
                calls.filter(({ method }) => method === 'session/prompt'),
              ).toHaveLength(sends);
            } finally {
              await otherEditor.evaluate((element) => element.remove());
            }
            await clearGuideDraft(draft);
            expect(await composerTeam.count()).toBe(0);
            expect(retiredTeamRequests).toEqual([]);
          }
          await editor(roots[0]!).focus();
          await page.evaluate(() => window.__a6Observed!.openFiles());
          await visibleText(page, 'a-workspace-note.txt');
          await vi.waitFor(() =>
            expect(directoryWatchErrors).toContain(
              'workspace-file/watch-unsupported',
            ),
          );
          expect(
            await page
              .getByText('b-workspace-note.txt', { exact: true })
              .count(),
          ).toBe(0);
          const files = join(host.root, 'fixture-plugin', 'employee-a');
          await writeFile(
            join(files, 'second-note.txt'),
            'File added after the first list',
          );
          await page.getByRole('button', { name: /重新读取|Reload/ }).click();
          await visibleText(page, 'second-note.txt');
          await page.getByText('second-note.txt', { exact: true }).click();
          await visibleText(page, 'File added after the first list');
          await page
            .getByRole('tab', { name: /second-note\.txt/ })
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          await writeFile(
            join(files, 'pixel.png'),
            Buffer.from(
              'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1v8AAAAASUVORK5CYII=',
              'base64',
            ),
          );
          await editor(roots[0]!).focus();
          await page.evaluate(() => window.__a6Observed!.openFiles());
          await page.getByRole('button', { name: /重新读取|Reload/ }).click();
          await page.getByText('pixel.png', { exact: true }).click();
          await page.waitForFunction(() => {
            const image = document.querySelector<HTMLImageElement>(
              '[data-image-preview] img',
            );
            return image?.naturalWidth === 1;
          });
          await page
            .getByRole('tab', { name: /pixel\.png/ })
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          const filesTab = page.getByRole('tab', { name: /^文件/ });
          await filesTab
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          await filesTab.waitFor({ state: 'hidden' });
          await editor(roots[0]!).focus();
          await page.evaluate(() => window.__a6Observed!.openTerminal());
          const terminal = page.locator('.xterm-helper-textarea');
          await terminal
            .waitFor({ state: 'attached' })
            .catch(async (cause: unknown) => {
              throw new Error(
                JSON.stringify({
                  ui: await page.locator('body').ariaSnapshot(),
                  nativeTerminalRequests: sendNativeRpc.mock.calls
                    .filter(([call]) => call.endpoint.startsWith('terminal/'))
                    .map(([call]) => call.endpoint),
                  nativeTerminalErrors: errors.slice(-10),
                }),
                { cause },
              );
            });
          // The textarea is mounted before the native attach stream starts.
          // Wait for the shell to send output before sending the first input.
          await vi.waitFor(() => expect(terminalOutput).not.toBe(''), {
            timeout: 5000,
          });
          await terminal.focus();
          await page.keyboard.type("ls; printf 'TERMINAL_%s\\n' APPLIED");
          await page.keyboard.press('Enter');
          await vi.waitFor(
            () => expect(terminalOutput).toMatch(/TERMINAL_APPLIED/),
            { timeout: 5000 },
          );
          await page.keyboard.type('exit');
          await page.keyboard.press('Enter');
          const terminalTab = page.getByRole('tab', { selected: true });
          await terminalTab
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          await terminalTab.waitFor({ state: 'hidden' });
          await waitForAccountFixture(
            'the native terminal stream closes',
            terminalClosed.promise,
          );
          await page.waitForFunction(
            ({ threadId, nativeSessionId }) => {
              const port = window.__ALLRICE_ACCOUNT_WORKBENCH__;
              const root = port
                ?.getDirectory()
                ?.roots.find(({ target }) => target.threadId === threadId);
              return (
                root?.target.nativeSessionId === nativeSessionId &&
                !root.signal.aborted &&
                port?.isHostSelectionCurrent?.(root.target) === true
              );
            },
            { threadId, nativeSessionId: roots[0]!.nativeSessionId },
          );
          const attachment = page.waitForResponse(
            (reply) =>
              new URL(reply.url()).pathname ===
              '/api/v1/d-entry/account/attachment',
          );
          await nativeConversation(page)
            .and(
              page.locator(
                `[data-conversation-session="${roots[0]!.nativeSessionId}"]`,
              ),
            )
            .locator('input[type="file"]')
            .setInputFiles({
              name: 'account-transport.txt',
              mimeType: 'text/plain',
              buffer: Buffer.from('Native Composer through the account Worker'),
            });
          const uploaded = await attachment;
          expect(
            uploaded.status(),
            uploaded.ok()
              ? undefined
              : JSON.stringify({
                  attachmentStage,
                  native: nativeAttachmentResponse,
                  worker: await uploaded.json().catch(() => undefined),
                }),
          ).toBe(200);
          await visibleText(page, 'account-transport.txt');
          const foreign = new URL(
            origin + '/api/v1/d-entry/account/attachment',
          );
          foreign.searchParams.set('sessionId', randomUUID());
          foreign.searchParams.set('accountId', state.bootstrap.accountId);
          const refusal = await page.request.post(foreign.toString(), {
            headers: { 'content-type': 'application/octet-stream' },
            data: Buffer.from('Must never reach the native store'),
          });
          expect(refusal.status()).toBe(404);
          const generation = await page.waitForFunction(
            () => window.__a6Observed?.generation() ?? null,
          );
          const initialGeneration = await generation.jsonValue();
          expect(browserEventFrames).toHaveLength(1);
          await chooseAccountLightAppearance(page);
          const channelPicker = page.getByRole('button', {
            name: /请选择模型|选择模型，当前/,
          });
          const codexChoice = page.getByRole('menuitemradio', {
            name: /^GPT-6\.2 Sol(?: · Codex OAuth)?$/,
          });
          const officialChoice = page.getByRole('menuitemradio', {
            name: ACCOUNT_OPENAI_SOL_HIGH.label,
          });
          async function openModelChoices() {
            await channelPicker.click();
            const stage = page.getByRole('menuitem', { name: /^模型/ });
            await stage.or(codexChoice).first().waitFor();
            if (await stage.isVisible()) await stage.click();
            await codexChoice.waitFor();
          }
          const codexHigh = page.getByRole('button', {
            name: /选择模型，当前.*Codex OAuth.*High/,
          });
          await codexHigh.waitFor().catch(async (cause: unknown) => {
            throw Error(
              JSON.stringify({
                catalog: browserModelCatalog,
                modelProjections,
                picker: await channelPicker.ariaSnapshot(),
              }),
              { cause },
            );
          });
          const provenCodex = browserModelPublication?.sources
            .flatMap(({ modelRoutes }) => modelRoutes ?? [])
            .find((route) => route.connectionId === connectionId);
          expect(provenCodex).toMatchObject({
            provider: 'openai-codex',
            model: 'gpt-6.2-sol',
            efforts: ['high'],
          });
          expect(provenCodex?.defaultEffort).toBeUndefined();
          await openModelChoices();
          await officialChoice.waitFor();
          expect(
            (await page.getByRole('menuitemradio').allTextContents())
              .map((v) => v.trim())
              .sort(),
          ).toEqual(
            [ACCOUNT_OPENAI_SOL_HIGH.label, 'GPT-6.2 Sol · Codex OAuth'].sort(),
          );
          await officialChoice.click();
          await expect
            .poll(() => readDEntryAccountModelSelection(directory.roots[0]!))
            .toMatchObject({
              connectionId: ACCOUNT_OPENAI_SOL_HIGH.connectionId,
              selected: {
                provider: 'openai',
                model: 'gpt-6.2-sol',
                reasoningEffort: 'high',
              },
            });
          await page
            .getByRole('button', { name: /选择模型，当前.*OpenAI API.*High/ })
            .waitFor()
            .catch(async (cause: unknown) => {
              throw Error(
                JSON.stringify({
                  catalog: browserModelCatalog,
                  modelProjections,
                  picker: await page.locator('body').ariaSnapshot(),
                }),
                { cause },
              );
            });
          const requestModel = (endpoint: string, args: object) =>
            modelCarrier!.rpc(
              context,
              {
                accountId: state.bootstrap.accountId,
                endpoint,
                envelope: JSON.stringify({
                  type: 'client-request',
                  rpcId: randomUUID(),
                  method: endpoint,
                  payload: { args },
                }),
              },
              active,
            );
          const apiDispatch = vi.fn(async () => {});
          await withDEntryAccountModelPoolDispatch(
            directory.roots[0]!,
            ACCOUNT_OPENAI_SOL_HIGH,
            active,
            apiDispatch,
          );
          expect(apiDispatch).toHaveBeenCalledOnce();
          const savedApiRoute = await readDEntryAccountModelSelection(
            directory.roots[0]!,
          );

          offerOfficialApi = false;
          const refreshedCatalog = await requestModel('models/catalog', {});
          const catalog = await refreshedCatalog.json();
          expect(catalog).toMatchObject({ result: { ok: true } });
          expect(JSON.stringify(catalog)).not.toContain(
            ACCOUNT_OPENAI_SOL_HIGH.label,
          );
          const withdrawn = await requestModel('session/selectModel', {
            request: {
              sessionId: roots[0]!.nativeSessionId,
              provider: ACCOUNT_OPENAI_SOL_HIGH.provider,
              model: ACCOUNT_OPENAI_SOL_HIGH.model,
              reasoningEffort: ACCOUNT_OPENAI_SOL_HIGH.reasoningEffort,
            },
          });
          expect(await withdrawn.json()).toMatchObject({
            result: { ok: false },
          });
          await expect(
            resolveAccountModelRoute(directory.roots[0]!, modelSelection, {
              provider: 'openai-codex',
              model: 'gpt-6.2-sol',
            }),
          ).rejects.toMatchObject({ code: 'authorization_denied' });
          await expect(
            readDEntryAccountModelSelection(directory.roots[0]!),
          ).resolves.toEqual(savedApiRoute);
          // A same-model turn may report status without a changed native
          // modelSelection projection. Keep this browser on the same root.
          emitNativeStatus!(roots[0]!.nativeSessionId, true);
          await page
            .getByRole('button', {
              name: /选择模型，当前 GPT-6\.2 Sol，推理等级 High/,
            })
            .waitFor();
          emitNativeStatus!(roots[0]!.nativeSessionId, false);
          await editor(roots[0]!).fill('供后续会话往返验收的独立草稿');
          async function reopenFirstEmployee() {
            await waitForThreadAddress(threadId);
            const beforeTeamRead = calls.length;
            await clickSidebarSession(/^数据分析$/, pendingB.threadId);
            await editor(roots[1]!)
              .waitFor()
              .catch(async (cause: unknown) => {
                throw Error(
                  JSON.stringify({
                    workbench: await page.evaluate(() =>
                      window.__a6Observed?.inspect(),
                    ),
                    url: page.url(),
                    errors: errors.slice(-5),
                    panel: (await page.locator('body').innerText()).slice(
                      0,
                      1500,
                    ),
                  }),
                  { cause },
                );
              });
            // The composer can mount before the Host confirms the history entry.
            await waitForThreadAddress(pendingB.threadId);
            // Finish the selected root's Team read before navigating away.
            await vi.waitFor(
              () =>
                expect(calls.slice(beforeTeamRead)).toContainEqual(
                  expect.objectContaining({
                    method: 'allrice-delegation/access',
                    status: 200,
                    wireOk: true,
                    details: expect.objectContaining({
                      sessionId: roots[1]!.nativeSessionId,
                    }),
                  }),
                ),
              { timeout: 7_000 },
            );
            await page.evaluate(() => history.back());
            await editor(roots[0]!).waitFor();
          }
          await reopenFirstEmployee();
          await page
            .getByRole('button', { name: /选择模型，当前.*GPT-6\.2 Sol.*High/ })
            .waitFor();
          expect(
            await page
              .getByRole('button', { name: /选择模型，当前.*OpenAI API/ })
              .count(),
          ).toBe(0);
          offerOfficialApi = true;
          await expect(
            resolveAccountModelRoute(directory.roots[0]!, modelSelection, {
              provider: 'openai-codex',
              model: 'gpt-6.2-sol',
            }),
          ).resolves.toMatchObject({
            connectionId: ACCOUNT_OPENAI_SOL_HIGH.connectionId,
            pickerRevision: savedApiRoute?.revision,
            selected: { provider: 'openai', reasoningEffort: 'high' },
          });
          await expect(
            resolveAccountModelRoute(
              directory.roots[0]!,
              modelSelection,
              ACCOUNT_OPENAI_SOL_HIGH,
              true,
            ),
          ).resolves.toMatchObject({
            connectionId: ACCOUNT_OPENAI_SOL_HIGH.connectionId,
            selected: { provider: 'openai', reasoningEffort: 'high' },
          });

          await reopenFirstEmployee();
          await page
            .getByRole('button', { name: /选择模型，当前.*OpenAI API.*High/ })
            .waitFor();
          await openModelChoices();
          await officialChoice.waitFor();
          await codexChoice.click();
          await page
            .getByRole('button', { name: /选择模型，当前.*Codex OAuth.*High/ })
            .waitFor();
          await channelPicker.click();
          await page.getByRole('menuitem', { name: /^推理等级/ }).click();
          await page
            .getByRole('menuitemradio', { name: 'High', exact: true })
            .waitFor();
          expect(
            await page.getByRole('menuitemradio').allTextContents(),
          ).toEqual(['High']);
          await page.keyboard.press('Escape');
          await page.getByRole('menuitem', { name: /^模型/ }).waitFor();
          await page.keyboard.press('Escape');
          await expect(
            readDEntryAccountModelSelection(directory.roots[0]!),
          ).resolves.toMatchObject({
            connectionId,
            selected: { provider: 'openai-codex', model: 'gpt-6.2-sol' },
          });
          await expect(
            withDEntryAccountModelPoolDispatch(
              directory.roots[0]!,
              ACCOUNT_OPENAI_SOL_HIGH,
              active,
              apiDispatch,
            ),
          ).rejects.toMatchObject({ code: 'authorization_denied' });
          expect(apiDispatch).toHaveBeenCalledOnce();
          await expect(
            resolveAccountModelRoute(
              directory.roots[0]!,
              modelSelection,
              ACCOUNT_OPENAI_SOL_HIGH,
              true,
            ),
          ).resolves.toBeNull();
          const savedEmployeeChoices = () =>
            db`select employee_instance_id,model,effort from allrice_d_entry_account_model_selections`;
          const highChoice = {
            employee_instance_id: employeeInstanceId,
            model: 'gpt-6.2-sol',
            effort: 'high',
          };
          expect(await savedEmployeeChoices()).toEqual([highChoice]);
          const freshThread = await createChatSession(
            context,
            { workspaceId, employeeInstanceId, title: '同员工第二个对话' },
            { executionGeneration: '4.0' },
          );
          await expect(
            readDEntryAccountModelSelection({
              ...directory.roots[0]!,
              threadId: freshThread.id,
            }),
          ).resolves.toMatchObject({
            selected: { model: 'gpt-6.2-sol', reasoningEffort: 'high' },
          });
          await expect(
            readDEntryAccountModelSelection(directory.roots[1]!),
          ).resolves.toBeNull();
          expect(
            sendNativeRpc.mock.calls.some(
              ([call]) =>
                call.endpoint === 'models/catalog' &&
                Object.keys(call.args).length === 0,
            ),
          ).toBe(true);
          // Browser traffic shares the same owner. Only count guest calls
          // originating from the direct negative probes below.
          const rejectedNativeCalls: DEntryPageNativeCall[] = [];
          const requestRejectedRpc = (endpoint: string, args: object) =>
            nativeRpcProbe.run(rejectedNativeCalls, () =>
              requestModel(endpoint, args),
            );
          await expect(
            requestRejectedRpc('models/catalog', { unexpected: true }),
          ).rejects.toThrow();
          for (const choice of [
            { model: 'gpt-6-luna' },
            { model: 'gpt-6.1-sol' },
            ...['low', 'medium', 'xhigh'].map((reasoningEffort) => ({
              model: 'gpt-6.2-sol',
              reasoningEffort,
            })),
          ]) {
            const rejected = await requestRejectedRpc('session/selectModel', {
              request: {
                sessionId: roots[0]!.nativeSessionId,
                provider: 'openai-codex',
                ...choice,
              },
            });
            expect(await rejected.json()).toMatchObject({
              result: { ok: false },
            });
          }
          expect(await savedEmployeeChoices()).toEqual([highChoice]);

          // Ordinary prompts keep the picker pinned. Maintenance can
          // still use its authorized historical model.
          await db`update allrice_d_entry_account_model_selections set model='gpt-6.1-sol' where employee_instance_id=${employeeInstanceId}`;
          const historical = {
            provider: 'openai-codex',
            model: 'gpt-6.1-sol',
            reasoningEffort: 'high',
          };
          await expect(
            resolveAccountModelRoute(
              directory.roots[0]!,
              modelSelection,
              historical,
            ),
          ).rejects.toMatchObject({ code: 'authorization_denied' });
          await expect(
            resolveAccountModelRoute(
              directory.roots[0]!,
              modelSelection,
              historical,
              true,
            ),
          ).resolves.toMatchObject({ connectionId, selected: historical });
          await db`update allrice_d_entry_account_model_selections set model='gpt-6.2-sol' where employee_instance_id=${employeeInstanceId}`;
          for (const [sessionId, reasoningEffort] of [
            [roots[0]!.nativeSessionId, 'low'],
            [roots[1]!.nativeSessionId, 'high'],
          ] as const) {
            const denial = await requestRejectedRpc('session/selectModel', {
              request: {
                sessionId,
                provider: 'openai',
                model: 'gpt-6.2-sol',
                reasoningEffort,
              },
            });
            expect(await denial.json()).toMatchObject({
              result: { ok: false },
            });
          }
          const liveCatalogCalls: DEntryPageNativeCall[] = [];
          const [foreignModel, liveCatalog] = await Promise.all([
            requestRejectedRpc('session/selectModel', {
              request: {
                sessionId: randomUUID(),
                provider: 'openai-codex',
                model: 'gpt-6.1-sol',
              },
            }),
            nativeRpcProbe.run(liveCatalogCalls, () =>
              requestModel('models/catalog', {}),
            ),
          ]);
          expect(await foreignModel.json()).toMatchObject({
            result: { ok: false },
          });
          expect(await liveCatalog.json()).toMatchObject({
            result: { ok: true },
          });
          expect(
            liveCatalogCalls.map(({ endpoint, args }) => ({ endpoint, args })),
          ).toEqual([{ endpoint: 'models/catalog', args: {} }]);
          const fallbackChoice = {
            model: 'gpt-6.1-sol',
            reasoningEffort: 'high',
          };
          const fallbackSelection = await requestRejectedRpc(
            'session/selectModel',
            {
              request: {
                sessionId: roots[1]!.nativeSessionId,
                provider: 'openai-codex',
                ...fallbackChoice,
              },
            },
          );
          expect(await fallbackSelection.json()).toMatchObject({
            result: { ok: false },
          });
          const sendFallback = vi.fn();
          await expect(
            withDEntryAccountModelPoolDispatch(
              directory.roots[1]!,
              { connectionId, ...fallbackChoice },
              active,
              sendFallback,
            ),
          ).rejects.toMatchObject({ code: 'authorization_denied' });
          expect(sendFallback).not.toHaveBeenCalled();
          await expect(
            requestRejectedRpc('session/create', {
              request: {
                sessionId: randomUUID(),
                workspaceId: roots[0]!.nativeWorkspaceId,
              },
            }),
          ).rejects.toMatchObject({ code: 'authorization_denied' });
          await expect(
            requestRejectedRpc('session/create', {
              request: { workspaceId: roots[1]!.nativeWorkspaceId },
            }),
          ).rejects.toMatchObject({ code: 'authorization_denied' });
          await expect(
            requestRejectedRpc('settings/mutate', {
              ns: 'agent-default-model',
              ops: [{ op: 'set', path: ['model'], value: 'fixture' }],
              expectedRevision: 0,
            }),
          ).rejects.toThrow();
          await expect(
            requestRejectedRpc('commands/list', { agentId: randomUUID() }),
          ).rejects.toMatchObject({ code: 'authorization_denied' });
          await expect(
            requestRejectedRpc('schedule/list', {
              request: { sessionId: randomUUID() },
            }),
          ).rejects.toMatchObject({ code: 'authorization_denied' });
          await expect(
            requestRejectedRpc('schedule/list', { request: { sessionId: '' } }),
          ).rejects.toMatchObject({ code: 'authorization_denied' });
          expect(rejectedNativeCalls).toEqual([]);
          phase = 'settings';
          await page.getByRole('button', { name: '设置', exact: true }).click();
          const settings = page.getByRole('dialog', {
            name: '设置',
            exact: true,
          });
          const usage = settings
            .getByText('性能与用量', { exact: true })
            .locator('../..');
          await usage
            .getByRole('button', { name: '简洁', exact: true })
            .click();
          await accountReply(page, 'settings/mutate', () =>
            page.getByRole('menuitem', { name: '详细', exact: true }).click(),
          );
          await usage
            .getByRole('button', { name: '详细', exact: true })
            .waitFor();
          await expect(
            guestRpc('settings/describe', {}),
          ).resolves.toMatchObject({
            namespaces: expect.arrayContaining([
              expect.objectContaining({
                ns: 'ui-chat',
                value: expect.objectContaining({
                  performanceUsage: 'detailed',
                }),
              }),
            ]),
          });
          await usage
            .getByRole('button', { name: '详细', exact: true })
            .click();
          await accountReply(page, 'settings/mutate', () =>
            page.getByRole('menuitem', { name: '简洁', exact: true }).click(),
          );
          await page.keyboard.press('Escape');
          await settings.waitFor({ state: 'hidden' });
          phase = 'plugin';
          const vocationalNavigation = page.getByRole('button', {
            name: '职业技能',
            exact: true,
          });
          await vocationalNavigation.click();
          const pluginShelf = page.getByRole('region', { name: '职业技能' });
          await pluginShelf
            .getByRole('tab', { name: '应用插件 3', exact: true })
            .click();
          for (const plugin of ['团队协作', '品牌自媒体', '子智能体'])
            await pluginShelf
              .getByRole('article', { name: plugin, exact: true })
              .waitFor();
          await pluginShelf
            .getByRole('button', { name: '返回聊天', exact: true })
            .click();
          phase = 'directory-continuation';
          await clickSidebarSession(/^产品策划$/, threadId);
          await waitForThreadAddress(threadId);
          await editor(roots[0]!).waitFor();
          await vi.waitFor(() => expect(fixtureHostThread).toBe(threadId));
          const fillDirectory = (
            source: { threadId: string; nativeSessionId: string },
            count: number,
            days: number,
          ) =>
            db.begin(async (tx) => {
              const rows = await tx<
                { id: string }[]
              >`insert into allrice_chat_sessions
                (id,organization_id,workspace_id,owner_id,title,visibility,employee_assignment_id,
                 employee_version_id,employee_instance_id,execution_generation,updated_at)
                select gen_random_uuid(),organization_id,workspace_id,owner_id,'分页工作 '||g,'private',
                  employee_assignment_id,employee_version_id,employee_instance_id,'4.0',
                  clock_timestamp()+${days}::int * interval '1 day'
                from allrice_chat_sessions cross join generate_series(1,${count}::int) g where id=${source.threadId}
                returning id`;
              const ids = rows.map((row) => row.id);
              await tx`insert into allrice_d_entry_employee_root_claims
                (thread_id,operation_id,vm_id,native_workspace_id,preset_id)
                select id,gen_random_uuid(),vm_id,native_workspace_id,preset_id
                from unnest(${ids}::uuid[]) id cross join allrice_d_entry_employee_sessions
                where vm_id=${vmId} and native_session_id=${source.nativeSessionId} order by id`;
              await tx`insert into allrice_d_entry_employee_sessions
                (vm_id,native_session_id,organization_id,workspace_id,person_id,employee_instance_id,
                 thread_id,native_workspace_id,cwd,preset_id)
                select p.vm_id,c.operation_id::text,p.organization_id,p.workspace_id,p.person_id,p.employee_instance_id,
                  c.thread_id,p.native_workspace_id,p.cwd,p.preset_id
                from allrice_d_entry_employee_sessions p join allrice_d_entry_employee_root_claims c
                  on c.vm_id=p.vm_id and c.thread_id=any(${ids}::uuid[])
                where p.vm_id=${vmId} and p.native_session_id=${source.nativeSessionId}
                order by c.thread_id`;
              return ids;
            });
          // Two newer pages of planner roots hide the analyst's actual thread.
          // Also check a full page of analyst roots with no automatic preview.
          const pageSize = 200;
          const fill = await fillDirectory(
            { threadId, nativeSessionId: roots[0]!.nativeSessionId },
            2 * pageSize,
            1,
          );
          expect(fill).toHaveLength(2 * pageSize);
          const archiveFixtureThreads = () => db`
            update allrice_chat_sessions set archived_at=now()
            where id=any(${fill}::uuid[]) and archived_at is null
          `;
          try {
            const group = employeeHeader(/^数据分析$/);
            const more = sidebar
              .getByRole('group', { name: '数据分析的会话' })
              .getByRole('button', { name: /展开其余|展开更多会话/ });
            const waitForPage = (cursor: string) =>
              page.waitForResponse(
                (reply) =>
                  reply.url().endsWith('/account/status') &&
                  reply.request().postDataJSON()?.cursor === cursor,
              );
            for (const alreadyVisible of [0, 2, pageSize]) {
              if (alreadyVisible) {
                await page.evaluate(() => history.back());
                await waitForThreadAddress(threadId);
                await editor(roots[0]!).waitFor();
                await vi.waitFor(() =>
                  expect(fixtureHostThread).toBe(threadId),
                );
                if (alreadyVisible === pageSize) await archiveFixtureThreads();
                fill.push(
                  ...(await fillDirectory(pendingB, alreadyVisible, 2)),
                );
              }
              if ((await group.getAttribute('aria-expanded')) === 'true')
                await group.click();
              const front = await readMentionDirectory();
              expect(
                front.workspace.sessions.filter(
                  (session) =>
                    session.employeeInstanceId === pendingB.employeeInstanceId,
                ),
              ).toHaveLength(alreadyVisible);
              expect(
                front.roots.some((root) => root.threadId === pendingB.threadId),
              ).toBe(false);
              if (!front.nextCursor)
                throw Error('Missing first directory cursor');
              await publishFixtureDirectory!({
                ...front,
                revision: ++directory.revision,
              });
              const workCount =
                front.workspace.employees.find(
                  ({ instanceId }) =>
                    instanceId === pendingB.employeeInstanceId,
                )?.workCount ?? 0;
              expect(workCount).toBeGreaterThan(alreadyVisible);
              await group
                .getByText(workCount + ' 个工作', { exact: true })
                .waitFor();
              let cursor = front.nextCursor;
              const previewPage =
                alreadyVisible < pageSize ? waitForPage(cursor) : undefined;
              void previewPage?.catch(() => {});
              await group.click();
              if (previewPage) {
                const preview = await previewPage;
                expect(preview.status()).toBe(200);
                const second = accountDirectorySchema.parse(
                  await preview.json(),
                );
                expect(
                  second.roots.some(
                    ({ threadId }) => threadId === pendingB.threadId,
                  ),
                ).toBe(false);
                if (!second.nextCursor)
                  throw Error('Missing second directory cursor');
                cursor = second.nextCursor;
                await page.waitForFunction(
                  (id) =>
                    window.__ALLRICE_ACCOUNT_WORKBENCH__
                      ?.getDirectory()
                      ?.workspace.sessions.some(
                        ({ id: thread }) => thread === id,
                      ),
                  second.workspace.sessions[0]!.id,
                );
              }
              const response = waitForPage(cursor);
              void response.catch(() => {});
              await more.click();
              expect((await response).status()).toBe(200);
              const beforeTeamRead = calls.length;
              await sessionRow(pendingB.threadId).click();
              await waitForThreadAddress(pendingB.threadId);
              await editor(roots[1]!).waitFor();
              await vi.waitFor(
                () =>
                  expect(calls.slice(beforeTeamRead)).toContainEqual(
                    expect.objectContaining({
                      method: 'allrice-delegation/access',
                      status: 200,
                      wireOk: true,
                      details: expect.objectContaining({
                        sessionId: pendingB.nativeSessionId,
                      }),
                    }),
                  ),
                { timeout: 7_000 },
              );
              expect(fixtureHostThread).toBe(pendingB.threadId);
            }
          } finally {
            await archiveFixtureThreads();
            directory.revision++;
            await publishFixtureDirectory!(browserDirectory());
          }
          await page.waitForFunction(
            ({ planner, fixture }) => {
              const sessions =
                window.__ALLRICE_ACCOUNT_WORKBENCH__?.getDirectory()?.workspace
                  .sessions;
              return (
                sessions?.some(({ id }) => id === planner) &&
                !sessions.some(({ id }) => id === fixture)
              );
            },
            { planner: threadId, fixture: fill.at(-1)! },
          );
          await clickSidebarSession(/^产品策划$/, threadId);
          await waitForThreadAddress(threadId);
          await editor(roots[0]!).waitFor();
          phase = 'switch';
          const otherHeader = employeeHeader(/^数据分析$/);
          const otherThread = sessionRow(pendingB.threadId);
          if (await otherThread.isVisible()) await otherHeader.click();
          await otherThread.waitFor({ state: 'hidden' });
          const selectionRequests: string[] = [];
          const recordSelection = (request: { url(): string }) => {
            if (
              new URL(request.url()).pathname ===
              '/api/v1/d-entry/account/select'
            )
              selectionRequests.push(request.url());
          };
          page.on('request', recordSelection);
          const previousDraft = await editor(roots[0]!).innerText();
          const draft = '点击员工展开时，这条草稿留在原来的会话。';
          await editor(roots[0]!).fill(draft);
          try {
            for (const expanded of [true, false]) {
              await otherHeader.click();
              await otherThread.waitFor({
                state: expanded ? 'visible' : 'hidden',
              });
              expect(new URL(page.url()).searchParams.get('threadId')).toBe(
                threadId,
              );
              expect(await editor(roots[0]!).innerText()).toBe(draft);
              expect(selectionRequests).toEqual([]);
              const name = process.env.ALLRICE_RUN_BRAND_EVIDENCE;
              if (!expanded || !name) continue;
              const target = resolve(process.env.HOME!, '..', 'evidence', name);
              await mkdir(target, { recursive: true });
              // This account explicitly chose light earlier in the test.
              for (const theme of ['dark', 'light'] as const) {
                await accountReply(page, 'settings/mutate', () =>
                  page.evaluate(
                    (mode) => window.__a6Observed!.setTheme(mode),
                    theme,
                  ),
                );
                await page.waitForFunction(
                  (dark) =>
                    document.body.hasAttribute('data-ds-dark-theme') === dark,
                  theme === 'dark',
                );
                await page.evaluate(() => document.fonts.ready);
                await page.screenshot({
                  path: join(
                    target,
                    `sidebar-stable-session-1440-${theme}.png`,
                  ),
                  animations: 'disabled',
                });
              }
            }
          } finally {
            page.off('request', recordSelection);
            if (await editor(roots[0]!).isVisible())
              await editor(roots[0]!).fill(previousDraft);
          }
          await vocationalNavigation.click();
          const employeeToggles = pluginShelf.getByRole('tab', {
            name: /^员工启停 /u,
          });
          await employeeToggles.click();
          const employeeList = pluginShelf.getByRole('tablist', {
            name: '员工列表',
          });
          const plannerTab = employeeList.getByRole('tab', {
            name: /^产品策划 /,
          });
          const analystTab = employeeList.getByRole('tab', {
            name: /^数据分析 /,
          });
          if ((await plannerTab.getAttribute('aria-selected')) !== 'true')
            await plannerTab.click();
          expect(await plannerTab.getAttribute('aria-selected')).toBe('true');
          expect(await analystTab.getAttribute('aria-selected')).toBe('false');
          await clickSidebarSession(/^数据分析$/, pendingB.threadId);
          await pluginShelf.waitFor({ state: 'hidden' });
          await editor(roots[1]!).waitFor();
          await vocationalNavigation.click();
          await employeeToggles.click();
          expect(await plannerTab.getAttribute('aria-selected')).toBe('false');
          expect(await analystTab.getAttribute('aria-selected')).toBe('true');
          // Switch away and back with the vocational panel unmounted.
          await plannerTab.click();
          expect(await plannerTab.getAttribute('aria-selected')).toBe('true');
          await clickSidebarSession(/^产品策划$/, threadId);
          await pluginShelf.waitFor({ state: 'hidden' });
          await editor(roots[0]!).waitFor();
          await clickSidebarSession(/^数据分析$/, pendingB.threadId);
          await editor(roots[1]!).waitFor();
          await vocationalNavigation.click();
          await employeeToggles.click();
          expect(await plannerTab.getAttribute('aria-selected')).toBe('false');
          expect(await analystTab.getAttribute('aria-selected')).toBe('true');
          await pluginShelf
            .getByRole('button', { name: '返回聊天', exact: true })
            .click();
          await openModelChoices();
          await page
            .getByRole('menuitemradio', { name: 'GPT-6.1 Sol' })
            .waitFor({ state: 'hidden' });
          const modelPicker = page.locator(
            '[role="menu"][aria-label="模型与推理等级"]',
          );
          async function closeModelPicker() {
            if (await modelPicker.isVisible())
              await sidebar.click({ position: { x: 1, y: 1 } });
            await modelPicker.waitFor({ state: 'hidden' });
          }
          await closeModelPicker();
          const queue = page.getByLabel('任务队列', { exact: true });
          await queue.getByRole('listitem').waitFor();
          await queue
            .getByRole('button', { name: '删除排队消息', exact: true })
            .click();
          await queue.waitFor({ state: 'hidden' });
          const states = (id: string) =>
            db`select state from allrice_d_entry_task_queue where id=${id}`;
          expect(await states(queued.id)).toEqual([{ state: 'cancelled' }]);
          await expectAccountSurfaceLight(page);
          await waitForThreadAddress(pendingB.threadId);
          await page.evaluate(() => history.back());
          await editor(roots[0]!).waitFor();
          await page
            .getByRole('button', { name: /选择模型，当前.*Codex OAuth.*High/ })
            .waitFor();
          await page.evaluate(() => history.forward());
          await editor(roots[1]!).waitFor();
          await closeModelPicker();
          await editor(roots[1]!).click();
          await editor(roots[1]!).fill('请整理这周的数据。');
          await page
            .getByRole('button', { name: '发送消息', exact: true })
            .click();
          await queue
            .getByText('请整理这周的数据。', { exact: true })
            .waitFor();
          const removeSubmitted = queue.getByRole('button', {
            name: '删除排队消息',
            exact: true,
          });
          await expect.poll(() => removeSubmitted.isDisabled()).toBe(false);
          const submitted = (
            await taskQueue.read(context, undefined, pendingB.threadId)
          ).tasks[0]?.id;
          expect(submitted).toBeDefined();
          expect(await states(submitted!)).toEqual([{ state: 'queued' }]);
          await closeModelPicker();
          await removeSubmitted.click();
          await queue.waitFor({ state: 'hidden' });
          expect(await states(submitted!)).toEqual([{ state: 'cancelled' }]);
          await vi.waitFor(async () => {
            const promptCall = calls.find(
              (call) =>
                call.method === 'session/prompt' && call.phase === 'switch',
            );
            expect(promptCall?.wireOk).toBe(true);
            expect(promptCall?.wireFailure).toBe('gateway/cancelled');
          });
          // Cancelling a queued prompt must converge silently: no error Toast,
          // no ghost message in transcript, and no failed-draft restore.
          await page.waitForTimeout(150);
          await expect(
            page
              .getByText(
                /ENTRY_ACTION_UNAVAILABLE|ENTRY_TASK_CANCELLED|gateway\/unavailable|gateway\/cancelled/,
              )
              .count(),
          ).resolves.toBe(0);
          await expect(
            page
              .locator(
                `[data-conversation-session="${roots[1]!.nativeSessionId}"]`,
              )
              .getByText('请整理这周的数据。')
              .count(),
          ).resolves.toBe(0);
          expect((await editor(roots[1]!).innerText()).trim()).toBe('');
          expect(unexpected).not.toHaveBeenCalled();
          expect(observed).toEqual(
            new Map([[armed.id, new Set([armed.attempt?.attemptId])]]),
          );
          await expect(
            readFile(join(host.root, 'fixture-plugin', 'model-requests.json')),
          ).rejects.toMatchObject({ code: 'ENOENT' });
          expect(sockets).toEqual(['/api/v1/d-entry/account-mux']);
          expect(await page.locator('iframe').count()).toBe(0);
          expect(
            await page
              .getByRole('button', { name: /^(?:员工)?记忆(?:，|$)/ })
              .count(),
          ).toBe(0);
          // The cancelled first prompt leaves a blank conversation. Verify
          // both panel actions through the guide that this phase displays.
          const cancelledSessionGuide = blankSessionGuide(page);
          await cancelledSessionGuide
            .getByRole('button', { name: /^使用指南/ })
            .click();
          for (const [guideItem, panelName] of [
            ['企业资料', '企业资料'],
            ['交付资料', '交付成果'],
          ]) {
            await cancelledSessionGuide
              .getByRole('button', { name: new RegExp('^' + guideItem) })
              .click();
            const example = page.getByRole('dialog', {
              name: guideItem,
              exact: true,
            });
            await example
              .getByRole('button', { name: '打开' + panelName, exact: true })
              .click();
            await example.waitFor({ state: 'hidden' });
            const tab = page.getByRole('tab', {
              name: new RegExp('^' + panelName),
            });
            await tab
              .getByRole('button', { name: '关闭', exact: true })
              .click();
            await tab.waitFor({ state: 'hidden' });
          }
          await cancelledSessionGuide
            .getByRole('button', { name: '返回新会话', exact: true })
            .click();
          const artifacts = process.env.ALLRICE_COMPOSITION_TEST_ARTIFACT_DIR;
          if (artifacts) {
            const viewport = page.viewportSize()!;
            for (const width of [1440, 390]) {
              await page.setViewportSize({
                width,
                height: width === 1440 ? 900 : 844,
              });
              for (const theme of ['dark', 'light'] as const) {
                await accountReply(page, 'settings/mutate', () =>
                  page.evaluate(
                    (theme) => window.__a6Observed!.setTheme(theme),
                    theme,
                  ),
                );
                await page.waitForFunction(
                  (theme) =>
                    document.body.hasAttribute('data-ds-dark-theme') ===
                    (theme === 'dark'),
                  theme,
                );
                await page.evaluate(() => document.fonts.ready);
                expect(
                  await page.evaluate(
                    () => document.documentElement.scrollWidth,
                  ),
                ).toBe(width);
                await page.screenshot({
                  animations: 'disabled',
                  path: join(artifacts, 'a8-' + width + '-' + theme + '.png'),
                });
              }
            }
            await page.setViewportSize(viewport);
          }
          const label = process.env.ALLRICE_RUN_PLUGIN_ARTIFACTS;
          const brandArtifacts = label
            ? await createBrowserArtifacts(
                join(process.env.HOME!, '..', 'evidence', label),
              )
            : undefined;
          if (brandArtifacts)
            console.info(
              'Account BrandMedia Chromium evidence:',
              brandArtifacts,
              browser.version(),
            );
          const title = '账号工作台品牌选题';
          await page.setViewportSize({ width: 1440, height: 900 });
          await editor(roots[1]!).waitFor();
          await page.evaluate(() => window.__a6Observed!.closeForegroundTabs());
          await runtime.close();
          // Keep an unrelated authorized root available while the BrandMedia
          // tests withdraw A and temporarily omit B from the directory.
          const fallbackSource = directory.roots[0]!;
          const fallbackOrigin =
            await readDEntryEmployeeSessionOrigin(fallbackSource);
          if (!fallbackOrigin) throw Error('Missing fallback seed binding');
          const { referenceNativeSessionId: fallbackId, referenceTitle } =
            roots[0]!;
          const fallbackThread = await createChatSession(
            context,
            { workspaceId, employeeInstanceId, title: referenceTitle },
            { executionGeneration: '4.0' },
          );
          const fallbackRoot = {
            ...fallbackSource,
            threadId: fallbackThread.id,
            nativeSessionId: fallbackId,
          };
          await db.begin(async (tx) => {
            const { cwd, preset } = fallbackOrigin.binding;
            const claimed = await claimDEntryEmployeeSessionRoot(
              tx,
              { ...fallbackRoot, cwd },
              fallbackOrigin.preset,
            );
            expect(claimed).toBeTruthy();
            await pinDEntryEmployeeSession(tx, {
              ...fallbackRoot,
              cwd,
              preset,
              parentNativeSessionId: null,
            });
          });
          directory.roots.push(fallbackRoot);
          directory.workspace.sessions.push({
            ...directory.workspace.sessions[0]!,
            id: fallbackThread.id,
            title: referenceTitle,
          });
          directory.revision++;
          await publishFixtureDirectory!(browserDirectory());
          await page.evaluate(() => window.__a6Observed!.refreshSessions());
          await page.waitForFunction((id) => {
            const snapshot = window.__a6Observed?.inspect() as {
              sessions?: [string, unknown][];
            };
            return snapshot.sessions?.some(([sessionId]) => sessionId === id);
          }, fallbackId);
          expect(
            await taskQueue.terminal(hostKey, armed, 'succeeded', randomUUID()),
          ).toBe(true);
          await preparePersonNativeWebRoster(context, db);
          const enterprise = await publishBrandMediaReference(
            isolated,
            context,
          );
          const aiRunner = (brandAi = await openBrandMediaAiBrowserRunner({
            host: hostKey,
            store: accountStore,
            queue: taskQueue,
            jobId,
            nativeWorkspaceId: pendingB.nativeWorkspaceId,
            storageRoot: isolated.storageRoot,
            referenceText: enterprise.text,
            signal: active,
          }));
          const bootstrapBrand = (url: URL) =>
            url.pathname ===
              `/api/v1/d-entry/panels/${pendingB.employeeInstanceId}/brand-media/workspace` &&
            url.searchParams.get('operation') === 'bootstrap';
          const brandThread = (request: PlaywrightRequest) =>
            new URL(request.url()).searchParams.get('threadId');
          const brandAiWriteGates: boolean[] = [];
          const createModelGateway = modelGateway.createModelGateway;
          const observeWriteGate = vi
            .spyOn(modelGateway, 'createModelGateway')
            .mockImplementation((options) =>
              createModelGateway({
                ...options,
                authority: {
                  ...options.authority,
                  requiresCompleteModelRequest(call) {
                    const required =
                      options.authority.requiresCompleteModelRequest?.(call) ??
                      false;
                    if (call.native.brandMediaAi)
                      brandAiWriteGates.push(required);
                    return required;
                  },
                },
              }),
            );
          await exerciseAccountBrandMedia({
            page,
            editor: editor(roots[1]!),
            instanceId: pendingB.employeeInstanceId,
            loginSessionId: login.id,
            title,
            enterprise,
            finishAi: (id) => aiRunner.finish(id),
            promptCount: () =>
              calls.filter(({ method }) => method === 'session/prompt').length,
            async verifyTopic() {
              expect(
                await db`select candidate,source_run_id,publication_platform from allrice_brand_media_topics
                  where organization_id=${organizationId} and workspace_id=${workspaceId}
                    and owner_id=${viewerId} and instance_id=${pendingB.employeeInstanceId}`,
              ).toEqual([
                {
                  candidate: {
                    title,
                    summary: '按用户实际场景明确三个选题角度。',
                  },
                  source_run_id: null,
                  publication_platform: 'xiaohongshu',
                },
              ]);
            },
            async openFromCatalog(captureVocationalCatalog) {
              lastBrandCheckpoint = 'open-from-catalog';
              const collapseRight = page.getByRole('button', {
                name: '收起右侧边栏',
                exact: true,
              });
              const expandSidebar = page.getByRole('button', {
                name: '展开侧边栏',
                exact: true,
              });
              async function prepareSidebar() {
                if (await collapseRight.isVisible())
                  await collapseRight.click();
                if (await expandSidebar.isVisible())
                  await expandSidebar.click();
              }
              await prepareSidebar();
              const loadingNotice = await page.evaluateHandle(() => {
                let appeared = false;
                let watchUnavailableBrand = true;
                let unavailableBrandAppeared = false;
                const observer = new MutationObserver((records) => {
                  appeared ||= records.some(({ addedNodes }) =>
                    [...addedNodes].some((node) =>
                      node.textContent?.includes('正在读取应用插件…'),
                    ),
                  );
                  if (watchUnavailableBrand)
                    unavailableBrandAppeared ||= records.some(
                      ({ addedNodes }) =>
                        [...addedNodes].some((node) => {
                          if (!(node instanceof Element)) return false;
                          return [
                            node,
                            ...node.querySelectorAll('button'),
                          ].some(
                            (element) =>
                              element.matches('button') &&
                              !!element.closest('[role="dialog"]') &&
                              element.textContent?.trim() === '品牌自媒体',
                          );
                        }),
                    );
                });
                observer.observe(document.body, {
                  childList: true,
                  subtree: true,
                });
                return {
                  confirmedUnavailable() {
                    watchUnavailableBrand = false;
                    return unavailableBrandAppeared;
                  },
                  stop() {
                    observer.disconnect();
                    return appeared;
                  },
                };
              });
              const brandShortcut = detailEntry('数据分析', '品牌自媒体');
              // Stay on A while opening B's details and both B-only entries.
              await clickSidebarSession(/^产品策划$/, threadId);
              await editor(roots[0]!).waitFor();
              await invalidateBrandPanelLease(employeeInstanceId);
              const noBrandRead = page.waitForResponse(
                (reply) =>
                  new URL(reply.url()).pathname ===
                    `/api/v1/employee-instances/${employeeInstanceId}/modules` &&
                  !new URL(reply.url()).searchParams.has('view'),
              );
              void noBrandRead.catch(() => {});
              await openDetails('产品策划');
              const noBrandReply = await noBrandRead;
              expect(noBrandReply.ok()).toBe(true);
              expect(await noBrandReply.finished()).toBeNull();
              await page.waitForFunction(
                (key) =>
                  window.__a6Observed?.detailPluginState(
                    key[3]!,
                    key[4]!,
                    ...key,
                  ) === false,
                [
                  login.id,
                  organizationId,
                  viewerId,
                  workspaceId,
                  employeeInstanceId,
                  brandMediaRelease.moduleId,
                ],
              );
              expect(await detailEntry('产品策划', '品牌自媒体').count()).toBe(
                0,
              );
              expect(
                await loadingNotice.evaluate((record) =>
                  record.confirmedUnavailable(),
                ),
              ).toBe(false);
              expect(await detailEntry('产品策划', '团队协作').count()).toBe(1);
              await closeDetails('产品策划');
              await noGlobalPlugins();
              const bDetails = await openDetails('数据分析');
              const bTeam = detailEntry('数据分析', '团队协作');
              await bTeam.waitFor();
              // The built-in Team shortcut can render before the modules read.
              await brandShortcut.waitFor();
              expect(new URL(page.url()).searchParams.get('threadId')).toBe(
                threadId,
              );
              const entries = bDetails.getByRole('region', {
                name: '应用插件',
                exact: true,
              });
              expect(
                await entries.getByRole('button').allTextContents(),
              ).toEqual(['品牌自媒体', '团队协作']);
              // Reopen with the real module route held. The directory should
              // render synchronously and join that same request on another open.
              const catalogPath = `/api/v1/employee-instances/${pendingB.employeeInstanceId}/modules`;
              const detailCatalogRead = (url: URL) =>
                url.pathname === catalogPath && !url.searchParams.has('view');
              const expectQuietDetails = async () => {
                expect(
                  await bDetails
                    .getByText('正在读取应用插件…', { exact: true })
                    .count(),
                ).toBe(0);
                expect(await bTeam.isVisible()).toBe(true);
                expect(await bTeam.getAttribute('aria-disabled')).toBe('false');
              };
              const heldCatalog = [0, 1].map(() => ({
                requested:
                  Promise.withResolvers<ReturnType<Route['request']>>(),
                release: Promise.withResolvers<void>(),
              }));
              let catalogReads = 0;
              const holdCatalog = async (route: Route) => {
                const hold = heldCatalog[catalogReads++];
                if (hold) {
                  hold.requested.resolve(route.request());
                  await hold.release.promise;
                }
                await route.fallback().catch(() => {});
              };
              await closeDetails('数据分析');
              await page.route(detailCatalogRead, holdCatalog);
              try {
                await openDetails('数据分析');
                const warmRequest = await waitForAccountFixture(
                  'warm directory revalidation',
                  heldCatalog[0]!.requested.promise,
                );
                expect(
                  warmRequest.headers()['x-allrice-expected-session-id'],
                ).toBe(login.id);
                expect(await brandShortcut.isVisible()).toBe(true);
                await expectQuietDetails();
                await closeDetails('数据分析');
                await openDetails('数据分析');
                expect(await brandShortcut.isVisible()).toBe(true);
                await expectQuietDetails();
                expect(catalogReads).toBe(1);
                await closeDetails('数据分析');
                const cancelledRead = page.waitForEvent('requestfailed', {
                  predicate: (request) => request === warmRequest,
                });
                void cancelledRead.catch(() => {});
                await invalidateBrandPanelLease(pendingB.employeeInstanceId);
                heldCatalog[0]!.release.resolve();
                await waitForAccountFixture(
                  'invalidated directory request cancellation',
                  cancelledRead,
                );
                await openDetails('数据分析');
                const freshRequest = await waitForAccountFixture(
                  'fresh directory after grant invalidation',
                  heldCatalog[1]!.requested.promise,
                );
                await expectQuietDetails();
                expect(await brandShortcut.count()).toBe(0);
                heldCatalog[1]!.release.resolve();
                const freshReply = await freshRequest.response();
                expect(freshReply?.ok()).toBe(true);
                expect(await freshReply?.finished()).toBeNull();
                await brandShortcut.waitFor();
                expect(catalogReads).toBe(2);
              } finally {
                for (const hold of heldCatalog) hold.release.resolve();
                await page.unroute(detailCatalogRead, holdCatalog);
              }
              const avatar = bDetails.locator(
                'svg[data-employee-avatar="teal"]',
              );
              expect(await background(avatar)).toBe('#D1EDF1');
              expect((await avatar.boundingBox())?.width).toBe(48);
              const style = (entry: Locator) =>
                entry.evaluate((node) => {
                  const css = getComputedStyle(node);
                  return [
                    css.color,
                    css.backgroundColor,
                    css.borderColor,
                    node.querySelectorAll('svg').length,
                  ];
                });
              expect(await style(brandShortcut)).toEqual(await style(bTeam));
              expect(await brandShortcut.textContent()).toBe('品牌自媒体');
              expect(await bTeam.textContent()).toBe('团队协作');
              for (const [entry, OriginalIcon] of [
                [brandShortcut, IconListPenOutlineRegular],
                [bTeam, IconUsersOutlineRegular],
              ] as const) {
                const icons = entry.locator('svg');
                expect(await icons.count()).toBe(2);
                const original = renderToStaticMarkup(
                  createElement(OriginalIcon, { size: 16 }),
                );
                expect(
                  await icons.first().evaluate((node, markup) => {
                    const expected = new DOMParser().parseFromString(
                      markup,
                      'text/html',
                    );
                    return (
                      node.innerHTML ===
                      expected.querySelector('svg')?.innerHTML
                    );
                  }, original),
                ).toBe(true);
              }
              async function expectPluginGrid(
                detail: Locator,
                compact: boolean,
              ) {
                await brandShortcut.waitFor();
                await bTeam.waitFor();
                const rectangles = await Promise.all(
                  [brandShortcut, bTeam].map((entry) => entry.boundingBox()),
                );
                const [first, second] = rectangles;
                if (!first || !second)
                  throw Error('Missing plugin button geometry');
                expect(second.width).toBeCloseTo(first.width, 0);
                expect(first.height).toBe(40);
                expect(second.height).toBe(40);
                if (compact) {
                  expect(second.x).toBeCloseTo(first.x, 0);
                  expect(second.y - first.y - first.height).toBeCloseTo(12, 0);
                } else {
                  expect(second.y).toBeCloseTo(first.y, 0);
                  expect(second.x - first.x - first.width).toBeCloseTo(12, 0);
                }
                const archiveTop = await detail
                  .getByRole('button', { name: '归档这个员工', exact: true })
                  .evaluate(
                    (button) =>
                      button.parentElement!.getBoundingClientRect().top,
                  );
                expect(archiveTop - second.y - second.height).toBeCloseTo(
                  16,
                  0,
                );
              }
              await expectPluginGrid(bDetails, false);
              expect(
                await bDetails
                  .getByText('使命', { exact: true })
                  .evaluate(
                    (label) =>
                      getComputedStyle(label.nextElementSibling!).fontSize,
                  ),
              ).toBe('14px');
              expect((await bDetails.boundingBox())?.width).toBe(560);
              const detailFrame = await bDetails.elementHandle();
              await bTeam.click();
              await teamGuide.waitFor();
              expect(
                await teamGuide.evaluate(
                  (node, frame) => node === frame,
                  detailFrame,
                ),
              ).toBe(true);
              expect(
                await page
                  .locator('[role="dialog"][aria-modal="true"]')
                  .count(),
              ).toBe(1);
              expect(
                await teamGuide
                  .getByRole('button', { name: '关闭', exact: true })
                  .count(),
              ).toBe(1);
              expect(
                await teamGuide
                  .getByRole('button', { name: '品牌自媒体', exact: true })
                  .count(),
              ).toBe(0);
              await detailFrame.dispose();
              expect(await teamGuide.getByRole('switch').count()).toBe(0);
              await waitForThreadAddress(pendingB.threadId);
              await closeTeamGuide('数据分析');
              await clickSidebarSession(/^产品策划$/, threadId);
              await editor(roots[0]!).waitFor();

              for (const width of [1440, 390]) {
                await page.setViewportSize({ width, height: 900 });
                if (width === 390) await expandSidebar.waitFor();
                for (const theme of ['light', 'dark'] as const) {
                  await page.emulateMedia({ colorScheme: theme });
                  await page.evaluate(
                    (value) => window.__a6Observed!.setTheme(value),
                    theme,
                  );
                  await prepareSidebar();
                  await noGlobalPlugins();
                  if (pluginEvidence)
                    await page.screenshot({
                      path: join(
                        pluginEvidence,
                        `workbench-${width}-${theme}.png`,
                      ),
                      animations: 'disabled',
                    });
                  const cold = Promise.withResolvers<void>();
                  const fail = Promise.withResolvers<void>();
                  const retried = Promise.withResolvers<PlaywrightRequest>();
                  const releaseRetry = Promise.withResolvers<void>();
                  let firstRead = true;
                  const holdCold = async (route: Route) => {
                    if (firstRead) {
                      firstRead = false;
                      cold.resolve();
                      await fail.promise;
                      await route.fulfill({ status: 503 });
                    } else {
                      retried.resolve(route.request());
                      await releaseRetry.promise;
                      await route.fallback().catch(() => {});
                    }
                  };
                  await page.route(detailCatalogRead, holdCold, { times: 2 });
                  await invalidateBrandPanelLease(pendingB.employeeInstanceId);
                  try {
                    const detail = await openDetails('数据分析');
                    await waitForAccountFixture(
                      'cold employee plugin directory',
                      cold.promise,
                    );
                    const coldGeometry = () =>
                      Promise.all([detail.boundingBox(), bTeam.boundingBox()]);
                    await expectQuietDetails();
                    expect(await brandShortcut.count()).toBe(0);
                    const geometry = await coldGeometry();
                    expect(geometry.every(Boolean)).toBe(true);
                    if (pluginEvidence)
                      await page.screenshot({
                        path: join(
                          pluginEvidence,
                          `employee-details-slow-${width}-${theme}.png`,
                        ),
                        animations: 'disabled',
                      });
                    await bTeam.press('Enter');
                    await teamGuide.waitFor();
                    await teamGuide
                      .getByRole('button', {
                        name: '返回员工详情',
                        exact: true,
                      })
                      .click();
                    await teamGuide.waitFor({ state: 'hidden' });
                    await expectQuietDetails();
                    expect(await brandShortcut.count()).toBe(0);
                    await expect.poll(coldGeometry).toEqual(geometry);
                    const teamFocused = () =>
                      bTeam.evaluate((node) => node === document.activeElement);
                    await expect.poll(teamFocused).toBe(true);

                    fail.resolve();
                    await detail
                      .getByText('暂时无法读取部分应用插件。')
                      .waitFor();
                    expect(await teamFocused()).toBe(true);
                    const retry = detail.getByRole('button', {
                      name: '重试',
                      exact: true,
                    });
                    await retry.click();
                    const request = await waitForAccountFixture(
                      'employee plugin directory retry',
                      retried.promise,
                    );
                    await expectQuietDetails();
                    await detail
                      .getByRole('button', { name: '关闭', exact: true })
                      .focus();
                    for (
                      let step = 0;
                      step < 6 && !(await teamFocused());
                      step++
                    ) {
                      await page.keyboard.press('Tab');
                    }
                    expect(await teamFocused()).toBe(true);
                    releaseRetry.resolve();
                    const reply = await request.response();
                    expect(reply?.ok()).toBe(true);
                    expect(await reply?.finished()).toBeNull();
                    await expectPluginGrid(detail, width === 390);
                    expect(await teamFocused()).toBe(true);
                    expect(await retry.count()).toBe(0);
                    await expectQuietDetails();
                    expect(
                      await detail.evaluate(
                        (dialog) => dialog.scrollWidth <= dialog.clientWidth,
                      ),
                    ).toBe(true);
                    expect(
                      await page.evaluate(
                        () => document.documentElement.scrollWidth,
                      ),
                    ).toBe(width);
                    if (pluginEvidence)
                      await page.screenshot({
                        path: join(
                          pluginEvidence,
                          `employee-details-${width}-${theme}.png`,
                        ),
                        animations: 'disabled',
                      });
                    await closeDetails('数据分析');
                  } finally {
                    fail.resolve();
                    releaseRetry.resolve();
                    await page.unroute(detailCatalogRead, holdCold);
                  }
                }
              }
              await page.setViewportSize({ width: 1440, height: 900 });
              await page.emulateMedia({ colorScheme: 'light' });
              await page.evaluate(() => window.__a6Observed!.setTheme('light'));
              expect(
                await loadingNotice.evaluate((record) => record.stop()),
              ).toBe(false);
              await loadingNotice.dispose();
              await prepareSidebar();
              await clickSidebarSession(/^产品策划$/, threadId);
              await editor(roots[0]!).waitFor();

              const beforeDirectOpen =
                await db`select id from allrice_chat_sessions order by id`;
              lastBrandCheckpoint = 'direct-open';
              const promptCount = () =>
                calls.filter(({ method }) => method === 'session/prompt')
                  .length;
              const beforePrompts = promptCount();

              const brandOpener = sidebar.getByRole('button', {
                name: '数据分析的员工操作',
                exact: true,
              });
              const backFromBrandOpening = brandOpening.getByRole('button', {
                name: '返回聊天',
                exact: true,
              });
              const brandFailure = page.getByText(
                '暂时无法打开品牌自媒体，请重试。',
                { exact: true },
              );
              const detailsBeforeBack = await openDetails('数据分析');
              await brandShortcut.waitFor();
              const brandInventoryPath = `/api/v1/employee-instances/${pendingB.employeeInstanceId}/modules`;
              const inventory = () =>
                observeBrandInventory(brandShortcut, brandInventoryPath);
              const readsBeforeBack = await inventory();
              try {
                const brandBeforeBack = await readsBeforeBack.hold('opening');
                try {
                  // An unrelated refresh has the same method and URL as the
                  // click's grant read. It must reach the server while that
                  // click's interception is already armed.
                  const backgroundStatus = await page.evaluate(
                    async ({ path, workspaceId, organizationId, viewerId }) => {
                      const query = new URLSearchParams({ workspaceId });
                      return (
                        await fetch(path + '?' + query, {
                          signal: AbortSignal.timeout(5_000),
                          headers: {
                            'x-allrice-expected-viewer-id': viewerId,
                            'x-allrice-organization-id': organizationId,
                            'x-allrice-workspace-id': workspaceId,
                          },
                        })
                      ).status;
                    },
                    {
                      path: brandInventoryPath,
                      workspaceId,
                      organizationId,
                      viewerId,
                    },
                  );
                  expect(backgroundStatus).toBe(200);
                  await brandShortcut.click();
                  await waitForAccountFixture(
                    'the BrandMedia click read before history changes',
                    brandBeforeBack.requested,
                  );
                  await detailsBeforeBack.waitFor({ state: 'hidden' });
                  await brandOpening.waitFor();
                  expect(
                    await brandOpening.evaluate(
                      (node) => !!node.closest('[role="dialog"]'),
                    ),
                  ).toBe(false);
                  // Browser history chooses A while B's click awaits a read.
                  // That older click must never issue a native selection.
                  await page.evaluate(() =>
                    window.dispatchEvent(new PopStateEvent('popstate')),
                  );
                } finally {
                  await brandBeforeBack.release();
                }
              } finally {
                await readsBeforeBack.close();
              }
              await brandOpening.waitFor({ state: 'hidden' });
              expect(new URL(page.url()).searchParams.get('threadId')).toBe(
                threadId,
              );
              expect(
                await page
                  .locator(
                    '[data-employee-brand-media], [data-employee-brand-media-opening]',
                  )
                  .count(),
              ).toBe(0);

              async function publishDirectory(directory: AccountDirectory) {
                await expect
                  .poll(() =>
                    Boolean(
                      publishFixtureDirectory && !fixtureMuxSignal?.aborted,
                    ),
                  )
                  .toBe(true);
                await publishFixtureDirectory!(directory);
              }
              const unloadBrandThread = async (
                afterPublish?: () => Promise<void>,
              ) => {
                unlistedThread = pendingB.threadId;
                directory.revision++;
                await publishDirectory(browserDirectory()).catch(
                  (cause: unknown) => {
                    throw Error('Publish the unloaded BrandMedia thread', {
                      cause,
                    });
                  },
                );
                await afterPublish?.();
                await sidebar
                  .getByText(unloadedTitle, { exact: true })
                  .waitFor();
              };
              const selectUrl = origin + '/api/v1/d-entry/account/select';
              async function delayHostSelection(
                target: string,
                endpoint: string | ((url: URL) => boolean) = selectUrl,
              ) {
                const requested = Promise.withResolvers<Route>();
                const release = Promise.withResolvers<void>();
                const hold = async (route: Route) => {
                  if (
                    (endpoint === selectUrl
                      ? route.request().postDataJSON().selection?.threadId
                      : brandThread(route.request())) === target
                  ) {
                    requested.resolve(route);
                    await release.promise;
                  }
                  await route.fallback().catch(() => {});
                };
                await page.route(endpoint, hold);
                return {
                  requested: requested.promise,
                  resume: release.resolve,
                  async close() {
                    release.resolve();
                    await page.unroute(endpoint, hold);
                  },
                };
              }
              const revokeBrand = (revoked: boolean) =>
                db`update allrice_employee_module_bindings
                  set revoked_at=case when ${revoked} then clock_timestamp() else null end,
                    revision=revision+1
                  where organization_id=${organizationId} and workspace_id=${workspaceId}
                    and owner_id=${viewerId} and instance_id=${pendingB.employeeInstanceId}
                    and module_id=${brandMediaRelease.moduleId} returning revision`;
              for (const invalidate of [
                'silent-revoke',
                'replace-grant-before-commit',
                'replace-login-before-commit',
                'escape-opening',
                'return-from-shell',
                'return-during-month',
                'keyboard-during-restore',
                'pointer-during-restore',
                'deny-before-commit',
                'deny-after-navigation-start',
                'mismatch-before-commit',
                'mismatch-owner-before-commit',
                'deny-with-new-panel',
                'restore-success',
                'close-opening-panel',
                'deny-restoration',
              ] as const) {
                lastBrandCheckpoint = 'brand-opening:' + invalidate;
                await waitForFocusedRoot(directory.roots[0]!);
                await page.evaluate(() =>
                  window.__a6Observed!.closeForegroundTabs(),
                );
                await unloadBrandThread();
                const holdOpeningStream =
                  invalidate === 'restore-success' ||
                  invalidate === 'close-opening-panel' ||
                  invalidate === 'deny-restoration';
                if (holdOpeningStream)
                  await invalidateBrandPanelLease(pendingB.employeeInstanceId);
                const browserRevision = directory.revision;
                const selectedOnHost = Promise.withResolvers<number>();
                const returnsDuringMonth =
                  invalidate === 'return-during-month' ||
                  invalidate === 'keyboard-during-restore' ||
                  invalidate === 'pointer-during-restore';
                const releaseSelection = Promise.withResolvers<void>();
                const holdSelection = async (route: Route) => {
                  const reply = await route.fetch();
                  const firstPage =
                    returnsDuringMonth && reply.ok()
                      ? await reply.json()
                      : undefined;
                  selectedOnHost.resolve(reply.status());
                  await releaseSelection.promise;
                  await route
                    .fulfill({
                      response: reply,
                      ...(firstPage && {
                        json: {
                          ...firstPage,
                          calendar: { ...firstPage.calendar, complete: false },
                        },
                      }),
                    })
                    .catch(() => {});
                };
                const detail = detailsFor('数据分析');
                const avatar = sidebar.getByLabel('数据分析', { exact: true });
                if (invalidate === 'escape-opening') {
                  await sidebar
                    .getByRole('button', { name: '收起侧边栏', exact: true })
                    .click();
                  await avatar.focus();
                  await sidebar
                    .getByRole('group', { name: '数据分析的工作', exact: true })
                    .getByRole('button', { name: '查看员工详情', exact: true })
                    .press('Enter');
                  await detail.waitFor();
                } else await openDetails('数据分析');
                await brandShortcut.waitFor();
                const historyLength = await page.evaluate(() => history.length);
                await page.route(bootstrapBrand, holdSelection);
                try {
                  await brandShortcut.click();
                  expect(
                    await waitForAccountFixture(
                      `Host selection before ${invalidate}`,
                      selectedOnHost.promise,
                    ),
                  ).toBe(200);
                  await detail.waitFor({ state: 'hidden' });
                  const panelWasOpening =
                    holdOpeningStream || returnsDuringMonth;
                  const rejectedBeforeCommit =
                    invalidate === 'deny-before-commit' ||
                    invalidate === 'deny-after-navigation-start' ||
                    invalidate === 'mismatch-before-commit' ||
                    invalidate === 'mismatch-owner-before-commit' ||
                    invalidate === 'deny-with-new-panel';
                  const restored =
                    !panelWasOpening && !rejectedBeforeCommit
                      ? page.waitForResponse(
                          (reply) =>
                            reply.url() === selectUrl &&
                            reply.request().postDataJSON().selection
                              ?.threadId === threadId,
                        )
                      : undefined;
                  void restored?.catch(() => {});
                  if (
                    invalidate === 'silent-revoke' ||
                    invalidate === 'replace-grant-before-commit'
                  ) {
                    // Keep the browser unaware until the exact precommit read.
                    expect(await revokeBrand(true)).toHaveLength(1);
                    if (invalidate === 'replace-grant-before-commit')
                      expect(await revokeBrand(false)).toHaveLength(1);
                    const checked = page.waitForResponse(
                      (reply) =>
                        new URL(reply.url()).pathname ===
                        `/api/v1/d-entry/panels/${pendingB.employeeInstanceId}/modules`,
                    );
                    releaseSelection.resolve();
                    expect((await checked).status()).toBe(200);
                    await brandFailure.waitFor();
                  } else if (invalidate === 'replace-login-before-commit') {
                    const modules = `/api/v1/d-entry/panels/${pendingB.employeeInstanceId}/modules`;
                    const samePerson = await createSession(viewerId);
                    const replacementContext = await authenticateSession(
                      samePerson.token,
                      { organizationId, workspaceId },
                    );
                    expect(replacementContext?.actor.id).toBe(viewerId);
                    expect(replacementContext?.sessionId).toBe(samePerson.id);
                    expect(samePerson.id).not.toBe(login.id);
                    const checked = Promise.withResolvers<{
                      status: number;
                      expectedLogin?: string;
                      otherwiseAuthorized: number;
                      materialsStatus: number;
                      materialsOtherwiseAuthorized: number;
                      referenceStatuses: number[][];
                    }>();
                    void checked.promise.catch(() => {});
                    await page.route(
                      (url) => url.pathname === modules,
                      async (route) => {
                        try {
                          const request = route.request();
                          const headers = new Headers(
                            await request.allHeaders(),
                          );
                          const expectedLogin = headers.get(
                            'x-allrice-expected-session-id',
                          );
                          headers.set(
                            'cookie',
                            `allrice_session=${samePerson.token}`,
                          );
                          // Ask the real Web/PG route with the replacement
                          // credential while the original document stays live.
                          const control = new Headers(headers);
                          control.delete('x-allrice-expected-session-id');
                          const materials = new URL(request.url());
                          materials.pathname = materials.pathname.replace(
                            /modules$/,
                            'materials',
                          );
                          const referenceReads = [
                            'selection',
                            'preview',
                            'download',
                          ].map((action) => {
                            const resource = new URL(materials);
                            resource.pathname += `/revisions/${enterprise.pin.revisionId}/${action}`;
                            return Promise.all([
                              fetch(resource, { headers }),
                              fetch(resource, { headers: control }),
                            ]);
                          });
                          const [
                            reply,
                            authorized,
                            deniedMaterials,
                            allowedMaterials,
                            reference,
                          ] = await Promise.all([
                            fetch(request.url(), { headers }),
                            fetch(request.url(), { headers: control }),
                            fetch(materials, { headers }),
                            fetch(materials, { headers: control }),
                            Promise.all(referenceReads),
                          ]);
                          const receipt = {
                            status: reply.status,
                            expectedLogin: expectedLogin ?? undefined,
                            otherwiseAuthorized: authorized.status,
                            materialsStatus: deniedMaterials.status,
                            materialsOtherwiseAuthorized:
                              allowedMaterials.status,
                            referenceStatuses: reference.map((replies) =>
                              replies.map(({ status }) => status),
                            ),
                          };
                          await Promise.all([
                            authorized.body?.cancel(),
                            deniedMaterials.body?.cancel(),
                            allowedMaterials.body?.cancel(),
                            ...reference
                              .flat()
                              .map(({ body }) => body?.cancel()),
                          ]);
                          await route.fulfill({
                            status: reply.status,
                            json: await reply.json(),
                          });
                          checked.resolve(receipt);
                        } catch (error) {
                          checked.reject(error);
                          await route.abort().catch(() => {});
                        }
                      },
                      { times: 1 },
                    );
                    releaseSelection.resolve();
                    expect(
                      await waitForAccountFixture(
                        'module grant after login changes',
                        checked.promise,
                      ),
                    ).toEqual({
                      status: 403,
                      expectedLogin: login.id,
                      otherwiseAuthorized: 200,
                      materialsStatus: 403,
                      materialsOtherwiseAuthorized: 200,
                      referenceStatuses: [
                        [403, 200],
                        [403, 200],
                        [403, 200],
                      ],
                    });
                    await brandFailure.waitFor();
                    expect(await composer(roots[1]!).isVisible()).toBe(false);
                  } else if (invalidate === 'return-from-shell') {
                    await expect
                      .poll(() =>
                        backFromBrandOpening.evaluate(
                          (button) => button === document.activeElement,
                        ),
                      )
                      .toBe(true);
                    await backFromBrandOpening.click();
                    await brandOpening.waitFor({ state: 'hidden' });
                    await expect
                      .poll(() =>
                        brandOpener.evaluate(
                          (node) => node === document.activeElement,
                        ),
                      )
                      .toBe(true);
                    releaseSelection.resolve();
                  } else if (returnsDuringMonth) {
                    const calendar = (url: URL) =>
                      url.pathname.endsWith('/brand-media/workspace') &&
                      url.searchParams.get('view') === 'calendar';
                    const reading = Promise.withResolvers<void>();
                    const releaseMonth = Promise.withResolvers<void>();
                    const holdMonth = async (route: Route) => {
                      reading.resolve();
                      await releaseMonth.promise;
                      await route.fallback().catch(() => {});
                    };
                    await page.route(calendar, holdMonth);
                    const restoration = await delayHostSelection(threadId);
                    try {
                      releaseSelection.resolve();
                      await waitForAccountFixture(
                        'whole month requested',
                        reading.promise,
                      );
                      await waitForFocusedRoot(pendingB);
                      expect(await brandWorkspace.isVisible()).toBe(false);
                      await brandOpening
                        .getByRole('button', { name: '返回聊天' })
                        .click();
                      await waitForAccountFixture(
                        'source restore waiting for its Host receipt',
                        restoration.requested,
                      );
                      if (invalidate === 'keyboard-during-restore')
                        await page.keyboard.press('ArrowDown');
                      if (invalidate === 'pointer-during-restore')
                        await page.mouse.click(4, 4);
                      restoration.resume();
                      await waitForFocusedRoot(directory.roots[0]!);
                      await page.evaluate(
                        () =>
                          new Promise<void>((resolve) =>
                            requestAnimationFrame(() =>
                              requestAnimationFrame(() => resolve()),
                            ),
                          ),
                      );
                      await expect
                        .poll(() =>
                          brandOpener.evaluate(
                            (node) => node === document.activeElement,
                          ),
                        )
                        .toBe(invalidate === 'return-during-month');
                      expect(await brandWorkspace.isVisible()).toBe(false);
                    } finally {
                      await restoration.close();
                      releaseMonth.resolve();
                      await page.unroute(calendar, holdMonth);
                    }
                  } else if (invalidate === 'escape-opening') {
                    await backFromBrandOpening.press('Escape');
                    await brandOpening.waitFor({ state: 'hidden' });
                    releaseSelection.resolve();
                    await waitForFocusedRoot(directory.roots[0]!);
                    await expect
                      .poll(() =>
                        avatar.evaluate(
                          (node) => node === document.activeElement,
                        ),
                      )
                      .toBe(true);
                    await sidebar
                      .getByRole('button', { name: '展开侧边栏', exact: true })
                      .click();
                  } else if (rejectedBeforeCommit) {
                    const requested = Promise.withResolvers<void>();
                    const deliver = Promise.withResolvers<void>();
                    let requests = 0;
                    const deny = async (route: Route) => {
                      if (
                        route.request().postDataJSON().selection?.threadId !==
                        threadId
                      )
                        return route.fallback();
                      requests++;
                      requested.resolve();
                      await deliver.promise;
                      if (invalidate === 'mismatch-before-commit')
                        await route.fulfill({
                          status: 200,
                          json: {
                            threadId: pendingB.threadId,
                            directory: browserDirectory(),
                          },
                        });
                      else if (invalidate === 'mismatch-owner-before-commit')
                        await route.fulfill({
                          status: 200,
                          json: {
                            threadId,
                            directory: {
                              ...browserDirectory(),
                              revision: browserRevision,
                              roots: directory.roots.map((root) =>
                                root.threadId === threadId
                                  ? {
                                      ...root,
                                      employeeInstanceId:
                                        pendingB.employeeInstanceId,
                                    }
                                  : root,
                              ),
                            },
                          },
                        });
                      else await route.fulfill({ status: 403 });
                    };
                    await page.route(selectUrl, deny);
                    try {
                      if (invalidate === 'deny-after-navigation-start')
                        await page.evaluate(() =>
                          window.dispatchEvent(new PopStateEvent('popstate')),
                        );
                      if (invalidate !== 'deny-after-navigation-start')
                        await backFromBrandOpening.click();
                      releaseSelection.resolve();
                      await waitForAccountFixture(
                        `restore request after ${invalidate}`,
                        requested.promise,
                      );
                      if (invalidate === 'deny-before-commit')
                        await page.evaluate(() =>
                          window.dispatchEvent(new PopStateEvent('popstate')),
                        );
                      if (invalidate === 'deny-with-new-panel') {
                        await page.evaluate(() =>
                          window.__a6Observed!.openMain(),
                        );
                        await page
                          .getByRole('button', { name: '返回原生对话' })
                          .waitFor();
                      }
                      expect(requests, invalidate).toBe(1);
                      deliver.resolve();
                      if (invalidate === 'deny-with-new-panel') {
                        const back = page.getByRole('button', {
                          name: '返回原生对话',
                        });
                        await page.waitForFunction(
                          () =>
                            (
                              window.__a6Observed?.inspect() as {
                                account?: string;
                              }
                            )?.account === undefined,
                        );
                        await back.click();
                      }
                      await page
                        .getByRole('status')
                        .filter({ hasText: '当前会话不可用' })
                        .waitFor();
                      if (invalidate === 'mismatch-before-commit') {
                        // Change the native root lifetime without starting a
                        // new navigation. A scoped read must still fail.
                        unlistedThread = threadId;
                        directory.revision++;
                        await publishDirectory(browserDirectory());
                        await sidebar
                          .getByText(unloadedTitle, { exact: true })
                          .waitFor();
                        unlistedThread = undefined;
                        directory.revision++;
                        await publishDirectory(browserDirectory());
                        await page.waitForFunction(
                          (id) =>
                            window.__ALLRICE_ACCOUNT_WORKBENCH__
                              ?.getDirectory()
                              ?.roots.some(
                                ({ target }) => target.threadId === id,
                              ),
                          threadId,
                        );
                        const result = await page.evaluate(async (id) => {
                          const workbench =
                            window.__ALLRICE_ACCOUNT_WORKBENCH__;
                          const bound = workbench
                            ?.getDirectory()
                            ?.roots.find(
                              ({ target }) => target.threadId === id,
                            );
                          if (!bound || !workbench?.readTeamAccess)
                            throw Error('Missing account selection fixture');
                          return workbench
                            .readTeamAccess(
                              bound.target,
                              new AbortController().signal,
                            )
                            .then(
                              () => 'ok',
                              (error: Error) => error.message,
                            );
                        }, threadId);
                        expect(result).toBe('Session unavailable');
                      }
                      expect(requests, invalidate).toBe(1);
                      expect(await composer(roots[0]!).isVisible()).toBe(false);
                    } finally {
                      deliver.resolve();
                      await page.unroute(selectUrl, deny);
                    }
                    await page.evaluate(() =>
                      window.dispatchEvent(new PopStateEvent('popstate')),
                    );
                  } else {
                    const panel = await holdBrandPanelOpening(
                      pendingB.employeeInstanceId,
                    );
                    const restoredOnHost = Promise.withResolvers<number>();
                    const hostRestoration = vi.spyOn(
                      modelCarrier!,
                      'setSelection',
                    );
                    const isRestoration = (request: PlaywrightRequest) =>
                      request.method() === 'POST' &&
                      request.url() === selectUrl &&
                      request.postDataJSON().selection?.threadId === threadId;
                    const restoreReceipt = async (route: Route) => {
                      if (!isRestoration(route.request()))
                        return route.fallback();
                      try {
                        if (invalidate === 'deny-restoration') {
                          await route.fulfill({ status: 403 });
                          restoredOnHost.resolve(403);
                          return;
                        }
                        const reply = await route.fetch();
                        await route.abort('connectionreset');
                        restoredOnHost.resolve(reply.status());
                      } catch (error) {
                        restoredOnHost.reject(error);
                      }
                    };
                    void restoredOnHost.promise.catch(() => {});
                    try {
                      const before = page.url();
                      const marker = new URL(before);
                      marker.hash = 'before-plugin-opening';
                      const markerHistoryLength = await page.evaluate((url) => {
                        const current = location.href;
                        history.replaceState(history.state, '', url);
                        history.pushState(history.state, '', current);
                        return history.length;
                      }, marker.href);
                      releaseSelection.resolve();
                      await waitForAccountFixture(
                        'the retained BrandMedia event stream',
                        panel.requested,
                      );
                      await editor(roots[1]!).waitFor();
                      await waitForFocusedRoot(pendingB);
                      expect(
                        new URL(page.url()).searchParams.get('threadId'),
                      ).toBe(threadId);
                      // History can already point elsewhere while the native
                      // editor still belongs to the pending plugin navigation.
                      const pendingAddress = new URL(before);
                      pendingAddress.searchParams.set(
                        'employeeInstanceId',
                        pendingB.employeeInstanceId,
                      );
                      pendingAddress.searchParams.set(
                        'threadId',
                        pendingB.threadId,
                      );
                      await page.evaluate(
                        (url) => history.replaceState(history.state, '', url),
                        pendingAddress.href,
                      );
                      let receipt = restoredOnHost.promise;
                      if (invalidate === 'restore-success') {
                        // Observe the real browser response. Fetching it again
                        // through a Playwright handler adds a second transport
                        // to the restoration that this case needs to witness.
                        receipt = page
                          .waitForResponse((reply) =>
                            isRestoration(reply.request()),
                          )
                          .then(async (reply) => {
                            expect(await reply.finished()).toBeNull();
                            return reply.status();
                          });
                        void receipt.catch(() => {});
                      } else await page.route(selectUrl, restoreReceipt);
                      await backFromBrandOpening.click();
                      expect(
                        await waitForAccountFixture(
                          `Host restoration after ${invalidate}`,
                          whileFixtureOpen(receipt),
                        ),
                      ).toBe(invalidate === 'deny-restoration' ? 403 : 200);
                      if (invalidate !== 'restore-success')
                        await page.unroute(selectUrl, restoreReceipt);
                      if (invalidate === 'restore-success') {
                        await editor(roots[0]!).waitFor();
                        await waitForFocusedRoot(directory.roots[0]!);
                        expect(hostRestoration).toHaveBeenLastCalledWith(
                          expect.objectContaining({
                            threadId,
                            nativeSessionId: roots[0]!.nativeSessionId,
                          }),
                          expect.any(Number),
                        );
                      } else {
                        await page
                          .getByText('当前会话不可用', { exact: true })
                          .waitFor();
                        expect(await composer(roots[0]!).isVisible()).toBe(
                          false,
                        );
                        expect(await composer(roots[1]!).isVisible()).toBe(
                          false,
                        );
                      }
                      expect(page.url()).toBe(pendingAddress.href);
                      await page.evaluate(
                        (url) => history.replaceState(history.state, '', url),
                        before,
                      );
                      await page.goBack();
                      await page.waitForURL(marker.href);
                      await page.goForward();
                      await page.waitForURL(before);
                      expect(await page.evaluate(() => history.length)).toBe(
                        markerHistoryLength,
                      );
                    } finally {
                      hostRestoration.mockRestore();
                      if (invalidate !== 'restore-success')
                        await page.unroute(selectUrl, restoreReceipt);
                      await panel.release();
                    }
                  }
                  if (restored) expect((await restored).status()).toBe(200);
                  await editor(roots[0]!).waitFor();
                  if (!panelWasOpening)
                    expect(await page.evaluate(() => history.length)).toBe(
                      historyLength,
                    );
                  expect(new URL(page.url()).searchParams.get('threadId')).toBe(
                    threadId,
                  );
                } finally {
                  releaseSelection.resolve();
                  await page.unroute(bootstrapBrand, holdSelection);
                  if (invalidate === 'silent-revoke') await revokeBrand(false);
                }
              }
              lastBrandCheckpoint = 'delay-next-brand-selection';
              // The preceding history round trip can show A's editor before
              // the Host confirms its restored focus.
              await waitForFocusedRoot(directory.roots[0]!);
              expect(
                await page.evaluate(
                  (threadId) =>
                    window.__ALLRICE_ACCOUNT_WORKBENCH__
                      ?.getDirectory()
                      ?.roots.some((root) => root.target.threadId === threadId),
                  pendingB.threadId,
                ),
              ).toBe(true);
              const hotSelection = await delayHostSelection(
                pendingB.threadId,
                bootstrapBrand,
              );
              try {
                const detail = await openDetails('数据分析');
                await detailEntry('数据分析', '品牌自媒体').waitFor();
                const selected = page.waitForRequest(
                  (request) =>
                    request.method() === 'POST' &&
                    bootstrapBrand(new URL(request.url())),
                );
                void selected.catch(() => {});
                const readsBeforeNotice = await inventory();
                try {
                  const brandBeforeNotice =
                    await readsBeforeNotice.hold('opening');
                  try {
                    await brandShortcut.click();
                    await waitForAccountFixture(
                      'the BrandMedia click read before the directory notice',
                      brandBeforeNotice.requested,
                    );
                    const latest = await readsBeforeNotice.hold('opening');
                    try {
                      await detail.waitFor({ state: 'hidden' });
                      await readsBeforeNotice.notify(
                        employeePluginDirectoryChanged,
                      );
                      const rechecked = waitForAccountFixture(
                        'the opening read repeated after a directory notice',
                        Promise.race([
                          latest.requested,
                          selected.then(() => {
                            throw Error(
                              'Employee selected without a fresh grant',
                            );
                          }),
                        ]),
                      );
                      void rechecked.catch(() => {});
                      await brandBeforeNotice.release();
                      await rechecked;
                    } finally {
                      await latest.release();
                    }
                  } finally {
                    await brandBeforeNotice.release();
                  }
                } finally {
                  await readsBeforeNotice.close();
                }
                const heldSelection = await waitForAccountFixture(
                  'the new BrandMedia selection held before Host dispatch',
                  hotSelection.requested,
                );
                const request = heldSelection.request();
                expect(request).toBe(await selected);
                expect(
                  await page.evaluate(
                    () => window.__a6Observed?.selections.at(-1)?.threadId,
                  ),
                ).toBe(threadId);
                expect(new URL(page.url()).searchParams.get('threadId')).toBe(
                  threadId,
                );
                hotSelection.resume();
                const response = await request.response();
                if (!response) throw Error('Missing selection receipt');
                expect(response.status()).toBe(200);
                // Keep the route installed until the held bootstrap body has
                // reached Chromium. Headers alone do not complete navigation.
                expect(await response.finished()).toBeNull();
                expect(brandThread(response.request())).toBe(pendingB.threadId);
                expect(
                  new URL(response.url()).searchParams.get('workspaceId'),
                ).toBe(workspaceId);
                expect(response.request().postDataJSON()).toMatchObject({
                  accountId: state.bootstrap.accountId,
                  navigation: {
                    connectionId: expect.any(String),
                    sequence: expect.any(Number),
                  },
                  calendar: {
                    month: expect.any(String),
                    timezone: expect.any(String),
                  },
                });
                await brandWorkspace.waitFor();
              } finally {
                await hotSelection.close();
              }
              await bDetails.waitFor({ state: 'hidden' });
              await brandWorkspace
                .getByRole('button', { name: '返回聊天' })
                .click();
              const draft = editor(roots[1]!);
              await draft.waitFor();
              await expect
                .poll(() =>
                  draft.evaluate(
                    (element) => element === document.activeElement,
                  ),
                )
                .toBe(true);
              expect(
                await db`select id from allrice_chat_sessions order by id`,
              ).toEqual(beforeDirectOpen);
              expect(new URL(page.url()).searchParams.get('threadId')).toBe(
                pendingB.threadId,
              );
              expect(promptCount()).toBe(beforePrompts);

              // B's native form can already be usable while its ordinary
              // selection receipt and its history push are still pending.
              await clickSidebarSession(/^产品策划$/, threadId);
              await waitForFocusedRoot(directory.roots[0]!);
              const addressBeforeSelect = page.url();
              const historyBeforeSelect = await page.evaluate(
                () => history.length,
              );
              const pendingOrdinary = await delayHostSelection(
                pendingB.threadId,
              );
              try {
                await clickSidebarSession(/^数据分析$/, pendingB.threadId);
                await pendingOrdinary.requested;
                await draft.waitFor();
                await openDetails('数据分析');
                await brandShortcut.click();
                await brandOpening
                  .getByRole('button', { name: '返回聊天' })
                  .click();
                await brandOpening.waitFor({ state: 'hidden' });
                expect(page.url()).toBe(addressBeforeSelect);
                pendingOrdinary.resume();
                await page.waitForURL(
                  (url) =>
                    url.searchParams.get('threadId') === pendingB.threadId,
                );
                await waitForFocusedRoot(pendingB);
                expect(await page.evaluate(() => history.length)).toBe(
                  historyBeforeSelect + 1,
                );
                await page.goBack();
                await page.waitForURL(addressBeforeSelect);
                await waitForFocusedRoot(directory.roots[0]!);
                await clickSidebarSession(/^数据分析$/, pendingB.threadId);
              } finally {
                await pendingOrdinary.close();
              }

              // Back presents A while the account still owns B's grant for
              // launching BrandMedia from that employee's details.
              for (const outcome of [
                'open',
                'back',
                'preflight-back',
              ] as const) {
                if (outcome === 'preflight-back') {
                  await clickSidebarSession(/^产品策划$/, threadId);
                  await waitForFocusedRoot(directory.roots[0]!);
                  await clickSidebarSession(/^数据分析$/, pendingB.threadId);
                }
                await waitForFocusedRoot(pendingB);
                unlistedThread = threadId;
                directory.revision++;
                await publishDirectory(browserDirectory());
                await sidebar
                  .getByText(unloadedTitle, { exact: true })
                  .waitFor();
                const previousSelection = await delayHostSelection(threadId);
                const currentSelection = await delayHostSelection(
                  pendingB.threadId,
                  bootstrapBrand,
                );
                await invalidateBrandPanelLease(pendingB.employeeInstanceId);
                const openingPanel = await holdBrandPanelOpening(
                  pendingB.employeeInstanceId,
                );
                const selectOnHost = vi.spyOn(modelCarrier!, 'setSelection');
                const ordinary: string[] = [];
                const recordOrdinary = (request: PlaywrightRequest) => {
                  if (
                    request.method() === 'POST' &&
                    request.url() === selectUrl
                  )
                    ordinary.push(request.postDataJSON().selection.threadId);
                };
                page.on('request', recordOrdinary);
                const onlyOriginalHistory = () => {
                  expect(ordinary, outcome).toEqual([threadId]);
                  expect(selectOnHost, outcome).not.toHaveBeenCalled();
                };
                try {
                  await page.goBack();
                  await waitForAccountFixture(
                    'the history selection before BrandMedia',
                    previousSelection.requested,
                  );
                  onlyOriginalHistory();
                  // The directory has withheld A's native grant. Its label
                  // stays in the sidebar until the Host confirms the root.
                  expect(
                    await page
                      .locator('[data-slot="main.conversation"] header')
                      .getByText(unloadedTitle, { exact: true })
                      .count(),
                  ).toBe(0);
                  expect(await composer(directory.roots[0]!).isVisible()).toBe(
                    false,
                  );
                  await openDetails('数据分析');
                  if (outcome === 'preflight-back') {
                    const checks = await inventory();
                    const held = await checks.hold('opening');
                    try {
                      await brandShortcut.click();
                      await waitForAccountFixture(
                        'BrandMedia preflight read before return',
                        held.requested,
                      );
                      await brandOpening
                        .getByRole('button', { name: '返回聊天' })
                        .click();
                      await page.waitForURL(
                        (url) =>
                          url.searchParams.get('threadId') ===
                          pendingB.threadId,
                      );
                      expect(await brandWorkspace.isVisible()).toBe(false);
                      await detailsFor('数据分析').waitFor({ state: 'hidden' });
                      await previousSelection.close();
                      await waitForFocusedRoot(pendingB);
                      expect(ordinary, outcome).toEqual([
                        threadId,
                        pendingB.threadId,
                      ]);
                      expect(selectOnHost).toHaveBeenCalledExactlyOnceWith(
                        expect.objectContaining({
                          threadId: pendingB.threadId,
                        }),
                        expect.any(Number),
                      );
                    } finally {
                      await held.release();
                      await checks.close();
                    }
                    continue;
                  }
                  await brandShortcut.click();
                  await waitForAccountFixture(
                    'the current employee selection',
                    currentSelection.requested,
                  );
                  expect(await brandWorkspace.isVisible()).toBe(false);
                  onlyOriginalHistory();
                  currentSelection.resume();
                  await waitForAccountFixture(
                    'the BrandMedia event stream after selection',
                    openingPanel.requested,
                  );
                  // The grant observer and H3 run concurrently. This branch
                  // returns after H3 confirms B, while its panel is still held.
                  await waitForFocusedRoot(pendingB);
                  expect(new URL(page.url()).searchParams.get('threadId')).toBe(
                    threadId,
                  );
                  onlyOriginalHistory();
                  if (outcome === 'open') {
                    await openingPanel.release();
                    await brandWorkspace.waitFor();
                    await brandWorkspace
                      .getByRole('button', { name: '返回聊天' })
                      .click();
                  } else {
                    await brandOpening
                      .getByRole('button', { name: '返回聊天' })
                      .click();
                    expect(await brandWorkspace.isVisible()).toBe(false);
                    await detailsFor('数据分析').waitFor({ state: 'hidden' });
                  }
                  await page.waitForURL(
                    (url) =>
                      url.searchParams.get('threadId') === pendingB.threadId,
                  );
                  await draft.waitFor();
                  await previousSelection.close();
                  await waitForFocusedRoot(pendingB);
                  onlyOriginalHistory();
                } finally {
                  page.off('request', recordOrdinary);
                  selectOnHost.mockRestore();
                  await openingPanel.release();
                  await currentSelection.close();
                  await previousSelection.close();
                  unlistedThread = undefined;
                  directory.revision++;
                  await publishDirectory(browserDirectory());
                }
              }

              // History already points at B when the BrandMedia intent
              // captures A. Return both before and after B's native mount.
              for (const stage of [
                'before-receipt',
                'after-receipt',
                'new-native-navigation',
                'selection-handoff',
                'panel-handoff',
                'retain-handoff',
                'carrier-handoff',
              ] as const) {
                const atPanelReveal =
                  stage === 'panel-handoff' ||
                  stage === 'retain-handoff' ||
                  stage === 'carrier-handoff';
                const reentrant =
                  atPanelReveal || stage === 'selection-handoff';
                const superseded =
                  reentrant || stage === 'new-native-navigation';
                await clickSidebarSession(/^数据分析$/, pendingB.threadId);
                await waitForFocusedRoot(pendingB);
                await clickSidebarSession(/^产品策划$/, threadId);
                await waitForFocusedRoot(directory.roots[0]!);
                await unloadBrandThread();
                // Focus commits before cold history finishes. Start the
                // held-receipt case with an already visible native composer.
                if (stage === 'before-receipt')
                  await editor(directory.roots[0]!).waitFor();
                const historyB = await delayHostSelection(pendingB.threadId);
                const dispatchedBrand = Promise.withResolvers<number>();
                const lateBrand = Promise.withResolvers<void>();
                await invalidateBrandPanelLease(pendingB.employeeInstanceId);
                const openingPanel = await holdBrandPanelOpening(
                  pendingB.employeeInstanceId,
                );
                const restores: string[] = [];
                const observeRestore = (request: PlaywrightRequest) => {
                  if (
                    request.method() === 'POST' &&
                    request.url() === selectUrl &&
                    request.postDataJSON().selection.threadId === threadId
                  )
                    restores.push(request.url());
                };
                const holdDispatchedBrand = async (route: Route) => {
                  const response = await route.fetch();
                  dispatchedBrand.resolve(response.status());
                  if (stage === 'before-receipt') await lateBrand.promise;
                  await route.fulfill({ response }).catch(() => {});
                };
                await page.route(bootstrapBrand, holdDispatchedBrand);
                page.on('request', observeRestore);
                try {
                  if (!superseded) {
                    await page.goBack();
                    await waitForAccountFixture(
                      'history has switched addresses to B',
                      historyB.requested,
                    );
                  }
                  if (atPanelReveal)
                    await page.evaluate(() => window.__a6Observed!.openMain());
                  await openDetails('数据分析');
                  if (reentrant)
                    await page.evaluate(
                      ({ panelReveal, earlySession, openBrand }) => {
                        if (panelReveal)
                          window.__a6Observed!.replaceNavigationOnPanelReveal(
                            earlySession,
                            openBrand,
                          );
                        window.__a6SelectionRpc =
                          window.__a6Observed!.nextSelectionRpc(
                            false,
                            !panelReveal,
                          );
                      },
                      {
                        panelReveal: atPanelReveal,
                        earlySession:
                          stage === 'retain-handoff'
                            ? pendingB.nativeSessionId
                            : undefined,
                        openBrand: stage === 'carrier-handoff',
                      },
                    );
                  await brandShortcut.click();
                  expect(
                    await waitForAccountFixture(
                      'cross-employee H3 committed on the Host',
                      dispatchedBrand.promise,
                    ),
                  ).toBe(200);
                  if (!reentrant)
                    expect(
                      new URL(page.url()).searchParams.get('threadId'),
                    ).toBe(superseded ? threadId : pendingB.threadId);
                  if (reentrant) {
                    expect(
                      await page.evaluate(() => window.__a6SelectionRpc),
                    ).toMatchObject({
                      threadId: pendingB.threadId,
                      urlThreadId: threadId,
                    });
                  } else if (stage !== 'before-receipt') {
                    await waitForAccountFixture(
                      'B mounted with a pending BrandMedia panel',
                      openingPanel.requested,
                    );
                    await waitForFocusedRoot(pendingB);
                  } else {
                    const retainedComposer = composer(roots[0]!);
                    await retainedComposer.waitFor();
                    expect(
                      await retainedComposer.getAttribute('aria-disabled'),
                    ).toBe('true');
                  }
                  if (stage === 'new-native-navigation')
                    await page.evaluate(() =>
                      window.__a6Observed!.cancelNavigation(),
                    );
                  else if (!reentrant)
                    await brandOpening
                      .getByRole('button', { name: '返回聊天' })
                      .click();
                  if (stage === 'carrier-handoff') {
                    await waitForAccountFixture(
                      'the replacement BrandMedia carrier',
                      openingPanel.requested,
                    );
                    await openingPanel.release();
                    expect(
                      await page.evaluate(() => window.__a6ReplacementBrand),
                    ).toBe(true);
                    await brandWorkspace.waitFor();
                    await detailsFor('数据分析').waitFor({ state: 'hidden' });
                    await brandWorkspace
                      .getByRole('button', { name: '返回聊天' })
                      .click();
                  }
                  await brandOpening.waitFor({ state: 'hidden' });
                  await page.waitForURL(
                    (url) =>
                      url.searchParams.get('threadId') ===
                      (superseded ? pendingB.threadId : threadId),
                  );
                  await waitForFocusedRoot(
                    superseded ? pendingB : directory.roots[0]!,
                  );
                  if (superseded) {
                    expect(restores).toHaveLength(0);
                  }
                  if (reentrant && stage !== 'carrier-handoff')
                    expect(
                      await page.evaluate(
                        () => window.__a6Observed!.replacementNavigationAborted,
                      ),
                    ).toBe(false);
                  if (stage === 'retain-handoff')
                    expect(
                      await page.evaluate(
                        () => window.__a6Observed!.earlyRetainObserved,
                      ),
                    ).toBe(true);
                  expect(await brandWorkspace.isVisible()).toBe(false);
                  await detailsFor('数据分析').waitFor({ state: 'hidden' });
                } finally {
                  page.off('request', observeRestore);
                  lateBrand.resolve();
                  await page.unroute(bootstrapBrand, holdDispatchedBrand);
                  await openingPanel.release();
                  await historyB.close();
                  unlistedThread = undefined;
                  directory.revision++;
                  await publishDirectory(browserDirectory());
                }
              }

              // The previous BrandMedia panel loses its selected A root
              // while rc.2 is revealing B from the employee detail entry.
              await clickSidebarSession(/^产品策划$/, threadId);
              await waitForFocusedRoot(directory.roots[0]!);
              const [sourceBinding] = await db<{ revision: number }[]>`
                select revision from allrice_employee_module_bindings
                where organization_id=${organizationId} and workspace_id=${workspaceId}
                  and owner_id=${viewerId} and instance_id=${employeeInstanceId}
                  and module_id=${brandMediaRelease.moduleId} and revoked_at is not null`;
              if (!sourceBinding)
                throw Error('Missing revoked BrandMedia source binding');
              const enabledBrandA = await page.request.post(
                origin +
                  `/api/v1/d-entry/panels/${employeeInstanceId}/modules?workspaceId=${workspaceId}`,
                {
                  headers: { origin, 'x-allrice-expected-viewer-id': viewerId },
                  data: {
                    workspaceId,
                    instanceId: employeeInstanceId,
                    release: brandMediaRelease,
                    requestId: randomUUID(),
                    expectedRevision: sourceBinding.revision,
                    enabled: true,
                  },
                },
              );
              expect(enabledBrandA.status(), await enabledBrandA.text()).toBe(
                200,
              );
              try {
                const detailsA = await openDetails('产品策划');
                await detailEntry('产品策划', '品牌自媒体').click();
                await detailsA.waitFor({ state: 'hidden' });
                await brandWorkspace.waitFor();
                expect(new URL(page.url()).searchParams.get('threadId')).toBe(
                  threadId,
                );
                const detailsB = await openDetails('数据分析');
                await brandShortcut.click();
                await detailsB.waitFor({ state: 'hidden' });
                await brandWorkspace.waitFor();
                await page.waitForURL(
                  (url) =>
                    url.searchParams.get('threadId') === pendingB.threadId,
                );
                await brandWorkspace
                  .getByRole('button', { name: '返回聊天' })
                  .click();
                await waitForFocusedRoot(pendingB);
              } finally {
                await db`update allrice_employee_module_bindings
                  set revoked_at=clock_timestamp(), revision=revision+1
                  where organization_id=${organizationId} and workspace_id=${workspaceId}
                  and owner_id=${viewerId} and instance_id=${employeeInstanceId}
                  and module_id=${brandMediaRelease.moduleId}`;
              }

              await clickSidebarSession(/^数据分析$/, pendingB.threadId);
              await waitForFocusedRoot(pendingB);
              lastBrandCheckpoint = 'same-employee-brand-opening';
              await invalidateBrandPanelLease(pendingB.employeeInstanceId);
              const brandPath = `/api/v1/d-entry/panels/${pendingB.employeeInstanceId}/brand-media/workspace`;
              const authorityPath = brandPath + '/events';
              const authorityRequested = Promise.withResolvers<void>();
              const releaseAuthority = Promise.withResolvers<void>();
              // Hold the real server handler so Chromium reads the SSE
              // response directly once the fixture releases the grant check.
              heldBrandAuthority = {
                path: authorityPath,
                threadId: pendingB.threadId,
                entered: authorityRequested.resolve,
                release: releaseAuthority.promise,
              };
              const openingReplies: string[] = [];
              const recordOpeningReply = (response: PlaywrightResponse) => {
                const url = new URL(response.url());
                if (
                  url.pathname.startsWith(brandPath) &&
                  url.searchParams.get('threadId') === pendingB.threadId
                )
                  openingReplies.push(
                    [
                      response.request().method(),
                      url.pathname.slice(brandPath.length),
                      url.searchParams.get('operation') ??
                        url.searchParams.get('view'),
                      response.status(),
                    ]
                      .filter(Boolean)
                      .join(' '),
                  );
              };
              page.on('response', recordOpeningReply);
              let stableSelects = 0;
              const countStableSelect = (request: PlaywrightRequest) => {
                if (request.method() === 'POST' && request.url() === selectUrl)
                  stableSelects++;
              };
              page.on('request', countStableSelect);
              try {
                await openDetails('数据分析');
                await brandShortcut.click();
                await waitForAccountFixture(
                  'the same employee opening with its current Host receipt',
                  authorityRequested.promise,
                );
                expect(stableSelects).toBe(0);
                expect(await brandWorkspace.isVisible()).toBe(false);
                await draft.waitFor();
                const authorityResponse = page.waitForResponse(
                  (response) => {
                    const url = new URL(response.url());
                    return (
                      url.pathname === authorityPath &&
                      url.searchParams.get('threadId') === pendingB.threadId
                    );
                  },
                  { timeout: 15_000 },
                );
                releaseAuthority.resolve();
                const authorityReply = await authorityResponse;
                expect(authorityReply.status()).toBe(200);
                expect(authorityReply.headers()['content-type']).toMatch(
                  /^text\/event-stream/,
                );
                await brandWorkspace.waitFor({ timeout: 20_000 });
                expect(stableSelects).toBe(0);
                await brandWorkspace
                  .getByRole('button', { name: '返回聊天' })
                  .click();
                await draft.waitFor();
              } catch (cause) {
                throw Error(
                  `BrandMedia opening responses: ${openingReplies.join(', ')}`,
                  {
                    cause,
                  },
                );
              } finally {
                page.off('response', recordOpeningReply);
                page.off('request', countStableSelect);
                heldBrandAuthority = undefined;
                releaseAuthority.resolve();
              }

              const timingEntries = ['focused', 'cross-employee'] as const;
              lastBrandCheckpoint = 'brand-navigation-timings';
              const rounds = brandMediaBenchmark ? 30 : 3;
              const muxSignal = fixtureMuxSignal;
              if (brandMediaBenchmark && (!muxSignal || muxSignal.aborted))
                throw Error(
                  'BrandMedia benchmark requires the live browser mux',
                );
              benchmarkOwner = brandMediaBenchmark
                ? await openBrandMediaBenchmarkOwner({
                    db,
                    vm: aiRunner.vm,
                    host: hostKey,
                    jobId,
                    context,
                    initial: pendingB,
                    roots: directory.roots,
                    nativeSessions: guestSessions,
                    signal: AbortSignal.any([active, muxSignal!]),
                    async openCarrier() {
                      return {
                        ...modelCarrier!,
                        setSelection: focusFixtureRoot,
                        async close() {},
                      };
                    },
                  })
                : undefined;
              benchmarkDocument = benchmarkOwner?.document;
              const timings = [];
              try {
                for (let round = 1; round <= rounds; round++) {
                  for (const entry of timingEntries) {
                    const source =
                      entry === 'cross-employee'
                        ? directory.roots[0]!
                        : pendingB;
                    if (entry === 'cross-employee') {
                      await clickSidebarSession(/^产品策划$/, threadId);
                    }
                    await waitForFocusedRoot(source);
                    await openDetails('数据分析');
                    await brandShortcut.waitFor();
                    const before = page.url();
                    const requests: string[] = [];
                    const bootstrapStatuses: number[] = [];
                    const targetRoot = {
                      threadId: pendingB.threadId,
                      nativeSessionId: pendingB.nativeSessionId,
                    };
                    const sourceRoot = {
                      threadId: source.threadId,
                      nativeSessionId: source.nativeSessionId,
                    };
                    const receipts: Array<{
                      threadId: string;
                      nativeSessionId: string;
                      complete: boolean;
                    }> = [];
                    recordBenchmarkReceipt = (receipt) => {
                      receipts.push({
                        threadId: receipt.root.threadId,
                        nativeSessionId: receipt.root.nativeSessionId,
                        complete: receipt.calendar.complete,
                      });
                    };
                    const onRequest = (request: PlaywrightRequest) => {
                      const url = new URL(request.url());
                      if (
                        url.pathname.endsWith('/brand-media/workspace') &&
                        url.searchParams.get('operation') === 'bootstrap'
                      ) {
                        requests.push(
                          request.method() === 'POST' && bootstrapBrand(url)
                            ? 'bootstrap'
                            : 'unexpected-bootstrap',
                        );
                      } else if (request.url() === selectUrl)
                        requests.push('select');
                      else if (
                        url.pathname.endsWith(
                          '/brand-media/workspace/context',
                        ) ||
                        url.searchParams.get('view') === 'calendar'
                      )
                        requests.push('legacy-read');
                    };
                    const onResponse = (response: PlaywrightResponse) => {
                      if (bootstrapBrand(new URL(response.url())))
                        bootstrapStatuses.push(response.status());
                    };
                    page.on('request', onRequest);
                    page.on('response', onResponse);
                    try {
                      const sample = await measureAccountBrandMediaOpen(
                        page,
                        brandShortcut,
                        { from: sourceRoot, to: targetRoot },
                      );
                      if (entry === 'focused') expect(page.url()).toBe(before);
                      await page.waitForURL(
                        (url) =>
                          url.searchParams.get('threadId') ===
                          pendingB.threadId,
                      );
                      const recorded = {
                        round,
                        entry,
                        ...sample,
                        source: sourceRoot,
                        requests: [...requests],
                        bootstrapStatuses: [...bootstrapStatuses],
                        ownerReceipts: [...receipts],
                      };
                      timings.push(recorded);
                      console.info(
                        'BrandMedia H3 navigation sample:',
                        JSON.stringify(recorded),
                      );
                      if (brandArtifacts)
                        await writeFile(
                          join(brandArtifacts, 'H3-NAVIGATION.json'),
                          JSON.stringify(timings, null, 2),
                        );
                      expect(requests).toEqual(['bootstrap']);
                      expect(bootstrapStatuses).toEqual([200]);
                      expect(sample.painted).toEqual(targetRoot);
                      if (benchmarkDocument)
                        expect(receipts).toEqual([
                          { ...targetRoot, complete: true },
                        ]);
                      if (!brandMediaBenchmark) {
                        expect(sample.usableMs).toBeLessThanOrEqual(
                          entry === 'focused' ? 1_200 : 2_000,
                        );
                        expect(sample.shellMs).toBeLessThanOrEqual(200);
                      }
                      await brandWorkspace
                        .getByRole('button', { name: '返回聊天' })
                        .click();
                      await draft.waitFor();
                    } finally {
                      page.off('request', onRequest);
                      page.off('response', onResponse);
                      recordBenchmarkReceipt = undefined;
                    }
                  }
                }
                console.info(
                  'BrandMedia H3 navigation timing:',
                  JSON.stringify({
                    browser: browser.version(),
                    samples: timings,
                    owner: benchmarkDocument ? 'production' : 'fixture',
                  }),
                );
                if (brandMediaBenchmark) {
                  const percentile95 = (values: number[]) =>
                    values.sort((left, right) => left - right)[
                      Math.ceil(values.length * 0.95) - 1
                    ]!;
                  for (const entry of timingEntries) {
                    const samples = timings.filter(
                      (sample) => sample.entry === entry,
                    );
                    expect(samples).toHaveLength(rounds);
                    expect(
                      percentile95(samples.map(({ shellMs }) => shellMs)),
                    ).toBeLessThan(100);
                    expect(
                      percentile95(samples.map(({ usableMs }) => usableMs)),
                    ).toBeLessThanOrEqual(entry === 'focused' ? 1_200 : 2_000);
                  }
                }
              } finally {
                benchmarkDocument = undefined;
              }

              await page.setViewportSize({ width: 390, height: 900 });
              // A directory update can retire the acknowledged B root while
              // retaining the employee and thread in the visible directory.
              await unloadBrandThread(async () => {
                await page
                  .getByText('当前会话不可用', { exact: true })
                  .waitFor();
                await expandSidebar.waitFor();
                await expandSidebar.click();
              });
              await expectPluginGrid(await openDetails('数据分析'), true);
              const reloaded = page.waitForResponse(
                (reply) =>
                  bootstrapBrand(new URL(reply.url())) &&
                  brandThread(reply.request()) === pendingB.threadId,
              );
              await brandShortcut.click();
              expect((await reloaded).status()).toBe(200);
              await brandWorkspace.waitFor();
              await expandSidebar.waitFor();
              await brandWorkspace
                .getByRole('button', { name: '返回聊天' })
                .click();
              await expect
                .poll(() =>
                  draft.evaluate((node) => node === document.activeElement),
                )
                .toBe(true);
              expect(promptCount()).toBe(beforePrompts);
              await page.setViewportSize({ width: 1440, height: 900 });
              await sidebar
                .getByRole('button', { name: '收起侧边栏', exact: true })
                .waitFor();
              await prepareSidebar();

              const original = await draft.innerText();
              lastBrandCheckpoint = 'vocational-navigation';
              const before =
                await db`select id from allrice_chat_sessions order by id`;
              const navigation = page.getByRole('button', {
                name: '职业技能',
                exact: true,
              });
              expect(
                await navigation.evaluate((element) =>
                  element.previousElementSibling?.textContent?.trim(),
                ),
              ).toBe('自动化任务');
              expect(
                await page.getByText('AI 员工', { exact: true }).count(),
              ).toBe(0);
              const catalog = page.getByRole('region', { name: '职业技能' });
              await page.clock.setFixedTime(
                (await page.evaluate(() => Date.now())) + 300_500,
              );
              const actualCatalog = page.waitForResponse(
                (reply) =>
                  reply.request().method() === 'GET' &&
                  new URL(reply.url()).pathname.endsWith('/vocational-skills'),
              );
              await navigation.click();
              expect((await actualCatalog).status()).toBe(200);
              await catalog
                .getByRole('tab', { name: '通用技能 36', exact: true })
                .waitFor();
              await catalog
                .getByRole('button', { name: '返回聊天', exact: true })
                .click();
              await catalog.waitFor({ state: 'hidden' });
              // Hold the opening's authenticated GET after the freshness window.
              await page.clock.setFixedTime(
                (await page.evaluate(() => Date.now())) + 300_500,
              );
              const catalogRead = Promise.withResolvers<void>();
              holdVocationalCatalog = catalogRead.promise;
              const revalidatedCatalog = page.waitForResponse(
                (reply) =>
                  reply.request().method() === 'GET' &&
                  new URL(reply.url()).pathname.endsWith('/vocational-skills'),
              );
              const skillsTab = catalog.getByRole('tab', {
                name: /^通用技能(?: \d+)?$/u,
              });
              const openingRequests: string[] = [];
              const recordOpening = (request: PlaywrightRequest) => {
                if (
                  new URL(request.url()).pathname.endsWith('/vocational-skills')
                )
                  openingRequests.push(request.method());
              };
              page.on('request', recordOpening);
              try {
                await navigation.click();
                await catalog
                  .getByRole('status', { name: '正在读取职业技能' })
                  .waitFor();
                expect(await catalog.locator('article').count()).toBe(0);
                await expect.poll(() => openingRequests).toEqual(['GET']);
                expect(
                  await catalog
                    .getByRole('tablist', { name: '通用技能筛选' })
                    .count(),
                ).toBe(0);
                expect(
                  await catalog.getByRole('tab', { name: /^工作流程/ }).count(),
                ).toBe(0);
                expect(
                  await catalog
                    .getByRole('tab', { name: '通用技能 36', exact: true })
                    .count(),
                ).toBe(0);
                expect(
                  await catalog
                    .getByText('正在读取职业技能…', { exact: true })
                    .count(),
                ).toBe(0);
              } finally {
                page.off('request', recordOpening);
                holdVocationalCatalog = undefined;
                catalogRead.resolve();
              }
              expect((await revalidatedCatalog).status()).toBe(200);
              await page.clock.setSystemTime(Date.now());
              await catalog
                .getByRole('tab', { name: /^通用技能(?: \d+)?$/u })
                .click();
              const cards = catalog.locator('article');
              await expect.poll(() => cards.count()).toBe(36);
              const filters = catalog.getByRole('tablist', {
                name: '通用技能筛选',
              });
              await filters
                .getByRole('tab', { name: '全部 36', exact: true })
                .waitFor();
              await filters
                .getByRole('tab', { name: '已安装 9', exact: true })
                .waitFor();
              const shelfHeading = catalog.getByRole('heading', {
                name: '职业技能',
                exact: true,
              });
              const allHeadingX = (await shelfHeading.boundingBox())!.x;
              expect(
                await catalog.evaluate(
                  (element) => getComputedStyle(element).scrollbarGutter,
                ),
              ).toBe('stable');
              await filters
                .getByRole('tab', { name: '已安装 9', exact: true })
                .click();
              expect((await shelfHeading.boundingBox())!.x).toBe(allHeadingX);
              await filters
                .getByRole('tab', { name: '全部 36', exact: true })
                .click();
              const brandTopic = catalog.getByRole('article', {
                name: '品牌选题',
                exact: true,
              });
              const brandTitle = brandTopic.getByRole('button', {
                name: '查看品牌选题详情',
                exact: true,
              });
              expect(await brandTopic.count()).toBe(1);
              expect(
                await cards.getByText('已内置', { exact: true }).count(),
              ).toBe(3);
              expect(
                await cards
                  .getByRole('button', { name: '已安装', exact: true })
                  .count(),
              ).toBe(6);
              expect(
                await cards
                  .getByRole('button', { name: '安装', exact: true })
                  .count(),
              ).toBe(27);
              const alpha = catalog.getByRole('article', {
                name: 'AlphaEar 股票基本面研究',
                exact: true,
              });
              const alphaDetailButton = alpha.getByRole('button', {
                name: '查看AlphaEar 股票基本面研究详情',
                exact: true,
              });
              await alpha
                .getByRole('button', { name: '安装', exact: true })
                .click();
              await page
                .getByRole('dialog', {
                  name: '安装AlphaEar 股票基本面研究',
                  exact: true,
                })
                .getByRole('button', { name: '确认安装', exact: true })
                .click();
              await page
                .getByRole('dialog', {
                  name: 'AlphaEar 股票基本面研究',
                  exact: true,
                })
                .getByRole('button', { name: '关闭', exact: true })
                .click();
              await alpha
                .getByRole('button', { name: '已安装', exact: true })
                .waitFor();
              await filters
                .getByRole('tab', { name: '已安装 10', exact: true })
                .waitFor();
              await alphaDetailButton.click();
              const alphaDetails = page
                .getByRole('dialog')
                .and(page.locator('[data-slot="workbench-dialog-content"]'));
              await alphaDetails
                .getByText('通用技能 · AllRice 官方 · 2.2.1', { exact: true })
                .waitFor();
              expect(
                await alphaDetails
                  .getByText('怎么操作', { exact: true })
                  .count(),
              ).toBe(0);
              expect(
                await alphaDetails
                  .getByText('正在确认当前对话可用性…', { exact: true })
                  .count(),
              ).toBe(0);
              const example = '对比两家美股公司的现金流质量';
              const exampleButton = alphaDetails.getByRole('button', {
                name: example,
                exact: true,
              });
              await exampleButton.locator('svg').waitFor();
              expect(
                await alphaDetails
                  .getByRole('button', { name: '核对 ADR 和普通股的估值口径' })
                  .count(),
              ).toBe(0);
              expect(
                await alphaDetails.evaluate(
                  (element) => element.getBoundingClientRect().width,
                ),
              ).toBe(560);
              await captureVocationalCatalog('general-skill-detail');
              await exampleButton.click();
              await alphaDetails
                .getByRole('alert')
                .getByText(/原输入已保留/)
                .waitFor();

              await alphaDetails
                .getByRole('button', { name: '/ 带入', exact: true })
                .click();
              await alphaDetails
                .getByText('当前会话的员工尚未启用此技能，启用后可带入。', {
                  exact: true,
                })
                .waitFor();
              const configure = alphaDetails.getByRole('switch', {
                name: '数据分析',
                exact: true,
              });
              expect(await configure.getAttribute('aria-checked')).toBe(
                'false',
              );
              await configure.click();
              await expect
                .poll(() => configure.getAttribute('aria-checked'))
                .toBe('true');
              await alphaDetails
                .getByRole('button', { name: '/ 带入', exact: true })
                .click();
              await alphaDetails
                .getByText('当前对话输入框已有内容或附件，请先清空后再带入。', {
                  exact: true,
                })
                .waitFor();

              // DSH does not submit examples. Return to the open chat, clear the
              // existing draft, then verify the example restores it verbatim.
              await alphaDetails
                .getByRole('button', { name: '关闭', exact: true })
                .click();
              await catalog
                .getByRole('button', { name: '返回聊天', exact: true })
                .click();
              expect(await draft.innerText()).toBe(original);
              await page.evaluate(() => window.__a6Observed!.clearDraft());
              const beforeSkillExamplePrompts = calls.filter(
                ({ method }) => method === 'session/prompt',
              ).length;
              await navigation.click();
              await alphaDetailButton.click();
              await exampleButton.click();
              await alphaDetails.waitFor({ state: 'hidden' });
              await catalog.waitFor({ state: 'hidden' });
              await expect.poll(() => draft.innerText()).toBe(example);
              expect(
                calls.filter(({ method }) => method === 'session/prompt'),
              ).toHaveLength(beforeSkillExamplePrompts);
              await page.evaluate(() => window.__a6Observed!.clearDraft());
              await navigation.click();
              await alphaDetailButton.click();
              const skillCatalogUrl = (url: URL) =>
                url.pathname.endsWith('/vocational-skills');
              const newerCatalog = async (route: Route) => {
                if (route.request().method() !== 'GET') return route.fallback();
                const response = await route.fetch();
                const latest = await response.json();
                for (const row of latest.official)
                  if (row.name === 'alphaear-stock') row.version = '99.0.0';
                await route.fulfill({ response, json: latest });
              };
              await page.route(skillCatalogUrl, newerCatalog);
              try {
                await alphaDetails
                  .getByRole('button', { name: '/ 带入', exact: true })
                  .click();
                await alphaDetails
                  .getByText('技能版本已变化，请核对详情后重新带入。', {
                    exact: true,
                  })
                  .waitFor();
              } finally {
                await page.unroute(skillCatalogUrl, newerCatalog);
              }
              await alphaDetails
                .getByRole('button', { name: '关闭', exact: true })
                .click();
              await catalog
                .getByRole('button', { name: '返回聊天', exact: true })
                .click();
              expect(await draft.textContent()).toBe('');
              await navigation.click();
              await alphaDetailButton.click();
              await alphaDetails
                .getByRole('button', { name: '/ 带入', exact: true })
                .click();
              await alphaDetails.waitFor({ state: 'hidden' });
              await catalog.waitFor({ state: 'hidden' });
              await expect
                .poll(async () => (await draft.innerText()).trim())
                .toBe('/alphaear-stock');
              expect(
                calls.filter(({ method }) => method === 'session/prompt'),
              ).toHaveLength(beforeSkillExamplePrompts);
              await draft.fill(original);
              await navigation.click();
              await alphaDetailButton.click();
              await alphaDetails
                .getByRole('button', { name: '卸载', exact: true })
                .click();
              await alphaDetails
                .getByRole('button', { name: '确认卸载', exact: true })
                .click();
              await alpha
                .getByRole('button', { name: '安装', exact: true })
                .waitFor();
              await filters
                .getByRole('tab', { name: '已安装 9', exact: true })
                .waitFor();
              const add = catalog.getByRole('button', {
                name: '添加技能',
                exact: true,
              });
              const dialog = page.getByRole('dialog');
              await add.click();
              await dialog
                .getByRole('tab', { name: '让员工创建', exact: true })
                .click();
              await dialog
                .getByRole('button', { name: '去创建', exact: true })
                .click();
              await catalog
                .getByText('当前对话有草稿或正在提交，原输入已保留。')
                .waitFor();
              await add.click();
              await dialog
                .getByRole('tab', { name: '上传技能包', exact: true })
                .click();
              const zip = await createFileArchive([
                {
                  path: 'SKILL.md',
                  bytes: Buffer.from(
                    '---\nname: catalog-weekly\ndescription: Prepare a weekly summary.\n---\nPrepare a weekly summary from the supplied work.\n',
                  ),
                },
              ]);
              const fileChooser = page.waitForEvent('filechooser');
              await dialog
                .getByRole('button', { name: '选择文件', exact: true })
                .click();
              await (
                await fileChooser
              ).setFiles({
                name: 'catalog-weekly.zip',
                mimeType: 'application/zip',
                buffer: Buffer.from(zip),
              });
              await dialog
                .getByRole('button', { name: '确认添加', exact: true })
                .click();
              await dialog
                .getByRole('button', { name: '完成', exact: true })
                .click();
              await dialog.waitFor({ state: 'hidden' });
              const skill = catalog.getByRole('article', {
                name: 'catalog-weekly',
                exact: true,
              });
              const skillInstalled = skill.getByRole('button', {
                name: '已安装',
                exact: true,
              });
              await skillInstalled.waitFor();
              expect(
                await db`select enabled from allrice_personal_skill_bindings`,
              ).toEqual([]);
              const typeTabs = catalog.getByRole('tablist', {
                name: '职业技能类型',
              });
              await typeTabs.getByRole('tab', { name: /^员工启停 /u }).click();
              const employeeList = catalog.getByRole('tablist', {
                name: '员工列表',
              });
              const planner = employeeList.getByRole('tab', {
                name: /^产品策划 /,
              });
              if ((await planner.getAttribute('aria-selected')) !== 'true')
                await planner.click();
              const plannerCard = catalog.getByRole('region', {
                name: '产品策划',
                exact: true,
              });
              await plannerCard
                .getByRole('listitem')
                .getByText('catalog-weekly', { exact: true })
                .waitFor();
              await plannerCard
                .getByRole('switch', {
                  name: '产品策划 · catalog-weekly',
                  exact: true,
                })
                .waitFor();
              await typeTabs.getByRole('tab', { name: /^通用技能 /u }).click();
              await captureVocationalCatalog('vocational');
              await skill
                .getByRole('button', {
                  name: '查看catalog-weekly详情',
                  exact: true,
                })
                .click();
              const employeeChoice = dialog.getByRole('switch', {
                name: '数据分析',
                exact: true,
              });
              expect(await employeeChoice.getAttribute('aria-checked')).toBe(
                'false',
              );
              await employeeChoice.click();
              await expect
                .poll(() => employeeChoice.getAttribute('aria-checked'))
                .toBe('true');
              await dialog
                .getByRole('button', { name: '卸载', exact: true })
                .waitFor();
              await dialog
                .getByRole('button', { name: '卸载', exact: true })
                .click();
              await dialog
                .getByRole('button', { name: '确认卸载', exact: true })
                .click();
              await skill
                .getByRole('button', { name: '安装', exact: true })
                .click();
              await page
                .getByRole('dialog', {
                  name: '安装catalog-weekly',
                  exact: true,
                })
                .getByRole('button', { name: '确认安装', exact: true })
                .click();
              await page
                .getByRole('dialog', { name: 'catalog-weekly', exact: true })
                .getByRole('button', { name: '关闭', exact: true })
                .click();
              await skillInstalled.waitFor();
              expect(
                await db`select id from allrice_chat_sessions order by id`,
              ).toEqual(before);
              await catalog
                .getByRole('tab', { name: /^通用技能(?: \d+)?$/u })
                .click();
              await brandTopic
                .getByRole('button', { name: '安装', exact: true })
                .waitFor();
              expect(await brandTopic.count()).toBe(1);
              await captureVocationalCatalog('brand-topic');
              await brandTitle.click();
              const brandDetails = page.getByRole('dialog', {
                name: '品牌选题',
                exact: true,
              });
              await expect
                .poll(() => brandDetails.getByRole('listitem').count())
                .toBe(6);
              expect(
                await brandDetails
                  .getByText('需要你确认', { exact: true })
                  .count(),
              ).toBe(2);
              const exampleTask =
                '根据这份产品资料，为公众号给我三个选题，分别说明适合的读者。';
              const useBrandExample = brandDetails.getByRole('button', {
                name: exampleTask,
                exact: true,
              });
              await useBrandExample.click();
              const brandInstall = page.getByRole('dialog', {
                name: '安装品牌选题',
              });
              await brandInstall
                .getByRole('button', { name: '查看详情', exact: true })
                .click();
              await brandDetails
                .getByRole('button', { name: '/ 带入', exact: true })
                .waitFor();
              expect(
                await brandDetails
                  .getByText('待填入：', { exact: false })
                  .count(),
              ).toBe(0);
              await useBrandExample.click();
              await brandInstall
                .getByRole('button', { name: '确认安装', exact: true })
                .click();
              await page
                .getByRole('region', { name: '职业技能', includeHidden: true })
                .getByRole('article', {
                  name: '品牌选题',
                  exact: true,
                  includeHidden: true,
                })
                .getByRole('button', {
                  name: '已安装',
                  exact: true,
                  includeHidden: true,
                })
                .waitFor();
              await brandDetails
                .getByText(`待填入：${exampleTask}`, { exact: false })
                .waitFor();
              const brandToggle = brandDetails.getByRole('switch', {
                name: '产品策划',
                exact: true,
              });
              const dataEmployee = brandDetails.getByRole('switch', {
                name: '数据分析',
                exact: true,
              });
              const allBrandEmployees = brandDetails.getByRole('checkbox', {
                name: '全选',
                exact: true,
              });
              expect(await brandToggle.getAttribute('aria-checked')).toBe(
                'false',
              );
              expect(await dataEmployee.getAttribute('aria-checked')).toBe(
                'false',
              );
              let droppedBrandReceipt = false;
              await page.route(
                (url) => url.pathname.endsWith('/vocational-skills'),
                async (route) => {
                  if (
                    droppedBrandReceipt ||
                    route.request().method() !== 'POST'
                  )
                    return route.fallback();
                  droppedBrandReceipt = true;
                  const reply = await route.fetch();
                  await route.fulfill(
                    reply.ok() ? { status: 503 } : { response: reply },
                  );
                },
              );
              await allBrandEmployees.click();
              await brandDetails
                .getByRole('button', { name: '核对上次操作', exact: true })
                .click();
              await expect.poll(() => allBrandEmployees.isChecked()).toBe(true);
              await brandDetails
                .getByRole('button', { name: '填入草稿', exact: true })
                .waitFor();
              await captureVocationalCatalog('brand-topic-details');
              await brandDetails
                .getByRole('button', { name: '关闭', exact: true })
                .click();

              await typeTabs.getByRole('tab', { name: /^员工启停 /u }).click();
              const analystTab = employeeList.getByRole('tab', {
                name: /^数据分析 /,
              });
              await analystTab.click();
              expect(await analystTab.getAttribute('aria-selected')).toBe(
                'true',
              );
              const employeePanel = catalog.getByRole('region', {
                name: '数据分析',
                exact: true,
              });
              const groups = (name: string) =>
                employeePanel.getByRole('region', { name, exact: true });
              await groups('通用技能')
                .getByRole('switch', {
                  name: '数据分析 · 品牌选题',
                  exact: true,
                })
                .waitFor();
              await groups('通用技能')
                .getByText('文档共创', { exact: true })
                .waitFor();
              expect(
                await groups('应用插件')
                  .getByRole('switch', {
                    name: '数据分析 · 团队协作',
                    exact: true,
                  })
                  .count(),
              ).toBe(0);
              await expect
                .poll(() => employeePanel.innerText())
                .toMatch(/ · 插件 2/u);
              await captureVocationalCatalog('employee-controls');
              const pluginGroupToggle = groups('应用插件').getByRole('button', {
                name: /^应用插件 /,
              });
              await pluginGroupToggle.click();
              expect(
                await pluginGroupToggle.getAttribute('aria-expanded'),
              ).toBe('false');
              expect(await groups('应用插件').getByRole('switch').count()).toBe(
                0,
              );
              await pluginGroupToggle.click();
              expect(
                await pluginGroupToggle.getAttribute('aria-expanded'),
              ).toBe('true');
              await planner.click();
              await plannerCard
                .getByRole('region', { name: '应用插件', exact: true })
                .waitFor();
              await typeTabs
                .getByRole('tab', { name: '应用插件 3', exact: true })
                .click();
              await expectPluginCardLayout(catalog, ['已安装', '已安装']);
              await captureVocationalCatalog('plugins-enabled');

              await skillsTab.click();
              await brandTitle.click();
              expect(await brandToggle.getAttribute('aria-checked')).toBe(
                'true',
              );
              expect(await dataEmployee.getAttribute('aria-checked')).toBe(
                'true',
              );
              await allBrandEmployees.click();
              await expect
                .poll(() => brandToggle.getAttribute('aria-checked'))
                .toBe('false');
              expect(await dataEmployee.getAttribute('aria-checked')).toBe(
                'false',
              );
              await brandDetails
                .getByRole('button', { name: '关闭', exact: true })
                .click();
              await brandDetails.waitFor({ state: 'hidden' });
              await catalog
                .getByRole('tab', { name: /^应用插件(?: \d+)?$/u })
                .click();
              await catalog
                .getByRole('article', { name: '品牌自媒体', exact: true })
                .getByRole('button', {
                  name: '查看品牌自媒体详情',
                  exact: true,
                })
                .click();
              await page
                .getByRole('dialog', { name: '品牌自媒体', exact: true })
                .getByRole('button', { name: '打开面板', exact: true })
                .click();
            },
            async capture(state) {
              lastBrandCheckpoint = state;
              if (!brandArtifacts) return;
              for (const width of [1440, 390]) {
                await page.setViewportSize({
                  width,
                  height: width === 1440 ? 900 : 844,
                });
                for (const theme of ['light', 'dark'] as const) {
                  await page.evaluate(
                    (theme) => window.__a6Observed!.setTheme(theme),
                    theme,
                  );
                  await page.waitForFunction(
                    (dark) =>
                      document.body.hasAttribute('data-ds-dark-theme') === dark,
                    theme === 'dark',
                  );
                  await page.evaluate(() => document.fonts.ready);
                  expect(
                    await page.evaluate(
                      () => document.documentElement.scrollWidth,
                    ),
                  ).toBe(width);
                  if (state === 'employee-controls') {
                    const shelf = page.getByRole('region', {
                      name: '职业技能',
                      exact: true,
                    });
                    const employeeList = shelf.getByRole('tablist', {
                      name: '员工列表',
                    });
                    const first = employeeList.getByRole('tab', {
                      name: /^产品策划 /u,
                    });
                    const second = employeeList.getByRole('tab', {
                      name: /^数据分析 /u,
                    });
                    const panel = shelf.getByRole('region', {
                      name: '数据分析',
                      exact: true,
                    });
                    await expect
                      .poll(async () => {
                        const a = await first.boundingBox();
                        const b = await second.boundingBox();
                        const list = await employeeList.boundingBox();
                        const detail = await panel.boundingBox();
                        if (!a || !b || !list || !detail) return 'hidden';
                        if (
                          Math.abs(a.x - b.x) < 1 &&
                          b.y >= a.y + a.height &&
                          detail.x >= list.x + list.width
                        )
                          return 'two panes';
                        if (
                          Math.abs(a.y - b.y) < 1 &&
                          b.x >= a.x + a.width &&
                          detail.y >= list.y + list.height
                        )
                          return 'stacked';
                        return 'misaligned';
                      })
                      .toBe(width === 1440 ? 'two panes' : 'stacked');
                  }
                  if (state === 'vocational') {
                    const nav = page.getByRole('button', {
                      name: '职业技能',
                      exact: true,
                    });
                    expect(
                      (await nav.locator('svg').boundingBox())?.width,
                    ).toBeGreaterThanOrEqual(16);
                    const tabs = page.getByRole('tablist', {
                      name: '职业技能类型',
                    });
                    expect(
                      await tabs
                        .getByRole('tab')
                        .evaluateAll((items) =>
                          items.every(
                            (item) =>
                              item.scrollWidth <= item.clientWidth + 1 &&
                              item.scrollHeight <= item.clientHeight + 1,
                          ),
                        ),
                    ).toBe(true);
                  }
                  await page.screenshot({
                    animations: 'disabled',
                    path: join(
                      brandArtifacts,
                      state + '-' + width + '-' + theme + '.png',
                    ),
                  });
                }
              }
              await page.setViewportSize({ width: 1440, height: 900 });
              await page.evaluate(() => window.__a6Observed!.setTheme('light'));
            },
            async revoke() {
              const [binding] =
                await db`select revision from allrice_employee_module_bindings
                where organization_id=${organizationId} and workspace_id=${workspaceId}
                  and owner_id=${viewerId} and instance_id=${pendingB.employeeInstanceId}
                  and module_id=${brandMediaRelease.moduleId} and revoked_at is null`;
              if (!binding) throw Error('Missing active BrandMedia binding');
              const result = await page.request.post(
                origin +
                  '/api/v1/d-entry/panels/' +
                  pendingB.employeeInstanceId +
                  '/modules?workspaceId=' +
                  workspaceId,
                {
                  headers: { origin, 'x-allrice-expected-viewer-id': viewerId },
                  data: {
                    workspaceId,
                    instanceId: pendingB.employeeInstanceId,
                    release: brandMediaRelease,
                    requestId: randomUUID(),
                    expectedRevision: binding.revision,
                    enabled: false,
                  },
                },
              );
              expect(result.status(), await result.text()).toBe(200);
              expect(await result.json()).toMatchObject({
                binding: { revision: binding.revision + 1 },
              });
            },
          })
            .catch(async (cause: unknown) => {
              throw Error(
                JSON.stringify({
                  browser: browser?.version(),
                  lastBrandCheckpoint,
                  native: await page.evaluate(() =>
                    window.__a6Observed?.inspect(),
                  ),
                  ui: await page.locator('body').ariaSnapshot(),
                  exchanges,
                  consoleErrors,
                  errors,
                }),
                { cause },
              );
            })
            .finally(() => observeWriteGate.mockRestore());
          expect(brandAiWriteGates.length).toBeGreaterThan(0);
          expect(brandAiWriteGates).not.toContain(false);
          await aiRunner.close();
          brandAi = undefined;
          await enterprise.revoke();
          expect(sockets).toEqual(['/api/v1/d-entry/account-mux']);
          expect(await page.locator('iframe').count()).toBe(0);
          expect(wire).toBeDefined();
          const reconnectEditor = editor(roots[1]!);
          const reconnectSidebar = await recordAutomationSidebar(page);
          await reconnectEditor.focus();
          authorityStatus = 503;
          holdReconnect = true;
          directory.revision++;
          const firstWire = wire;
          firstWire?.close(1011);
          const reconnectNotice = page.locator(
            '[data-allrice-account-reconnect-status="notice"]',
          );
          const nativeReconnect = page.getByRole('button', {
            name: '连接中断，正在重试，点击立即重连',
          });
          await nativeReconnect.waitFor();
          expect(await nativeReconnect.innerText()).toContain('重新连接中');
          expect(await reconnectNotice.count()).toBe(0);
          expect(await reconnectEditor.isVisible()).toBe(true);
          expect(
            await reconnectEditor.evaluate(
              (node) =>
                document.activeElement === node && !node.closest('[inert]'),
            ),
          ).toBe(true);
          allowReconnect.resolve();
          await vi.waitFor(() => {
            expect(wire).not.toBe(firstWire);
            expect(wire?.readyState).toBe(1);
          });
          await reconnectEditor.waitFor();
          await nativeReconnect.waitFor({ state: 'hidden' });
          await page.waitForFunction((prior) => {
            const current = window.__a6Observed?.generation();
            return current != null && current !== prior;
          }, initialGeneration);
          await page.waitForFunction(
            ({ threadId, nativeSessionId }) =>
              window.__a6Observed?.inspectSidebar(threadId, nativeSessionId)
                .schedule?.settled,
            pendingB,
          );
          await reconnectSidebar();
          expect(await reconnectNotice.count()).toBe(0);
          expect(sockets).toHaveLength(2);
          expect(browserEventFrames).toHaveLength(2);
          expect(browserEventFrames).toEqual(nativeEventFrames);
          expect(browserEventFrames[1]).not.toEqual(browserEventFrames[0]);
          await expectAccountSurfaceLight(page);
          // The native rename shortcut depends on the session-list projection.
          // The transcript can show the first completed turn before it updates.
          await writeFile(join(host.root, 'fixture-plugin', 'release-b'), '');
          await sendNativeRpc(
            {
              kind: 'page',
              scopeId: 'seed-conversation',
              endpoint: 'session/prompt',
              args: {
                request: {
                  sessionId: pendingB.nativeSessionId,
                  requestId: randomUUID(),
                  mode: 'queue',
                  content: [{ type: 'text', text: '已开始的会话' }],
                },
              },
            },
            active,
          );
          await page.getByText(/A6-b-complete/).waitFor();
          await guide.waitFor({ state: 'hidden' });
          await page.waitForFunction(
            ({ threadId, nativeSessionId }) =>
              window.__a6Observed?.inspectSidebar(threadId, nativeSessionId)
                .native?.blank === false,
            {
              threadId: pendingB.threadId,
              nativeSessionId: pendingB.nativeSessionId,
            },
          );
          await reconnectEditor.focus();
          const renamedTitle = '账号工作台改名验收';
          await renameAccountSessionFromConversation(page, renamedTitle);
          await expect(
            db`select title from allrice_chat_sessions where id=${pendingB.threadId}`,
          ).resolves.toEqual([{ title: renamedTitle }]);
          authorityStatus = 200;
          holdReconnect = false;
          phase = 'refresh';
          const themeEvidenceLabel = process.env.ALLRICE_RUN_THEME_ARTIFACTS;
          const themeArtifacts = themeEvidenceLabel
            ? await createBrowserArtifacts(
                join(process.env.HOME!, '..', 'evidence', themeEvidenceLabel),
              )
            : undefined;
          await expectStableLightReload(
            page,
            editor(roots[1]!),
            themeArtifacts,
          );
          await chooseAccountAppearance(page, '深色');
          await page.emulateMedia({ colorScheme: 'light' });
          const commit = { waitUntil: 'commit', timeout: 10_000 } as const;
          await expectAccountBootLoading(
            page,
            () => page.reload(commit),
            editor(roots[1]!),
            'dark',
            themeArtifacts,
          );
          await chooseAccountAppearance(page, '浅色');
          await page.emulateMedia({ colorScheme: 'dark' });
          const canvas = await browser.newPage();
          try {
            for (const [preference, scheme, color] of [
              ['dark', 'light', 'rgb(20, 20, 20)'],
              ['system', 'dark', 'rgb(20, 20, 20)'],
              ['system', 'light', 'rgb(255, 255, 255)'],
            ] as const) {
              await canvas.emulateMedia({ colorScheme: scheme });
              const boot = accountWorkbenchAppearanceMarkup(
                preference,
                viewerId,
              );
              await canvas.setContent(
                `<!doctype html><html${boot.root}><head>${boot.head}<style>body{background:var(--dsw-alias-bg-base,#fff)}</style>${boot.canvas}${accountWorkbenchLoading.styles}</head><body${boot.body}>${boot.beforeApp}<div id="app"></div>${accountWorkbenchLoading.overlay}</body></html>`,
              );
              const backgroundColors = () =>
                canvas
                  .locator('#allrice-workbench-loading')
                  .evaluate((overlay) => [
                    getComputedStyle(document.body).backgroundColor,
                    getComputedStyle(overlay).backgroundColor,
                  ]);
              expect(await backgroundColors()).toEqual([color, color]);
              if (preference === 'system') {
                const next = scheme === 'dark' ? 'light' : 'dark';
                await canvas.emulateMedia({ colorScheme: next });
                const expected =
                  next === 'dark' ? 'rgb(20, 20, 20)' : 'rgb(255, 255, 255)';
                expect(await backgroundColors()).toEqual([expected, expected]);
              }
            }
            await expectFailedAccountEntryModule(canvas);
          } finally {
            await canvas.close();
          }
          const workbenchUrl = page.url();
          phase = 'appearance-cold-wait';
          await page.reload();
          await page
            .getByRole('status')
            .filter({ hasText: '正在打开工作台' })
            .waitFor();
          expect(new URL(page.url()).pathname).toBe('/');
          expect(await page.locator('html').getAttribute('data-theme')).toBe(
            'light',
          );
          expect(
            await page.evaluate(
              (key) => localStorage.getItem(key),
              deviceAppearanceKey,
            ),
          ).toBeNull();
          await expectAccountSurfaceLight(page);
          expect(
            await page.evaluate(() =>
              Reflect.get(window, 'accountThemeDarkMarks'),
            ),
          ).toEqual([]);
          phase = 'appearance-cold-resume';
          await expectAccountBootLoading(
            page,
            () => page.goto(workbenchUrl, commit),
            editor(roots[1]!),
            'light',
          );
          await expectAccountSurfaceLight(page);
          expect(
            await page.evaluate(() =>
              Reflect.get(window, 'accountThemeDarkMarks'),
            ),
          ).toEqual([]);
          if (themeArtifacts)
            console.info(
              'Account appearance Chromium evidence:',
              themeArtifacts,
              browser.version(),
            );
          await expectRenamedAccountSession(page, renamedTitle);
          expect(await composerTeam.count()).toBe(0);
          await nativeTeam.waitFor();
          expect(
            await db`select
              count(*) filter (where marker.resource_id is null and s.thread_id<>all(${fill}::uuid[]))::int as visible,
              count(*) filter (where marker.resource_id is null and s.thread_id=any(${fill}::uuid[]))::int as archived_fixture,
              count(*) filter (where marker.resource_id is not null)::int as brand_media
              from allrice_d_entry_employee_sessions s
              left join lateral (
                select a.resource_id from allrice_audit_events a
                where a.resource_id=s.thread_id and a.organization_id=s.organization_id
                  and a.workspace_id=s.workspace_id and a.actor_id=s.person_id
                  and a.resource_type='chat_session' and a.action='session.brand_media.prepare'
                limit 1
              ) marker on true where s.person_id=${viewerId}`,
          ).toEqual([
            { visible: 3, archived_fixture: fill.length, brand_media: 5 },
          ]);
          expect(await guestSessions()).toEqual(originalGuestSessions);
          // Exercise actual origin-storage denial in the top-level account
          // document. This does not model a particular browser extension.
          await page.addInitScript(() => {
            let blocked = true;
            window.addEventListener(
              'a8-allow-origin-storage',
              () => {
                blocked = false;
              },
              { once: true },
            );
            for (const key of ['localStorage', 'sessionStorage'] as const) {
              const original = window[key];
              Object.defineProperty(window, key, {
                configurable: true,
                get() {
                  if (blocked)
                    throw new DOMException(
                      'Storage is unavailable',
                      'SecurityError',
                    );
                  return original;
                },
              });
            }
          });
          phase = 'storage-denied';
          await page.reload();
          await editor(roots[1]!).waitFor();
          await vi.waitFor(() =>
            expect(calls).toContainEqual(
              expect.objectContaining({
                phase: 'storage-denied',
                method: 'allrice-delegation/access',
                status: 200,
              }),
            ),
          );
          const beforeNew = await guestSessions();
          expect(beforeNew).toEqual(originalGuestSessions);
          const firstEmployeeDraft = '切换员工时保留的未发送输入';
          const oldTeamReply = Promise.withResolvers<PlaywrightRequest>();
          void oldTeamReply.promise.catch(() => {});
          const releaseOldRead = Promise.withResolvers<void>();
          const oldReadReleased = Promise.withResolvers<void>();
          let holdingOldRead = false;
          const holdOldTeamRead = async (route: Route) => {
            const request = route.request();
            if (holdingOldRead || request.method() !== 'POST')
              return route.fallback();
            const { endpoint, envelope } = request.postDataJSON();
            if (
              endpoint !== 'allrice-delegation/access' ||
              JSON.parse(envelope).payload.args.sessionId !==
                roots[0]!.nativeSessionId
            )
              return route.fallback();
            holdingOldRead = true;
            try {
              const response = await route.fetch();
              expect(response.status()).toBe(200);
              expect(await response.json()).toMatchObject({
                result: { ok: true, value: { epoch: expect.any(String) } },
              });
              oldTeamReply.resolve(request);
              await releaseOldRead.promise;
              await route.fulfill({ response }).catch(() => {});
            } catch (error) {
              oldTeamReply.reject(error);
              await route.abort().catch(() => {});
            } finally {
              oldReadReleased.resolve();
            }
          };
          await page.route(teamRpcUrl, holdOldTeamRead);
          let teamReadFields: { endpoint: string; envelope: string };
          try {
            await clickSidebarSession(/^产品策划$/, threadId);
            await editor(roots[0]!).waitFor();
            await guide.locator('[data-guide-pages="2"]').waitFor();
            expect(await composerTeam.count()).toBe(0);
            // Keep a real in-memory draft while the exact root read is held.
            await editor(roots[0]!).fill(firstEmployeeDraft);
            const oldRequest = await waitForAccountFixture(
              'the first Team access reply for the selected employee',
              whileFixtureOpen(oldTeamReply.promise),
            );
            teamReadFields = oldRequest.postDataJSON();
            const stale = page.waitForEvent('requestfailed', {
              predicate: (request) => request === oldRequest,
              timeout: 7_000,
            });
            void stale.catch(() => {});
            await page.evaluate(() => history.back());
            await editor(roots[1]!).waitFor();
            releaseOldRead.resolve();
            await oldReadReleased.promise;
            expect((await stale).failure()?.errorText).toBe('net::ERR_ABORTED');
          } finally {
            releaseOldRead.resolve();
            await page.unroute(teamRpcUrl, holdOldTeamRead);
          }
          await sessionRow(threadId).click();
          await editor(roots[0]!).waitFor();
          expect(await editor(roots[0]!).innerText()).toBe(firstEmployeeDraft);
          const currentTeam = await page.evaluate(async (sessionId) => {
            const workbench = window.__ALLRICE_ACCOUNT_WORKBENCH__;
            const root = workbench
              ?.getDirectory()
              ?.roots.find(
                ({ target }) => target.nativeSessionId === sessionId,
              );
            if (!workbench?.readTeamAccess || !root)
              throw Error('Missing the current Team access owner');
            const access = await workbench.readTeamAccess(
              root.target,
              AbortSignal.timeout(7_000),
            );
            return { access, accountId: workbench.accountId };
          }, roots[0]!.nativeSessionId);
          expect(currentTeam.access).toEqual({ epoch: expect.any(String) });
          const staleTeamReceipt = {
            phase: 'stale-team-root',
            method: 'allrice-delegation/access',
            status: 404,
            details: { sessionId: roots[1]!.nativeSessionId },
          };
          phase = staleTeamReceipt.phase;
          const retiredMessage = JSON.parse(teamReadFields.envelope);
          const retired = await page.request.post(teamRpcUrl, {
            data: {
              ...teamReadFields,
              accountId: currentTeam.accountId,
              envelope: JSON.stringify({
                ...retiredMessage,
                rpcId: randomUUID(),
                payload: { args: { sessionId: roots[1]!.nativeSessionId } },
              }),
            },
          });
          expect(retired.status()).toBe(staleTeamReceipt.status);
          phase = 'storage-denied';
          await clickSidebarSession(/^数据分析$/, pendingB.threadId);
          await editor(pendingB).waitFor();

          // Seed an authorized empty session independently of automation. It
          // exercises a slow saved-root open and the genuine native Hero.
          const originalRoot = directory.roots.find(
            (root) => root.threadId === threadId,
          )!;
          const created = await addFixtureRoot(
            originalRoot,
            async () =>
              (
                await createChatSession(
                  context,
                  {
                    workspaceId,
                    employeeInstanceId,
                    title: dEntryNewSessionTitle,
                  },
                  { executionGeneration: '4.0' },
                )
              ).id,
          );
          if (!publishFixtureDirectory)
            throw Error('Missing account mux publisher');
          // Keep the row in the sidebar while the Host still needs to admit
          // its root, even if the native catalog has already seen the session.
          unlistedThread = created.threadId;
          await publishFixtureDirectory(browserDirectory());
          await page.waitForFunction(
            ({ id, title }) => {
              const directory =
                window.__ALLRICE_ACCOUNT_WORKBENCH__?.getDirectory();
              return (
                directory?.workspace.sessions.some(
                  (row) => row.id === id && row.title === title,
                ) &&
                !directory.roots.some((root) => root.target.threadId === id)
              );
            },
            { id: created.threadId, title: unloadedTitle },
          );

          const selections: (z.infer<typeof accountSelectSchema> & {
            timingId?: string;
          })[] = [];
          const selectPath = '/api/v1/d-entry/account/select';
          const selectUrl = origin + selectPath;
          const isSavedSelection = (request: PlaywrightRequest) =>
            request.method() === 'POST' &&
            request.url() === selectUrl &&
            request.postDataJSON()?.selection?.threadId === created.threadId;
          const focusDispatched = Promise.withResolvers<void>();
          const firstAcknowledged = Promise.withResolvers<number>();
          const rechecked = Promise.withResolvers<number>();
          const releaseRecheck = Promise.withResolvers<void>();
          void firstAcknowledged.promise.catch(() => {});
          void rechecked.promise.catch(() => {});
          const holdSelection = async (route: Route) => {
            if (!isSavedSelection(route.request())) return route.fallback();
            const first = selections.length === 0;
            selections.push(route.request().postDataJSON());
            try {
              const reply = await route.fetch();
              if (!reply.ok())
                throw Error(
                  `Fixture saved selection failed ${reply.status()} ${await reply.text()}`,
                );
              if (first) {
                const { directory } = accountSelectReceiptSchema.parse(
                  await reply.json(),
                );
                firstAcknowledged.resolve(directory.revision);
                await Promise.all([delay(2_200), focusDispatched.promise]);
              } else {
                rechecked.resolve(reply.status());
                await releaseRecheck.promise;
              }
              await route.fulfill({ response: reply });
            } catch (error) {
              (first ? firstAcknowledged : rechecked).reject(error);
              await route.abort().catch(() => {});
            }
          };
          await page.route(selectUrl, holdSelection);
          const selectionReceipt = page.waitForResponse((reply) =>
            isSavedSelection(reply.request()),
          );
          void selectionReceipt.catch(() => {});
          await page.evaluate(
            ({ selectPath, threadId }) => {
              const original = window.fetch;
              const events: SlowSelectionEvent[] = [];
              let selections = 0;
              let committedSessionId: string | undefined;
              window.__a6SelectionRpc = window
                .__a6Observed!.nextSelectionRpc(false)
                .then((receipt) => {
                  committedSessionId = receipt.nativeSessionId;
                  events.push({ kind: 'commit', threadId: receipt.threadId });
                  return receipt;
                });
              const firstComposerPaint: NonNullable<
                Window['__a6SlowSelection']
              >['firstComposerPaint'] = {};
              function paint() {
                for (const editor of document.querySelectorAll(
                  '[data-conversation-session] [data-composer-input][contenteditable="true"]',
                )) {
                  if (!editor.checkVisibility({ visibilityProperty: true }))
                    continue;
                  const pane = editor.closest('[data-conversation-session]')!;
                  const id = pane.getAttribute('data-conversation-session')!;
                  if (firstComposerPaint[id]) continue;
                  const toggle = pane.querySelector(
                    '[role="switch"][aria-label="当前会话的团队协作"]',
                  );
                  firstComposerPaint[id] = {
                    checked: toggle?.getAttribute('aria-checked') ?? null,
                    disabled: toggle?.matches(':disabled') ?? false,
                  };
                }
                frame = requestAnimationFrame(paint);
              }
              let frame = requestAnimationFrame(paint);
              window.__a6SlowSelection = {
                events,
                firstComposerPaint,
                restore() {
                  cancelAnimationFrame(frame);
                  window.fetch = original;
                  delete window.__a6SlowSelection;
                },
              };
              window.fetch = async (input, init) => {
                if (input === selectPath && typeof init?.body === 'string') {
                  if (JSON.parse(init.body).selection?.threadId === threadId) {
                    const kind =
                      ++selections === 1
                        ? 'select-response'
                        : 'recheck-response';
                    const reply = await original(input, init);
                    events.push({
                      kind,
                      status: reply.status,
                    });
                    return reply;
                  }
                }
                if (
                  selections > 0 &&
                  input === '/api/v1/d-entry/account/rpc' &&
                  typeof init?.body === 'string'
                ) {
                  const { endpoint, envelope } = JSON.parse(init.body);
                  if (endpoint === 'allrice-delegation/access') {
                    const nativeSessionId =
                      JSON.parse(envelope).payload.args.sessionId;
                    const afterCommit = nativeSessionId === committedSessionId;
                    events.push({ kind: 'read', nativeSessionId });
                    const reply = await original(input, init);
                    events.push({
                      kind: 'read-response',
                      status: reply.status,
                    });
                    // Record the confirmed access read after selection commits.
                    if (afterCommit && reply.ok) window.fetch = original;
                    return reply;
                  }
                }
                return original(input, init);
              };
            },
            { selectPath, threadId: created.threadId },
          );
          phase = 'saved-blank';
          await page.evaluate(recordGuidePaints);
          const heldGuideRefresh = holdGuideDirectory(
            employeeInstanceId,
            'brand-installation',
          );
          const guideReads: string[] = [];
          const recordNewGuideRead = (request: { url(): string }) => {
            const url = new URL(request.url());
            if (
              url.pathname ===
                `/api/v1/employee-instances/${employeeInstanceId}/modules` &&
              url.searchParams.get('view') === 'vocational' &&
              url.searchParams.has('employeeId')
            )
              guideReads.push(url.pathname);
          };
          page.on('request', recordNewGuideRead);
          const originalViewport = page.viewportSize()!;
          const widthPreference = 'dsh.conversation.contentWidth';
          const originalWidthPreference = await page.evaluate((key) => {
            const previous = localStorage.getItem(key);
            localStorage.setItem(key, '1000');
            return previous;
          }, widthPreference);
          const wideViewport = { ...originalViewport, width: 1700 };
          const compactViewport = { ...originalViewport, width: 1000 };
          await page.setViewportSize(wideViewport);
          await page.waitForFunction((id) => {
            const content = document.querySelector(
              `[data-conversation-content][data-conversation-session="${id}"]`,
            );
            if (!content) return false;
            const width = parseFloat(
              getComputedStyle(content).getPropertyValue(
                '--dsh-chat-user-width',
              ),
            );
            return width === 1000;
          }, pendingB.nativeSessionId);
          const previousBottom = await composerBottom(page);
          const previousUrl = page.url();
          const createsBeforeSaved = explicitCreates.length;
          const newSessionFrames = await recordComposerFrames(page);
          const releaseTeamRead = Promise.withResolvers<void>();
          try {
            await clickSidebarSession(/^产品策划$/, created.threadId);
            const receiptRevision = await waitForAccountFixture(
              'saved blank selection',
              firstAcknowledged.promise,
            );
            expect(explicitCreates).toHaveLength(createsBeforeSaved);
            holdTeamRenewal = {
              until: releaseTeamRead.promise,
              sessionId: created.nativeSessionId,
            };
            // A newer mux projection overtakes the receipt. Require a second
            // authorization for the exact root before the Composer can mount.
            expect(directory.revision).toBeGreaterThanOrEqual(receiptRevision);
            const racedRevision = ++directory.revision;
            const racedTitle = '等待根复核的会话';
            const raced = browserDirectory(created.threadId);
            await publishFixtureDirectory({
              ...raced,
              workspace: {
                ...raced.workspace,
                sessions: raced.workspace.sessions.map((row) =>
                  row.id === created.threadId
                    ? { ...row, title: racedTitle }
                    : row,
                ),
              },
            });
            // Wait for the changed title before releasing the older HTTP reply.
            await page.waitForFunction(
              ({ id, title }) =>
                window.__ALLRICE_ACCOUNT_WORKBENCH__
                  ?.getDirectory()
                  ?.workspace.sessions.some(
                    (row) => row.id === id && row.title === title,
                  ),
              { id: created.threadId, title: racedTitle },
            );
            expect(racedRevision).toBeGreaterThan(receiptRevision);
            expect(page.url()).toBe(previousUrl);
            expect(await editor(created).count()).toBe(0);
            await page.evaluate(() => {
              window.dispatchEvent(new Event('focus'));
              window.__a6SlowSelection!.events.push({ kind: 'focus' });
            });
            focusDispatched.resolve();
            const reply = await selectionReceipt;
            expect(reply.status()).toBe(200);
            expect(await reply.json()).toMatchObject({
              threadId: created.threadId,
            });
            expect(
              await waitForAccountFixture(
                'saved blank recheck',
                rechecked.promise,
              ),
            ).toBe(200);
            expect(page.url()).toBe(previousUrl);
            expect(await editor(created).count()).toBe(0);
            releaseRecheck.resolve();
            await editor(created).waitFor();
            expect(await editor(created).isEditable()).toBe(true);
            await waitForThreadAddress(created.threadId);
            await page.evaluate(
              ({ key, previous }) => {
                if (previous === null) localStorage.removeItem(key);
                else localStorage.setItem(key, previous);
              },
              { key: widthPreference, previous: originalWidthPreference },
            );
            await page.setViewportSize(originalViewport);
            // A delayed grant may not render a control on the new root.
            await expect
              .poll(() =>
                page.evaluate(
                  (id) =>
                    String(
                      window.__a6SlowSelection!.firstComposerPaint[id]?.checked,
                    ),
                  created.nativeSessionId,
                ),
              )
              .toBe('null');
            expect(await nativeTeam.count()).toBe(0);
            if (pluginEvidence)
              await page.screenshot({
                path: join(pluginEvidence, 'team-employee-new-first-paint.png'),
                animations: 'disabled',
              });
            holdTeamRenewal = undefined;
            releaseTeamRead.resolve();
            await guide.locator('[data-guide-pages="2"]').waitFor();
            // A grant invalidation can refresh the shelf while the new view
            // mounts. The warm guide must render before that read resolves.
            expect(guideReads.length).toBeLessThanOrEqual(1);
            expect(
              (await collectGuidePaints(page, created.nativeSessionId)).home,
            ).toEqual([doubleGuide]);
            const frames = await newSessionFrames();
            const newFrames = frames.filter(
              (frame) => frame.sessionId === created.nativeSessionId,
            );
            expect(newFrames[0]).toMatchObject({
              phase: 'hero',
            });
            expect(newFrames.at(-1)).toMatchObject({
              phase: 'hero',
              hasGuide: true,
            });
            await verifyComposerFrames(
              frames,
              previousBottom,
              'saved-blank-click',
            );
          } catch (cause) {
            throw new Error(
              JSON.stringify({
                selections,
                url: page.url(),
                browser: await page.evaluate(() => ({
                  workbench: window.__a6Observed?.inspect(),
                  events: window.__a6SlowSelection?.events,
                })),
              }),
              { cause },
            );
          } finally {
            focusDispatched.resolve();
            releaseRecheck.resolve();
            holdTeamRenewal = undefined;
            releaseTeamRead.resolve();
            heldGuideRefresh.release();
            page.off('request', recordNewGuideRead);
            await page.unroute(selectUrl, holdSelection);
          }
          await expect(
            page.evaluate(() => window.__a6SelectionRpc),
          ).resolves.toEqual({
            threadId: created.threadId,
            nativeSessionId: created.nativeSessionId,
            urlThreadId: created.threadId,
            outcome: 'committed',
          });
          // The native Hero has no Team header action. Verify the exact
          // committed root's access result without opening an old preference.
          await expect
            .poll(() =>
              calls.find(
                ({ phase, method, details }) =>
                  phase === 'saved-blank' &&
                  method === 'allrice-delegation/access' &&
                  (details as { sessionId?: string } | undefined)?.sessionId ===
                    created.nativeSessionId,
              ),
            )
            .toMatchObject({
              status: 200,
              wireOk: true,
              details: {
                sessionId: created.nativeSessionId,
                epoch: expect.any(String),
              },
            });
          expect(await composerTeam.count()).toBe(0);
          const selectionEvents = await page.evaluate(() => {
            const trace = window.__a6SlowSelection!;
            trace.restore();
            return trace.events;
          });
          expect(selectionEvents).toEqual([
            { kind: 'focus' },
            { kind: 'select-response', status: 200 },
            { kind: 'recheck-response', status: 200 },
            { kind: 'commit', threadId: created.threadId },
            { kind: 'read', nativeSessionId: created.nativeSessionId },
            { kind: 'read-response', status: 200 },
          ]);
          console.log(
            'A8 slow account selection:',
            JSON.stringify(selectionEvents),
          );
          const expandComposerSidebar = async () => {
            const open = page.getByRole('button', {
              name: '展开侧边栏',
              exact: true,
            });
            if (await open.isVisible()) await open.click();
          };
          async function matchParityModel() {
            const parityHigh = page.getByRole('button', {
              name: /选择模型，当前.*GPT-6\.2 Sol.*High/,
            });
            if (await parityHigh.isVisible()) return;
            const selected = page.getByRole('button', {
              name: /选择模型，当前.*GPT-6\.2 Sol/,
            });
            if (!(await selected.isVisible())) {
              await openModelChoices();
              await codexChoice.click();
            }
            await selected.waitFor();
            if (!(await parityHigh.isVisible())) {
              await selected.click();
              await page.getByRole('menuitem', { name: /^推理等级/ }).click();
              await page
                .getByRole('menuitemradio', { name: 'High', exact: true })
                .click();
            }
            await parityHigh.waitFor();
          }
          await matchParityModel();
          const parityRoots = new Set<(typeof explicitCreates)[number]>();
          const retainedParityDraft = '对照会话已有的未发送草稿';
          await verifyDraftComposerParity(page, {
            nativeAccent: employeeColorPalette.blue.value,
            draftAccent: employeeColorPalette.blue.value,
            matchDraftModel: matchParityModel,
            async openDraft() {
              await editor(created).fill(retainedParityDraft);
              await expandComposerSidebar();
              await clickSidebarNewSession(
                sidebar.getByRole('button', { name: /和 产品策划 开新会话/ }),
              );
              await page.waitForURL(
                (url) =>
                  url.searchParams.get('mode') === 'draft' &&
                  url.searchParams.get('employeeInstanceId') ===
                    employeeInstanceId,
              );
              const draft = explicitCreates.findLast(
                (root) => root.employeeInstanceId === employeeInstanceId,
              )!;
              await waitForFocusedRoot(draft);
              await editor(draft).waitFor();
              parityRoots.add(draft);
              expect(await sessionRow(draft.threadId).count()).toBe(0);
            },
            async openNative() {
              // Back reopens the exact saved session, including a blank
              // session that leaves the sidebar while hidden.
              await page.evaluate(() => history.back());
              await waitForThreadAddress(created.threadId);
              await waitForFocusedRoot(created);
              await expect
                .poll(() => editor(created).innerText())
                .toBe(retainedParityDraft);
              await clearGuideDraft(editor(created));
              await matchParityModel();
            },
            async setTheme(mode) {
              await page.evaluate(
                (theme) => window.__a6Observed!.setTheme(theme),
                mode,
              );
            },
          });
          await page.setViewportSize(compactViewport);
          await page.locator('[data-sidebar-collapsed]').first().waitFor();
          await page
            .getByRole('button', { name: '展开侧边栏', exact: true })
            .click();
          const plus = page.getByRole('button', {
            name: /和 产品策划 开新会话/,
          });
          await plus.waitFor();
          const openingDraft = '会话就绪后写下这条草稿';
          await editor(created).fill(openingDraft);
          await clickSidebarNewSession(plus);
          await page.waitForURL(
            (url) => url.searchParams.get('mode') === 'draft',
          );
          const openingRoot = explicitCreates.findLast(
            (root) => root.employeeInstanceId === employeeInstanceId,
          )!;
          await waitForFocusedRoot(openingRoot);
          const local = nativeConversation(page);
          await local.locator('[data-guide-pages]').waitFor();
          const localCards = (await local
            .locator('[data-guide-pages]')
            .boundingBox())!;
          const localComposer = (await local
            .locator('[data-composer-card]')
            .boundingBox())!;
          expect(localCards.x).toBeCloseTo(localComposer.x, 0);
          expect(localCards.width).toBeCloseTo(localComposer.width, 0);
          expect(await local.getByRole('textbox').innerText()).toBe('');
          expect(await sessionRow(openingRoot.threadId).count()).toBe(0);
          await expandComposerSidebar();
          await sessionRow(created.threadId).click();
          await editor(created).waitFor();
          expect(await editor(created).textContent()).toBe(openingDraft);
          await clearGuideDraft(editor(created));
          await page.setViewportSize(originalViewport);
          expect(await composerTeam.count()).toBe(0);
          const [savedIntent, recheckIntent] = selections;
          const navigation = savedIntent?.navigation;
          expect(navigation).toEqual({
            connectionId: expect.any(String),
            sequence: expect.any(Number),
          });
          expect(recheckIntent?.navigation).toEqual({
            connectionId: navigation!.connectionId,
            sequence: navigation!.sequence + 1,
          });
          for (const selection of selections) {
            expect(selection.selection).toEqual({
              workspaceId,
              employeeInstanceId,
              threadId: created.threadId,
            });
            expect(selection.operationId).toBeUndefined();
            expect(selection.timingId).toBe(savedIntent?.timingId);
          }
          expect(parityRoots.size).toBe(1);
          const requestedRoots = [created, ...parityRoots];
          expect(parityRoots.has(openingRoot)).toBe(true);
          expect(
            new Set(requestedRoots.map((root) => root.threadId)).size,
          ).toBe(2);
          expect(await guestSessions()).toEqual(
            [
              ...originalGuestSessions,
              ...requestedRoots.map((root) => root.nativeSessionId),
            ].sort(),
          );
          expect(guestStatuses.filter(({ status }) => status !== 200)).toEqual(
            [],
          );
          const legacyMentionReplies = calls.filter(
            ({ phase, method }) =>
              phase === 'employee-mention' &&
              method === 'sessionReferenceResolver/candidates',
          );
          expect(legacyMentionReplies.length).toBeGreaterThan(0);
          expect(
            calls.filter(({ method }) => isDEntryHostReadingEndpoint(method)),
          ).toEqual([]);
          expect(
            legacyMentionReplies.every(({ status }) => status === 404),
          ).toBe(true);
          expect(
            calls.some(
              ({ phase, method }) =>
                phase === 'employee-mention' && method === 'session/prompt',
            ),
          ).toBe(false);
          expect(
            calls.filter(
              ({ status, wireOk, phase, method }) =>
                (status !== 200 || wireOk !== true) &&
                // The existing reference source also searches conversations
                // for an unquoted @. Account Hosts decline that legacy RPC.
                !(
                  phase === 'employee-mention' &&
                  method === 'sessionReferenceResolver/candidates' &&
                  status === 404
                ) &&
                // The account queue already proved that the submission
                // queued and cancelled. The concurrent native reply can
                // report temporary unavailability in HTTP or its RPC body.
                !(
                  phase === 'switch' &&
                  method === 'session/prompt' &&
                  status === 503
                ),
            ),
            JSON.stringify({ calls, consoleErrors, guestSettingsFaults }),
          ).toEqual([staleTeamReceipt]);
          expect(
            guestStatuses.some(
              ({ method }) => method === 'sessionReferenceResolver/candidates',
            ),
          ).toBe(false);
          expect(
            calls.some(({ method }) =>
              method.startsWith('dynamicCordisRunner/'),
            ),
          ).toBe(false);
          const createdEditor = page.locator(
            `[data-conversation-session="${created.nativeSessionId}"] [data-composer-input][contenteditable="true"]`,
          );
          await guide
            .getByRole('heading', { name: '你好，我是产品策划', exact: true })
            .waitFor();
          await createdEditor.fill('已选引用');
          expect(
            await page.evaluate(() =>
              window.__a6Observed!.seedDraftReference('产品策划'),
            ),
          ).toBe(true);
          const chip = createdEditor
            .locator('[contenteditable="false"]')
            .first();
          await expect.poll(() => chip.innerText()).toContain('产品策划');
          await guide.getByRole('button', { name: /^使用指南/ }).click();
          await guide.getByRole('button', { name: /^企业资料/ }).click();
          await page
            .getByRole('dialog', { name: '企业资料', exact: true })
            .getByRole('button', { name: '用这个示例' })
            .click();
          await expect
            .poll(() => createdEditor.innerText())
            .toContain('请根据我引用的企业资料');
          expect(await chip.innerText()).toContain('产品策划');
          expect(
            calls.filter(
              ({ phase, method }) =>
                phase === 'saved-blank' && method === 'session/prompt',
            ),
          ).toEqual([]);
          await clearGuideDraft(createdEditor);
          await guide
            .getByRole('button', { name: '返回新会话', exact: true })
            .click();
          const selectedModel = page.getByRole('button', {
            name: /选择模型，当前.*Codex OAuth.*High/,
          });
          await selectedModel.waitFor();
          function startDraftPromptRuntime(
            beforeSend?: (
              task: Parameters<DEntryTaskNativeInbox['send']>[0],
            ) => Promise<void>,
          ) {
            const accepted = new Map<
              string,
              Extract<DEntryTaskInboxReceipt, { kind: 'accepted' }>
            >();
            const next = createAccountTaskRuntime({
              host: hostKey,
              lifetime: active,
              store: accountStore,
              authorizePrompt: authorizeFixturePrompt,
              businessProof: {
                assertSource: unexpected,
                assertBuiltinModule: unexpected,
                assertScheduleAdmission: unexpected,
              },
              ports: {
                sessionAuthority: {
                  async dispatch(login, _host, _target, id, signal, send) {
                    const { preset } = await authorizeFixturePrompt(login, id);
                    return send(id, signal, {
                      current: preset,
                      currentContext: async () => login,
                    });
                  },
                },
                sessionNative: {
                  ensurePreset: unexpected,
                  create: unexpected,
                  inspect: unexpected,
                  selectBlankPreset: unexpected,
                },
                recoveryAuthority: { withCurrent: unexpected },
                nativeInbox: {
                  async send(task, signal) {
                    await beforeSend?.(task);
                    signal.throwIfAborted();
                    await expect(
                      guestRpc('session/prompt', {
                        request: task.input.request,
                      }),
                    ).resolves.toEqual({ accepted: true });
                    signal.throwIfAborted();
                    const id = task.attempt!.attemptId;
                    const receipt = {
                      kind: 'accepted' as const,
                      executionId: task.id,
                      attemptId: id,
                      receiptId: id,
                      messageId: id,
                      cursor: 1,
                    };
                    accepted.set(task.id, receipt);
                    return receipt;
                  },
                  async observe(task) {
                    const receipt = accepted.get(task.id);
                    if (!receipt) return { kind: 'unknown' };
                    // This fixture owns the queue lifecycle after genuine Guest intake.
                    return {
                      ...receipt,
                      kind: 'succeeded',
                      acceptance: receipt,
                      terminalTurn: 1,
                    };
                  },
                  resume: unexpected,
                },
              },
            });
            taskForBrowserRpc = taskRuntime = next;
            return next;
          }

          async function expectBuiltInDraftAdmission(nativeSessionId: string) {
            await expect
              .poll(async () => {
                const rows = await db<{ input: Record<string, unknown> }[]>`
                select input from allrice_d_entry_task_queue
                where native_session_id=${nativeSessionId}
                  and employee_instance_id=${employeeInstanceId}
                  and login_session_id=${login.id}`;
                return rows.map(({ input }) => ({
                  builtIn: input.builtInDelegation,
                  legacy: input.admittedTeamIntent,
                }));
              })
              .toEqual([
                {
                  builtIn: expect.objectContaining({
                    kind: 'built-in',
                    binding: expect.objectContaining({ nativeSessionId }),
                  }),
                  legacy: undefined,
                },
              ]);
          }
          // A rejected submission keeps its original draft. An explicit plus
          // starts another conversation even if native history is still blank.
          const automationPanel = page.getByTestId('task-manager-page');
          const automationEmpty = automationPanel.getByText(
            '还没有自动化任务，在会话中创建的任务会显示在这里',
          );
          const newAutomation = automationPanel
            .getByRole('button', { name: /^新建(?:自动化任务)?$/ })
            .filter({ visible: true })
            .first();
          const employeePicker = page.getByRole('dialog', { name: '选择员工' });
          const openAutomations = async () => {
            await expandComposerSidebar();
            await sidebar
              .getByRole('button', { name: '自动化任务', exact: true })
              .click();
            await automationPanel.waitFor();
            await automationPanel
              .getByRole('button', { name: '全部', exact: true })
              .click();
          };
          async function waitForScheduleTask(
            {
              threadId,
              nativeSessionId,
            }: { threadId: string; nativeSessionId: string },
            taskId: string,
          ) {
            await page.waitForFunction(
              ({ threadId, nativeSessionId, taskId }) => {
                const observed = window.__a6Observed?.inspectSidebar(
                  threadId,
                  nativeSessionId,
                ).schedule;
                const view = Reflect.get(
                  document,
                  Symbol.for('allrice.d-entry.schedule-directory'),
                );
                return (
                  observed?.status === 'ready' &&
                  observed.settled &&
                  view?.directory.tasks.some(
                    (task: { id: string; sessionId: string }) =>
                      task.id === taskId && task.sessionId === nativeSessionId,
                  ) === true
                );
              },
              { threadId, nativeSessionId, taskId },
              { timeout: 7000 },
            );
          }
          async function waitForManagerCatalog(previous?: JSHandle<unknown>) {
            // The employee picker uses the authorized manager snapshot. The
            // sidebar mark independently observes the native schedule catalog.
            await page.waitForFunction(
              ({ employeeInstanceId, workspaceId, previous }) => {
                const view = Reflect.get(
                  document,
                  Symbol.for('allrice.d-entry.schedule-directory'),
                );
                return (
                  view !== previous &&
                  view?.catalog?.manager === true &&
                  view.directory.employees.length > 1 &&
                  view.directory.employees.some(
                    (employee: { id: string; workspaceId: string }) =>
                      employee.id === employeeInstanceId &&
                      employee.workspaceId === workspaceId,
                  )
                );
              },
              { employeeInstanceId, workspaceId, previous },
              { timeout: 7000 },
            );
          }
          const backToSaved = async () => {
            await expandComposerSidebar();
            if (new URL(page.url()).searchParams.get('mode') === 'draft') {
              await page.evaluate(() => history.back());
            } else {
              await clickSidebarSession(/^产品策划$/, created.threadId);
            }
            await waitForThreadAddress(created.threadId);
            await waitForFocusedRoot(created);
          };
          const navigateTo = (url: string) =>
            page.evaluate((destination) => {
              history.pushState(null, '', destination);
              window.dispatchEvent(new PopStateEvent('popstate'));
            }, url);
          const readWorkTree = () =>
            sidebar.getByRole('tree').evaluate((tree) => {
              const rows = [...tree.querySelectorAll('[data-row-key]')].filter(
                (node) => !!node.getClientRects().length,
              );
              return {
                counts: rows
                  .filter((node) =>
                    node.getAttribute('data-row-key')?.startsWith('workspace:'),
                  )
                  .map((node) => node.textContent?.match(/\d+ 个工作/)?.[0]),
                sessions: rows
                  .map((node) => node.getAttribute('data-row-key'))
                  .filter((key) => key?.startsWith('session:')),
                selected: (
                  window.__a6Observed?.inspect() as { account?: string }
                ).account,
              };
            });
          // Use a separate native root so the status event does not affect
          // the never-submitted session used for the rejection test.
          const blank = await addFixtureRoot(
            created,
            async () =>
              (
                await createChatSession(
                  context,
                  {
                    workspaceId,
                    employeeInstanceId,
                    title: dEntryNewSessionTitle,
                  },
                  { executionGeneration: '4.0' },
                )
              ).id,
          );
          await publishFixtureDirectory(browserDirectory());
          await page.waitForFunction(
            (id) =>
              window.__ALLRICE_ACCOUNT_WORKBENCH__
                ?.getDirectory()
                ?.roots.some(({ target }) => target.threadId === id),
            blank.threadId,
          );
          const blankUrl = new URL(page.url());
          blankUrl.searchParams.set('threadId', blank.threadId);
          await navigateTo(blankUrl.href);
          await editor(blank).waitFor();
          await waitForFocusedRoot(blank);
          await page.evaluate(() => history.back());
          await waitForThreadAddress(created.threadId);
          await waitForFocusedRoot(created);
          await editor(created).fill('自动化推荐打开前保留的聊天草稿');
          const coldAutomationStart = performance.now();
          await openAutomations();
          await automationEmpty.waitFor();
          const coldAutomationMs = performance.now() - coldAutomationStart;
          const recommendations = automationPanel.getByTestId(
            'schedule-recommendations',
          );
          const buttons = recommendations.getByRole('button');
          expect(
            await buttons.evaluateAll((items) =>
              items.map((item) => item.getAttribute('aria-label')),
            ),
          ).toEqual(['每日简报', '每周回顾', '主题和论文追踪', '一周运动计划']);
          const hidden = await recommendations
            .locator('li:not(:visible) > button')
            .evaluateAll((items) =>
              items.map((item) => {
                (item as HTMLButtonElement).focus();
                return {
                  id: item.getAttribute('aria-describedby')?.split('-').at(-2),
                  focusable: item === document.activeElement,
                };
              }),
            );
          expect(hidden).toEqual([
            { id: 'issueScan', focusable: false },
            { id: 'pluginCompat', focusable: false },
            { id: 'branchCleanup', focusable: false },
            { id: 'weather', focusable: false },
          ]);
          for (const width of [600, 601]) {
            const grid = await recommendations.evaluate((section, width) => {
              const original = section.style.inlineSize;
              section.style.inlineSize = width + 'px';
              try {
                const list = section.querySelector('ul')!;
                return {
                  columns:
                    getComputedStyle(list).gridTemplateColumns.split(' ')
                      .length,
                  borders: [...list.children]
                    .filter((item) => item.getClientRects().length > 0)
                    .map(
                      (item) => getComputedStyle(item).borderBlockStartWidth,
                    ),
                };
              } finally {
                section.style.inlineSize = original;
              }
            }, width);
            expect(grid, `recommendations at ${width}px`).toEqual(
              width === 600
                ? { columns: 1, borders: ['0px', '1px', '1px', '1px'] }
                : { columns: 2, borders: ['0px', '0px', '1px', '1px'] },
            );
          }
          const recommendation = buttons.first();
          const beforeRecommendation = explicitCreates.length;
          await recommendation.click();
          await employeePicker
            .getByRole('button', { name: '产品策划', exact: true })
            .click();
          const recommendedDraft =
            nativeConversation(page).getByRole('textbox');
          await expect
            .poll(async () => (await recommendedDraft.innerText()).length)
            .toBeGreaterThan(10);
          expect(
            explicitCreates.length - beforeRecommendation,
          ).toBeLessThanOrEqual(1);
          expect(Object.fromEntries(new URL(page.url()).searchParams)).toEqual({
            workspaceId,
            employeeInstanceId,
            mode: 'draft',
          });
          const recommendedThread = (await readWorkTree()).selected;
          const recommendedRoot = explicitCreates.find(
            ({ threadId }) => threadId === recommendedThread,
          )!;
          await waitForFocusedRoot(recommendedRoot);
          await backToSaved();
          await sessionRow(blank.threadId)
            .waitFor({ state: 'hidden' })
            .catch(async (cause: unknown) => {
              const { items } = await guestRpc('session/list', {
                _request: {},
              });
              const native = items.find(
                ({ sessionId }: { sessionId: string }) =>
                  sessionId === blank.nativeSessionId,
              );
              throw Error(
                JSON.stringify({
                  browser: await page.evaluate(
                    ({ threadId, nativeSessionId }) =>
                      window.__a6Observed?.inspectSidebar(
                        threadId,
                        nativeSessionId,
                      ),
                    blank,
                  ),
                  hostBlank: native?.blank,
                  hostRunning: native?.running,
                }),
                { cause },
              );
            });

          const refreshStarted = Promise.withResolvers<void>();
          const releaseSchedules = Promise.withResolvers<void>();
          const holdSchedules = async (route: Route) => {
            const { endpoint, envelope } = route.request().postDataJSON();
            if (
              endpoint !== 'schedule/catalog' ||
              !JSON.parse(envelope).payload.args.includeUnopened
            )
              return route.fallback();
            const response = await route.fetch();
            expect(response.status()).toBe(200);
            refreshStarted.resolve();
            await releaseSchedules.promise;
            await route.fulfill({ response });
          };
          await page.route(teamRpcUrl, holdSchedules);
          const requests = await page.context().newCDPSession(page);
          await requests.send('Network.enable');
          const packInitiators: string[] = [];
          const brandRequests: string[] = [];
          const reviewRequests: string[] = [];
          requests.on('Network.requestWillBeSent', ({ request, initiator }) => {
            const path = new URL(request.url).pathname;
            if (path.includes('/brand-media')) brandRequests.push(path);
            if (path.includes('/science/')) reviewRequests.push(path);
            if (
              request.method === 'GET' &&
              path === '/api/v1/me/industry-packs'
            )
              packInitiators.push(JSON.stringify(initiator));
          });
          const baseline = await readWorkTree();
          expect(baseline.counts.filter(Boolean).length).toBeGreaterThan(0);
          expect(baseline.selected).toBe(created.threadId);
          const captureWorkTree = () =>
            sidebar.getByRole('tree').evaluateHandle((tree) => {
              const snapshots: {
                sessions: (string | null)[];
                counts: (string | undefined)[];
                selected: string | undefined;
              }[] = [];
              let frame = 0;
              const record = () => {
                const rows = [
                  ...tree.querySelectorAll('[data-row-key]'),
                ].filter((node) => !!node.getClientRects().length);
                snapshots.push({
                  counts: rows
                    .filter((node) =>
                      node
                        .getAttribute('data-row-key')
                        ?.startsWith('workspace:'),
                    )
                    .map((node) => node.textContent?.match(/\d+ 个工作/)?.[0]),
                  sessions: rows
                    .map((node) => node.getAttribute('data-row-key'))
                    .filter((key) => key?.startsWith('session:')),
                  selected: (
                    window.__a6Observed?.inspect() as { account?: string }
                  ).account,
                });
                frame = requestAnimationFrame(record);
              };
              record();
              return () => {
                cancelAnimationFrame(frame);
                return snapshots;
              };
            });
          const frames = await captureWorkTree();
          try {
            const warmAutomationStart = performance.now();
            await openAutomations();
            // Disabling a pack may invalidate its cache while a different
            // native panel is open. It must not start a science or Brand read.
            await page.evaluate(() =>
              window.dispatchEvent(new Event('allrice:industry-pack-changed')),
            );
            const warmAutomationMs = performance.now() - warmAutomationStart;
            await waitForAccountFixture(
              'background schedule refresh',
              refreshStarted.promise,
            );
            expect(await readWorkTree()).toEqual(baseline);
            const samples = await frames.evaluate(async (stop) => {
              await new Promise<void>((resolve) =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => resolve()),
                ),
              );
              return stop();
            });
            expect(samples.length).toBeGreaterThan(2);
            for (const sample of samples) expect(sample).toEqual(baseline);
            expect(packInitiators).toEqual([]);
            expect(brandRequests).toEqual([]);
            expect(reviewRequests).toEqual([]);
            console.info('Automation catalog Chromium evidence', {
              coldAutomationMs,
              warmAutomationMs,
              frames: samples.length,
              workCounts: baseline.counts,
              unrelatedIndustryReads: packInitiators.length,
            });
            releaseSchedules.resolve();
            await automationEmpty.waitFor();
            const draftFrames = await captureWorkTree();
            const draftSelect = Promise.withResolvers<void>();
            const releaseSelect = Promise.withResolvers<void>();
            const holdDraftSelect = async (route: Route) => {
              if (route.request().postDataJSON()?.draft) {
                draftSelect.resolve();
                await releaseSelect.promise;
              }
              await route.fallback();
            };
            await page.route(selectUrl, holdDraftSelect);
            let automationRoot: typeof created;
            try {
              await newAutomation.click();
              await employeePicker
                .getByRole('button', { name: '产品策划', exact: true })
                .click();
              await waitForAccountFixture(
                'automation draft selection',
                draftSelect.promise,
              );
              expect((await readWorkTree()).selected).toBe(baseline.selected);
              releaseSelect.resolve();
              await waitForFocusedRoot(recommendedRoot);
              automationRoot = recommendedRoot;
              await editor(automationRoot).waitFor();
              expect(await sessionRow(automationRoot.threadId).count()).toBe(0);
              const draftSamples = await draftFrames.evaluate(async (stop) => {
                await new Promise<void>((resolve) =>
                  requestAnimationFrame(() =>
                    requestAnimationFrame(() => resolve()),
                  ),
                );
                return stop();
              });
              expect(draftSamples.length).toBeGreaterThan(2);
              // The selected empty native row disappears once the draft is
              // opened. The other sessions and the admitted root stay put.
              const hiddenRow = `session:${created.threadId}`;
              expect(baseline.sessions).toContain(hiddenRow);
              const statusFixtureRow = `session:${blank.threadId}`;
              const stableTree = (sample: typeof baseline) => {
                if (!sample.sessions.includes(statusFixtureRow)) return sample;
                const [own, ...others] = sample.counts;
                return {
                  ...sample,
                  counts: [
                    `${Number.parseInt(own!, 10) - 1} 个工作`,
                    ...others,
                  ],
                  sessions: sample.sessions.filter(
                    (key) => key !== statusFixtureRow,
                  ),
                };
              };
              const stableBaseline = stableTree(baseline);
              const [employeeCount, ...otherCounts] = stableBaseline.counts;
              const draftTree = {
                ...stableBaseline,
                selected: automationRoot.threadId,
                counts: [
                  `${Number.parseInt(employeeCount!, 10) - 1} 个工作`,
                  ...otherCounts,
                ],
                sessions: stableBaseline.sessions.filter(
                  (row) => row !== hiddenRow,
                ),
              };
              const draftFrame = draftSamples.findIndex(
                (sample) => sample.selected === automationRoot.threadId,
              );
              expect(draftFrame).toBeGreaterThanOrEqual(0);
              const pendingTree = { ...draftTree, selected: baseline.selected };
              for (const [index, sample] of draftSamples.entries()) {
                if (index >= draftFrame)
                  expect([
                    draftTree,
                    { ...stableBaseline, selected: automationRoot.threadId },
                  ]).toContainEqual(stableTree(sample));
                else
                  expect([stableBaseline, pendingTree]).toContainEqual(
                    stableTree(sample),
                  );
              }
            } finally {
              releaseSelect.resolve();
              await page.unroute(selectUrl, holdDraftSelect);
              await draftFrames.evaluate((stop) => stop()).catch(() => {});
              await draftFrames.dispose();
            }
            if (!emitNativeStatus) throw Error('Missing native status stream');
            emitNativeStatus(blank.nativeSessionId, true);
            await sessionRow(blank.threadId).waitFor();
            expect((await readWorkTree()).selected).toBe(
              automationRoot.threadId,
            );
          } finally {
            emitNativeStatus?.(blank.nativeSessionId, false);
            releaseSchedules.resolve();
            await frames.evaluate((stop) => stop()).catch(() => {});
            await frames.dispose();
            await requests.detach();
            await page.unroute(teamRpcUrl, holdSchedules);
          }
          await backToSaved();
          await editor(created).waitFor();
          const onReviewRequest = (request: PlaywrightRequest) => {
            const path = new URL(request.url()).pathname;
            if (path.includes('/science/') || path.includes('/browser-control'))
              reviewRequests.push(path);
          };
          page.on('request', onReviewRequest);
          try {
            const detail = await openDetails('产品策划');
            await detail
              .getByRole('button', { name: '关闭', exact: true })
              .click();
            await detail.waitFor({ state: 'hidden' });
            expect(reviewRequests).toEqual([]);
          } finally {
            page.off('request', onReviewRequest);
          }

          // Exercise the roster cardinalities through the Native manager.
          // The fixture only filters a genuine, authorized empty catalog.
          for (const size of [0, 1]) {
            const createsBeforeSelection = explicitCreates.length;
            const limitEmployees = async (route: Route) => {
              const { endpoint, envelope } = route.request().postDataJSON();
              if (
                endpoint !== 'schedule/catalog' ||
                !JSON.parse(envelope).payload.args.includeUnopened
              )
                return route.fallback();
              const response = await route.fetch();
              expect(response.status()).toBe(200);
              const catalog = await response.json();
              expect(catalog.result.value).toEqual([]);
              catalog.scheduleDirectory.employees =
                catalog.scheduleDirectory.employees
                  .filter(({ id }: { id: string }) => id === employeeInstanceId)
                  .slice(0, size);
              await route.fulfill({ response, json: catalog });
            };
            await page.route(teamRpcUrl, limitEmployees);
            try {
              const url = page.url();
              await openAutomations();
              await page.waitForFunction(
                (size) =>
                  Reflect.get(
                    document,
                    Symbol.for('allrice.d-entry.schedule-directory'),
                  )?.directory.employees.length === size,
                size,
              );
              await automationPanel
                .getByRole('status')
                .getByRole('button', { name: '新建自动化任务', exact: true })
                .click();
              if (size === 0)
                await page.getByText('暂时无法打开，请重试。').waitFor();
              else
                await nativeConversation(page).getByRole('textbox').waitFor();
              expect(await employeePicker.count()).toBe(0);
              if (size === 0) expect(page.url()).toBe(url);
              else
                expect(
                  Object.fromEntries(new URL(page.url()).searchParams),
                ).toEqual({
                  workspaceId,
                  employeeInstanceId,
                  mode: 'draft',
                });
              expect(explicitCreates).toHaveLength(createsBeforeSelection);
              await backToSaved();
            } finally {
              await page.unroute(teamRpcUrl, limitEmployees);
            }
          }

          // Use a real tool result and Turn tail before testing catalog edits.
          const turnRoot = pendingB;
          const turnTitle = '会话定时任务验收';
          expect(
            await guestRpc('session/prompt', {
              request: {
                sessionId: turnRoot.nativeSessionId,
                requestId: randomUUID(),
                mode: 'queue',
                content: [
                  { type: 'text', text: '在当前会话创建定时任务验收卡片' },
                ],
              },
            }),
          ).toEqual({ accepted: true });
          const nativeTask = await vi.waitFor(
            async () =>
              z
                .object({
                  id: z.string(),
                  target: z.object({
                    kind: z.literal('session'),
                    sessionId: z.string(),
                  }),
                  involvedSessionIds: z.array(z.string()),
                  title: z.literal(turnTitle),
                  prompt: z.string(),
                  kind: z.literal('rrule'),
                  rrule: z.string(),
                  scheduledAt: z.string(),
                  status: z.literal('active'),
                })
                .parse(
                  JSON.parse(
                    await readFile(
                      join(host.root, 'fixture-plugin/schedule-turn-task.json'),
                      'utf8',
                    ),
                  ),
                ),
            { timeout: 7000 },
          );
          expect(nativeTask.target.sessionId).toBe(turnRoot.nativeSessionId);
          if (!emitScheduleChange)
            throw Error('Missing native schedule stream');
          try {
            scheduledTasks = [nativeTask];
            emitScheduleChange();
            await expandComposerSidebar();
            await clickSidebarSession(/^数据分析$/, turnRoot.threadId);
            await waitForThreadAddress(turnRoot.threadId);
            await waitForFocusedRoot(turnRoot);
            const card = page
              .locator('[data-tool="schedule_create"]')
              .filter({ hasText: turnTitle });
            const detail = card.getByRole('button', {
              name: '打开任务详情：' + turnTitle,
            });
            // Mounting the journal card can start its own native catalog read.
            // Wait for that read and the authorization for this exact task.
            await detail.waitFor();
            await waitForScheduleTask(turnRoot, nativeTask.id);
            await detail.click();
            const taskPane = page.getByRole('complementary', {
              name: '任务详情',
              exact: true,
            });
            await taskPane
              .getByRole('heading', { name: turnTitle, exact: true })
              .waitFor();
            // A blank conversation leaves the sidebar when focus moves away.
            // Go back through its existing history entry with the pane still open.
            await page.evaluate(() => history.back());
            await waitForThreadAddress(created.threadId);
            await waitForFocusedRoot(created);
            await card.waitFor({ state: 'hidden' });
            expect(await taskPane.count()).toBe(0);
          } finally {
            scheduledTasks = [];
            emitScheduleChange();
          }

          // Revalidation keeps the selected task's native edit while another
          // task changes. A denial removes even the native validation draft.
          const taskA = '目录验收任务 A';
          const taskB = '目录验收任务 B';
          scheduledTasks = [taskA, taskB].map((title) => ({
            id: randomUUID(),
            target: { kind: 'session', sessionId: created.nativeSessionId },
            involvedSessionIds: [created.nativeSessionId],
            title,
            prompt: title + '的已保存内容',
            kind: 'rrule',
            rrule: 'DTSTART:20280101T000000Z\nRRULE:FREQ=MINUTELY',
            scheduledAt: '2028-01-01T00:00:00.000Z',
            status: title === taskB ? 'ended' : 'active',
          }));
          emitScheduleChange();
          const editedTask = page.getByRole('textbox', {
            name: '自动化任务名称',
          });
          const refreshingTask = Promise.withResolvers<void>();
          const refreshedTask = Promise.withResolvers<void>();
          const refreshedTitle = taskB + ' 已更新';
          let holdRefresh = false;
          let denyRefresh = false;
          const editStarted = Promise.withResolvers<void>();
          const releaseEdit = Promise.withResolvers<void>();
          const interceptTaskRefresh = async (route: Route) => {
            if (route.request().postDataJSON()?.endpoint === 'schedule/edit') {
              editStarted.resolve();
              await releaseEdit.promise;
              await route.fulfill({ status: 403 });
              return;
            }
            if (route.request().postDataJSON()?.endpoint !== 'schedule/catalog')
              return route.fallback();
            if (denyRefresh) return route.fulfill({ status: 403 });
            if (holdRefresh) {
              const response = await route.fetch();
              expect(response.status()).toBe(200);
              refreshingTask.resolve();
              await refreshedTask.promise;
              return route.fulfill({ response });
            }
            return route.fallback();
          };
          await page.route(teamRpcUrl, interceptTaskRefresh);
          try {
            await openAutomations();
            await automationPanel
              .getByRole('button', { name: taskA, exact: true })
              .click();
            // RC.4 still renders the native action controls. The managed
            // surface keeps the run, retarget, and bulk-clear entries inaccessible.
            for (const name of [
              '立即执行',
              '执行位置',
              '更多任务操作',
              '清除全部已结束任务',
            ])
              expect(
                await automationPanel
                  .getByRole('button', { name, exact: true })
                  .count(),
              ).toBe(0);
            expect(
              await automationPanel
                .locator('button[aria-haspopup="menu"][aria-label=""]')
                .count(),
            ).toBeGreaterThanOrEqual(2);
            expect(
              await automationPanel
                .locator('button[aria-haspopup="menu"][aria-label=""]:visible')
                .count(),
            ).toBe(0);
            const targetSelector = automationPanel.locator(
              'fieldset button[aria-haspopup="menu"]:has(> span:first-child:empty)',
            );
            expect(await targetSelector.count()).toBe(1);
            expect(await targetSelector.isVisible()).toBe(false);
            await automationPanel
              .getByRole('button', { name: '自动化任务操作', exact: true })
              .click();
            const taskActions = page.getByRole('menu').filter({
              has: page.getByRole('menuitem', {
                name: '删除任务',
                exact: true,
              }),
            });
            await taskActions.waitFor();
            expect(
              await taskActions.getByRole('menuitem').allTextContents(),
            ).toEqual(['删除任务']);
            await page.keyboard.press('Escape');
            await taskActions.waitFor({ state: 'hidden' });
            const label = '仍未保存的编辑';
            await editedTask.fill(label);
            holdRefresh = true;
            scheduledTasks = scheduledTasks.map((task) =>
              task.title === taskB ? { ...task, title: refreshedTitle } : task,
            );
            emitScheduleChange();
            await waitForAccountFixture(
              'schedule edit revalidation',
              refreshingTask.promise,
            );
            await page
              .getByText('正在更新自动化任务…', { exact: true })
              .waitFor();
            holdRefresh = false;
            refreshedTask.resolve();
            await automationPanel
              .getByRole('button', { name: refreshedTitle, exact: true })
              .waitFor();
            expect(await editedTask.inputValue()).toBe(label);
            await editedTask.fill('');
            expect(await editedTask.inputValue()).toBe('');
            expect(await editedTask.getAttribute('aria-required')).toBe('true');
            expect(
              await automationPanel
                .getByRole('button', { name: '保存修改', exact: true })
                .isDisabled(),
            ).toBe(true);
            await editedTask.fill('撤权后的迟到编辑不得恢复');
            await automationPanel
              .getByRole('button', { name: '保存修改', exact: true })
              .click();
            await waitForAccountFixture(
              'in-flight Schedule edit',
              editStarted.promise,
            );
            // Catalog reads cannot pass the write fence while the edit is
            // pending. Deliver the revocation on the held edit's own reply.
            denyRefresh = true;
            const deniedEdit = page.waitForResponse(
              (reply) =>
                reply.url() === teamRpcUrl &&
                reply.request().postDataJSON()?.endpoint === 'schedule/edit',
            );
            releaseEdit.resolve();
            expect((await deniedEdit).status()).toBe(403);
            await automationPanel
              .getByRole('button', { name: taskA, exact: true })
              .waitFor({ state: 'detached' });
            expect(await editedTask.count()).toBe(0);
            await expect
              .poll(() =>
                page.getByText(taskA + '的已保存内容', { exact: true }).count(),
              )
              .toBe(0);
            expect(
              await sessionRow(created.threadId)
                .locator('[data-session-schedule-mark]')
                .count(),
            ).toBe(0);
            denyRefresh = false;
            emitScheduleChange();
            await automationPanel
              .getByRole('button', { name: taskA, exact: true })
              .click();
            expect(await editedTask.inputValue()).toBe(taskA);
          } finally {
            releaseEdit.resolve();
            scheduledTasks = [];
            holdRefresh = denyRefresh = false;
            refreshedTask.resolve();
            await page.unroute(teamRpcUrl, interceptTaskRefresh);
            emitScheduleChange();
          }
          await backToSaved();

          // The mounted blank Session exposes the same exact retirement as
          // the local draft. Use a native blank that never received the sidebar
          // test's synthetic status events, and lose the first write pre-intake.
          const retirement = await addFixtureRoot(
            created,
            async () =>
              (
                await createChatSession(
                  context,
                  {
                    workspaceId,
                    employeeInstanceId,
                    title: dEntryNewSessionTitle,
                  },
                  { executionGeneration: '4.0' },
                )
              ).id,
          );
          await publishFixtureDirectory(browserDirectory());
          await page.waitForFunction(
            (id) =>
              window.__ALLRICE_ACCOUNT_WORKBENCH__
                ?.getDirectory()
                ?.roots.some(({ target }) => target.threadId === id),
            retirement.threadId,
          );
          const retirementUrl = new URL(page.url());
          retirementUrl.searchParams.set('threadId', retirement.threadId);
          let unrecordedStarted = Promise.withResolvers<string>();
          let unrecordedRequest: string | undefined;
          let canReadRetirement = false;
          let holdLateLookup = false;
          const releaseLateLookup = Promise.withResolvers<void>();
          const invocations: string[] = [];
          const unrecorded = async (route: Route) => {
            const data = route.request().postDataJSON();
            if (data?.endpoint !== 'session/prompt') return route.fallback();
            const { request } = JSON.parse(data.envelope).payload.args;
            if (request.sessionId !== retirement.nativeSessionId)
              return route.fallback();
            if (data.promptReceipt) {
              expect(request.requestId).toBe(unrecordedRequest);
              if (canReadRetirement) return route.fallback();
              if (holdLateLookup) {
                await releaseLateLookup.promise;
                await route.abort().catch(() => {});
                return;
              }
            } else {
              expect(unrecordedRequest).toBeUndefined();
              unrecordedRequest = z.string().min(1).parse(request.requestId);
              invocations.push(unrecordedRequest);
              unrecordedStarted.resolve(unrecordedRequest);
            }
            await route.fulfill({ status: 503 });
          };
          await page.route(teamRpcUrl, unrecorded);
          try {
            const blankQueue = page.waitForResponse((reply) => {
              const url = new URL(reply.url());
              return (
                url.pathname === '/api/v1/me/native-task-queue' &&
                url.searchParams.get('threadId') === retirement.threadId &&
                !url.searchParams.has('requestId') &&
                reply.status() === 200
              );
            });
            await navigateTo(retirementUrl.href);
            await waitForFocusedRoot(retirement);
            await (await blankQueue).finished();
            await openModelChoices();
            await officialChoice.click();
            const selectedModel = page.getByRole('button', {
              name: /选择模型，当前.*OpenAI API.*High/,
            });
            await selectedModel.waitFor();
            const fileName = 'unrecorded-first-prompt.txt';
            const uploaded = page.waitForResponse((reply) => {
              const url = new URL(reply.url());
              return (
                url.pathname === '/api/v1/d-entry/account/attachment' &&
                url.searchParams.get('sessionId') === retirement.nativeSessionId
              );
            });
            await page.locator('input[type="file"]').setInputFiles({
              name: fileName,
              mimeType: 'text/plain',
              buffer: Buffer.from('Attachment kept by the native draft'),
            });
            expect((await uploaded).status()).toBe(200);
            const file = page
              .locator('[data-composer-card]')
              .getByText(fileName, {
                exact: true,
              });
            await file.waitFor();
            const promptText = '撤销这条还未受理的首问。';
            await editor(retirement).fill(promptText);
            await page
              .getByRole('button', { name: '发送消息', exact: true })
              .click();
            const requestId = await waitForAccountFixture(
              'unrecorded native first prompt',
              unrecordedStarted.promise,
            );
            const retire = page
              .locator('[data-allrice-first-prompt="checking"]')
              .getByRole('button', { name: '撤销尚未受理的提交', exact: true });
            await retire.waitFor({ timeout: 12_000 }).catch(async (cause) => {
              const observed = await page.evaluate(
                ({ threadId, nativeSessionId }) => {
                  const account = window.__ALLRICE_ACCOUNT_WORKBENCH__;
                  const root = account
                    ?.getDirectory()
                    ?.roots.find(({ target }) => target.threadId === threadId);
                  const prompt = root && account?.firstPrompt?.read(root);
                  return {
                    phase: prompt?.phase,
                    sidebar: window.__a6Observed?.inspectSidebar(
                      threadId,
                      nativeSessionId,
                    ),
                  };
                },
                retirement,
              );
              throw Error(JSON.stringify(observed), { cause });
            });
            expect(
              await db`select id from allrice_d_entry_task_queue where request_id=${requestId}`,
            ).toEqual([]);
            const retired = page.waitForResponse((reply) => {
              const query = new URL(reply.url());
              return (
                query.pathname === '/api/v1/me/native-task-queue' &&
                query.searchParams.get('action') === 'retire-unrecorded' &&
                query.searchParams.get('requestId') === requestId &&
                reply.request().method() === 'POST'
              );
            });
            await retire.click();
            expect((await retired).status()).toBe(200);
            canReadRetirement = true;
            await retire.waitFor({ state: 'hidden' });
            expect(
              await db`select state, native_prompt_not_accepted from allrice_d_entry_task_queue where request_id=${requestId}`,
            ).toEqual([
              { state: 'cancelled', native_prompt_not_accepted: true },
            ]);
            await expect.poll(() => editor(retirement).isEditable()).toBe(true);
            expect(await editor(retirement).innerText()).toBe(promptText);
            await file.waitFor();
            await selectedModel.waitFor();

            unrecordedStarted = Promise.withResolvers<string>();
            unrecordedRequest = undefined;
            canReadRetirement = false;
            holdLateLookup = true;
            const lookupExpired = page.waitForEvent('requestfailed', {
              timeout: 25_000,
              predicate: (call) => {
                if (call.url() !== teamRpcUrl || call.method() !== 'POST')
                  return false;
                const input = call.postDataJSON();
                return (
                  input?.endpoint === 'session/prompt' &&
                  Boolean(input.promptReceipt) &&
                  JSON.parse(input.envelope).payload.args.request.requestId ===
                    unrecordedRequest
                );
              },
            });
            await page
              .getByRole('button', { name: '发送消息', exact: true })
              .click();
            const lateId = await waitForAccountFixture(
              'unrecorded native first prompt retry',
              unrecordedStarted.promise,
            );
            expect(lateId).not.toBe(requestId);
            await lookupExpired;
            expect(
              await db`select id from allrice_d_entry_task_queue where request_id=${lateId}`,
            ).toEqual([]);
            await retire.click();
            await retire.waitFor({ state: 'hidden' });
            expect(
              await db`select state, native_prompt_not_accepted from allrice_d_entry_task_queue where request_id=${lateId}`,
            ).toEqual([
              { state: 'cancelled', native_prompt_not_accepted: true },
            ]);
            await expect.poll(() => editor(retirement).isEditable()).toBe(true);
            expect(await editor(retirement).innerText()).toBe(promptText);
            await file.waitFor();
            await selectedModel.waitFor();
            expect(invocations).toEqual([requestId, lateId]);
            await expect(
              readDEntryAccountModelSelection(retirement),
            ).resolves.toMatchObject({
              connectionId: ACCOUNT_OPENAI_SOL_HIGH.connectionId,
              selected: { provider: 'openai', reasoningEffort: 'high' },
            });
            // Restore this employee's model before the reload assertions.
            await openModelChoices();
            await codexChoice.click();
            await codexHigh.waitFor();
          } finally {
            releaseLateLookup.resolve();
            await page.unroute(teamRpcUrl, unrecorded);
          }

          // Lose certainty after durable intake, then confirm the same offer.
          const delayedPrompt = Promise.withResolvers<string>();
          const delayedPosts: string[] = [];
          const recordDelayedPost = (call: PlaywrightRequest) => {
            if (call.url() !== teamRpcUrl || call.method() !== 'POST') return;
            const data = call.postDataJSON();
            if (data?.endpoint !== 'session/prompt' || data.promptReceipt)
              return;
            const { request } = JSON.parse(data.envelope).payload.args;
            if (request.sessionId !== retirement.nativeSessionId) return;
            const requestId = z.string().min(1).parse(request.requestId);
            delayedPosts.push(requestId);
            delayedPrompt.resolve(requestId);
          };
          await taskQueue.configureAccount(viewerId, 2);
          const delayedOffer =
            Promise.withResolvers<
              Parameters<DEntryTaskNativeInbox['send']>[0]
            >();
          const delayedRuntime = startDraftPromptRuntime(async (task) => {
            expect(task.nativeSessionId).toBe(retirement.nativeSessionId);
            delayedOffer.resolve(task);
            throw Error('Fixture lost the native offer response');
          });
          page.on('request', recordDelayedPost);
          try {
            const nativeEditor = editor(retirement);
            const attachment = page
              .locator('[data-composer-card]')
              .getByText('unrecorded-first-prompt.txt', { exact: true });
            const originalText = '已入队的首问在确认受理前保留。';
            await attachment.waitFor();
            await nativeEditor.fill(originalText);
            const uncertain = page.waitForResponse(async (reply) => {
              if (reply.url() !== teamRpcUrl || reply.status() !== 200)
                return false;
              const data = reply.request().postDataJSON();
              if (data?.endpoint !== 'session/prompt') return false;
              const details = (await reply.json()).result?.error?.details;
              return (
                details?.state === 'uncertain' &&
                details.requestId === delayedPosts[0]
              );
            });
            void uncertain.catch(() => {});
            await page
              .getByRole('button', { name: '发送消息', exact: true })
              .click();
            const requestId = await waitForAccountFixture(
              'mounted prompt with a delayed native acceptance',
              delayedPrompt.promise,
            );
            const offered = await waitForAccountFixture(
              'original mounted prompt offer',
              delayedOffer.promise,
            );
            expect(offered.requestId).toBe(requestId);
            if (!offered.attempt)
              throw Error('Missing the mounted prompt offer');
            expect((await uncertain).status()).toBe(200);
            expect(
              await db`select state from allrice_d_entry_task_queue
                where id=${offered.id} and request_id=${requestId}`,
            ).toEqual([{ state: 'uncertain' }]);
            await page
              .locator('[data-allrice-first-prompt="checking"]')
              .waitFor();
            const lockedEditor = page.locator(
              `[data-conversation-session="${retirement.nativeSessionId}"] [data-composer-input]`,
            );
            expect(await lockedEditor.innerText()).toBe(originalText);
            expect(
              await lockedEditor.evaluate(
                (element) => (element as HTMLElement).isContentEditable,
              ),
            ).toBe(false);
            expect(await attachment.isVisible()).toBe(true);

            await expect(
              guestRpc('session/prompt', { request: offered.input.request }),
            ).resolves.toEqual({ accepted: true });
            const attemptId = offered.attempt.attemptId;
            const acceptance = {
              kind: 'accepted' as const,
              executionId: offered.id,
              attemptId,
              receiptId: attemptId,
              messageId: attemptId,
              cursor: 1,
            };
            expect(await taskQueue.accepted(hostKey, offered, acceptance)).toBe(
              true,
            );
            await expect
              .poll(() => nativeEditor.innerText(), { timeout: 7_000 })
              .toBe('');
            await attachment.waitFor({ state: 'detached' });
            const nextDraft = '保留迟到回执之后的新草稿。';
            await nativeEditor.fill(nextDraft);
            expect(
              await taskQueue.terminal(
                hostKey,
                offered,
                'succeeded',
                attemptId,
                acceptance,
                1,
              ),
            ).toBe(true);
            expect(await nativeEditor.innerText()).toBe(nextDraft);
            expect(delayedPosts).toEqual([requestId]);
          } finally {
            page.off('request', recordDelayedPost);
            await delayedRuntime.close();
            await taskQueue.configureAccount(viewerId, 1);
          }
          await page.evaluate(() => history.back());
          await waitForThreadAddress(created.threadId);
          await waitForFocusedRoot(created);

          const rejectedQuestion = '请保留这条明确未接收的首问。';
          let rejectedRequestId: string | undefined;
          const rejectFirstPrompt = async (route: Route) => {
            const data = route.request().postDataJSON();
            if (data?.endpoint !== 'session/prompt') return route.fallback();
            const { rpcId, payload } = JSON.parse(data.envelope);
            const request = payload.args.request;
            if (request.sessionId !== created.nativeSessionId)
              return route.fallback();
            rejectedRequestId = request.requestId;
            await route.fulfill({
              json: {
                type: 'server-response',
                rpcId,
                result: {
                  ok: false,
                  error: {
                    code: 'gateway/unavailable',
                    message: 'ENTRY_PROMPT_NOT_ACCEPTED',
                    details: {},
                  },
                },
              },
            });
          };
          await page.route(teamRpcUrl, rejectFirstPrompt);
          try {
            await createdEditor.fill(rejectedQuestion);
            await page
              .getByRole('button', { name: '发送消息', exact: true })
              .click();
            await sessionRow(created.threadId)
              .locator('[data-session-outcome="failed"]')
              .waitFor();
            expect(rejectedRequestId).toEqual(expect.any(String));
            await expect
              .poll(() => createdEditor.textContent())
              .toBe(rejectedQuestion);
            const rejected = page.locator(
              '[data-allrice-first-prompt="rejected"] [role="alert"]',
            );
            await rejected.waitFor();
            expect(await rejected.getAttribute('data-tone')).toBe('danger');

            const creationAttempts: string[] = [];
            const firstAttempt = Promise.withResolvers<{
              id: string;
              newRoot: boolean;
            }>();
            let lostResponses: number | undefined;
            const failOpen = async (route: Route) => {
              const body = route.request().postDataJSON();
              if (!body?.draft) return route.fallback();
              const operationId: string | undefined =
                body.operationId ?? body.selection?.threadId;
              if (!operationId) return route.fallback();
              if (lostResponses === undefined) {
                const newRoot = !!body.operationId;
                lostResponses = newRoot ? 2 : 1;
                firstAttempt.resolve({ id: operationId, newRoot });
              }
              creationAttempts.push(operationId);
              // Only an unacknowledged create has one automatic readback.
              if (creationAttempts.length > lostResponses)
                return route.fallback();
              const committed = await route.fetch();
              expect(committed.status()).toBe(200);
              expect(await committed.json()).toMatchObject({
                threadId: operationId,
              });
              await route.fulfill({ status: 503 });
            };
            await page.route(selectUrl, failOpen);
            try {
              const local = nativeConversation(page);
              const text =
                '请按资料原有次序核对这份清单并列出待复核项目，保留每条出处和原始措辞以供同事确认';
              const savedBeforeAutomation = await db<
                { id: string }[]
              >`select id from allrice_chat_sessions where owner_id=${viewerId} and workspace_id=${workspaceId} order by id`;
              const guestBeforeAutomation = await guestSessions();
              const workBeforeAutomation = (await readWorkTree()).counts;
              // The document can still hold a previous manager's catalog.
              // Wait for the read started by this mount before using it.
              const previousCatalog = await page.evaluateHandle(() =>
                Reflect.get(
                  document,
                  Symbol.for('allrice.d-entry.schedule-directory'),
                ),
              );
              const managerCatalog = page.waitForResponse((reply) => {
                if (reply.url() !== teamRpcUrl || !reply.ok()) return false;
                const data = reply.request().postDataJSON();
                return (
                  data?.endpoint === 'schedule/catalog' &&
                  JSON.parse(data.envelope).payload.args.includeUnopened ===
                    true
                );
              });
              void managerCatalog.catch(() => {});
              try {
                await openAutomations();
                const authorizedCatalog = await (await managerCatalog).json();
                expect(authorizedCatalog.result.ok).toBe(true);
                expect(
                  authorizedCatalog.scheduleDirectory.employees.length,
                ).toBeGreaterThan(1);
                await waitForManagerCatalog(previousCatalog);
              } finally {
                await previousCatalog.dispose();
              }
              const invalidation = await page.evaluateHandle(() => {
                const presentation = Symbol.for(
                  'allrice.d-entry.schedule-presentation',
                );
                const catalog = Symbol.for(
                  'allrice.d-entry.schedule-directory',
                );
                const changed = 'allrice:d-entry:schedule-directory';
                const generation = Reflect.get(
                  document,
                  presentation,
                )?.generation;
                let withdrew: number | undefined;
                const observe = () => {
                  const current = Reflect.get(
                    document,
                    presentation,
                  )?.generation;
                  if (
                    generation !== undefined &&
                    current > generation &&
                    Reflect.get(document, catalog) === null &&
                    [...document.querySelectorAll('[role="dialog"]')].some(
                      (dialog) =>
                        dialog.getClientRects().length > 0 &&
                        dialog.textContent?.includes('选择员工'),
                    )
                  )
                    withdrew = current;
                };
                document.addEventListener(changed, observe, true);
                return {
                  read: () => ({ generation, withdrew }),
                  stop: () =>
                    document.removeEventListener(changed, observe, true),
                };
              });
              const employee = employeePicker.getByRole('button', {
                name: '产品策划',
                exact: true,
              });
              const automationAvatar = employeePicker
                .getByRole('button', { name: '数据分析', exact: true })
                .locator('svg[data-employee-avatar]');
              const chooseEmployeeForAutomation = async () => {
                await newAutomation.click();
                expect(
                  await automationAvatar.getAttribute('data-employee-avatar'),
                ).toBe('teal');
                await employee.click();
              };
              try {
                await chooseEmployeeForAutomation();
              } catch (cause) {
                if (!(cause instanceof playwrightErrors.TimeoutError))
                  throw cause;
                const { generation, withdrew } = await invalidation.evaluate(
                  (observer) => observer.read(),
                );
                // A visible picker closed when its exact directory was
                // withdrawn. It can reopen only from the new authorization.
                if (
                  withdrew === undefined ||
                  (await employeePicker.isVisible())
                )
                  throw cause;
                console.info('A8 employee picker directory changed', {
                  generation,
                  current: withdrew,
                });
                await waitForManagerCatalog();
                await chooseEmployeeForAutomation();
              } finally {
                await invalidation.evaluate((observer) => observer.stop());
                await invalidation.dispose();
              }
              const { id: failedId, newRoot } = await waitForAccountFixture(
                'original draft admission',
                firstAttempt.promise,
              );
              const retry = page.getByRole('button', {
                name: '重试',
                exact: true,
              });
              await retry.waitFor();
              expect(creationAttempts).toEqual(
                newRoot ? [failedId, failedId] : [failedId],
              );
              await retry.click();
              const admitted = explicitCreates.find(
                ({ threadId }) => threadId === failedId,
              )!;
              await waitForFocusedRoot(admitted);
              const input = editor(admitted);
              await input.waitFor();
              expect(await input.isEditable()).toBe(true);
              expect(new URL(page.url()).searchParams.get('mode')).toBe(
                'draft',
              );
              const saved = await db<
                { id: string }[]
              >`select id from allrice_chat_sessions
                where owner_id=${viewerId} and workspace_id=${workspaceId} order by id`;
              expect(saved).toEqual(
                expect.arrayContaining(savedBeforeAutomation),
              );
              expect(
                saved.length - savedBeforeAutomation.length,
              ).toBeLessThanOrEqual(1);
              expect(
                (await guestSessions()).length - guestBeforeAutomation.length,
              ).toBeLessThanOrEqual(1);
              expect(await sessionRow(admitted.threadId).count()).toBe(0);
              expect((await readWorkTree()).counts).toEqual(
                workBeforeAutomation,
              );
              await input.fill(text);
              await local.locator('input[type="file"]').setInputFiles({
                name: 'cold-first.png',
                mimeType: 'image/png',
                buffer: Buffer.from(
                  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
                  'base64',
                ),
              });
              const promptArrived = Promise.withResolvers<Route>();
              const releasePrompt = Promise.withResolvers<void>();
              const receivedTitle = Promise.withResolvers<string>();
              const releaseTitle = Promise.withResolvers<void>();
              let nativePrompts = 0;
              const recovered = admitted;
              const pickerBeforeDefaultSend = await savedEmployeeChoices();
              await taskQueue.configureAccount(viewerId, 2);
              const releaseNativeIntake = Promise.withResolvers<void>();
              const draftRuntime = startDraftPromptRuntime(
                () => releaseNativeIntake.promise,
              );
              const receiptUnavailable = Promise.withResolvers<void>();
              let failedReceiptReads = 0;
              const holdFirst = async (route: Route) => {
                const body = route.request().postDataJSON();
                if (body.endpoint !== 'session/prompt') return route.fallback();
                const { request } = JSON.parse(body.envelope).payload.args;
                if (request.sessionId !== recovered.nativeSessionId)
                  return route.fallback();
                if (body.promptReceipt) {
                  failedReceiptReads++;
                  await route.fulfill({ status: 503 });
                  receiptUnavailable.resolve();
                  return;
                }
                nativePrompts++;
                promptArrived.resolve(route);
                await releasePrompt.promise;
                const first = await route.fetch();
                expect([200, 202]).toContain(first.status());
                const [ticket] = await db<{ id: string }[]>`
                  select id from allrice_d_entry_task_queue
                  where request_id=${request.requestId} and native_session_id=${request.sessionId}
                `;
                expect(ticket?.id).toEqual(expect.any(String));
                return route.fulfill({
                  status: 202,
                  json: { taskId: ticket!.id, requestId: request.requestId },
                });
              };
              await page.route(teamRpcUrl, holdFirst);
              try {
                const staged = page.waitForResponse((reply) => {
                  const url = new URL(reply.url());
                  return (
                    url.pathname === '/api/v1/d-entry/account/attachment' &&
                    url.searchParams.get('sessionId') ===
                      recovered.nativeSessionId &&
                    url.searchParams.get('mediaType') === 'image/png'
                  );
                });
                await page.evaluate(() => {
                  Object.defineProperty(document, 'visibilityState', {
                    value: 'hidden',
                    configurable: true,
                  });
                  Object.defineProperty(document, 'hidden', {
                    value: true,
                    configurable: true,
                  });
                  document.dispatchEvent(new Event('visibilitychange'));
                });
                await local
                  .getByRole('button', { name: '发送消息', exact: true })
                  .click();
                const heldPrompt = await waitForAccountFixture(
                  'background draft first prompt handed to the new native root',
                  promptArrived.promise,
                ).catch(async (cause: unknown) => {
                  throw Error(
                    JSON.stringify({
                      ui: await page.locator('body').ariaSnapshot(),
                      native: await page.evaluate(() =>
                        window.__a6Observed?.inspect(),
                      ),
                      fixtureHostThread,
                      recovered,
                      calls: calls
                        .slice(-15)
                        .map(({ method, phase }) => ({ method, phase })),
                    }),
                    { cause },
                  );
                });
                const heldBody = heldPrompt.request().postDataJSON();
                expect(
                  JSON.parse(heldBody.envelope).payload.args.request.content,
                ).toEqual([
                  { type: 'file', receiptId: expect.any(String) },
                  { type: 'text', text },
                ]);
                expect(heldBody).not.toHaveProperty('draftTeam');
                expect(retiredTeamRequests).toEqual([]);
                const upload = await staged;
                expect(upload.status()).toBe(200);
                const imageReceipt = await upload.json();
                expect(imageReceipt).toMatchObject({
                  ok: true,
                  value: {
                    image: { mediaType: 'image/png', width: 1, height: 1 },
                  },
                });
                expect(
                  JSON.parse(heldPrompt.request().postDataJSON().envelope)
                    .payload.args.request.content[0].receiptId,
                ).toBe(imageReceipt.value.receiptId);
                expect(await page.evaluate(() => document.hidden)).toBe(true);
                await local.getByText(text, { exact: true }).waitFor();
                expect(
                  await page
                    .getByText('正在准备首条消息…', { exact: true })
                    .count(),
                ).toBe(0);
                expect(recovered.threadId).toBe(failedId);
                expect(creationAttempts).toEqual(
                  newRoot
                    ? [failedId, failedId, failedId]
                    : [failedId, failedId],
                );
                expect(recovered.employeeInstanceId).toBe(
                  created.employeeInstanceId,
                );
                const recoveredRow = sessionRow(recovered.threadId);
                const expectedTitle =
                  Array.from(text).slice(0, 36).join('') + '…';
                expect(await recoveredRow.count()).toBe(0);
                expect(
                  new URL(page.url()).searchParams.get('threadId'),
                ).not.toBe(recovered.threadId);
                expect(
                  await page.evaluate((threadId) => {
                    const opened = history.state?.allriceOpenedThread;
                    return (
                      typeof opened === 'string' &&
                      JSON.parse(opened)[3] === threadId
                    );
                  }, recovered.threadId),
                ).toBe(false);
                expect(nativePrompts).toBe(1);
                const prompt = heldPrompt.request().postDataJSON();
                const { requestId } = JSON.parse(prompt.envelope).payload.args
                  .request;
                const refused = await heldPrompt.fetch({
                  postData: {
                    ...prompt,
                    draftTeam: {
                      enabled: true,
                      revision: 0,
                      grantEpoch: randomUUID(),
                    },
                  },
                });
                expect(refused.ok()).toBe(false);
                expect(
                  await db`select id from allrice_d_entry_task_queue where request_id=${requestId}`,
                ).toEqual([]);
                // Let the accepted draft paint its provisional title before
                // delivering the stock Host's independently generated title.
                pendingNativeTitle = {
                  sessionId: recovered.nativeSessionId,
                  received: receivedTitle.resolve,
                  release: releaseTitle.promise,
                };
                releasePrompt.resolve();
                await waitForAccountFixture(
                  'unavailable receipt lookup before the native intake',
                  receiptUnavailable.promise,
                );
                expect(await recoveredRow.count()).toBe(0);
                releaseNativeIntake.resolve();
                await expectBuiltInDraftAdmission(recovered.nativeSessionId);
                await waitForThreadAddress(recovered.threadId);
                await expect
                  .poll(() =>
                    page.evaluate(() => history.state?.allriceOpenedThread),
                  )
                  .toBe(
                    JSON.stringify([
                      login.id,
                      recovered.workspaceId,
                      recovered.employeeInstanceId,
                      recovered.threadId,
                    ]),
                  );
                await recoveredRow
                  .getByText(expectedTitle, { exact: true })
                  .waitFor();
                releaseTitle.resolve();
                const nativeTitle = await waitForAccountFixture(
                  'authoritative title for the accepted draft',
                  receivedTitle.promise,
                );
                await recoveredRow
                  .getByText(nativeTitle, { exact: true })
                  .waitFor();
                expect(await savedEmployeeChoices()).toEqual(
                  pickerBeforeDefaultSend,
                );
                await page
                  .locator(
                    `[data-conversation-session="${recovered.nativeSessionId}"]`,
                  )
                  .getByText(text, { exact: true })
                  .first()
                  .waitFor();
                expect(
                  await page.getByText('消息已接收。', { exact: true }).count(),
                ).toBe(0);
                const nativeEditor = editor(recovered);
                await expect.poll(() => nativeEditor.isEditable()).toBe(true);
                await expect.poll(() => failedReceiptReads).toBeGreaterThan(0);
                await expect
                  .poll(() =>
                    nativeEditor.evaluate(
                      (node) => node === document.activeElement,
                    ),
                  )
                  .toBe(true);
                const renamed = '已核对的清单';
                await renameAccountSessionFromConversation(page, renamed);
                await recoveredRow
                  .getByText(renamed, { exact: true })
                  .waitFor();
                const savedAfterAutomation = await db<
                  { id: string }[]
                >`select id from allrice_chat_sessions where owner_id=${viewerId} and workspace_id=${workspaceId} order by id`;
                expect(
                  savedAfterAutomation.filter(
                    ({ id }) =>
                      !savedBeforeAutomation.some((row) => row.id === id),
                  ),
                ).toEqual(
                  savedBeforeAutomation.some(
                    ({ id }) => id === recovered.threadId,
                  )
                    ? []
                    : [{ id: recovered.threadId }],
                );
                expect(await guestSessions()).toEqual(
                  [
                    ...new Set([
                      ...guestBeforeAutomation,
                      recovered.nativeSessionId,
                    ]),
                  ].sort(),
                );
                expect(nativePrompts).toBe(1);
                expect(
                  explicitCreates.some(
                    ({ threadId }) => threadId === recovered.threadId,
                  ),
                ).toBe(true);
              } finally {
                releaseNativeIntake.resolve();
                releasePrompt.resolve();
                releaseTitle.resolve();
                pendingNativeTitle = undefined;
                await page.evaluate(() => {
                  Reflect.deleteProperty(document, 'visibilityState');
                  Reflect.deleteProperty(document, 'hidden');
                  document.dispatchEvent(new Event('visibilitychange'));
                });
                await page.unroute(teamRpcUrl, holdFirst);
                await draftRuntime.close();
              }
            } finally {
              await page.unroute(selectUrl, failOpen);
            }
            await page.evaluate(() => history.back());
            await waitForThreadAddress(created.threadId);
            await createdEditor.waitFor();
            expect(await createdEditor.textContent()).toBe(rejectedQuestion);
            await clearGuideDraft(createdEditor);
            const recovered = explicitCreates.at(-1);
            if (!recovered) throw Error('Missing the committed draft receipt');
            await page.evaluate(() => history.forward());
            await waitForThreadAddress(recovered.threadId);
            await editor(recovered).waitFor();
            await waitForFocusedRoot(recovered);
            expect(
              explicitCreates.some(
                ({ threadId }) => threadId === recovered.threadId,
              ),
            ).toBe(true);
            await page.evaluate(() => history.back());
            await waitForThreadAddress(created.threadId);
            await waitForFocusedRoot(created);
          } finally {
            await page.unroute(teamRpcUrl, rejectFirstPrompt);
          }
          phase = 'committed-history-switch';
          const createsBeforeHistorySwitch = explicitCreates.length;
          const socketCount = sockets.length;
          const savedAddress = page.url();
          // Build adjacent entries for the two saved sessions independently
          // of the earlier automation drafts and the retired native blank.
          await expandComposerSidebar();
          await clickSidebarSession(/^数据分析$/, pendingB.threadId);
          await waitForThreadAddress(pendingB.threadId);
          await waitForFocusedRoot(pendingB);
          await navigateTo(savedAddress);
          await waitForFocusedRoot(created);
          await page.evaluate(() => history.back());
          await waitForThreadAddress(pendingB.threadId);
          await editor(pendingB).waitFor();
          await page.evaluate(() => {
            window.__a6SelectionRpc = window.__a6Observed!.nextSelectionRpc();
            history.forward();
          });
          await expect(
            page.evaluate(() => window.__a6SelectionRpc),
          ).resolves.toEqual({
            threadId: created.threadId,
            nativeSessionId: created.nativeSessionId,
            urlThreadId: created.threadId,
            outcome: 'ok',
          });
          await createdEditor.waitFor();
          expect(sockets).toHaveLength(socketCount);
          expect(explicitCreates).toHaveLength(createsBeforeHistorySwitch);
          const createdUrl = page.url();
          const earlierUrl = new URL(createdUrl);
          earlierUrl.searchParams.set('threadId', threadId);
          const heldTarget = Promise.withResolvers<number>();
          const heldRestoration = Promise.withResolvers<number>();
          const releaseTarget = Promise.withResolvers<void>();
          const releaseRestoration = Promise.withResolvers<void>();
          const targetFinished = Promise.withResolvers<void>();
          const restorationFinished = Promise.withResolvers<void>();
          const hostSelection = vi.spyOn(modelCarrier!, 'setSelection');
          expect(
            await db`update allrice_employee_module_bindings
              set revoked_at=null,revision=revision+1
              where organization_id=${organizationId} and workspace_id=${workspaceId}
                and owner_id=${viewerId} and instance_id=${pendingB.employeeInstanceId}
                and module_id=${brandMediaRelease.moduleId} and revoked_at is not null
              returning revision`,
          ).toHaveLength(1);
          unlistedThread = pendingB.threadId;
          directory.revision++;
          await publishFixtureDirectory!(browserDirectory());
          await sidebar.getByText(unloadedTitle, { exact: true }).waitFor();
          const holdSwitches = async (route: Route) => {
            const target = bootstrapBrand(new URL(route.request().url()))
              ? brandThread(route.request())
              : route.request().postDataJSON().selection?.threadId;
            if (target !== pendingB.threadId && target !== created.threadId)
              return route.fallback();
            const reply = await route.fetch();
            if (target === pendingB.threadId) {
              heldTarget.resolve(reply.status());
              await releaseTarget.promise;
            } else {
              heldRestoration.resolve(reply.status());
              await releaseRestoration.promise;
            }
            try {
              await route.fulfill({ response: reply });
            } catch {
              // After the newer selection the browser may abort either reply.
            } finally {
              (target === pendingB.threadId
                ? targetFinished
                : restorationFinished
              ).resolve();
            }
          };
          await invalidateBrandPanelLease(pendingB.employeeInstanceId);
          await openDetails('数据分析');
          const panel = await holdBrandPanelOpening(
            pendingB.employeeInstanceId,
          );
          await page.route(selectUrl, holdSwitches);
          await page.route(bootstrapBrand, holdSwitches);
          try {
            await detailEntry('数据分析', '品牌自媒体').click();
            expect(await whileFixtureOpen(heldTarget.promise)).toBe(200);
            releaseTarget.resolve();
            await whileFixtureOpen(panel.requested);
            await editor(roots[1]!).waitFor();
            expect(page.url()).toBe(createdUrl);
            await detailsFor('数据分析').waitFor({ state: 'hidden' });
            await brandOpening
              .getByRole('button', { name: '返回聊天', exact: true })
              .click();
            expect(await whileFixtureOpen(heldRestoration.promise)).toBe(200);
            const retained = page.waitForResponse(
              (reply) =>
                reply.url() === selectUrl &&
                reply.request().postDataJSON().selection?.threadId ===
                  pendingB.threadId,
            );
            await page.evaluate(() => {
              window.__a6Observed!.cancelNavigation();
              window.__a6Observed!.openMain();
            });
            expect((await retained).status()).toBe(200);
            expect(hostSelection).toHaveBeenLastCalledWith(
              expect.objectContaining({
                threadId: pendingB.threadId,
                nativeSessionId: pendingB.nativeSessionId,
              }),
              expect.any(Number),
            );
            const finalSelection = page.waitForResponse(
              (reply) =>
                reply.url() === selectUrl &&
                reply.request().postDataJSON().selection?.threadId === threadId,
            );
            await navigateTo(earlierUrl.href);
            expect((await finalSelection).status()).toBe(200);
            releaseTarget.resolve();
            releaseRestoration.resolve();
            await whileFixtureOpen(
              Promise.all([
                targetFinished.promise,
                restorationFinished.promise,
              ]),
            );
            await editor(roots[0]!).waitFor();
            await page.waitForURL(earlierUrl.href);
            expect(await composerTeam.count()).toBe(0);
            if (pluginEvidence)
              await page.screenshot({
                path: join(pluginEvidence, 'team-employee-original-off.png'),
                animations: 'disabled',
              });
            expect(await createdEditor.isVisible()).toBe(false);
            expect(hostSelection).toHaveBeenLastCalledWith(
              expect.objectContaining({
                threadId,
                nativeSessionId: roots[0]!.nativeSessionId,
              }),
              expect.any(Number),
            );
          } finally {
            releaseTarget.resolve();
            releaseRestoration.resolve();
            await page.unroute(bootstrapBrand, holdSwitches);
            await page.unroute(selectUrl, holdSwitches);
            await panel.release();
            hostSelection.mockRestore();
          }
          phase = 'model-refresh';
          await navigateTo(createdUrl);
          expect((await page.reload())?.status()).toBe(200);
          await createdEditor.waitFor();
          await selectedModel.waitFor();
          const previousLocaleRevision = localeRevisions.at(-1) ?? -1;
          phase = 'locale-change';
          const localeResult = await page.evaluate(async () => {
            const transport = (
              window as Window & {
                __DSH_TRANSPORT__?: {
                  fetch(input: string, options: RequestInit): Promise<Response>;
                };
              }
            ).__DSH_TRANSPORT__;
            if (!transport) throw Error('Missing account transport');
            const reply = await transport.fetch('api/settings/mutate', {
              method: 'POST',
              body: JSON.stringify({
                type: 'client-request',
                method: 'settings/mutate',
                rpcId: crypto.randomUUID(),
                payload: {
                  args: {
                    ns: 'locale',
                    ops: [{ op: 'set', path: ['preference'], value: 'en' }],
                  },
                },
              }),
            });
            return (await reply.json()).result;
          });
          expect(localeResult).toMatchObject({ ok: true });
          await vi.waitFor(() =>
            expect(localeRevisions.at(-1) ?? -1).toBeGreaterThan(
              previousLocaleRevision,
            ),
          );
          expect(
            calls.filter(({ wireOk }) => wireOk).map(({ method }) => method),
          ).toEqual(
            expect.arrayContaining([
              'session/create',
              'commands/list',
              'schedule/catalog',
              'settings/mutate',
            ]),
          );
          const appearanceLogin = await createSession(viewerId);
          const acquired = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          heldAppearance.current = {
            loginId: appearanceLogin.id,
            acquired: acquired.resolve,
            release: release.promise,
          };
          const revokedThemeCalls: DEntryPageNativeCall[] = [];
          const blocked = nativeRpcProbe.run(revokedThemeCalls, () =>
            modelCarrier!.rpc(
              { ...context, sessionId: appearanceLogin.id },
              {
                accountId: state.bootstrap.accountId,
                endpoint: 'settings/mutate',
                envelope: JSON.stringify({
                  type: 'client-request',
                  rpcId: randomUUID(),
                  method: 'settings/mutate',
                  payload: {
                    args: {
                      ns: 'ui-theme',
                      ops: [{ op: 'set', path: ['preference'], value: 'dark' }],
                    },
                  },
                }),
              },
              active,
            ),
          );
          try {
            await whileFixtureOpen(
              Promise.race([
                acquired.promise,
                blocked.then(() => {
                  throw Error(
                    'Theme write completed before the revocation gate',
                  );
                }),
              ]),
            );
            await db`update allrice_sessions set revoked_at=now() where id=${appearanceLogin.id}`;
          } finally {
            release.resolve();
          }
          expect(await (await blocked).json()).toMatchObject({
            result: { ok: false },
          });
          expect(revokedThemeCalls).toEqual([]);
          phase = 'team-isolation-concurrent';
          const cohort = Array.from({ length: 13 }, (_, index) =>
            index < 9 ? `D${index + 1}` : `R2-${index - 8}`,
          );
          const fixtureFiles = join(host.root, 'fixture-plugin');
          const lead = directory.roots[0]!;
          const leadOrigin = await readDEntryEmployeeSessionOrigin(lead, db);
          if (!leadOrigin) throw Error('Missing fixture employee');
          const cohortRoots = new Map<string, typeof lead>();
          for (const label of cohort) {
            const { sessionId } = z.object({ sessionId: z.string() }).parse(
              await guestRpc('session/create', {
                request: {
                  workspaceId: lead.nativeWorkspaceId,
                  agentPreset: 'standard',
                },
              }),
            );
            const { id } = await createChatSession(
              context,
              { workspaceId, employeeInstanceId, title: label },
              { executionGeneration: '4.0', sessionId: randomUUID() },
            );
            const root = { ...lead, threadId: id, nativeSessionId: sessionId };
            const { cwd, preset } = leadOrigin.binding;
            await db.begin(async (tx) => {
              expect(
                await claimDEntryEmployeeSessionRoot(
                  tx,
                  { ...root, cwd },
                  leadOrigin.preset,
                ),
              ).toBeTruthy();
              await pinDEntryEmployeeSession(tx, {
                ...root,
                cwd,
                preset,
                parentNativeSessionId: null,
              });
            });
            const entry = directory.workspace.sessions.find(
              ({ id }) => id === lead.threadId,
            )!;
            directory.workspace.sessions.push({ ...entry, id, title: label });
            directory.roots.push(root);
            cohortRoots.set(label, root);
          }
          const labelByRoot = new Map(
            [...cohortRoots].map(([label, root]) => [
              root.nativeSessionId,
              label,
            ]),
          );
          const accepted = new Map<
            string,
            Extract<DEntryTaskInboxReceipt, { kind: 'accepted' }>
          >();
          const nativeEnd = z.object({
            reason: z.string(),
            turn: z.int().positive(),
          });
          await taskQueue.configureAccount(viewerId, cohort.length);
          directory.revision++;
          await publishFixtureDirectory!(browserDirectory());
          const concurrent = [...cohortRoots]
            .filter(([label]) => label !== 'D1' && label !== 'D9')
            .slice(0, 8);
          const burstIds = new Set(
            concurrent.map(([, root]) => root.nativeSessionId),
          );
          const burstAuthorization = Promise.withResolvers<void>();
          const arrived = new Set<string>();
          taskForBrowserRpc = taskRuntime = createAccountTaskRuntime({
            host: hostKey,
            lifetime: active,
            store: accountStore,
            async authorizePrompt(login, id, signal) {
              if (burstIds.has(id)) {
                arrived.add(id);
                if (arrived.size === burstIds.size)
                  burstAuthorization.resolve();
                await waitForAccountFixture(
                  'eight overlapping browser admissions',
                  burstAuthorization.promise,
                );
                signal.throwIfAborted();
              }
              return authorizeFixturePrompt(login, id);
            },
            businessProof: {
              assertSource: unexpected,
              assertBuiltinModule: unexpected,
              assertScheduleAdmission: unexpected,
            },
            ports: {
              sessionAuthority: {
                async dispatch(login, _host, _target, id, signal, send) {
                  const { preset } = await authorizeFixturePrompt(login, id);
                  return send(id, signal, {
                    current: preset,
                    currentContext: async () => login,
                  });
                },
              },
              sessionNative: {
                ensurePreset: unexpected,
                create: unexpected,
                inspect: unexpected,
                selectBlankPreset: unexpected,
              },
              recoveryAuthority: { withCurrent: unexpected },
              nativeInbox: {
                async send(task, signal) {
                  const label = labelByRoot.get(task.nativeSessionId);
                  if (!label) throw Error('Unexpected cohort prompt');
                  await expect(
                    guestRpc('session/prompt', { request: task.input.request }),
                  ).resolves.toEqual({ accepted: true });
                  const read = z.object({
                    messageId: z.string(),
                    cursor: z.int().nonnegative(),
                  });
                  const fact = await vi.waitFor(
                    async () =>
                      read.parse(
                        JSON.parse(
                          await readFile(
                            join(fixtureFiles, `met308-${label}-inbox.json`),
                            'utf8',
                          ),
                        ),
                      ),
                    { timeout: 4_000 },
                  );
                  signal.throwIfAborted();
                  const receipt = {
                    kind: 'accepted' as const,
                    executionId: task.id,
                    attemptId: task.attempt!.attemptId,
                    receiptId: fact.messageId,
                    ...fact,
                  };
                  accepted.set(task.id, receipt);
                  return receipt;
                },
                async observe(task) {
                  const receipt = accepted.get(task.id);
                  if (!receipt) return { kind: 'unknown' };
                  const label = labelByRoot.get(task.nativeSessionId);
                  let raw;
                  try {
                    raw = await readFile(
                      join(fixtureFiles, `met308-${label}-end.json`),
                      'utf8',
                    );
                  } catch (error) {
                    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
                      return receipt;
                    throw error;
                  }
                  const end = nativeEnd.parse(JSON.parse(raw));
                  return {
                    ...receipt,
                    kind: end.reason === 'completed' ? 'succeeded' : 'failed',
                    acceptance: receipt,
                    terminalTurn: end.turn,
                  };
                },
                resume: unexpected,
              },
            },
          });
          try {
            const accountId = state.bootstrap.accountId;
            const submitBurst = (sender: Page, roots: typeof concurrent) =>
              sender.evaluate(
                async ({ account, prompts }) => {
                  return Promise.all(
                    prompts.map(async ({ label, sessionId }) => {
                      const started = performance.now();
                      const response = await fetch(
                        '/api/v1/d-entry/account/rpc',
                        {
                          method: 'POST',
                          headers: { 'content-type': 'application/json' },
                          body: JSON.stringify({
                            accountId: account,
                            endpoint: 'session/prompt',
                            envelope: JSON.stringify({
                              type: 'client-request',
                              method: 'session/prompt',
                              rpcId: crypto.randomUUID(),
                              payload: {
                                args: {
                                  request: {
                                    sessionId,
                                    requestId: crypto.randomUUID(),
                                    mode: 'queue',
                                    content: [
                                      {
                                        type: 'text',
                                        text: 'MET-308 ' + label,
                                      },
                                    ],
                                  },
                                },
                              },
                            }),
                          }),
                        },
                      );
                      const body = await response.json();
                      return {
                        label,
                        status: response.status,
                        result: body.result,
                        elapsedMs: Math.round(performance.now() - started),
                      };
                    }),
                  );
                },
                {
                  account: accountId,
                  prompts: roots.map(([label, root]) => ({
                    label,
                    sessionId: root.nativeSessionId,
                  })),
                },
              );
            const burstResults = await (async () => {
              // The fixture speaks HTTP/1.1. Two browser contexts let all
              // eight requests reach the admission barrier simultaneously.
              const extra = await page.context().browser()!.newContext();
              try {
                await extra.addCookies(await page.context().cookies(origin));
                const sender = await extra.newPage();
                const burstPage = new URL('/__pr15d_burst', origin).href;
                await sender.route(burstPage, (route) =>
                  route.fulfill({
                    contentType: 'text/html',
                    body: '<!doctype html>',
                  }),
                );
                await sender.goto(burstPage);
                const results = await Promise.all([
                  submitBurst(page, concurrent.slice(0, 4)),
                  submitBurst(sender, concurrent.slice(4)),
                ]);
                return results.flat();
              } finally {
                await extra.close();
              }
            })();
            expect(arrived.size).toBe(8);
            expect(burstResults).toEqual(
              concurrent.map(([label]) => ({
                label,
                status: 200,
                result: { ok: true, value: { accepted: true } },
                elapsedMs: expect.any(Number),
              })),
            );
            console.info(
              'PR-15D eight overlapping browser prompt receipts (ms)',
              burstResults.map(({ elapsedMs }) => elapsedMs),
            );
            for (const [label, root] of cohortRoots) {
              if (burstIds.has(root.nativeSessionId)) continue;
              const next = new URL(createdUrl);
              next.searchParams.set('threadId', root.threadId);
              await navigateTo(next.href);
              await editor(root).waitFor();
              await waitForFocusedRoot(root);
              const result = await page.evaluate(
                async ({ sessionId, label }) => {
                  const transport = (
                    window as Window & {
                      __DSH_TRANSPORT__?: {
                        fetch(
                          input: string,
                          options: RequestInit,
                        ): Promise<Response>;
                      };
                    }
                  ).__DSH_TRANSPORT__;
                  if (!transport) throw Error('Missing account transport');
                  const reply = await transport.fetch('api/session/prompt', {
                    method: 'POST',
                    body: JSON.stringify({
                      type: 'client-request',
                      method: 'session/prompt',
                      rpcId: crypto.randomUUID(),
                      payload: {
                        args: {
                          request: {
                            sessionId,
                            requestId: crypto.randomUUID(),
                            mode: 'queue',
                            content: [
                              { type: 'text', text: 'MET-308 ' + label },
                            ],
                          },
                        },
                      },
                    }),
                  });
                  const body = await reply.text();
                  if (!reply.ok)
                    throw Error(
                      `Fixture ${label} prompt failed (${reply.status}): ${body}`,
                    );
                  return JSON.parse(body).result;
                },
                { sessionId: root.nativeSessionId, label },
              );
              expect(result, label).toEqual({
                ok: true,
                value: { accepted: true },
              });
            }
            const statuses = () => db<
              {
                native_session_id: string;
                input: Record<string, unknown>;
                state: string;
              }[]
            >`
              select native_session_id,input,state from allrice_d_entry_task_queue
              where native_session_id=any(${db.array([...labelByRoot.keys()])}::text[])
                and employee_instance_id=${employeeInstanceId} and login_session_id=${login.id}`;
            const running = await statuses();
            expect(running).toHaveLength(13);
            for (const row of running) {
              expect(row.state).toBe('running');
              expect(row.input.builtInDelegation).toMatchObject({
                kind: 'built-in',
                binding: { nativeSessionId: row.native_session_id },
              });
              expect(row.input).not.toHaveProperty('admittedTeamIntent');
            }
            await writeFile(join(fixtureFiles, 'release-met308'), '');
            await vi.waitFor(
              async () => {
                const rows = await statuses();
                expect(rows.map(({ state }) => state)).toEqual(
                  Array.from({ length: 13 }, () => 'succeeded'),
                );
              },
              { timeout: 16_000 },
            );
            console.info('MET-308 Chromium Team cohort completed', cohort);
          } finally {
            burstAuthorization.resolve();
            await writeFile(join(fixtureFiles, 'release-met308'), '');
            await taskForBrowserRpc.close();
          }
          await refreshFixtureTitles!();
          phase = 'warm-idle-new-session';
          const measureDistribution =
            process.env.ALLRICE_RUN_IDLE_OPEN_SAMPLES === '1';
          const warmRoots = [...cohortRoots.values()];
          // Open the saved Session on the same warm Host after the stress cohort.
          // A finished DB task can still leave a burst of updates in the old document.
          const foreground = warmRoots.findLast(
            ({ nativeSessionId }) => !burstIds.has(nativeSessionId),
          )!;
          const durations: number[] = [];
          const cleanRefocus: number[] = [];
          const heldFrames = new Set<string>();
          for (const prior of measureDistribution ? warmRoots : [foreground]) {
            const address = new URL(createdUrl);
            address.searchParams.set('threadId', prior.threadId);
            await navigateTo(address.href);
            await waitForFocusedRoot(prior);
            await editor(prior).waitFor();
            const createdBeforeClick = explicitCreates.length;
            const plus = page.getByRole('button', {
              name: /和 产品策划 开新会话/,
            });
            // Hold the Guest's matching catalog and access updates until
            // the new native editor receives focus.
            const releaseCatalog = Promise.withResolvers<void>();
            const held: NonNullable<typeof warmDraftCatalog> = {
              resume: releaseCatalog.promise,
              frames: heldFrames,
            };
            warmDraftCatalog = held;
            try {
              durations.push(
                await timeIdleNewSessionClick(page, plus, {
                  differentFrom: prior.nativeSessionId,
                  measureDistribution,
                }),
              );
            } catch (error) {
              console.info('Warm idle new Session timing', {
                workerFixture: warmFixtureTiming,
                browser: warmBrowserTiming,
                heldFrames: [...held.frames],
                selection: await page.evaluate((nativeSessionId) => {
                  const view = window.__a6Observed!;
                  const { active, account, workspaces } = view.inspect();
                  const port = window.__ALLRICE_ACCOUNT_WORKBENCH__!;
                  const root = port
                    .getDirectory()
                    ?.roots.find(
                      ({ target }) =>
                        target.nativeSessionId === nativeSessionId,
                    );
                  return {
                    active,
                    account,
                    bound: root && port.isHostSelectionCurrent?.(root.target),
                    member: workspaces.some(({ sessionIds }) =>
                      sessionIds.includes(nativeSessionId ?? ''),
                    ),
                    catalog:
                      root &&
                      view.inspectSidebar(
                        root.target.threadId,
                        root.target.nativeSessionId,
                      ),
                  };
                }, held.sessionId),
                pageErrors: errors.slice(-4),
                consoleErrors: consoleErrors.slice(-4),
              });
              throw error;
            } finally {
              warmDraftCatalog = undefined;
              releaseCatalog.resolve();
            }
            const focused = await page.evaluate(
              () =>
                (
                  window.__a6Observed?.inspect() as
                    { active?: string } | undefined
                )?.active,
            );
            if (durations.length === 1) expect(held.sessionId).toBe(focused);
            const blank = explicitCreates.find(
              ({ nativeSessionId }) => nativeSessionId === focused,
            )!;
            await waitForFocusedRoot(blank);
            expect(await sessionRow(blank.threadId).count()).toBe(0);
            expect(
              explicitCreates.length - createdBeforeClick,
            ).toBeLessThanOrEqual(1);
            const beforeRefocus = explicitCreates.length;
            cleanRefocus.push(await timeIdleNewSessionClick(page, plus));
            await waitForFocusedRoot(blank);
            expect(explicitCreates).toHaveLength(beforeRefocus);
          }
          const sorted = durations.toSorted((a, b) => a - b);
          const p50 = sorted[Math.ceil(sorted.length * 0.5) - 1]!;
          const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1]!;
          console.info('Warm idle new Session click to editable', {
            durations,
            cleanRefocus,
            p50,
            p95,
            heldFrames: [...heldFrames],
            workerFixture: warmFixtureTiming,
            browser: warmBrowserTiming,
          });
          expect(heldFrames.has('pre-selection workspace projection')).toBe(
            true,
          );
          expect(p50).toBeLessThan(idleNewSessionBudgetMs);
          expect(p95).toBeLessThan(idleNewSessionBudgetMs);
          expect(Math.max(...cleanRefocus)).toBeLessThan(
            idleNewSessionBudgetMs,
          );
          phase = 'native-model-selection';
          await expandComposerSidebar();
          await clickSidebarNewSession(
            page.getByRole('button', {
              name: '和 产品策划 开新会话',
              exact: true,
            }),
          );
          const offRoot = explicitCreates.at(-1)!;
          await waitForFocusedRoot(offRoot);
          const offEditor = editor(offRoot);
          const offText = '请单独整理这份资料，保留每条记录的来源。';
          await offEditor.fill(offText);
          const nativePicker = modelTrigger();
          await nativePicker.click();
          const choices = await openDraftModelChoices();
          await choices
            .getByRole('menuitemradio', { name: /GPT-6\.2 Sol.*OpenAI API/ })
            .click();
          await expect
            .poll(() => nativePicker.innerText())
            .toMatch(/OpenAI API.*High/s);
          await expect(
            readDEntryAccountModelSelection(offRoot, db),
          ).resolves.toMatchObject({
            selected: {
              provider: 'openai',
              model: 'gpt-6.2-sol',
              reasoningEffort: 'high',
            },
          });
          expect(await offEditor.innerText()).toBe(offText);
          expect(await sessionRow(offRoot.threadId).count()).toBe(0);
          await nativePicker.click();
          await (
            await openDraftModelChoices()
          )
            .getByRole('menuitemradio', {
              name: /GPT-6\.2 Sol.*Codex OAuth/,
            })
            .click();
          await expect
            .poll(() => nativePicker.innerText())
            .toMatch(/Codex OAuth.*High/s);
          await expect
            .poll(() => readDEntryAccountModelSelection(offRoot, db))
            .toMatchObject({
              selected: {
                provider: 'openai-codex',
                model: 'gpt-6.2-sol',
                reasoningEffort: 'high',
              },
            });
          expect(await offEditor.innerText()).toBe(offText);
          phase = 'draft-zero-history-roster';
          const zeroName = '新入职科研助理';
          const zero = await createEmployeeInstance(context, {
            expectedOwnerId: viewerId,
            workspaceId,
            requestId: randomUUID(),
            profile: { name: zeroName },
          });
          const zeroVersion = {
            id: zero.source.employeeVersionId,
            manifest: { name: zeroName },
          };
          directory.workspace.employees.push({
            id: zero.id,
            instanceId: zero.id,
            employeeId: zero.id,
            isDefault: false,
            currentVersion: zeroVersion,
            versions: [zeroVersion],
          });
          directory.revision++;
          const industryReply = Promise.withResolvers<void>();
          const packRoute = '**/api/v1/me/industry-packs?*';
          const pack = materialsSciencePackRelease;
          let coldPackRead = false;
          const fillPack = async (route: Route) => {
            coldPackRead = true;
            await industryReply.promise;
            await route.fulfill({
              json: {
                organizationId,
                workspaceId,
                viewerId,
                packs: [
                  {
                    packId: pack.packId,
                    displayName: pack.displayName,
                    shortName: pack.shortName,
                    description: pack.description,
                    contentVersion: pack.contentVersion,
                    contractVersion: pack.contractVersion,
                    releaseDigest: pack.releaseDigest,
                    memoryTierMiB: pack.defaultMemoryTierMiB,
                    revision: 1,
                    volumeHealth: 'mounted',
                    volumes: pack.volumes,
                    catalog: pack.catalog,
                    employees: [
                      {
                        instanceId: zero.id,
                        enabled: true,
                        optedOut: false,
                        bindingRevision: 1,
                        revokedAt: null,
                      },
                    ],
                    canManage: false,
                  },
                ],
              },
            });
          };
          await page.route(packRoute, fillPack);
          // A roster update refreshes Team access on the current root.
          // Observe that exact authorized reply before opening the draft or
          // changing the shared fixture's authority from a second page.
          const rosterTeam = page
            .waitForRequest(
              (request) =>
                teamAccessSession(request) === offRoot.nativeSessionId,
              { timeout: 15_000 },
            )
            .then((request) => request.response());
          void rosterTeam.catch(() => {});
          await publishFixtureDirectory!(browserDirectory());
          const rosterReply = await rosterTeam;
          expect(rosterReply?.status()).toBe(200);
          expect(await rosterReply?.json()).toMatchObject({
            result: { ok: true },
          });
          const zeroPlus = page.getByRole('button', {
            name: `和 ${zeroName} 开新会话`,
          });
          phase = 'draft-zero-history-open';
          const emptyRows = () => db<{ id: string }[]>`
            select id from allrice_chat_sessions where employee_instance_id=${zero.id} and archived_at is null
          `;
          const assertNoFirstTurn = async (id: string) => {
            expect(
              await db`select id from allrice_d_entry_task_queue where thread_id=${id}`,
            ).toEqual([]);
            expect(
              await db`select run_id from allrice_employee_runs where session_id=${id}`,
            ).toEqual([]);
            expect(
              await db`select l.id from allrice_model_usage_ledger l
              join allrice_route_decisions d on d.id=l.route_decision_id
              join allrice_employee_runs r on r.run_id=d.run_id where r.session_id=${id}`,
            ).toEqual([]);
          };
          const originalDraftViewport = page.viewportSize()!;
          let createGate = Promise.withResolvers<void>();
          const selectSeen = Promise.withResolvers<void>();
          const holdNewDraft = async (route: Route) => {
            if (
              route.request().method() !== 'POST' ||
              route.request().postDataJSON()?.selection?.employeeInstanceId !==
                zero.id
            )
              return route.fallback();
            selectSeen.resolve();
            await createGate.promise;
            await route.fallback();
          };
          async function returnToForeground() {
            await expandComposerSidebar();
            await employeeHeader(/^产品策划$/).press('ArrowRight');
            if (!(await sessionRow(foreground.threadId).isVisible()))
              await sidebar
                .getByRole('group', { name: '产品策划的会话' })
                .getByRole('button', { name: /展开其余|展开更多会话/ })
                .click();
            await clickSidebarSession(/^产品策划$/, foreground.threadId);
            await waitForFocusedRoot(foreground);
          }
          await page.route('**/api/v1/d-entry/account/select', holdNewDraft);
          try {
            await page.setViewportSize({ width: 390, height: 844 });
            await page
              .locator('[data-sidebar-drawer][data-sidebar-collapsed]')
              .waitFor();
            await expandComposerSidebar();
            const first = await readFirstNewSessionFrame(zeroPlus);
            await waitForAccountFixture(
              'mobile new-session Host selection',
              selectSeen.promise,
            );
            expect(first).toEqual({
              drawer: false,
              editors: 0,
              title: `你好，我是${zeroName}`,
              cards: ['apps', 'guide'],
            });
            const opening = page.locator('[data-allrice-pending-new-session]');
            await opening.getByRole('button', { name: '展开侧边栏' }).click();
            await page.locator('#chat-sidebar[data-mobile-page]').waitFor();
            createGate.resolve();
            await expect
              .poll(() => explicitCreates.at(-1)?.employeeInstanceId)
              .toBe(zero.id);
            const zeroRoot = explicitCreates.at(-1)!;
            await waitForFocusedRoot(zeroRoot);
            const mobileDrawer = page.locator(
              '#chat-sidebar[data-mobile-page]',
            );
            expect(await mobileDrawer.isVisible()).toBe(true);
            await mobileDrawer
              .getByRole('button', { name: '收起侧边栏' })
              .click();
            const hot = editor(zeroRoot);
            await hot.waitFor();
            const beforeMobile = (await hot.boundingBox())!;
            await page.setViewportSize(originalDraftViewport);
            const before = (await hot.boundingBox())!;
            await expect.poll(() => coldPackRead).toBe(true);
            industryReply.resolve();
            await nativeConversation(page)
              .locator('[data-guide-pages="3"]')
              .waitFor();
            const after = (await hot.boundingBox())!;
            expect({ y: after.y, height: after.height }).toEqual({
              y: before.y,
              height: before.height,
            });
            expect(await emptyRows()).toEqual([{ id: zeroRoot.threadId }]);
            expect(await sessionRow(zeroRoot.threadId).count()).toBe(0);
            await assertNoFirstTurn(zeroRoot.threadId);
            await page.setViewportSize({ width: 390, height: 844 });
            const afterMobile = (await hot.boundingBox())!;
            expect({ y: afterMobile.y, height: afterMobile.height }).toEqual({
              y: beforeMobile.y,
              height: beforeMobile.height,
            });
            // The industry detail owns the only mobile return entry.
            await blankSessionGuide(page)
              .locator('[data-guide-page="industry"]')
              .click();
            await expectGuideBackButton(page);
            await page
              .getByRole('button', { name: '返回新会话', exact: true })
              .press('Escape');
            await page
              .getByRole('button', { name: '展开侧边栏', exact: true })
              .waitFor();
            await page.setViewportSize(originalDraftViewport);
            // Use a completed history row to release the active blank view.
            // The separate saved-but-empty fixture is hidden when unfocused.
            await returnToForeground();
            // An already resolved workspace catalog must project the third card
            // before the next Host selection reply, even across employees.
            createGate = Promise.withResolvers<void>();
            await page.setViewportSize({ width: 390, height: 844 });
            await page
              .locator('[data-sidebar-drawer][data-sidebar-collapsed]')
              .waitFor();
            await expandComposerSidebar();
            const warm = await readFirstNewSessionFrame(zeroPlus);
            expect(warm).toEqual({
              drawer: false,
              editors: 0,
              title: `你好，我是${zeroName}`,
              cards: ['industry', 'apps', 'guide'],
            });
            await page.evaluate(recordGuidePaints);
            createGate.resolve();
            await waitForFocusedRoot(zeroRoot);
            await nativeConversation(page)
              .locator('[data-guide-pages="3"]')
              .waitFor();
            const paints = await collectGuidePaints(
              page,
              zeroRoot.nativeSessionId,
            );
            expect(paints.home).toHaveLength(1);
            expect(paints.home[0]?.cards).toEqual([
              'industry',
              'apps',
              'guide',
            ]);
            expect(await emptyRows()).toEqual([{ id: zeroRoot.threadId }]);
            await returnToForeground();
            console.info('Mobile new-session first frames', {
              cold: first.cards,
              warm: warm.cards,
              native: paints.home[0]?.cards,
            });
          } finally {
            createGate.resolve();
            industryReply.resolve();
            await page.unroute(
              '**/api/v1/d-entry/account/select',
              holdNewDraft,
            );
            await page.unroute(packRoute, fillPack);
            await page.setViewportSize(originalDraftViewport);
          }
          // A cold zero-history draft may check the native Team affordance
          // for the admitted root. It must stay out of the retired directory.
          phase = 'draft-zero-history-cold';
          const coldPage = await page.context().newPage();
          await coldPage.setViewportSize(originalViewport);
          try {
            const coldTeamRequests: string[] = [];
            const coldTeamRoots: string[] = [];
            coldPage.on('request', (request) => {
              if (isRetiredTeamRequest(request))
                coldTeamRequests.push(request.url());
              const nativeId = teamAccessSession(request);
              if (nativeId) coldTeamRoots.push(nativeId);
            });
            const draftUrl = new URL(createdUrl);
            draftUrl.search = new URLSearchParams({
              workspaceId,
              employeeInstanceId: zero.id,
              mode: 'draft',
            }).toString();
            isolatedDocumentEmployee = zero.id;
            await coldPage.goto(draftUrl.href, {
              waitUntil: 'domcontentloaded',
            });
            const local = nativeConversation(coldPage);
            const field = local.getByRole('textbox');
            const toggle = local.getByRole('switch', {
              name: '当前会话的团队协作',
            });
            await field.waitFor();
            expect(await toggle.count()).toBe(0);
            await field.fill('新会话的未发送草稿');
            const element = await field.elementHandle();
            expect(coldTeamRequests).toEqual([]);
            expect(
              await element?.evaluate(
                (node) => node === document.activeElement,
              ),
            ).toBe(true);
            expect(await field.innerText()).toBe('新会话的未发送草稿');
            const rows = await emptyRows();
            expect(rows).toHaveLength(1);
            const id = rows[0]!.id;
            const nativeId = explicitCreates.find(
              ({ threadId }) => threadId === id,
            )?.nativeSessionId;
            expect(nativeId).toBeDefined();
            expect(coldTeamRoots.every((root) => root === nativeId)).toBe(true);
            expect(
              await coldPage.locator(`[data-row-key="session:${id}"]`).count(),
            ).toBe(0);
            await assertNoFirstTurn(id);

            for (const loss of ['employee', 'login'] as const) {
              // A new document can admit the restored employee after the
              // previous document recorded the employee-wide denial.
              if (loss === 'login')
                await coldPage.reload({ waitUntil: 'domcontentloaded' });
              const name = '数据分析';
              const target = pendingB.employeeInstanceId;
              const detail = coldPage.getByRole('dialog', {
                name: `${name}员工详情`,
                exact: true,
              });
              const edit = detail.getByRole('button', {
                name: '编辑员工',
                exact: true,
              });
              const editor = coldPage.getByRole('dialog', {
                name: '编辑人设',
                exact: true,
              });
              const brandPath = `/api/v1/employee-instances/${target}/modules`;
              const readsDirectory = (url: URL) =>
                url.pathname === brandPath && !url.searchParams.has('view');
              const loading = '正在读取应用插件…';
              const expectQuietDetails = async () => {
                const team = detail.getByRole('button', {
                  name: '团队协作',
                  exact: true,
                });
                await team.waitFor();
                expect(await detail.getByText(loading).count()).toBe(0);
              };
              const close = { name: '关闭', exact: true };
              const initialDirectory = coldPage.waitForResponse((reply) =>
                readsDirectory(new URL(reply.url())),
              );
              void initialDirectory.catch(() => {});
              await clickEmployeeDetails(coldPage, name);
              await edit.waitFor();
              await expectQuietDetails();
              const initialReply = await initialDirectory;
              expect(initialReply.ok()).toBe(true);
              expect(await initialReply.finished()).toBeNull();
              await detail
                .getByRole('button', { name: '品牌自媒体', exact: true })
                .waitFor();
              await detail.getByRole('button', close).click();
              await detail.waitFor({ state: 'hidden' });

              const replacement =
                loss === 'login' ? await createSession(viewerId) : undefined;
              if (replacement) {
                expect(replacement.id).not.toBe(login.id);
                await db`update allrice_sessions set revoked_at=clock_timestamp() where id=${replacement.id}`;
              }
              const sawBrand = Promise.withResolvers<PlaywrightRequest>();
              const releaseBrand = Promise.withResolvers<void>();
              const holdDirectory = async (route: Route) => {
                const request = route.request();
                sawBrand.resolve(request);
                await releaseBrand.promise;
                if (replacement) {
                  const headers = new Headers(await request.allHeaders());
                  headers.set('cookie', `allrice_session=${replacement.token}`);
                  const reply = await fetch(request.url(), { headers });
                  return route
                    .fulfill({
                      status: reply.status,
                      headers: Object.fromEntries(reply.headers),
                      body: Buffer.from(await reply.arrayBuffer()),
                    })
                    .catch(() => {});
                }
                await route.fallback().catch(() => {});
              };
              let withdrawnAssignment: string | undefined;
              await coldPage.route(readsDirectory, holdDirectory);
              try {
                await clickEmployeeDetails(coldPage, name);
                await expectQuietDetails();
                await edit.click();
                await editor
                  .getByRole('textbox', { name: '名字', exact: true })
                  .waitFor();
                const brandRequest = await waitForAccountFixture(
                  'BrandMedia directory revalidation',
                  sawBrand.promise,
                );
                expect(
                  brandRequest.headers()['x-allrice-expected-session-id'],
                ).toBe(login.id);
                const refused = coldPage.waitForResponse(
                  (reply) => reply.request() === brandRequest,
                );
                void refused.catch(() => {});
                if (loss === 'employee') {
                  const [assignment] = await db<{ id: string }[]>`
                    update allrice_employee_assignments a set active=false
                    from allrice_employee_instances i where i.id=${target}
                      and i.owner_id=${viewerId} and i.workspace_id=${workspaceId}
                      and a.id=i.assignment_id and a.active returning a.id`;
                  withdrawnAssignment = assignment?.id;
                  expect(withdrawnAssignment).toBeTruthy();
                }
                releaseBrand.resolve();
                const response = await waitForAccountFixture(
                  'real module authority denial',
                  refused,
                );
                expect(response.status()).toBe(loss === 'employee' ? 403 : 401);
                expect(response.headers()['x-allrice-panel-access-loss']).toBe(
                  loss,
                );
                await editor.waitFor({ state: 'hidden' });
                expect(coldTeamRequests).toEqual([]);
                expect(
                  await coldPage.getByRole('dialog').getByText(loading).count(),
                ).toBe(0);
                const denied = coldPage.getByRole('dialog', {
                  name: 'AI 员工详情',
                  exact: true,
                });
                const deniedNotice = denied.getByText(
                  '无法读取这位 AI 员工的当前详情，请重新打开或联系管理员核对配发。',
                );
                if (await denied.isVisible()) {
                  await denied.getByRole('button', close).click();
                  await denied.waitFor({ state: 'hidden' });
                }
                await clickEmployeeDetails(coldPage, name);
                await deniedNotice.waitFor();
                expect(await detail.count()).toBe(0);
                expect(
                  await denied
                    .getByRole('button', { name: '编辑员工', exact: true })
                    .count(),
                ).toBe(0);
                expect(await denied.getByText(loading).count()).toBe(0);
                await denied.getByRole('button', close).click();
              } finally {
                releaseBrand.resolve();
                await coldPage.unroute(readsDirectory, holdDirectory);
                if (withdrawnAssignment)
                  await db`update allrice_employee_assignments set active=true where id=${withdrawnAssignment}`;
              }
            }
          } finally {
            await coldPage.close();
          }
          phase = 'draft-zero-history-retire';
          const oldRootReads: string[] = [];
          const recordOldRootRead = (request: PlaywrightRequest) => {
            if (teamAccessSession(request) === offRoot.nativeSessionId)
              oldRootReads.push(request.url());
          };
          page.on('request', recordOldRootRead);
          try {
            await navigateTo(createdUrl);
            await createdEditor.waitFor();
            expect(oldRootReads).toEqual([]);
          } finally {
            page.off('request', recordOldRootRead);
          }
          const unsentDraft = '回收原生视图前可继续保存的本地输入';
          await createdEditor.fill(unsentDraft);
          // Record the retired document's shield before the normal navigation.
          const retirementPrefix = 'A8 account retirement ';
          await page.evaluate((prefix) => {
            const stylesheet = document.querySelector<HTMLLinkElement>(
              'link[href="/managed/employee-account-entry.css"]',
            );
            const app = document.getElementById('app');
            if (!stylesheet || !app) throw Error('Managed mount is missing');
            stylesheet.disabled = true;
            let portal: HTMLElement | undefined;
            const observer = new MutationObserver(() => {
              if (
                !document.querySelector(
                  '[data-allrice-account-reconnect-status="shield"]',
                )
              )
                return;
              if (!portal) {
                portal = document.createElement('div');
                portal.textContent = 'Private portal during account revocation';
                document.body.append(portal);
              }
              if (portal.inert && !portal.getClientRects().length) {
                console.info(
                  prefix +
                    JSON.stringify({
                      app: app.inert && !app.getClientRects().length,
                      portal: true,
                    }),
                );
                observer.disconnect();
              }
            });
            observer.observe(document.body, {
              childList: true,
              subtree: true,
              attributes: true,
              attributeFilter: ['style', 'inert'],
            });
          }, retirementPrefix);
          const deniedLocation = (url: URL) =>
            url.searchParams.get('openError') === 'denied';
          const allowDeniedNavigation = Promise.withResolvers<void>();
          await page.route(
            deniedLocation,
            async (route) => {
              await whileFixtureOpen(allowDeniedNavigation.promise);
              await route.continue();
            },
            { times: 1 },
          );
          const observedRetirement = page.waitForEvent('console', {
            predicate: (message) =>
              message.type() === 'info' &&
              message.text().startsWith(retirementPrefix),
            timeout: 15_000,
          });
          try {
            revoked.abort(new DEntryAccountBrowserRevoked());
            const retirement = await observedRetirement;
            expect(
              JSON.parse(retirement.text().slice(retirementPrefix.length)),
            ).toEqual({ app: true, portal: true });
          } finally {
            allowDeniedNavigation.resolve();
          }
          const saveNotice = page.getByRole('alert').filter({
            hasText: '暂时无法保存未发送的草稿',
          });
          await saveNotice.waitFor();
          expect(deniedLocation(new URL(page.url()))).toBe(false);
          await page.evaluate(() => {
            window.dispatchEvent(new Event('a8-allow-origin-storage'));
          });
          await saveNotice.getByRole('button', { name: '重试' }).click();
          await page.waitForURL(deniedLocation, { timeout: 15_000 });
          await createdEditor.waitFor({ state: 'hidden' });
          expect(
            await page.evaluate(
              (prefix) =>
                new Promise<unknown>((resolve, reject) => {
                  const open = indexedDB.open('allrice-account-new', 1);
                  open.onerror = () => reject(open.error);
                  open.onsuccess = () => {
                    const db = open.result;
                    const read = db
                      .transaction('intents')
                      .objectStore('intents')
                      .getAll(IDBKeyRange.bound(prefix, prefix + '\uffff'));
                    read.onerror = () => reject(read.error);
                    read.onsuccess = () => {
                      db.close();
                      resolve(read.result.map((draft) => draft.editor?.text));
                    };
                  };
                }),
              'allrice:account-draft-handoff:v2:' +
                [
                  login.id,
                  workspaceId,
                  employeeInstanceId,
                  created.threadId,
                ].join(':') +
                ':',
            ),
          ).toContain(unsentDraft);
          expect(
            calls.filter(
              ({ method, status }) =>
                method === 'allrice-delegation/access' && status === 404,
            ),
            JSON.stringify({
              previousRoot: offRoot.nativeSessionId,
              withdrawnEmployeeRoot: pendingB.nativeSessionId,
            }),
          ).toEqual([staleTeamReceipt]);
          expect(errors).toEqual([]);
        } finally {
          bodyExited = true;
          bodyFinished.resolve();
          await close();
        }
      };

    it(
      'joins the Web gateway and Worker account owner to one native socket and withdraws on authority loss',
      { timeout: 360_000 },
      runAccountFixture(),
    );

    for (const [scenario, name] of [
      [
        'appearance-no-storage',
        'keeps native system appearance when local storage is blocked',
      ],
      [
        'settings-lifetime',
        'unmounts native settings before revocation and pagehide, then restores one shell',
      ],
      [
        'automations-navigation',
        'keeps the automation sidebar mounted during native schedule rebinds and drops superseded opens',
      ],
      [
        'draft-native-menus',
        'uses the native Composer menus and submits the complete structured first prompt',
      ],
      [
        'composer-parity',
        'aligns the new and saved native Composer across desktop and mobile',
      ],
      [
        'composer-handoff-overlay',
        'holds first prompt composer geometry through every frame with overlay scrollbars',
      ],
      [
        'composer-handoff-classic',
        'holds first prompt composer geometry through every frame with classic scrollbars',
      ],
      [
        'market-native-session',
        'opens the native Composer for a market recruit from the employee sidebar',
      ],
      [
        'cold-draft',
        'admits a hidden native session on cold entry and opens settings and automation',
      ],
      [
        'timeout',
        'recovers a draft receipt after a real discovery timeout and employee reentry',
      ],
      [
        'background',
        'reconciles a draft receipt without moving focus from another employee',
      ],
      ['root', 'resumes a draft receipt after its first native root retires'],
      [
        'root-edited',
        'keeps the edited draft with identical text when the original receipt settles after Host rotation',
      ],
      [
        'root-next-rejected',
        'keeps the new text and attachment when a send after the first native acceptance is rejected',
      ],
      [
        'tabs',
        'keeps a second tab bound to the old draft receipt after a new submission',
      ],
      [
        'tabs-rejected',
        'recovers a draft receipt after pre-admission rejection in another tab',
      ],
      [
        'tabs-rejected-retry',
        'withdraws only the rejected draft receipt after another tab retries',
      ],
      [
        'retired',
        'keeps a draft receipt pending after failed withdrawal and restores the original on cancellation',
      ],
      [
        'employee',
        'drops a late draft receipt after the employee grant is withdrawn',
      ],
      ['login', 'drops a late draft receipt after changing logins'],
      [
        'renew',
        'restores a pending employee draft across document renewal and checks the original receipt',
      ],
      [
        'renew-plus',
        'keeps an unsent draft opened from a historical thread across renewal',
      ],
      [
        'renew-other-employee',
        'renews for the draft employee after switching from another employee draft',
      ],
      [
        'renew-other-published',
        'restores unsent attachments when reopening a published session after Host rotation',
      ],
      [
        'legacy-draft-handoff',
        'restores a pre-upgrade browser handoff into the same employee’s native Composer',
      ],
      [
        'old-version-withdrawal',
        'withdraws an unrecorded previous-version submission only after the visible action',
      ],
      [
        'early-native-send',
        'sends the original native draft after the initial task queue read finishes',
      ],
      [
        'early-native-history',
        'focuses a new native draft while history is held and gates its first prompt',
      ],
      [
        'early-native-publication-retry',
        'retries the same draft after publication aborts and retains its original attachment',
      ],
      [
        'early-native-publication-reload',
        'restores the exact native draft after publication aborts before reload',
      ],
      [
        'early-native-publication-unavailable',
        'shows an unavailable draft without retrying its retired UUID',
      ],
    ] as const) {
      it(name, { timeout: 120_000 }, runAccountFixture(scenario));
    }
  },
);
