import { TYPERT_REMOTE as Schedule } from '@deepseek-ai/dsh-schedule/remote';
import { DEntryNativeUnavailable } from './native-owner.js';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, on } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import type {
  SessionControlFrame,
  SessionHistoryRecord,
} from '@deepseek-ai/dsh-api-session-controller/types';
import * as database from '@allrice/database';
import { chromium, type Page } from 'playwright-core';
import { expect, it, vi } from 'vitest';
import { WebSocket as NodeWebSocket } from 'ws';
import {
  dEntryRegisteredThreadHeader,
  dEntryWarmIdentityHeader,
  type DEntryPageOpenedSchema,
  DEntryProfileBootstrapSchema,
  DEntryProfileGraphSchema,
  type EmployeeMemoryRecord,
  ReferenceLibraryOptionsSchema,
  ReferenceRevisionSchema,
} from '@allrice/contracts';
import {
  deferred,
  summary,
} from '../../../../packages/d-entry-principal/test/host-fixture.js';
import { skillTestCatalog } from '../../../web/test/employee-skills-host-data.js';
import {
  initialDocumentLifecycle,
  publicStartupBundleUrls,
} from '../../../web/lib/d-entry/initial-document.js';
import { publicProfileBundles } from '../../../web/lib/d-entry/public-profile-bundles.js';
import { headlessPresentedHost } from '../../../web/lib/d-entry/presented-host.js';
import {
  pageNativeThreadSelected,
  pageWorkbenchCommand,
  pageWorkbenchState,
} from '../../../web/lib/d-entry/page-messages.js';
import { publicProfileModules } from '../../../web/lib/d-entry/public-profile-warmup.js';
import { recordRefreshWaterfall } from './refresh-waterfall.fixture.js';
import { notifyScheduleChange } from './schedule-changes.js';
import {
  fixture,
  buildProfileFixture,
  closes,
  sessionToken,
  otherToken,
} from './principal-page-carrier.fixture.js';

// Install the child fixture in the actual document response. A Playwright
// init script may first run in the iframe's initial about:blank document.
function walletInterference(
  child: boolean,
  denied: boolean,
  ownedError: boolean,
  writeDenied = false,
  dropsPorts = false,
  rejectsClone = false,
) {
  return String.raw`(() => {
    if ((window !== parent) !== ${child}) return;
    if (${dropsPorts}) {
      const native = window.postMessage;
      window.postMessage = function (message, target) {
        return native.call(this, message, typeof target === 'object' ? target.targetOrigin : target);
      };
      if (!${child}) window.addEventListener('message', (event) => {
        if (event.data?.type !== 'allrice:d-entry:mux-attach') return;
        const peer = document.querySelector('iframe')?.contentWindow;
        document.documentElement.dataset.walletAttach = [
          event.isTrusted, event.source === peer, event.ports.length,
        ].join(':');
      }, { capture: true });
    }
    if (${rejectsClone}) {
      const clone = window.structuredClone;
      window.structuredClone = function (value, options) {
        if (options?.transfer?.length)
          throw new DOMException('Synthetic port transfer rejected', 'DataCloneError');
        return clone.call(this, value, options);
      };
    }
    if (${denied}) {
      const blocked = () => {
        throw new DOMException('Access to storage is not allowed from this context', 'SecurityError');
      };
      for (const name of ['localStorage', 'sessionStorage', 'caches', 'indexedDB'])
        Object.defineProperty(window, name, { get: blocked });
      Object.defineProperty(Storage.prototype, 'getItem', { value: blocked });
    }
    if (${writeDenied}) {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (this === localStorage && key.includes('/dsh.conversation.'))
          throw new DOMException('Synthetic draft quota', 'QuotaExceededError');
        return write.call(this, key, value);
      };
    }
    const noise = { target: 'metamask-inpage', data: { name: 'ObjectMultiplex' } };
    let bursts = 0;
    const timer = setInterval(() => {
      const peer = ${child} ? parent : document.querySelector('iframe')?.contentWindow;
      if (!peer) return;
      const scopeId = document.getElementById('app')?.dataset.scopeId;
      for (let i = 0; i < 24; i++)
        peer.postMessage({ ...noise, scopeId }, location.origin);
      document.documentElement.dataset.walletBursts = String(++bursts);
      if (bursts === 40) clearInterval(timer);
    }, 10);
    if (!${child}) return;
    const errorListeners = new Set();
    const add = window.addEventListener;
    const remove = window.removeEventListener;
    window.addEventListener = function (type, listener, options) {
      if (type === 'error' && options === undefined) errorListeners.add(listener);
      return add.call(this, type, listener, options);
    };
    window.removeEventListener = function (type, listener, options) {
      if (type === 'error' && options === undefined) errorListeners.delete(listener);
      return remove.call(this, type, listener, options);
    };
    const append = Element.prototype.append;
    Element.prototype.append = function (...nodes) {
      const registration = nodes.find(node => node instanceof HTMLScriptElement && node.textContent);
      if (this !== document.head || !registration || errorListeners.size === 0 ||
          document.documentElement.hasAttribute('data-wallet-registration-noise'))
        return append.apply(this, nodes);
      document.documentElement.dataset.walletRegistrationNoise = '1';
      const recordOwnedScript = (event) => {
        if (event.message?.includes('Owned bundle registration failed'))
          parent.document.documentElement.dataset.walletErrorOwner =
            document.currentScript === registration ? 'bundle' : 'unknown';
      };
      if (${ownedError}) {
        registration.textContent += "\n;throw Error('Owned bundle registration failed');";
        add.call(window, 'error', recordOwnedScript);
        try {
          return append.apply(this, nodes);
        } finally {
          remove.call(window, 'error', recordOwnedScript);
        }
      }
      if (${denied}) {
        const scopeId = document.getElementById('app').dataset.scopeId;
        parent.dispatchEvent(new MessageEvent('message', {
          origin: location.origin, source: window,
          data: { type: 'allrice:d-entry:startup-failed', scopeId },
        }));
        window.dispatchEvent(new MessageEvent('message', {
          origin: location.origin, source: parent,
          data: { type: 'allrice:d-entry:revoked', scopeId },
        }));
      }
      const scopeId = document.getElementById('app').dataset.scopeId;
      window.postMessage({ type: 'allrice:d-entry:revoked', scopeId }, location.origin);
      parent.postMessage({ type: 'allrice:d-entry:startup-failed', scopeId: 'stale' }, location.origin);
      const injected = document.createElement('script');
      injected.textContent = "throw Error('Wallet content script noise');";
      const recordInjectedScript = (event) => {
        if (event.message?.includes('Wallet content script noise'))
          parent.document.documentElement.dataset.walletErrorOwner =
            document.currentScript === injected ? 'extension' : 'unknown';
      };
      add.call(window, 'error', recordInjectedScript);
      try {
        append.call(this, injected);
      } finally {
        remove.call(window, 'error', recordInjectedScript);
        injected.remove();
      }
      const extra = document.createElement('script');
      extra.src = '/wallet-extension-chunk.js';
      append.call(this, extra);
      append.apply(this, nodes);
    };
  })();`;
}

// Model asynchronous iframe-only injection between socket allocation and the
// queued open acknowledgement. The wrapper forwards native construction but
// does not copy the static readyState values.
const iframeSocketInterference = String.raw`<script>(() => {
  const Socket = window.WebSocket;
  const Channel = window.MessageChannel;
  window.MessageChannel = function () {
    const channel = new Channel();
    channel.port1.addEventListener('message', ({ data }) => {
      if (data?.type !== 'open') return;
      window.WebSocket = function (...args) { return new Socket(...args); };
      document.documentElement.dataset.testMuxOpen = 'yes';
    });
    return channel;
  };
})();</script>`;

const iframeBoundPostMessage =
  '<script>window.postMessage = window.postMessage.bind(window);</script>';

const mismatchedMuxOfferId = 'older-port';
// Hold notices from the real iframe before the application listener handles
// them. Leave invalid coordinates unblocked so the actual listener sees them.
const holdFirstMuxAttach = String.raw`(() => {
  if (window !== parent) return;
  window.addEventListener('message', (event) => {
    const offer = event.data;
    if (offer?.type !== 'allrice:d-entry:mux-attach') return;
    const node = document.querySelector('iframe[data-page-mux]');
    const app = node?.contentDocument?.getElementById('app');
    if (
      event.isTrusted &&
      event.origin === location.origin &&
      event.source === node?.contentWindow &&
      offer.scopeId === app?.dataset.scopeId &&
      offer.resourceScopeId === app?.dataset.scopeId &&
      offer.bindingRef === app?.dataset.bindingRef &&
      offer.portId !== '${mismatchedMuxOfferId}'
    ) {
      window.__firstMuxOffer = offer;
      window.__muxOfferAttempts = (window.__muxOfferAttempts ?? 0) + 1;
      document.documentElement.dataset.muxOfferObserved = '';
      if (!window.__acceptMuxOffer) event.stopImmediatePropagation();
    }
  }, true);
})();`;

const browserExecutable =
  process.env.ALLRICE_BROWSER_EXECUTABLE ??
  process.env.ALLRICE_MANAGED_BROWSER_EXECUTABLE;

// The wall clock includes Chromium frame scheduling on the shared CI runner.
const warmSwitchBudgetMs = process.env.GITHUB_ACTIONS === 'true' ? 300 : 100;

it
  .skipIf(!browserExecutable)
  .each([
    'refresh',
    'reconnect-background',
    'reconnect-pending-write',
    'reconnect-pending-logout',
    'reconnect-401',
    'reconnect-403',
    'reconnect-archived',
    'reconnect-document-403',
    'reconnect-document-404',
    'reconnect-document-503',
    'reconnect-foreground-probe',
    'reconnect-exhausted',
    'cold-assets',
    'stall',
    'switch',
    'skills-refresh',
    'native-workflow',
    'automations-return',
    'memory-refresh',
    'cross-retain',
    'cross-retain-reconnect-login',
    'outer-sidebar-retain',
    'outer-sidebar-background-prewarm',
    'outer-sidebar-background-prewarm-close',
    'outer-sidebar-background-prewarm-priority',
    'outer-sidebar-warm-threads',
    'outer-sidebar-automations',
    'outer-sidebar-startup-empty',
    'outer-sidebar-startup-foreign',
    'outer-sidebar-startup-blank',
    'baseline',
    'attached',
    'unattached',
    'native-create',
    'outer-create',
    'sidebar-create-after-switch',
    'native-title',
    'native-title-reopen',
    'native-automations',
    'native-automations-single',
    'wallet-storage',
    'wallet-write',
    'wallet-messages',
    'wallet-port-transfer',
    'wallet-attach-retry',
    'wallet-switch',
    'iframe-socket-wrapper',
    'iframe-bound-post-message',
    'wallet-port-clone-failure',
    'wallet-skills-refresh',
    'wallet-owned-error',
    ...(process.platform === 'darwin'
      ? (['native-create-linux'] as const)
      : []),
  ] as const)(
  'rc.2 workbench composer (%s)',
  {
    timeout:
      process.env.ALLRICE_RUN_ASSET_BENCH ||
      process.env.ALLRICE_RUN_HOT_REFRESH_WATERFALL
        ? 240_000
        : 120_000,
  },
  async (scenario) => {
    const coldAssets = scenario === 'cold-assets';
    const bench = coldAssets && process.env.ALLRICE_RUN_ASSET_BENCH;
    const stall = scenario === 'stall';
    const outerSidebar = scenario.startsWith('outer-sidebar');
    const backgroundPrewarm = scenario.startsWith(
      'outer-sidebar-background-prewarm',
    );
    const closeDuringPrewarm =
      scenario === 'outer-sidebar-background-prewarm-close';
    const foregroundPreempts =
      scenario === 'outer-sidebar-background-prewarm-priority';
    const startupSelection = scenario.startsWith('outer-sidebar-startup-');
    const unopenedAutomation = scenario === 'outer-sidebar-automations';
    const automation =
      scenario.startsWith('native-automations') || unopenedAutomation;
    const oneEmployee = scenario === 'native-automations-single';
    const wrappedSwitch = scenario === 'wallet-switch';
    const switching =
      scenario === 'switch' ||
      scenario === 'baseline' ||
      automation ||
      wrappedSwitch;
    const outerCreate = scenario === 'outer-create';
    const sidebarCreate = scenario === 'sidebar-create-after-switch';
    const nativeCreate =
      outerCreate || sidebarCreate || scenario.startsWith('native-create');
    const createAfterSwitch =
      sidebarCreate ||
      scenario === 'native-create-linux' ||
      (nativeCreate && !outerCreate && process.platform !== 'darwin');
    const holdOldOpening = scenario === 'native-create' && !createAfterSwitch;
    const wallet = scenario.startsWith('wallet-');
    const losesFirstAttach = scenario === 'wallet-attach-retry';
    const wrapsChildSocket = scenario === 'iframe-socket-wrapper';
    const bindsChildPostMessage = scenario === 'iframe-bound-post-message';
    const rejectsClone = scenario === 'wallet-port-clone-failure';
    const dropsPorts =
      scenario === 'wallet-port-transfer' ||
      losesFirstAttach ||
      wrappedSwitch ||
      scenario === 'wallet-skills-refresh' ||
      rejectsClone;
    const skillsRefresh =
      scenario === 'skills-refresh' || scenario === 'wallet-skills-refresh';
    const workflow = scenario === 'native-workflow';
    const memoryRefresh = scenario === 'memory-refresh';
    const memoryDraftReconnect = scenario === 'reconnect-background';
    const automationsReturn = scenario === 'automations-return';
    const parkedLoginChange = scenario === 'cross-retain-reconnect-login';
    const warmThreads = scenario === 'outer-sidebar-warm-threads';
    const crossRetain =
      scenario === 'cross-retain' ||
      parkedLoginChange ||
      scenario === 'outer-sidebar-retain' ||
      warmThreads;
    const warmRefresh = scenario === 'refresh';
    const reconnect = scenario.startsWith('reconnect-');
    let reconnectDenied = false;
    let readReconnectDirectory: (() => Response) | undefined;
    const reconnectedEmployee = '重连后刷新的员工目录';
    let replacementDocumentFailed = false;
    let unavailableSessionReads = 0;
    const holdPromptReply = deferred();
    const allowProbeRecovery = deferred();
    let promptWasAccepted = false;
    const refreshBenchmark =
      warmRefresh && process.env.ALLRICE_RUN_HOT_REFRESH_WATERFALL === '1';
    const initialWarmIdentity = warmRefresh || crossRetain;
    const usePublicFiles = coldAssets || initialWarmIdentity;
    const realShell =
      switching ||
      outerSidebar ||
      nativeCreate ||
      usePublicFiles ||
      wallet ||
      wrapsChildSocket ||
      bindsChildPostMessage ||
      skillsRefresh ||
      workflow ||
      reconnect ||
      automationsReturn ||
      memoryRefresh;
    const release = await buildProfileFixture();
    // The production pack and guest materialize the same code separately.
    // Let rc.2 compute each graph and serve exact bytes for Worker attestation.
    const independentlyInstalled = usePublicFiles;
    const live = independentlyInstalled ? await buildProfileFixture() : release;
    const sealed = await readFile(join(release.directory, 'artifact.json'));
    const manifest: {
      source: {
        head: string;
        contributionInputs: { path: string; sha256: string }[];
      };
      files: { path: string }[];
      profile: { files: { reference: string; sha256: string }[] };
    } = JSON.parse(sealed.toString());
    const ownerPath =
      'packages/dsh-web-composition/src/employee-product-owner.ts';
    expect(manifest.source.contributionInputs).toContainEqual({
      path: ownerPath,
      sha256: createHash('sha256')
        .update(await readFile(ownerPath))
        .digest('hex'),
    });
    const staticFiles = new Set(manifest.files.map(({ path }) => '/' + path));
    const mime: Record<string, string> = {
      '.js': 'text/javascript',
      '.css': 'text/css',
      '.wasm': 'application/wasm',
    };
    let legacyUpstream = scenario === 'reconnect-background';
    const heartbeatPeers = new Set<NodeWebSocket>();
    if (legacyUpstream) {
      const emit = NodeWebSocket.prototype.emit;
      const spy = vi
        .spyOn(NodeWebSocket.prototype, 'emit')
        .mockImplementation(function (this: NodeWebSocket, event, ...args) {
          if (event === 'pong') heartbeatPeers.add(this);
          return emit.call(this, event, ...args);
        });
      closes.push(async () => {
        spy.mockRestore();
      });
    }
    const f = await fixture(
      { ...live, directory: release.directory },
      false,
      false,
      undefined,
      () => legacyUpstream,
    );
    let dropTransport: (() => void) | undefined;
    const pageSockets = new Map<string, Duplex>();
    const employeeOpens = new Map<string, number>();
    if (parkedLoginChange || outerSidebar)
      f.web.on('upgrade', (request, socket) => {
        const query = new URL(request.url!, f.origin).searchParams;
        const employee = query.get('employeeInstanceId');
        if (
          employee &&
          query.get('carrier') === 'page' &&
          !query.has('scopeId')
        ) {
          pageSockets.set(employee, socket);
          employeeOpens.set(employee, (employeeOpens.get(employee) ?? 0) + 1);
        }
      });
    if (reconnect) {
      f.web.on('upgrade', (request, socket) => {
        if (
          new URL(request.url!, f.origin).searchParams.get('carrier') === 'page'
        )
          dropTransport = () => socket.destroy();
      });
      f.host.catalog.onPrompt = () => {};
      closes.push(async () => holdPromptReply.resolve());
      closes.push(async () => allowProbeRecovery.resolve());
    }
    if (memoryRefresh) await f.host.useNativeEvents();
    const titleChanges = new EventEmitter();
    let projectionSeq = 0;
    let nativeTitle: string | undefined;
    let forkTitle: string | undefined;
    let titleAfterLockTimeout: string | undefined;
    const titleReads: (string | undefined)[] = [];
    const projectedTitles: string[] = [];
    const projectedThreads: (string | null)[] = [];
    const titleRead = deferred();
    const allowTitleWrite = deferred();
    const reopening = scenario === 'native-title-reopen';
    if (reopening || scenario === 'native-title') {
      if (reopening) {
        nativeTitle = '上次关闭前的原生标题';
        projectionSeq = 1;
        f.host.catalog.onRename = ({ sessionId, title }) => {
          if (sessionId === 'native-forked') forkTitle = title;
          else nativeTitle = title;
          return { title, seq: ++projectionSeq };
        };
        f.host.catalog.snapshotRecords = (sessionId) =>
          sessionId === 'root'
            ? [
                {
                  type: 'event',
                  event: {
                    type: 'session/title',
                    seq: 1,
                    time: 1,
                    data: {
                      title: nativeTitle!,
                      source: { kind: 'user' },
                      messageSeqs: [],
                    },
                  },
                },
              ]
            : [];
      }
      f.host.catalog.readProjections = (sessionId) => {
        const title = sessionId === 'root' ? nativeTitle : forkTitle;
        return title
          ? {
              kind: 'sequenced',
              asOfSeq: projectionSeq,
              values: { title },
            }
          : null;
      };
      f.host.catalog.controlFrames = async function* (signal) {
        try {
          for await (const [frame] of on(titleChanges, 'projection', {
            signal,
          }))
            yield frame as SessionControlFrame;
        } catch (error) {
          if (!signal.aborted) throw error;
        }
      };
      const sync = vi
        .spyOn(database, 'syncDEntryNativeRootTitle')
        .mockImplementation(async (context, pin, binding, read, signal) => {
          expect(context.actor.id).toBe(f.identity.personId);
          expect(pin.identity).toEqual({
            ...f.identity,
            threadId: pin.identity.threadId,
          });
          expect(binding).toMatchObject(f.binding);
          const title = await read(signal);
          titleReads.push(title);
          if (!reopening && !projectedTitles.length) {
            titleRead.resolve();
            await allowTitleWrite.promise;
          }
          if (titleAfterLockTimeout) {
            nativeTitle = titleAfterLockTimeout;
            titleAfterLockTimeout = undefined;
            projectionSeq++;
            throw Object.assign(Error('fixture title lock timeout'), {
              code: '55P03',
            });
          }
          if (title) {
            projectedTitles.push(title);
            projectedThreads.push(pin.identity.threadId);
            return true;
          }
          return false;
        });
      closes.push(async () => {
        sync.mockRestore();
      });
    }
    if (workflow)
      f.setFixtureSkills([
        {
          name: 'weekly-review',
          description: 'Activity review',
          modelInvocable: true,
        },
      ]);
    if (skillsRefresh)
      f.setFixtureSkills([
        {
          name: 'bound-qa-skill',
          description: 'QA only',
          modelInvocable: true,
        },
      ]);
    let otherThread = randomUUID();
    let outerCreated = false;
    const automationCreatedThreads = new Set<string>();
    let automationMissingLink = false;
    const revokeOther =
      switching || createAfterSwitch
        ? f.registerThread(otherThread)
        : undefined;
    const cross =
      scenario === 'switch' || crossRetain || (automation && !oneEmployee)
        ? await f.registerOtherEmployee()
        : undefined;
    const employees = cross ? [cross] : [];
    if (crossRetain || unopenedAutomation)
      employees.push(
        await f.registerOtherEmployee(),
        await f.registerOtherEmployee(),
      );
    if (crossRetain && !warmThreads)
      employees.push(
        await f.registerOtherEmployee(),
        await f.registerOtherEmployee(),
      );
    if (backgroundPrewarm) {
      for (let index = 0; index < 6; ++index)
        employees.push(await f.registerOtherEmployee());
      const running = employees[0]!.host.catalog;
      running.items = running.items.map((row) =>
        row.sessionId === summary('root').sessionId
          ? { ...row, running: true }
          : row,
      );
    }
    const prewarmStarts: string[] = [];
    const firstPrewarm = deferred();
    const releasePrewarm = deferred();
    const joinedPrewarm = deferred();
    if (backgroundPrewarm) {
      closes.push(async () => releasePrewarm.resolve());
      f.setFixtureBackgroundReadiness(
        async (context, identity, signal, binding, _capacity, released) => {
          expect(context.sessionId).toBe(f.context.sessionId);
          expect(binding).toEqual(f.binding);
          prewarmStarts.push(identity.employeeInstanceId);
          if (
            identity.employeeInstanceId ===
            employees[0]!.identity.employeeInstanceId
          ) {
            firstPrewarm.resolve();
            try {
              await Promise.race([
                releasePrewarm.promise,
                new Promise<never>((_, reject) => {
                  signal.addEventListener(
                    'abort',
                    () => reject(signal.reason),
                    {
                      once: true,
                    },
                  );
                }),
              ]);
            } finally {
              released?.();
              joinedPrewarm.resolve();
            }
          } else released?.();
          signal.throwIfAborted();
          return f.owner.revoked;
        },
      );
    }
    const warmBlank = warmThreads
      ? cross!.registerThread(randomUUID(), 'warm-blank', true)
      : undefined;
    const warmHistory = warmThreads
      ? cross!.registerThread(randomUUID(), 'warm-history', false)
      : undefined;
    const warmCreated: (typeof f.identity)[] = [];
    const names = [
      '小夯哥',
      '大航哥',
      '小力士',
      '很可以',
      '第五位',
      '第六位',
      '零会话员工',
    ];
    const employeeNames = new Map(
      [
        f.selection.employeeInstanceId,
        ...employees.map(({ identity }) => identity.employeeInstanceId),
      ].map((id, index) => [id, names[index]!]),
    );
    let appearance = 'light';
    const appearanceWrites: string[] = [];
    let launchedEmployee:
      Awaited<ReturnType<typeof f.registerOtherEmployee>> | undefined;
    const catalogStamp = '2026-01-01T00:00:00.000Z';
    const outerDirectory = () => {
      const people = [
        f.identity,
        ...employees
          .filter((employee) => !employee.revoked.signal.aborted)
          .map((employee) => employee.identity),
      ];
      const threads = [
        ...people.filter(
          ({ employeeInstanceId }) =>
            !backgroundPrewarm ||
            employeeInstanceId !==
              employees.at(-1)?.identity.employeeInstanceId,
        ),
        ...(warmBlank && warmHistory
          ? [warmBlank, warmHistory, ...warmCreated]
          : []),
        ...(switching ? [{ ...f.identity, threadId: otherThread }] : []),
        ...Array.from(automationCreatedThreads, (threadId) => ({
          ...f.identity,
          threadId,
        })),
      ];
      const roster =
        launchedEmployee &&
        !people.some(
          (item) =>
            item.employeeInstanceId ===
            launchedEmployee!.identity.employeeInstanceId,
        )
          ? [...people, launchedEmployee.identity]
          : people;
      return {
        organizationId: f.identity.organizationId,
        workspaceId: f.identity.workspaceId,
        viewerId: f.identity.personId,
        employees: roster.map((item) => {
          const id = item.employeeInstanceId;
          const version = {
            id: item.employeeVersionId,
            manifest: { name: employeeNames.get(id) ?? '新员工' },
          };
          return {
            id,
            instanceId: id,
            employeeId: id,
            isDefault: id === f.identity.employeeInstanceId,
            currentVersion: version,
            versions: [version],
          };
        }),
        sessions: threads.map((item) => ({
          id: item.threadId!,
          organizationId: item.organizationId,
          workspaceId: item.workspaceId,
          employeeAssignmentId: item.employeeInstanceId,
          employeeInstanceId: item.employeeInstanceId,
          employeeVersionId: item.employeeVersionId,
          ownerId: item.personId,
          title:
            item.threadId === warmBlank?.threadId
              ? '新建对话'
              : item.threadId === warmHistory?.threadId
                ? '已有历史的会话'
                : item.threadId === otherThread
                  ? '第二条已存在对话'
                  : '第一条已存在对话',
          updatedAt: catalogStamp,
          createdAt: catalogStamp,
          archivedAt: null,
          visibility: 'private',
        })),
      };
    };
    const scheduleStarts: string[] = [];
    let unavailableSnapshot: string | undefined;
    if (unopenedAutomation) {
      for (const { identity } of employees)
        f.coldScheduleOwners.add(identity.employeeInstanceId);
      f.setFixtureSchedulePreparation(
        async ({ context, identity, binding, assertSource }, signal) => {
          expect(context.actor).toEqual(f.context.actor);
          expect(binding).toEqual(f.binding);
          expect(identity.threadId).toBeNull();
          expect(f.coldScheduleOwners.has(identity.employeeInstanceId)).toBe(
            true,
          );
          await assertSource(signal);
          scheduleStarts.push(identity.employeeInstanceId);
          f.coldScheduleOwners.delete(identity.employeeInstanceId);
        },
      );
    }
    const scheduleWrites: {
      employeeId: string;
      endpoint: string;
      request: unknown;
    }[] = [];
    if (automation) {
      const taskId = randomUUID();
      let tasks = new Map(
        [...employeeNames].map(([employeeId]) => [
          employeeId,
          {
            id: taskId,
            sessionId:
              employeeId === f.selection.employeeInstanceId
                ? 'root-' + otherThread
                : 'root',
            kind: 'every' as const,
            title: '喝水提醒',
            prompt: '合成记录',
            everySeconds: 300,
            scheduledAt: '2028-01-01T00:00:00.000Z',
            status: 'active' as const,
          },
        ]),
      );
      if (unopenedAutomation)
        f.setFixtureScheduleSnapshot(async (employeeId, signal) => {
          signal.throwIfAborted();
          expect(f.coldScheduleOwners.has(employeeId)).toBe(true);
          if (unavailableSnapshot === employeeId)
            throw new DEntryNativeUnavailable();
          const task = tasks.get(employeeId);
          return task
            ? [
                Schedule.methods['schedule/catalog'].result
                  .create()
                  .parse([task])[0]!,
              ]
            : [];
        });
      f.findRoot.mockImplementation(
        async (context, identity, _vm, nativeId) => {
          if (automationMissingLink && nativeId === 'root-' + otherThread)
            return undefined;
          const employee = employees.find(
            (item) =>
              item.identity.employeeInstanceId === identity.employeeInstanceId,
          );
          const thread =
            employee && nativeId === 'root'
              ? employee.identity.threadId
              : nativeId === 'root-' + otherThread
                ? otherThread
                : nativeId === 'root'
                  ? f.selection.threadId
                  : undefined;
          if (!thread) return undefined;
          const root = await f.selectedRoot(context, {
            workspaceId: identity.workspaceId,
            employeeInstanceId: identity.employeeInstanceId,
            threadId: thread,
          });
          return (
            root && {
              ...root,
              sessionTitle: employee ? '另一个员工的对话' : '第二条已存在对话',
            }
          );
        },
      );
      f.setFixtureSchedules(
        async () =>
          [...employeeNames].map(([id, name]) => ({
            id,
            name,
            workspaceId: f.identity.workspaceId,
          })),
        async (employeeId, endpoint, args, signal) => {
          signal.throwIfAborted();
          const task = tasks.get(employeeId);
          if (endpoint === 'schedule/catalog')
            return { ok: true, value: task ? [task] : [] };
          const request = args.request as {
            id: string;
            sessionId: string;
            title?: string;
          };
          expect(request).toMatchObject({
            id: task?.id,
            sessionId: task?.sessionId,
          });
          scheduleWrites.push({ employeeId, endpoint, request });
          if (endpoint === 'schedule/history')
            return {
              ok: true,
              value: {
                id: request.id,
                records: [],
                earlierRecordsUnavailable: false,
                earlierRecordsPruned: false,
                retention: { days: 7, records: 100 },
              },
            };
          if (endpoint === 'schedule/delete') {
            tasks.delete(employeeId);
            return { ok: true, value: { id: request.id, deleted: true } };
          }
          const record = {
            id: task!.id,
            kind: task!.kind,
            title: request.title,
            prompt: task!.prompt,
            everySeconds: task!.everySeconds,
            scheduledAt: task!.scheduledAt,
          };
          tasks = new Map(tasks).set(employeeId, {
            ...task!,
            title: request.title!,
          });
          return {
            ok: true,
            value: {
              id: record.id,
              updated: true,
              record,
            },
          };
        },
      );
    }
    const fromComposition = createRequire(
      new URL(
        '../../../../packages/dsh-web-composition/package.json',
        import.meta.url,
      ),
    );
    const fromCli = createRequire(
      fromComposition.resolve('@deepseek-ai/dsh/package.json'),
    );
    const runnerModule = '@deepseek-ai/dsh-cordis-host-runner';
    const { default: CordisRunner } = await import(
      pathToFileURL(fromCli.resolve(runnerModule)).href
    );
    const { TYPERT } = await import(
      pathToFileURL(fromCli.resolve(`${runnerModule}/typert`)).href
    );
    const workspaceModule = '@deepseek-ai/dsh-api-workspace-controller';
    const { default: WorkspaceController } = await import(
      pathToFileURL(fromCli.resolve(workspaceModule)).href
    );
    const { TYPERT: WorkspaceMetadata } = await import(
      pathToFileURL(fromCli.resolve(`${workspaceModule}/typert`)).href
    );
    const nativeWorkspace = {
      id: randomUUID(),
      path: '/work',
      title: 'Fixture work',
      sessionIds:
        scenario === 'unattached'
          ? []
          : [
              'root',
              ...(switching || createAfterSwitch
                ? ['root-' + otherThread]
                : []),
            ],
      archivedSessionIds: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    f.host.host.provide('workspaceRegistry', {
      list: () => [nativeWorkspace],
      get: (id: string) =>
        id === nativeWorkspace.id ? nativeWorkspace : undefined,
      archivedSessionIds: [],
      pinnedSessionIds: [],
    });
    await f.host.host.plugin(WorkspaceController, {
      documentsDirectory: '/work',
    });
    f.host.host.typert.register(WorkspaceMetadata);

    await f.host.host.plugin(SystemPrompt);
    await f.host.host.plugin(ToolRuntime);
    await f.host.host.plugin(CordisRunner);
    f.host.host.typert.register(TYPERT);
    const runner = f.host.host.get('dynamicCordisRunner');
    if (!runner) throw Error('The native Cordis runner did not start');
    const { pluginId, packageId } = runner.define({
      sessionId: 'other',
      plugin: { kind: 'new', idPrefix: 'fixt' },
      name: 'Fixture Cordis package',
      purpose: 'Read-only inventory test',
      code: { host: 'return { name: "fixture-host" }' },
    });
    const blockedMethods = [
      'runHostHalf',
      'resolveRequestRun',
      'settleUserRun',
    ] as const;
    const blockedHandlers = blockedMethods.map((method) =>
      vi.spyOn(CordisRunner.prototype, method),
    );
    closes.push(async () =>
      blockedHandlers.forEach((handler) => handler.mockRestore()),
    );
    f.host.catalog.items = f.host.catalog.items.map((row) =>
      ['root', 'root-' + otherThread].includes(String(row.sessionId))
        ? {
            ...row,
            blank: !nativeCreate && !memoryRefresh && !memoryDraftReconnect,
            cwd: '/work',
            ...((outerCreate || memoryRefresh) && { agentAvailable: true }),
          }
        : row,
    );
    const require = createRequire(
      new URL(
        '../../../../packages/dsh-web-composition/package.json',
        import.meta.url,
      ),
    );
    const parentModule: { outputFiles: { text: string }[] } =
      await require('esbuild').build({
        entryPoints: ['apps/web/lib/d-entry/page-carrier.ts'],
        bundle: true,
        platform: 'browser',
        format: 'iife',
        globalName: 'DEntryCarrier',
        write: false,
      });
    const realParent:
      { outputFiles: { path: string; text: string }[] } | undefined = realShell
      ? await require('esbuild').build({
          stdin: {
            contents: `import { createRoot } from 'react-dom/client';
              import { EmployeeNativePage } from './app/chatflow/4.0/employee-native-page';
              ${outerSidebar ? "import { setAppearance } from './lib/theme/appearance'; import './app/dsh-upstream/design-platform.css'; import './app/dsh-upstream/base.css'; import '@allrice/ui/tokens.css'; import './app/styles/base.css'; window.setFixtureAppearance = setAppearance;" : ''}
              createRoot(document.getElementById('root')).render(
                <EmployeeNativePage prepare query={location.search.slice(1)}
                  warmIdentity={JSON.parse(document.getElementById('warm-identity')?.textContent ?? 'null') ?? undefined}
                  startupAssetUrls={JSON.parse(document.getElementById('startup-assets')?.textContent ?? '[]')}
                  outerSidebar={${outerSidebar}} />);`,
            loader: 'tsx',
            resolveDir: join(process.cwd(), 'apps/web'),
          },
          bundle: true,
          write: false,
          outdir: '/fixture-dsh-switch',
          jsx: 'automatic',
          minify: coldAssets || refreshBenchmark,
          loader: {
            '.woff': 'dataurl',
            '.woff2': 'dataurl',
            '.ttf': 'dataurl',
            '.svg': 'dataurl',
          },
        })
      : undefined;
    const createdThread = randomUUID();
    const createdNativeId = 'native-created';
    const outerNativeId = 'native-outer-created';
    let expectedNativeId: string | undefined;
    const deliveryPath = '/work/team/hello-word.md';
    const deliveryObjectId = randomUUID();
    const earlierDeliveryId = randomUUID();
    let deliveryReads = 0;
    const releaseDetailLookup = deferred();
    if (outerCreate) {
      f.host.catalog.items = f.host.catalog.items.map((item) =>
        item.sessionId === 'root' ? { ...item, cwd: '/work/team' } : item,
      );
    }
    let finishSkillTurn: (() => void) | undefined;
    let ongoingSkillPromptCount = 0;
    let memoryPromptCount = 0;
    const memoryTurn = deferred<readonly SessionHistoryRecord[]>();
    const completeMemoryTurn = deferred();
    const memoryRoot = summary('root').sessionId;
    const setMemoryRunning = (running: boolean) => {
      f.host.catalog.items = f.host.catalog.items.map((row) =>
        row.sessionId === memoryRoot ? { ...row, running } : row,
      );
      f.host.host.emit('api-session/status', memoryRoot, running);
    };
    if (memoryRefresh) {
      f.host.catalog.followFrames = async function* (sessionId) {
        if (sessionId !== memoryRoot) return;
        const records = await memoryTurn.promise;
        yield* records.slice(0, 4);
        await completeMemoryTurn.promise;
        yield* records.slice(4);
      };
    }
    if (outerCreate || skillsRefresh || memoryRefresh) {
      let records: readonly SessionHistoryRecord[] = [];
      if (!memoryRefresh)
        f.host.catalog.snapshotRecords = (id) => (id === 'root' ? records : []);
      f.host.catalog.onPrompt = ({ sessionId, content, requestId }) => {
        expect(sessionId).toBe('root');
        expect(content).toEqual([{ type: 'text', text: '你好' }]);
        if (skillsRefresh) ongoingSkillPromptCount++;
        const message = {
          role: 'user',
          id: randomUUID(),
          source: { kind: 'user', rpcId: requestId },
          content: [{ type: 'text', text: '你好' }],
        };
        const assistant = {
          role: 'assistant',
          id: randomUUID(),
          source: { kind: 'model', provider: 'fixture', model: 'fixture' },
          content: [{ type: 'text', text: '隔离会话的首条回复' }],
        };
        const events: Omit<SessionHistoryRecord['event'], 'seq' | 'time'>[] = [
          { type: 'turn/start', data: { turn: 1 } },
          { type: 'user/message', data: message, surfaceOp: 'append' },
          { type: 'step/start', data: { turn: 1, step: 1 } },
          {
            type: 'assistant/message',
            data: {
              turn: 1,
              step: 1,
              message: assistant,
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              stream: [],
            },
            surfaceOp: 'append',
          },
          { type: 'step/end', data: { turn: 1, step: 1 } },
          {
            type: 'turn/end',
            data: { turn: 1, reason: { kind: 'completed' } },
          },
        ];
        if (outerCreate)
          events.splice(
            3,
            0,
            {
              type: 'tool/call',
              data: {
                turn: 1,
                step: 1,
                callId: 'present-file-fixture',
                name: 'present',
                arguments: { files: [{ path: deliveryPath }] },
              },
            },
            {
              type: 'deliverables/presented',
              data: {
                turn: 1,
                callId: 'present-file-fixture',
                files: [
                  { path: deliveryPath },
                  { path: '/private/foreign.md' },
                ],
              },
            },
          );
        const answer = events.map((event, index): SessionHistoryRecord => ({
          type: 'event',
          // The live memory follow starts at the empty journal cursor (-1).
          event: {
            ...event,
            seq: memoryRefresh ? index : index + 1,
            time: Date.now(),
          },
        }));
        if (memoryRefresh) {
          memoryPromptCount++;
          memoryTurn.resolve(answer);
          setMemoryRunning(true);
        } else if (skillsRefresh) {
          records = answer.slice(0, 3);
          finishSkillTurn = () => {
            records = answer;
          };
        } else {
          records = answer;
          f.host.catalog.pageRecords = records;
        }
      };
      f.host.catalog.allocateSessionId = () =>
        summary(expectedNativeId ?? randomUUID()).sessionId;
    }
    if (crossRetain) {
      const root = f.host.catalog.items.find((row) => row.sessionId === 'root');
      Object.assign(root!, { blank: false });
      const events: Omit<SessionHistoryRecord['event'], 'seq' | 'time'>[] = [];
      for (let turn = 1; turn <= 14; turn++) {
        events.push(
          { type: 'turn/start', data: { turn } },
          {
            type: 'user/message',
            surfaceOp: 'append',
            data: {
              role: 'user',
              id: randomUUID(),
              source: { kind: 'user', rpcId: randomUUID() },
              content: [
                { type: 'text', text: '隔离回放的第' + turn + '个问题' },
              ],
            },
          },
          { type: 'step/start', data: { turn, step: 1 } },
          {
            type: 'assistant/message',
            surfaceOp: 'append',
            data: {
              turn,
              step: 1,
              message: {
                role: 'assistant',
                id: randomUUID(),
                source: {
                  kind: 'model',
                  provider: 'fixture',
                  model: 'fixture',
                },
                content: [
                  { type: 'text', text: '供滚动验收的第' + turn + '个回答' },
                ],
              },
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              stream: [],
            },
          },
          { type: 'step/end', data: { turn, step: 1 } },
          { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } },
        );
      }
      const records: SessionHistoryRecord[] = events.map((event, index) => ({
        type: 'event',
        event: { ...event, seq: index + 1, time: Date.now() },
      }));
      f.host.catalog.snapshotRecords = (id) => (id === 'root' ? records : []);
    }
    const nativeIdsByThread = new Map<string, string>();
    if (warmBlank && warmHistory && cross) {
      nativeIdsByThread.set(warmBlank.threadId!, 'warm-blank');
      nativeIdsByThread.set(warmHistory.threadId!, 'warm-history');
      const host = cross.host;
      host.catalog.allocateSessionId = () => summary(randomUUID()).sessionId;
      host.catalog.snapshotRecords = (id) =>
        id === 'warm-history'
          ? (f.host.catalog.snapshotRecords?.(summary('root').sessionId) ?? [])
          : [];
      const workspace = {
        ...nativeWorkspace,
        id: randomUUID(),
        sessionIds: ['root', 'warm-blank', 'warm-history'],
      };
      host.host.provide('workspaceRegistry', {
        list: () => [workspace],
        get: (id: string) => (id === workspace.id ? workspace : undefined),
        archivedSessionIds: [],
        pinnedSessionIds: [],
      });
      await host.host.plugin(WorkspaceController, {
        documentsDirectory: '/work',
      });
      host.host.typert.register(WorkspaceMetadata);
      const registerFixture = f.registerRoot.getMockImplementation()!;
      const registered = new Map<
        string,
        Awaited<ReturnType<typeof registerFixture>>
      >();
      f.findRoot.mockImplementation(async (_context, identity, _vm, id) =>
        identity.employeeInstanceId === cross.identity.employeeInstanceId
          ? registered.get(id)
          : undefined,
      );
      f.registerRoot.mockImplementation(
        async (context, identity, receipt, active) => {
          expect(identity.employeeInstanceId).toBe(
            cross.identity.employeeInstanceId,
          );
          const root = await registerFixture(
            context,
            identity,
            receipt,
            active,
          );
          const nativeId = receipt.nativeSessionId;
          f.rememberRoot(root);
          registered.set(nativeId, root);
          nativeIdsByThread.set(root.thread.id, nativeId);
          const item = host.catalog.items.find(
            ({ sessionId }) => sessionId === nativeId,
          );
          Object.assign(item!, { blank: true, cwd: '/work' });
          workspace.sessionIds.push(nativeId);
          host.host.emit('domain/changed', {
            domain: 'workspace',
            table: 'workspaces',
            operation: 'put',
            key: workspace.id,
            value: { ...workspace },
          });
          warmCreated.push(root.identity);
          return root;
        },
      );
    }
    let registered = false;
    const createReplies: unknown[] = [];
    const promptReplies: unknown[] = [];
    let createdResponse = deferred();
    let deliverCreatedResponse = deferred();
    const initialCatalog = deferred();
    const allowInitialCatalog = deferred();
    let holdInitialCatalog = scenario === 'outer-sidebar-startup-foreign';
    closes.push(async () => {
      allowInitialCatalog.resolve();
    });
    let holdCreatedResponse = false;
    let holdSwitchAuth:
      | {
          started: ReturnType<typeof deferred<void>>;
          release: ReturnType<typeof deferred<void>>;
        }
      | undefined;
    let holdSwitchProof: typeof holdSwitchAuth;
    let switchProofRequests = 0;
    let loseNextSwitchProofReply = false;
    if (automation)
      f.host.catalog.allocateSessionId = () => summary(randomUUID()).sessionId;
    if (nativeCreate || automation || startupSelection) {
      const registerFixture = f.registerRoot.getMockImplementation()!;
      const nativeRoots = new Map<
        string,
        Awaited<ReturnType<typeof registerFixture>>
      >();
      const findExistingRoot =
        (automation || startupSelection) && f.findRoot.getMockImplementation();
      f.findRoot.mockImplementation(
        async (request, identity, vm, id) =>
          nativeRoots.get(identity.employeeInstanceId + '/' + id) ||
          (findExistingRoot
            ? findExistingRoot(request, identity, vm, id)
            : undefined),
      );
      f.registerRoot.mockImplementation(
        async (context, identity, receipt, active) => {
          const nativeId = receipt.nativeSessionId;
          const isOuter = outerCreate && nativeId === outerNativeId;
          const registeredFixture = await registerFixture(
            context,
            identity,
            receipt,
            active,
          );
          const threadId = isOuter
            ? otherThread
            : nativeId === createdNativeId
              ? createdThread
              : registeredFixture.thread.id;
          if (isOuter) outerCreated = true;
          const root = {
            ...registeredFixture,
            identity: { ...identity, threadId },
            thread: { ...registeredFixture.thread, id: threadId },
          };
          registered = true;
          if (automation) automationCreatedThreads.add(threadId);
          f.rememberRoot(root);
          nativeRoots.set(identity.employeeInstanceId + '/' + nativeId, root);
          nativeIdsByThread.set(threadId, nativeId);
          const created = f.host.catalog.items.find(
            ({ sessionId }) => sessionId === nativeId,
          );
          if (created) Object.assign(created, { cwd: '/work', blank: true });
          nativeWorkspace.sessionIds.push(nativeId);
          f.host.host.emit('domain/changed', {
            domain: 'workspace',
            table: 'workspaces',
            operation: 'put',
            key: nativeWorkspace.id,
            value: {
              path: nativeWorkspace.path,
              title: nativeWorkspace.title,
              sessionIds: [...nativeWorkspace.sessionIds],
              createdAt: nativeWorkspace.createdAt,
              updatedAt: nativeWorkspace.updatedAt,
            },
          });
          return root;
        },
      );
    }
    const unary: string[] = [];
    const startupReplies = new Map<string, unknown>();
    let nativeEventOpens = 0;
    let memoryStatusDelivered: boolean | undefined;
    let nativeEventsReady = false;
    const startupMethods = new Set([
      'session/list',
      'dynamicCordisRunner/inventory',
      'dynamicCordisRunner/syncInspectManifest',
    ]);
    const graph = DEntryProfileGraphSchema.parse(release.graph);
    const liveGraph = DEntryProfileGraphSchema.parse(live.graph);
    const application = liveGraph.batches.find(
      ({ phase }) => phase === 'application',
    )!;
    if (independentlyInstalled)
      expect(application.rev).not.toBe(
        graph.batches.find(({ phase }) => phase === 'application')?.rev,
      );
    const publicRoot =
      '/_next/static/dsh-profile/' +
      createHash('sha256').update(sealed).digest('hex') +
      '/';
    const bundles = graph.batches.map((batch) => ({
      reference: batch.url,
      revision: batch.rev,
      sha256: manifest.profile.files.find(
        (file) => file.reference === batch.url,
      )!.sha256,
      phase: batch.phase,
    }));
    const publicBundles = new Map(
      bundles.map((bundle) => [
        publicRoot + 'bundles/' + bundle.sha256 + '.js',
        bundle,
      ]),
    );
    const applicationPath = [...publicBundles].find(
      ([, bundle]) => bundle.phase === 'application',
    )![0];
    let publicIndex = publicProfileBundles.parse(
      bundles.map(({ reference, revision, sha256 }) => ({
        reference,
        revision,
        sha256,
      })),
    );
    const publicEntry = publicRoot + 'managed/employee-web-entry.js';
    const publicStyle = publicRoot + 'managed/employee-web-entry.css';
    const nativeStyles = manifest.files
      .filter(({ path }) =>
        /^native\/assets\/(index|vendor)-[\w-]+\.css$/.test(path),
      )
      .map(
        ({ path }) =>
          '<link rel="stylesheet" href="' + publicRoot + path + '">',
      )
      .join('');
    let coldPaths: string[] = [];
    let startupUrls: string[] = [];
    let managedPreloads = '';
    let parentAssetWarms = 0;
    let stagedPaths: Set<string> | undefined;
    if (independentlyInstalled) {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), 'd-entry-warm-')),
      );
      closes.push(() => rm(root, { recursive: true, force: true }));
      await mkdir(join(root, 'apps/worker/dist'), { recursive: true });
      await mkdir(join(root, 'apps/web/.next/server'), { recursive: true });
      await mkdir(join(root, 'apps/web/.next/static'), { recursive: true });
      await cp(release.directory, join(root, 'apps/worker/dist/d-entry-web'), {
        recursive: true,
      });
      const stageModule = new URL(
        '../../../../scripts/dev-release/stage-dsh-profile-assets.mjs',
        import.meta.url,
      );
      const {
        stageDshProfileAssets,
      }: {
        stageDshProfileAssets(root: string, sourceSha: string): Promise<void>;
      } = await import(stageModule.href);
      await stageDshProfileAssets(root, manifest.source.head);
      const index: { paths: string[]; startup: string[]; bundles: unknown } =
        JSON.parse(
          await readFile(
            join(root, 'apps/web/.next/server/dsh-profile.json'),
            'utf8',
          ),
        );
      publicIndex = publicProfileBundles.parse(index.bundles);
      startupUrls = index.startup
        .filter((path) => index.paths.includes(path))
        .map((path) => publicRoot + path);
      managedPreloads = publicProfileModules(startupUrls)
        .map((url) => `<link rel="modulepreload" href="${url}">`)
        .join('');
      if (coldAssets && bench !== 'baseline')
        coldPaths = index.startup.map((path) => publicRoot + path);
      stagedPaths = new Set(index.paths);
    }
    const coldRequests = new Map<string, number>();
    const coldFinished = new Map<string, number>();
    let readyAt: number | undefined;
    let prewarmAt: number | undefined;
    let frameApplicationAt: number | undefined;
    const operationId = randomUUID();
    const coldWindow = bench === 'overlap' ? 3_000 : bench ? 60_000 : 1_500;
    const applicationTransfers: {
      start: number;
      end?: number;
      bytes: number;
    }[] = [];
    async function sendColdApplication(
      response: ServerResponse,
      bytes: Buffer,
    ) {
      const transfer: (typeof applicationTransfers)[number] = {
        start: performance.now(),
        bytes: 0,
      };
      applicationTransfers.push(transfer);
      const client = new AbortController();
      response.once('close', () => client.abort());
      try {
        const chunkSize = Math.ceil(bytes.length / 100);
        for (let offset = 0; offset < bytes.length; offset += chunkSize) {
          const chunk = bytes.subarray(offset, offset + chunkSize);
          response.write(chunk);
          transfer.bytes += chunk.byteLength;
          if (offset + chunk.byteLength < bytes.length)
            await delay(400, undefined, { signal: client.signal });
        }
        transfer.end = performance.now();
        response.end();
      } catch (error) {
        if (!client.signal.aborted) throw error;
      }
    }
    let earlyUrls: string[] = [];
    const seenEarly = new Set<string>();
    const earlyBootstrapSeen = deferred<void>();
    const traffic: { kind: string; start: number; end?: number }[] = [];
    let started = 0;
    let firstRpc: number | undefined;
    let applicationReads = 0;
    let browserBootstrapReads = 0;
    let scopedBundleReads = 0;
    let documentLoads = 0;
    const panelPath = `/api/v1/d-entry/panels/${f.identity.employeeInstanceId}/`;
    const skillsPath = panelPath + 'skills';
    const legacySkillsPath = `/api/v1/employee-instances/${f.identity.employeeInstanceId}/skills`;
    const catalog = skillTestCatalog(
      f.identity.employeeInstanceId,
      f.identity.workspaceId,
    );
    const panelViewer = {
      viewerId: f.identity.personId,
      workspaceId: f.identity.workspaceId,
    };
    const materialPin = {
      sourceId: randomUUID(),
      revisionId: randomUUID(),
      revision: 1,
      ownership: {
        scope: 'company',
        organizationId: f.identity.organizationId,
      },
      fileName: '第四季度销售口径说明.pdf',
      purpose: '核对销售统计口径',
      checksum: 'sha256:' + 'a'.repeat(64),
    };
    const reference = ReferenceRevisionSchema.parse({
      ...materialPin,
      status: 'active',
      processing: 'ready',
      failure: null,
      canMaintain: true,
      canReference: true,
      publication: {
        origin: 'upload',
        publisherId: panelViewer.viewerId,
        publisherName: '我',
        audience: { scope: 'company', departmentIds: [] },
        audienceRevision: 1,
      },
      sizeBytes: 1024,
      mediaType: 'application/pdf',
      createdAt: '2026-11-27T12:00:00.000Z',
      origin: null,
    });
    const materialOptions = ReferenceLibraryOptionsSchema.parse({
      workspaceId: panelViewer.workspaceId,
      platformMaintainer: false,
      maintenanceLevel: 'company',
      writable: true,
      departmentId: null,
      departments: [],
    });
    const materialCatalog = {
      references: [reference],
      matches: [],
      nextCursor: null,
      fullTextCoverage: { ready: 1, unavailable: 0 },
      viewerId: panelViewer.viewerId,
      options: materialOptions,
    };
    const late = deferred();
    const candidate = {
      id: randomUUID(),
      summary: '以后要喊我哥',
      hasDetails: false,
      state: 'pending',
      revision: 1,
      pairDigest: `sha256:${'a'.repeat(64)}`,
      capturedAt: '2026-11-28T00:00:00.000Z',
      updatedAt: '2026-11-28T00:00:00.000Z',
    } as const satisfies Omit<EmployeeMemoryRecord, 'details'>;
    let memoryRow: Omit<EmployeeMemoryRecord, 'details'> | undefined;
    let memoryReads = 0;
    let candidateReads = 0;
    let promotedReads = 0;
    const releaseCandidate = deferred();
    const releasePromoted = deferred();
    if (memoryRefresh)
      closes.push(async () => {
        releaseCandidate.resolve();
        releasePromoted.resolve();
      });
    const reads: unknown[] = [];
    const materialReads: {
      kind: 'catalog' | 'selection';
      threadId: string | null;
      workspaceId: string | null;
      viewerId: string | string[] | undefined;
    }[] = [];
    f.web.on('request', async (request, response) => {
      const url = new URL(request.url!, f.origin);
      const copy = async (result: Response) => {
        response
          .writeHead(result.status, {
            'content-type': result.headers.get('content-type')!,
            ...(result.headers.has(dEntryRegisteredThreadHeader) && {
              [dEntryRegisteredThreadHeader]: result.headers.get(
                dEntryRegisteredThreadHeader,
              )!,
            }),
          })
          .end(Buffer.from(await result.arrayBuffer()));
      };
      try {
        const scopeId = url.searchParams.get('scopeId');
        if (
          (memoryRefresh || memoryDraftReconnect) &&
          url.pathname === '/api/v1/memories/manage'
        ) {
          expect(url.searchParams.get('workspaceId')).toBe(
            f.identity.workspaceId,
          );
          expect(url.searchParams.get('instanceId')).toBe(
            f.identity.employeeInstanceId,
          );
          expect(request.headers['x-allrice-expected-viewer-id']).toBe(
            f.identity.personId,
          );
          memoryReads++;
          const pending = memoryRow?.state === 'pending' ? [memoryRow] : [];
          const active = memoryRow?.state === 'active' ? [memoryRow] : [];
          if (pending.length) {
            candidateReads++;
            await releaseCandidate.promise;
          }
          if (active.length) {
            promotedReads++;
            await releasePromoted.promise;
          }
          return await copy(
            Response.json({
              schemaVersion: 2,
              workspaceId: f.identity.workspaceId,
              instanceId: f.identity.employeeInstanceId,
              counts: {
                pending: pending.length,
                active: active.length,
                maxActive: 100,
              },
              pending,
              active,
            }),
          );
        }
        if (
          memoryRefresh &&
          request.method === 'GET' &&
          url.pathname === `/api/v1/memories/${candidate.id}`
        ) {
          return await copy(
            Response.json({
              schemaVersion: 2,
              memory: { ...memoryRow, details: null },
            }),
          );
        }
        if (
          memoryRefresh &&
          request.method === 'POST' &&
          url.pathname === `/api/v1/memories/${candidate.id}/promote`
        ) {
          expect(memoryRow).toEqual(candidate);
          memoryRow = { ...candidate, state: 'active', revision: 2 };
          return await copy(
            Response.json({
              schemaVersion: 2,
              memory: { ...memoryRow, details: null },
              counts: { pending: 0, active: 1, maxActive: 100 },
            }),
          );
        }
        if (outerCreate && url.pathname.endsWith('/api/present.host'))
          return await copy(headlessPresentedHost());
        if (outerCreate && url.pathname === panelPath + 'deliverables/native') {
          deliveryReads++;
          expect(url.searchParams.get('threadId')).toBe(f.selection.threadId);
          expect(url.searchParams.get('coordinate')).toBe(
            createHash('sha256')
              .update(JSON.stringify(['root', deliveryPath]))
              .digest('hex'),
          );
          const exact = url.searchParams.get('occurrence');
          if (exact) {
            expect(exact).toBe(
              createHash('sha256')
                .update(JSON.stringify([1, 4, 'present-file-fixture', 0]))
                .digest('hex'),
            );
            await releaseDetailLookup.promise;
          }
          return await copy(
            Response.json({
              objectId: exact ? earlierDeliveryId : deliveryObjectId,
            }),
          );
        }
        if (
          outerCreate &&
          url.pathname === panelPath + 'deliverables' &&
          [deliveryObjectId, earlierDeliveryId].some(
            (id) => id === url.searchParams.get('objectId'),
          )
        ) {
          return await copy(
            Response.json({
              ...panelViewer,
              employees: [],
              nextCursor: null,
              files: [
                {
                  objectId: url.searchParams.get('objectId')!,
                  workspaceId: panelViewer.workspaceId,
                  fileName: 'hello-word.md',
                  mediaType: 'text/markdown',
                  sizeBytes: 20,
                  createdAt: '2026-11-27T12:00:00.000Z',
                  checksum: 'sha256:' + 'a'.repeat(64),
                  category: 'artifact',
                  origin: 'business-deliverable',
                  sources: [],
                  favorite: false,
                  ownedByMe: true,
                  canMaintain: true,
                  revision: 1,
                  sharing: {
                    scope: 'personal',
                    departmentIds: [],
                    departmentNames: [],
                  },
                  sessionIds: [f.selection.threadId],
                  artifact: null,
                  isReference: false,
                  reference: null,
                },
              ],
            }),
          );
        }
        if (
          outerCreate &&
          [deliveryObjectId, earlierDeliveryId].some(
            (id) => url.pathname === panelPath + `deliverables/${id}/preview`,
          )
        )
          return await copy(
            Response.json({
              kind: 'text',
              text: url.pathname.includes(earlierDeliveryId)
                ? '该次交付固定版本'
                : '归档后的原始文档',
              offset: 1,
              lines: 1,
              eof: true,
              mediaType: 'text/markdown',
            }),
          );
        if (url.pathname === skillsPath || url.pathname === legacySkillsPath) {
          const ordinal = reads.push({
            method: request.method,
            path: url.pathname,
            workspace: url.searchParams.get('workspaceId'),
            thread: url.searchParams.get('threadId'),
            expectedViewer: request.headers['x-allrice-expected-viewer-id'],
            organization: request.headers['x-allrice-organization-id'],
            workspaceHeader: request.headers['x-allrice-workspace-id'],
          });
          if (scenario === 'attached' && ordinal === 1) {
            await late.promise;
            return await copy(
              Response.json({
                ...catalog,
                personalSkills: catalog.personalSkills.map((skill) => ({
                  ...skill,
                  displayName: '已关闭访次的技能',
                })),
              }),
            );
          }
          return await copy(
            Response.json(
              scenario === 'attached' && ordinal === 2
                ? skillTestCatalog(randomUUID(), f.identity.workspaceId)
                : catalog,
            ),
          );
        }
        if (
          url.pathname === panelPath + 'materials' ||
          url.pathname ===
            panelPath +
              'materials/revisions/' +
              reference.revisionId +
              '/selection'
        ) {
          const selectionRead = url.pathname.endsWith('/selection');
          materialReads.push({
            kind: selectionRead ? 'selection' : 'catalog',
            threadId: url.searchParams.get('threadId'),
            workspaceId: url.searchParams.get('workspaceId'),
            viewerId: request.headers['x-allrice-expected-viewer-id'],
          });
          if (selectionRead)
            return await copy(
              Response.json({
                ...panelViewer,
                selection: { ...materialPin, digest: materialPin.checksum },
                canReference: true,
              }),
            );
          return await copy(Response.json(materialCatalog));
        }
        if (url.pathname === panelPath + 'materials/options') {
          return await copy(
            Response.json({
              viewerId: panelViewer.viewerId,
              options: materialOptions,
            }),
          );
        }
        if (realShell) {
          if (outerSidebar && url.pathname === '/api/v1/workspace') {
            if (
              request.headers['x-allrice-expected-session-id'] !==
                f.context.sessionId ||
              request.headers['x-allrice-expected-viewer-id'] !==
                f.identity.personId ||
              request.headers['x-allrice-organization-id'] !==
                f.identity.organizationId ||
              url.searchParams.get('threadId') !== null ||
              url.searchParams.get('entry') !== '4.0'
            )
              return response.writeHead(403).end();
            return await copy(Response.json(outerDirectory()));
          }
          if (
            outerSidebar &&
            url.pathname === '/api/v1/employee-instances' &&
            request.method === 'POST'
          ) {
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(chunk);
            const body = JSON.parse(Buffer.concat(chunks).toString());
            launchedEmployee = await f.registerOtherEmployee();
            const id = launchedEmployee.identity.employeeInstanceId;
            const source = {
              kind: 'tenant_version',
              employeeVersionId: launchedEmployee.identity.employeeVersionId,
            };
            employeeNames.set(id, body.profile.name);
            return await copy(
              Response.json(
                {
                  instance: {
                    id,
                    assignmentId: id,
                    organizationId: f.identity.organizationId,
                    workspaceId: f.identity.workspaceId,
                    ownerId: f.identity.personId,
                    kind: 'custom',
                    revision: 1,
                    profile: body.profile,
                    source,
                    creationSource: source,
                    createdAt: catalogStamp,
                    updatedAt: catalogStamp,
                    archivedAt: null,
                  },
                },
                { status: 201 },
              ),
            );
          }
          if (outerSidebar && url.pathname === '/api/v1/sessions') {
            if (request.method === 'GET')
              return await copy(
                Response.json({
                  sessions:
                    url.searchParams.get('archived') === 'only'
                      ? []
                      : outerDirectory().sessions,
                  nextCursor: null,
                }),
              );
            if (launchedEmployee && request.method === 'POST') {
              const chunks: Buffer[] = [];
              for await (const chunk of request) chunks.push(chunk);
              const { selection } = JSON.parse(
                Buffer.concat(chunks).toString(),
              );
              if (
                selection.employeeInstanceId ===
                launchedEmployee.identity.employeeInstanceId
              ) {
                employees.push(launchedEmployee);
                return await copy(
                  Response.json({
                    workspaceId: selection.workspaceId,
                    employeeInstanceId: selection.employeeInstanceId,
                    threadId: launchedEmployee.identity.threadId,
                  }),
                );
              }
            }
          }
          if (outerSidebar && url.pathname === '/api/v1/me/preferences') {
            if (request.method === 'PATCH') {
              const token =
                request.headers.cookie
                  ?.split('; ')
                  .find((part) => part.startsWith('allrice_session='))
                  ?.slice('allrice_session='.length) ?? '';
              const current = await f.authenticate(token);
              if (!current) return response.writeHead(401).end();
              if (
                request.headers['x-allrice-expected-viewer-id'] !==
                  current.actor.id ||
                request.headers['x-allrice-expected-session-id'] !==
                  current.sessionId
              )
                return response.writeHead(409).end();
              const chunks: Buffer[] = [];
              for await (const chunk of request) chunks.push(chunk);
              appearance = JSON.parse(
                Buffer.concat(chunks).toString(),
              ).appearance;
              appearanceWrites.push(appearance);
            }
            return await copy(
              Response.json({
                viewerId: f.identity.personId,
                preferences: { appearance },
              }),
            );
          }
          if (reconnect && url.pathname === '/api/v1/workspace') {
            if (
              request.headers['x-allrice-expected-session-id'] !==
                f.context.sessionId ||
              request.headers['x-allrice-expected-viewer-id'] !==
                f.identity.personId ||
              request.headers['x-allrice-organization-id'] !==
                f.identity.organizationId ||
              url.searchParams.get('workspaceId') !== f.selection.workspaceId ||
              url.searchParams.get('employeeInstanceId') !==
                f.selection.employeeInstanceId ||
              url.searchParams.get('threadId') !== f.selection.threadId ||
              url.searchParams.get('entry') !== '4.0'
            )
              return response.writeHead(403).end();
            return await copy(
              readReconnectDirectory?.() ?? new Response(null, { status: 503 }),
            );
          }
          if (url.pathname === '/api/v1/auth/session') {
            const hold = holdSwitchAuth;
            if (hold) {
              holdSwitchAuth = undefined;
              hold.started.resolve();
              await hold.release.promise;
            }
            if (reconnectDenied && scenario === 'reconnect-exhausted') {
              unavailableSessionReads++;
              return response.writeHead(503).end();
            }
            if (reconnectDenied && scenario === 'reconnect-foreground-probe')
              await allowProbeRecovery.promise;
            if (reconnectDenied && scenario === 'reconnect-401')
              return response.writeHead(401).end();
            const token =
              request.headers.cookie
                ?.split('; ')
                .find((part) => part.startsWith('allrice_session='))
                ?.slice('allrice_session='.length) ?? '';
            const current = await f.authenticate(token);
            return await copy(
              current
                ? Response.json({ context: current })
                : new Response(null, { status: 401 }),
            );
          }
          if (url.pathname === '/api/v1/d-entry/identity') {
            if (
              reconnectDenied &&
              scenario === 'reconnect-archived' &&
              url.searchParams.get('access') === 'execute'
            )
              return await copy(
                Response.json(
                  { error: { code: 'EMPLOYEE_INSTANCE_ARCHIVED' } },
                  { status: 409 },
                ),
              );
            if (
              reconnectDenied &&
              scenario === 'reconnect-403' &&
              url.searchParams.get('access') === 'execute'
            )
              return response.writeHead(403).end();
            url.searchParams.delete('access');
            return await copy(
              Response.json({
                identity: f.selectionIdentity(
                  Object.fromEntries(url.searchParams),
                ),
              }),
            );
          }
          if (url.pathname === '/api/v1/d-entry/native-prewarm') {
            if (!coldAssets) {
              const chunks: Buffer[] = [];
              for await (const chunk of request)
                chunks.push(Buffer.from(chunk));
              const { selection } = JSON.parse(
                Buffer.concat(chunks).toString(),
              );
              const headers = selection.threadId
                ? {
                    [dEntryWarmIdentityHeader]: JSON.stringify({
                      identity: f.selectionIdentity(selection),
                    }),
                  }
                : {};
              return response.writeHead(204, headers).end();
            }
            request.resume();
            prewarmAt = performance.now();
            return await copy(
              new Response(
                JSON.stringify({
                  operationId,
                  pollAfterMs: 1000,
                  expiresAt: new Date(Date.now() + 180_000).toISOString(),
                }),
                {
                  status: 202,
                  headers: { 'content-type': 'application/json' },
                },
              ),
            );
          }
          if (
            coldAssets &&
            url.pathname === '/api/v1/d-entry/native-prewarm/status'
          ) {
            const ready = performance.now() - prewarmAt! >= coldWindow;
            if (ready) readyAt ??= performance.now();
            return await copy(
              Response.json({ state: ready ? 'ready' : 'starting' }),
            );
          }
          if (
            (outerCreate || automation) &&
            url.pathname === '/api/v1/sessions'
          ) {
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(chunk);
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const targetThread = body.operationId;
            if (automation) automationCreatedThreads.add(targetThread);
            else otherThread = targetThread;
            f.registerThread(targetThread);
            const nativeId = 'root-' + targetThread;
            if (automation) nativeIdsByThread.set(targetThread, nativeId);
            const row = f.host.catalog.items.find(
              (item) => item.sessionId === nativeId,
            );
            Object.assign(row!, { cwd: '/work', blank: true });
            nativeWorkspace.sessionIds.push(nativeId);
            outerCreated = true;
            return await copy(
              Response.json({ ...f.selection, threadId: targetThread }),
            );
          }
          if (url.pathname === '/chatflow/4.0') {
            return response
              .writeHead(200, {
                'content-type': 'text/html; charset=utf-8',
                'cache-control': 'private, no-store',
              })
              .end(
                '<!doctype html><link rel="stylesheet" href="/outer.css"><div id="root"></div>' +
                  (initialWarmIdentity
                    ? '<script id="warm-identity" type="application/json">' +
                      JSON.stringify(f.identity) +
                      '</script>'
                    : '') +
                  (initialWarmIdentity || (coldAssets && bench !== 'progress')
                    ? '<script id="startup-assets" type="application/json">' +
                      JSON.stringify(coldAssets ? coldPaths : startupUrls) +
                      '</script>'
                    : '') +
                  '<script src="/outer.js"></script>',
              );
          }
          if (url.pathname === '/outer.js' || url.pathname === '/outer.css') {
            const css = url.pathname.endsWith('.css');
            const asset = realParent!.outputFiles.find(({ path }) =>
              path.endsWith(css ? '.css' : '.js'),
            );
            const encoded = refreshBenchmark
              ? gzipSync(asset!.text)
              : undefined;
            return response
              .writeHead(200, {
                'content-type': css ? 'text/css' : 'text/javascript',
                'cache-control': 'public, max-age=31536000, immutable',
                ...(encoded && {
                  'content-encoding': 'gzip',
                  'content-length': encoded.byteLength,
                  vary: 'accept-encoding',
                }),
              })
              .end(encoded ?? asset!.text);
          }
        }
        if (url.pathname === '/api/v1/d-entry/profile/switch') {
          switchProofRequests++;
          const hold = holdSwitchProof;
          if (hold) {
            holdSwitchProof = undefined;
            hold.started.resolve();
            await hold.release.promise;
          }
          const cookie =
            request.headers.cookie
              ?.split('; ')
              .find((part) => part.startsWith('allrice_session='))
              ?.slice('allrice_session='.length) ?? '';
          const proof = await f.proveSwitch(
            scopeId!,
            url.searchParams.get('targetThreadId')!,
            url.searchParams.get('requestId')!,
            cookie,
            Object.fromEntries(url.searchParams),
          );
          if (loseNextSwitchProofReply) {
            loseNextSwitchProofReply = false;
            expect(proof.status).toBe(204);
            response.destroy();
            return;
          }
          return await copy(proof);
        }
        if (url.pathname === '/api/v1/d-entry/native-rpc') {
          firstRpc ??= performance.now();
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(chunk);
          const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          unary.push(input.endpoint);
          if (holdInitialCatalog && input.endpoint === 'session/list') {
            holdInitialCatalog = false;
            initialCatalog.resolve();
            await allowInitialCatalog.promise;
          }
          const result = await f.invoke(input.scopeId, sessionToken, input);
          if (
            scenario === 'reconnect-pending-write' &&
            input.endpoint === 'session/prompt'
          ) {
            expect(result.status).toBe(200);
            promptWasAccepted = true;
            await holdPromptReply.promise;
          }
          if (outerCreate && input.endpoint === 'session/prompt')
            promptReplies.push({
              status: result.status,
              ...(await result.clone().json()),
            });
          if (nativeCreate && input.endpoint === 'session/create')
            createReplies.push({
              status: result.status,
              ...(await result.clone().json()),
              thread: result.headers.get(dEntryRegisteredThreadHeader),
            });
          if (holdCreatedResponse && input.endpoint === 'session/create') {
            holdCreatedResponse = false;
            createdResponse.resolve();
            await deliverCreatedResponse.promise;
          }
          if (startupMethods.has(input.endpoint))
            startupReplies.set(
              input.endpoint,
              (await result.clone().json()).result,
            );
          return await copy(result);
        }
        for (const kind of ['bootstrap', 'assets'] as const) {
          if (url.pathname !== '/api/v1/d-entry/profile/' + kind) continue;
          if (kind === 'bootstrap') browserBootstrapReads++;
          else scopedBundleReads++;
          if (
            stall &&
            kind === 'assets' &&
            url.searchParams.get('reference') === application.url
          ) {
            applicationReads++;
            response.writeHead(200, { 'content-type': 'text/javascript' });
            response.write('/* deliberately incomplete application');
            return;
          }
          const timing = { kind, start: performance.now(), end: 0 };
          traffic.push(timing);
          const result = await f.publish(
            kind,
            scopeId!,
            Object.fromEntries(url.searchParams),
          );
          if (
            bench &&
            kind === 'assets' &&
            result.ok &&
            url.searchParams.get('reference') === application.url
          ) {
            const bytes = gzipSync(Buffer.from(await result.arrayBuffer()));
            response.writeHead(200, {
              'content-type': 'text/javascript',
              'content-encoding': 'gzip',
              'content-length': bytes.length,
              'cache-control': 'no-store',
            });
            await sendColdApplication(response, bytes);
          } else await copy(result);
          timing.end = performance.now();
          return;
        }
        const publicBundle = !stall && publicBundles.get(url.pathname);
        if (publicBundle) {
          if (coldAssets) {
            coldRequests.set(
              url.pathname,
              (coldRequests.get(url.pathname) ?? 0) + 1,
            );
            response.once('finish', () =>
              coldFinished.set(url.pathname, performance.now()),
            );
          }
          if (earlyUrls.includes(url.pathname)) {
            seenEarly.add(url.pathname);
            if (seenEarly.size === earlyUrls.length)
              earlyBootstrapSeen.resolve();
          }
          const timing = {
            kind: 'public-' + publicBundle.phase,
            start: performance.now(),
            end: 0,
          };
          traffic.push(timing);
          expect(request.headers.cookie).toBeUndefined();
          if (warmRefresh) expect(request.headers.referer).toBeUndefined();
          if (coldAssets && readyAt === undefined)
            expect(request.headers.referer).toBeUndefined();
          const bytes = await release.read(
            publicBundle.reference,
            new AbortController().signal,
          );
          // Match the production Next asset delivery. Chromium's cache limits
          // apply to the encoded HTTP response, not the decoded bundle.
          expect(request.headers['accept-encoding']).toContain('gzip');
          const encoded = gzipSync(bytes);
          await delay(180);
          timing.end = performance.now();
          response.writeHead(200, {
            'content-type': 'text/javascript',
            'cache-control': 'public, max-age=31536000, immutable',
            'content-encoding': 'gzip',
            'content-length': encoded.length,
            vary: 'accept-encoding',
          });
          if (bench && publicBundle.phase === 'application')
            await sendColdApplication(response, encoded);
          else response.end(encoded);
          return;
        }
        if (usePublicFiles && url.pathname.startsWith(publicRoot)) {
          const file = url.pathname.slice(publicRoot.length);
          if (
            initialWarmIdentity &&
            startupUrls.includes(url.pathname) &&
            request.headers['sec-fetch-dest'] === 'empty'
          ) {
            expect(request.headers.cookie).toBeUndefined();
            expect(request.headers.referer).toBeUndefined();
            parentAssetWarms++;
          }
          if (
            !(stagedPaths ? stagedPaths.has(file) : staticFiles.has('/' + file))
          )
            return response.writeHead(404).end();
          if (coldPaths.includes(url.pathname)) {
            coldRequests.set(
              url.pathname,
              (coldRequests.get(url.pathname) ?? 0) + 1,
            );
            response.once('finish', () =>
              coldFinished.set(url.pathname, performance.now()),
            );
            if (readyAt === undefined) {
              expect(request.headers.cookie).toBeUndefined();
              expect(request.headers.referer).toBeUndefined();
            }
          }
          const encoded = gzipSync(
            await readFile(join(release.directory, file)),
          );
          return response
            .writeHead(200, {
              'content-type': mime[extname(file)] ?? 'application/octet-stream',
              'content-encoding': 'gzip',
              'content-length': encoded.length,
              'cache-control': 'public, max-age=31536000, immutable',
              vary: 'accept-encoding',
            })
            .end(encoded);
        }
        if (staticFiles.has(url.pathname)) {
          if (
            earlyUrls.length &&
            url.pathname === '/managed/employee-web-entry.js'
          )
            await earlyBootstrapSeen.promise;
          const asset = await readFile(
            join(release.directory, url.pathname.slice(1)),
          );
          response
            .writeHead(200, {
              'content-type':
                mime[extname(url.pathname)] ?? 'application/octet-stream',
            })
            .end(asset);
          return;
        }
        if (url.pathname === '/') {
          response
            .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
            .end(
              `<!doctype html><iframe data-page-mux="v1" style="width:100%;height:100vh"></iframe>
                <script>${parentModule.outputFiles[0]!.text}</script>
                <script>
                  const frame = document.querySelector('iframe');
                  const carrier = DEntryCarrier.openNativePageCarrier(
                    ${JSON.stringify(f.identity)}, ${JSON.stringify(f.selection)}, () => {},
                    ${scenario === 'native-title' ? '{ onDirectoryChanged() {} }' : '{}'}
                  );
                  carrier.ready.then(({scopeReference}) => {
                    const scopeId = scopeReference.scopeId;
                    function send(type, state) {
                      frame.contentWindow.postMessage({ type, scopeId, state }, location.origin);
                    }
                    const finish = () => carrier.close().then(
                      () => send('allrice:d-entry:completion','closed'),
                      () => send('allrice:d-entry:completion','unknown')
                    );
                    window.finishCarrier = finish;
                    window.addEventListener('message', (event) => {
                      if (event.origin !== location.origin || event.source !== frame.contentWindow ||
                        event.data?.scopeId !== scopeId) return;
                      if (event.data.type === 'allrice:d-entry:mux-attach') carrier.attachMux(event.ports[0]);
                      if (event.data.type === 'allrice:d-entry:close') void finish();
                    });
                    frame.src = '/employee?scopeId=' + encodeURIComponent(scopeId);
                  });
                </script>`,
            );
          return;
        }
        if (
          url.pathname !== '/employee' &&
          url.pathname !== '/chatflow/4.0/document'
        ) {
          response.writeHead(404).end();
          return;
        }
        documentLoads++;
        if (
          reconnectDenied &&
          !replacementDocumentFailed &&
          (scenario === 'reconnect-document-403' ||
            scenario === 'reconnect-document-404' ||
            scenario === 'reconnect-document-503')
        ) {
          replacementDocumentFailed = true;
          const status =
            scenario === 'reconnect-document-403'
              ? 403
              : scenario === 'reconnect-document-404'
                ? 404
                : 503;
          return await copy(
            Response.json(
              {
                error: {
                  code:
                    status === 403
                      ? 'AUTHORIZATION_DENIED'
                      : status === 404
                        ? 'RESOURCE_NOT_FOUND'
                        : 'DEPENDENCY_UNAVAILABLE',
                },
              },
              { status },
            ),
          );
        }
        const selection = {
          ...f.selection,
          employeeInstanceId:
            url.searchParams.get('employeeInstanceId') ??
            f.selection.employeeInstanceId,
          threadId: url.searchParams.get('threadId') ?? f.selection.threadId,
        };
        const identity = f.selectionIdentity(selection);
        const nativeId =
          nativeIdsByThread.get(selection.threadId) ??
          (selection.threadId === otherThread ? 'root-' + otherThread : 'root');
        const version = {
          id: identity.employeeVersionId,
          manifest: { name: 'Fixture employee' },
        };
        const directory = outerSidebar
          ? {
              ...outerDirectory(),
              employees: outerDirectory().employees.filter(
                ({ instanceId }) => instanceId === selection.employeeInstanceId,
              ),
              sessions: outerDirectory().sessions.filter(
                ({ id }) => id === selection.threadId,
              ),
            }
          : {
              ...identity,
              viewerId: identity.personId,
              employees: [
                f.selection.employeeInstanceId,
                ...employees.map(({ identity }) => identity.employeeInstanceId),
              ].map((id) => ({
                id,
                employeeId: id,
                isDefault: id === f.selection.employeeInstanceId,
                currentVersion: automation
                  ? { ...version, manifest: { name: employeeNames.get(id)! } }
                  : version,
                versions: [version],
              })),
              sessions: (switching ||
              createAfterSwitch ||
              outerCreated ||
              crossRetain
                ? [
                    f.selection.threadId,
                    ...(crossRetain ? [] : [otherThread]),
                    ...employees.map(({ identity }) => identity.threadId!),
                    ...automationCreatedThreads,
                  ]
                : [selection.threadId]
              ).map((id) => ({
                id,
                employeeInstanceId:
                  employees.find(({ identity }) => identity.threadId === id)
                    ?.identity.employeeInstanceId ??
                  f.selection.employeeInstanceId,
                ownerId: identity.personId,
                updatedAt: '2026-01-01T00:00:00.000Z',
                createdAt: '2026-01-01T00:00:00.000Z',
                title:
                  id === otherThread ? '第二条已存在对话' : '第一条已存在对话',
              })),
            };
        if (!scopeId) return response.writeHead(404).end();
        if (reconnect)
          readReconnectDirectory = () =>
            Response.json({
              ...directory,
              employees: directory.employees.map((employee) => ({
                ...employee,
                currentVersion: {
                  ...employee.currentVersion,
                  manifest: { name: reconnectedEmployee },
                },
              })),
            });
        const bootstrap = await f.publish('bootstrap', scopeId, {
          threadId: selection.threadId,
          employeeInstanceId: selection.employeeInstanceId,
        });
        if (!bootstrap.ok) return response.writeHead(bootstrap.status).end();
        const published = DEntryProfileBootstrapSchema.parse(
          await bootstrap.json(),
        );
        earlyUrls = stall
          ? []
          : publicStartupBundleUrls(published, {
              root: publicRoot,
              bundles: publicIndex,
            });
        const bootJson = JSON.stringify(published).replaceAll('<', '\\u003c');
        const lifecycle = `<script data-scope-id="${scopeId}" data-public-startup-bundles='${JSON.stringify(earlyUrls)}'>${initialDocumentLifecycle}</script>`;
        const interruptOuterSelection =
          outerSidebar && automation
            ? `<script>window.addEventListener('message', (event) => {
                const frame = window.frameElement;
                const threadId = frame?.dataset.selectionToInterrupt;
                if (!threadId || event.source !== parent ||
                    event.origin !== location.origin ||
                    event.data?.type !== ${JSON.stringify(pageWorkbenchCommand)})
                  return;
                if (event.data.action === 'conversation')
                  event.stopImmediatePropagation();
                if (event.data.action === 'select-session' && event.data.threadId === threadId) {
                  event.stopImmediatePropagation();
                  frame.dataset.interruptedRequest = event.data.requestId;
                  // Deliver the child acknowledgment while withholding a
                  // conversation change, then let the test cut the carrier.
                  parent.postMessage({
                    type: ${JSON.stringify(pageWorkbenchState)},
                    scopeId: event.data.scopeId,
                    resourceScopeId: event.data.resourceScopeId,
                    nativeSelectionSettled: event.data.requestId,
                  }, location.origin);
                }
              }, true);</script>`
            : '';
        const html = `<!doctype html>
          ${outerSidebar && url.searchParams.get('embed') === '1' ? '<html data-allrice-embed-no-sidebar data-allrice-outer-sidebar>' : ''}
          ${interruptOuterSelection}
          ${wrapsChildSocket ? iframeSocketInterference : ''}
          ${bindsChildPostMessage ? iframeBoundPostMessage : ''}
          ${wallet ? '<script>' + walletInterference(true, scenario === 'wallet-storage' || scenario === 'wallet-port-transfer' || losesFirstAttach, scenario === 'wallet-owned-error', scenario === 'wallet-write', dropsPorts) + '</script>' : ''}
          ${refreshBenchmark ? lifecycle : ''}
          ${usePublicFiles ? managedPreloads : ''}
          ${usePublicFiles ? nativeStyles : ''}
          <link rel="stylesheet" data-allrice-document-asset="style" href="${usePublicFiles ? publicStyle : '/managed/employee-web-entry.css'}">
          ${refreshBenchmark ? '' : lifecycle}
          <div id="app" data-shared-mux="1" data-scope-id="${scopeId}" data-thread-id="${selection.threadId}"
            data-workspace-id="${identity.workspaceId}" data-employee-instance-id="${identity.employeeInstanceId}"
            data-organization-id="${identity.organizationId}" data-viewer-id="${identity.personId}"
            data-login-session-id="${f.context.sessionId}"
            data-native-session-id="${nativeId}" data-binding-ref="${published.bindingRef}" data-graph-rev="${published.graph.rev}"
            ${stall ? '' : `data-public-asset-root="${publicRoot}" data-public-bundles='${JSON.stringify(publicIndex)}'`}></div>
          <script id="allrice-employee-directory" type="application/json">${JSON.stringify(directory)}</script>
          <script id="allrice-employee-bootstrap" type="application/json">${bootJson}</script>
          <script type="module" data-allrice-document-asset="entry" src="${usePublicFiles ? publicEntry : '/managed/employee-web-entry.js'}"></script>`;
        const encoded = refreshBenchmark ? gzipSync(html) : undefined;
        response
          .writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'private, no-store',
            'referrer-policy': 'no-referrer',
            ...(encoded && {
              'content-encoding': 'gzip',
              'content-length': encoded.byteLength,
              vary: 'accept-encoding',
            }),
          })
          .end(encoded ?? html);
      } catch (error) {
        if (reconnect)
          console.info(
            'RECONNECT_FIXTURE_RESPONSE',
            url.pathname,
            String(error).slice(0, 250),
          );
        response.writeHead(500).end();
      }
    });
    const browser = await chromium.launch({
      executablePath: browserExecutable,
    });
    closes.push(() => browser.close());
    if (memoryRefresh)
      closes.push(async () => {
        memoryTurn.resolve([]);
        completeMemoryTurn.resolve();
      });
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      ...(automation && { locale: 'zh-CN' }),
    });
    await context.addCookies([
      { name: 'allrice_session', value: sessionToken, url: f.origin },
    ]);
    const page = await context.newPage();
    if (workflow) {
      const organizationId = f.identity.organizationId;
      const { workspaceId, employeeInstanceId } = f.selection;
      const viewerId = f.identity.personId;
      const sceneId = randomUUID();
      const employeeId = randomUUID();
      const source = {
        kind: 'tenant_version',
        employeeVersionId: f.identity.employeeVersionId,
      };
      const at = '2026-11-29T00:00:00.000Z';
      const checksum = 'sha256:' + 'a'.repeat(64);
      const skill = {
        sceneId,
        name: '每周工作回顾',
        nativeName: 'weekly-review',
        description: '汇总本周进展和待办。',
        version: '1.0.0',
        contentRef: 'fixture-content',
        revision: 1,
        invocation: { userInvocable: true, modelInvocable: true },
      };
      await page.route('**/capabilities/workflows?*', async (route) => {
        const query = new URL(route.request().url()).searchParams;
        if (
          query.get('threadId') !== f.selection.threadId ||
          query.get('workspaceId') !== workspaceId ||
          route.request().headers()['x-allrice-expected-viewer-id'] !== viewerId
        )
          return route.fulfill({ status: 403 });
        if (query.get('sceneId') === sceneId)
          return route.fulfill({
            json: {
              ...skill,
              content: '工作回顾',
              contentChecksum: checksum,
              bundleChecksum: checksum,
              bundleVersion: '1.0.0',
              resources: [],
              sources: [],
              frontmatter: {
                name: skill.nativeName,
                description: skill.description,
                metadata: { displayName: skill.name, version: '1.0.0' },
                whenToUse: '周末回顾',
                invocation: skill.invocation,
              },
              whenToUse: '周末回顾',
              stepsMarkdown: '整理本周工作。',
              deliverablesMarkdown: '一份周报。',
            },
          });
        return route.fulfill({
          json: {
            instance: {
              id: employeeInstanceId,
              organizationId,
              workspaceId,
              assignmentId: employeeId,
              ownerId: viewerId,
              kind: 'custom',
              revision: 1,
              profile: {},
              source,
              creationSource: source,
              createdAt: at,
              updatedAt: at,
              archivedAt: null,
            },
            details: {
              profile: {
                instanceId: employeeInstanceId,
                revision: 1,
                source,
                kind: 'custom',
                name: 'Fixture employee',
                description: 'Synthetic employee',
                personalFields: [],
                canMaintainPersonal: true,
                identity: {
                  role: '助手',
                  mission: '工作',
                  workStyle: '事实',
                  behaviorRules: [],
                  safetyBoundaries: [],
                },
              },
              content: {
                instanceId: employeeInstanceId,
                employeeId,
                platform: {
                  revisionId: null,
                  digest: checksum,
                  requirements: [],
                },
                layers: [],
                common: [],
                scenes: [],
                sources: [],
                validation: {
                  valid: true,
                  issues: [],
                  semanticConsistency: 'not_proven',
                  dependencyDigest: checksum,
                },
              },
            },
            catalog: {
              instanceId: employeeInstanceId,
              revision: 1,
              skills: [skill],
            },
          },
        });
      });
    }
    // Install before React subscribes so the second click runs while the
    // original native acknowledgement still belongs to the pending selection.
    if (warmThreads)
      await page.addInitScript((type) => {
        if (window !== top) return;
        const creation = Symbol.for('allrice:d-entry:creation-selection');
        window.addEventListener(
          'message',
          (event) => {
            const root = document.documentElement;
            if (
              root.dataset.fixtureCreationRepeated !== 'pending' ||
              !event.isTrusted ||
              event.origin !== location.origin ||
              event.data?.type !== type ||
              !event.data.creationSelectionToken
            )
              return;
            const frame = Array.from(document.querySelectorAll('iframe')).find(
              (candidate) => event.source === candidate.contentWindow,
            );
            const app = frame?.contentDocument?.getElementById('app');
            const token = event.data.creationSelectionToken;
            if (!app || Reflect.get(app, creation) !== token) {
              root.dataset.fixtureCreationRepeated = 'late';
              return;
            }
            const button = document.querySelector<HTMLButtonElement>(
              'button[aria-label="和 大航哥 开新会话"]',
            );
            button?.click();
            root.dataset.fixtureCreationRepeated = String(
              !!button && Reflect.get(app, creation) === token,
            );
          },
          true,
        );
      }, pageNativeThreadSelected);
    if (startupSelection) {
      const saved =
        scenario === 'outer-sidebar-startup-empty'
          ? undefined
          : scenario === 'outer-sidebar-startup-foreign'
            ? 'old-native-session-of-another-employee'
            : 'root';
      await page.addInitScript(
        ({ origin, saved }) => {
          if (window !== top || location.origin !== origin) return;
          if (saved)
            localStorage.setItem(
              'dsh.sessions.current',
              JSON.stringify({ sessionId: saved }),
            );
          else localStorage.removeItem('dsh.sessions.current');
        },
        { origin: f.origin, saved },
      );
    }
    if (scenario === 'reconnect-foreground-probe') {
      await page.addInitScript(() => {
        const BrowserWebSocket = window.WebSocket;
        window.WebSocket = class extends BrowserWebSocket {
          override send(data: Parameters<WebSocket['send']>[0]) {
            if (typeof data === 'string' && JSON.parse(data).value === 'ping')
              return; // leave the socket OPEN while losing the liveness probe
            super.send(data);
          }
        };
      });
    }
    if (holdOldOpening) {
      // Keep the parent on the original thread until the first native follow
      // is in flight. Then browser Back can select the newly registered root.
      await page.addInitScript((threadId) => {
        if (window !== top) return;
        window.addEventListener(
          'message',
          (event) => {
            if (
              event.origin !== location.origin ||
              event.source !==
                document.querySelector('iframe')?.contentWindow ||
              event.data?.selection?.threadId !== threadId ||
              ![
                'allrice:d-entry:native-thread-selected',
                'allrice:d-entry:navigate',
              ].includes(event.data?.type)
            )
              return;
            event.stopImmediatePropagation();
            document.documentElement.dataset.fixtureHeldNativeSelection = 'yes';
          },
          true,
        );
      }, createdThread);
    }
    if (sidebarCreate) {
      await page.addInitScript(() => {
        if (window !== top) return;
        window.addEventListener(
          'message',
          (event) => {
            if (
              document.documentElement.dataset.fixtureHoldSecondSwitch ===
                'yes' &&
              event.origin === location.origin &&
              event.source ===
                document.querySelector('iframe')?.contentWindow &&
              event.data?.type === 'allrice:d-entry:thread-switch-prepared'
            ) {
              event.stopImmediatePropagation();
            }
          },
          { capture: true },
        );
      });
    }
    if (losesFirstAttach) {
      await page.clock.install();
      await page.addInitScript({ content: holdFirstMuxAttach });
    }
    if (wallet)
      await page.addInitScript({
        content: walletInterference(
          false,
          losesFirstAttach,
          false,
          false,
          dropsPorts,
          rejectsClone,
        ),
      });
    if (bench === 'overlap') {
      const href = f.origin + applicationPath;
      page.on('request', (request) => {
        if (request.url() === href && request.frame() !== page.mainFrame())
          frameApplicationAt ??= performance.now();
      });
    }
    if (bench) {
      const cdp = await context.newCDPSession(page);
      await cdp.send('Network.enable');
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: 200,
        downloadThroughput: 228_000,
        uploadThroughput: 228_000,
      });
    }
    // Keep the first test response deliverable after abort so we exercise the
    // Reader's late-result guard, independently of browser fetch cancellation.
    if (scenario === 'attached')
      await page.addInitScript((path) => {
        const original = window.fetch.bind(window);
        let held = false;
        window.fetch = async (input, init) => {
          if (
            held ||
            typeof input !== 'string' ||
            !input.startsWith(path + '?')
          )
            return original(input, init);
          held = true;
          init?.signal?.addEventListener(
            'abort',
            () => {
              document.documentElement.dataset.skillReadAborted = 'true';
            },
            { once: true },
          );
          const reply = await original(input, { ...init, signal: undefined });
          const parse = reply.json.bind(reply);
          reply.json = async () => {
            const result: unknown = await parse();
            document.documentElement.dataset.lateSkillRead = 'true';
            return result;
          };
          return reply;
        };
      }, skillsPath);
    if (nativeCreate) {
      // rc.2 restores its saved desktop selection before this test's shortcut.
      await page.addInitScript(
        ({ linuxProfile, outerCreate }) => {
          if (linuxProfile || outerCreate)
            Object.defineProperty(navigator, 'platform', {
              value: 'Linux x86_64',
            });
          if (!outerCreate)
            localStorage.setItem(
              'dsh.sessions.current',
              JSON.stringify({ sessionId: 'root' }),
            );
          // rc.2 defines this native command on every platform but provides no
          // default binding for web:linux. Use its own per-profile preferences.
          localStorage.setItem(
            'dsh.keybindings.v1',
            JSON.stringify({
              schemaVersion: 1,
              profiles: {
                'web:linux': {
                  'session.new': {
                    code: 'Period',
                    modifiers: ['primary', 'shift'],
                  },
                },
              },
            }),
          );
        },
        { linuxProfile: scenario === 'native-create-linux', outerCreate },
      );
    }
    const streams = new Map<string, string>();
    let socketCount = 0;
    const joinedScopes = new Set<string>();
    const closedSockets = new Set<string>();
    let lastScopeId: string | undefined;
    const directoryNotices: string[] = [];
    const firstItems: string[] = [];
    const followed = new Set<string>();
    const followAddresses = new Map<
      string,
      { nativeId: string; scopeId: string }
    >();
    const workspaceBaselines: unknown[] = [];
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error' || message.type() === 'warning')
        errors.push(message.text().split('\n')[0]!);
    });
    page.on('response', (response) => {
      if (response.status() >= 400)
        errors.push(`${response.status()} ${new URL(response.url()).pathname}`);
    });
    page.on('websocket', (socket) => {
      socketCount++;
      let attachedScope: string | undefined;
      let nativeEventStreamId: string | undefined;
      let acknowledged = false;
      let joined = false;
      socket.on('close', () => {
        if (!attachedScope) return;
        closedSockets.add(attachedScope);
        if (joined) joinedScopes.add(attachedScope);
      });
      socket.on('framesent', ({ payload }) => {
        const frame = JSON.parse(payload.toString());
        if (frame.type === 'open') streams.set(frame.streamId, frame.endpoint);
        if (frame.type === 'open' && frame.endpoint === '$events') {
          nativeEventOpens++;
          nativeEventStreamId = frame.streamId;
        }
        if (frame.type === 'open' && frame.endpoint === 'session/follow') {
          const address = frame.payload.args.request.address;
          followAddresses.set(frame.streamId, {
            nativeId: address.sessionId ?? address.childSessionId,
            scopeId: frame.pageScopeId,
          });
        }
      });
      socket.on('framereceived', ({ payload }) => {
        const frame = JSON.parse(payload.toString());
        if (
          memoryRefresh &&
          attachedScope !== undefined &&
          attachedScope === lastScopeId &&
          streams.get(frame.streamId) === '$events' &&
          frame.type === 'item' &&
          frame.value.type === 'emit' &&
          frame.value.event === 'api-session/status' &&
          frame.value.args[0] === memoryRoot &&
          typeof frame.value.args[1] === 'boolean'
        )
          memoryStatusDelivered = frame.value.args[1];
        if (
          frame.type === 'item' &&
          frame.value.type === 'ready' &&
          typeof frame.value.clientId === 'string' &&
          nativeEventStreamId === frame.streamId
        )
          nativeEventsReady = true;
        if (frame.type === 'item' && frame.value.type === 'directory-changed')
          directoryNotices.push(frame.value.scopeId);
        if (
          reconnect &&
          frame.type === 'error' &&
          streams.get(frame.streamId) === '$d-entry/page'
        )
          errors.push('page:' + frame.error.code + ':' + frame.error.message);
        if (frame.type === 'item' && frame.value.type === 'opened')
          lastScopeId = attachedScope = frame.value.scopeReference.scopeId;
        if (frame.type === 'item' && frame.value.type === 'switched') {
          lastScopeId = frame.value.scopeId;
          for (const address of followAddresses.values()) {
            if (address.nativeId === frame.value.nativeSessionId)
              address.scopeId = frame.value.scopeId;
          }
        }
        if (streams.get(frame.streamId) === '$d-entry/page') {
          if (frame.type === 'item' && frame.value.type === 'closed')
            acknowledged = frame.value.scopeId === attachedScope;
          if (frame.type === 'end' && acknowledged) joined = true;
        }
        if (
          frame.type === 'item' &&
          ['baseline', 'snapshot'].includes(frame.value.type)
        )
          firstItems.push(`${streams.get(frame.streamId)}:${frame.value.type}`);
        const followedSession = followAddresses.get(frame.streamId);
        if (
          frame.type === 'item' &&
          frame.value.type === 'snapshot' &&
          followedSession
        )
          followed.add(
            followedSession.nativeId + '/' + followedSession.scopeId,
          );
        if (
          frame.type === 'item' &&
          frame.value.type === 'baseline' &&
          streams.get(frame.streamId) === 'workspace/follow'
        )
          workspaceBaselines.push(frame.value.value);
      });
    });
    if (stall) {
      await page.clock.install();
      await page.addInitScript(() => {
        if (window.parent !== window) return;
        window.addEventListener('message', (event) => {
          if (
            event.origin === location.origin &&
            event.data?.reason === 'asset-timeout'
          )
            document.documentElement.dataset.assetTimeout = event.data.reason;
        });
      });
    }
    if (scenario === 'baseline') {
      await page.addInitScript(() => {
        if (window !== top) return;
        window.addEventListener('message', (event) => {
          if (event.data?.type === 'allrice:d-entry:switch-ready')
            event.stopImmediatePropagation();
        });
      });
    }
    started = performance.now();
    await page.goto(
      realShell
        ? f.origin +
            '/chatflow/4.0?' +
            new URLSearchParams(
              scenario === 'switch'
                ? {
                    threadId: f.selection.threadId,
                    workspaceId: f.selection.workspaceId,
                    employeeInstanceId: f.selection.employeeInstanceId,
                  }
                : f.selection,
            )
        : f.origin,
      coldAssets ? { waitUntil: 'commit' } : undefined,
    );
    if (stall) {
      await expect.poll(() => applicationReads, { timeout: 15_000 }).toBe(1);
      await page.clock.fastForward(30_100);
      await expect.poll(() => applicationReads, { timeout: 15_000 }).toBe(2);
      await page.clock.fastForward(30_100);
      await page.locator('html[data-asset-timeout="asset-timeout"]').waitFor();
      expect(applicationReads).toBe(2);
      expect(browserBootstrapReads).toBe(0);
      expect(socketCount).toBe(1);
      expect(unary).not.toContain('session/list');
      await context.close();
      return;
    }
    const workbench = page.frameLocator(
      crossRetain || backgroundPrewarm || scenario === 'switch' || reconnect
        ? 'iframe:visible'
        : 'iframe',
    );
    const editor = workbench.locator(
      '[role="textbox"][data-composer-input][contenteditable="true"]',
    );
    if (backgroundPrewarm) {
      await editor.waitFor();
      if (closeDuringPrewarm) {
        await page.evaluate(() => {
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            value: 'hidden',
          });
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await delay(1_100);
        expect(prewarmStarts).toEqual([]);
        await page.evaluate(() => {
          Reflect.deleteProperty(document, 'visibilityState');
          document.dispatchEvent(new Event('visibilitychange'));
        });
      }
      await editor.fill('首屏预热期间保留的草稿');
      const firstUrl = page.url();
      const shell = page.locator('iframe:visible');
      await page.evaluate(() => {
        document.documentElement.dataset.waitCount = '0';
        new MutationObserver((records) => {
          for (const { addedNodes } of records)
            for (const node of addedNodes)
              if (
                node instanceof Element &&
                (node.matches('[data-employee-transition]') ||
                  node.querySelector('[data-employee-transition]'))
              )
                document.documentElement.dataset.waitCount = String(
                  Number(document.documentElement.dataset.waitCount) + 1,
                );
        }).observe(document.body, { subtree: true, childList: true });
      });
      const row = (threadId: string) =>
        page.locator(`[data-row-key="session:${threadId}"]`);
      const open = async (identity: typeof f.identity) => {
        const target = row(identity.threadId!);
        if (!(await target.isVisible()))
          await page
            .getByRole('button', {
              name: new RegExp(employeeNames.get(identity.employeeInstanceId)!),
            })
            .first()
            .click();
        await target.evaluate((node) =>
          node.addEventListener(
            'click',
            () => performance.mark('prewarm-click'),
            { capture: true, once: true },
          ),
        );
        await target.click();
      };
      const selected = async (identity: typeof f.identity) => {
        const handle = await page.waitForFunction(
          ({ threadId }) => {
            if (
              new URL(location.href).searchParams.get('threadId') !== threadId
            )
              return false;
            const frames = Array.from(document.querySelectorAll('iframe'));
            const visible = frames.find(
              (frame) => getComputedStyle(frame).visibility === 'visible',
            );
            if (
              !visible?.contentDocument?.querySelector(
                '[data-composer-input][contenteditable="true"]',
              )
            )
              return false;
            return (
              performance.now() -
              performance.getEntriesByName('prewarm-click').at(-1)!.startTime
            );
          },
          { threadId: identity.threadId },
          { timeout: 12_000 },
        );
        const elapsed = Number(await handle.jsonValue());
        await handle.dispose();
        expect(
          await row(identity.threadId!).getAttribute('aria-selected'),
        ).toBe('true');
        return elapsed;
      };
      await firstPrewarm.promise;
      expect(prewarmStarts).toEqual([
        employees[0]!.identity.employeeInstanceId,
      ]);
      expect(page.url()).toBe(firstUrl);
      expect(
        await shell.evaluate((node) => document.activeElement === node),
      ).toBe(true);
      expect(await editor.innerText()).toBe('首屏预热期间保留的草稿');

      const inFlight = employees[0]!.identity;
      if (closeDuringPrewarm) {
        await page.close({ runBeforeUnload: true });
        await joinedPrewarm.promise;
        await expect
          .poll(() =>
            [...f.pageSignals.values()].every((signal) => signal.aborted),
          )
          .toBe(true);
        await expect
          .poll(() =>
            [...pageSockets.values()].every((socket) => socket.destroyed),
          )
          .toBe(true);
        expect(prewarmStarts).toHaveLength(1);
        expect(unary).not.toContain('session/create');
        await context.close();
        return;
      }
      if (foregroundPreempts) {
        const target = employees[1]!.identity;
        await open(target);
        await joinedPrewarm.promise;
        await selected(target);
        expect(employeeOpens.get(inFlight.employeeInstanceId)).toBe(1);
        expect(pageSockets.get(inFlight.employeeInstanceId)?.destroyed).toBe(
          true,
        );
        expect(prewarmStarts).not.toContain(target.employeeInstanceId);
        expect(unary).not.toContain('session/create');
        await context.close();
        return;
      }
      await open(inFlight);
      expect(page.url()).toBe(firstUrl);
      releasePrewarm.resolve();
      await selected(inFlight);
      await workbench
        .getByRole('button', { name: /停止生成|Stop generating/ })
        .first()
        .waitFor();
      expect(employeeOpens.get(inFlight.employeeInstanceId)).toBe(1);
      await expect
        .poll(() => prewarmStarts.length, { timeout: 15_000 })
        .toBe(4);
      await expect
        .poll(
          async () =>
            page
              .locator('iframe')
              .evaluateAll(
                (frames) =>
                  frames.filter((node) =>
                    (node as HTMLIFrameElement).contentDocument?.querySelector(
                      '[data-composer-input][contenteditable="true"]',
                    ),
                  ).length,
              ),
          { timeout: 20_000 },
        )
        .toBe(5);
      expect(prewarmStarts).toEqual(
        employees
          .slice(0, 4)
          .map(({ identity }) => identity.employeeInstanceId),
      );

      const before = { documentLoads, socketCount };
      const timings = [];
      for (const employee of employees.slice(1, 4)) {
        await open(employee.identity);
        timings.push(await selected(employee.identity));
      }
      expect({ documentLoads, socketCount }).toEqual(before);
      for (const elapsed of timings) expect(elapsed).toBeLessThan(100);
      await open(f.identity);
      await selected(f.identity);
      expect(await editor.innerText()).toBe('首屏预热期间保留的草稿');
      expect(await page.locator('html').getAttribute('data-wait-count')).toBe(
        '0',
      );
      expect(unary).not.toContain('session/create');
      expect(f.host.catalog.creationRequests).toHaveLength(0);
      for (const employee of employees)
        expect(employee.host.catalog.creationRequests).toHaveLength(0);
      expect(
        employeeOpens.has(employees.at(-1)!.identity.employeeInstanceId),
      ).toBe(false);

      const output =
        process.env.ALLRICE_RUN_PREWARM_SHOTS === '1'
          ? await mkdtemp(join(tmpdir(), 'allrice-prewarm-shots-'))
          : undefined;
      if (output) {
        await page.screenshot({
          path: join(output, 'prewarm-five-slots.png'),
          animations: 'disabled',
        });
        console.info('EMPLOYEE_BACKGROUND_PREWARM_SHOTS', output);
      }

      const sixth = employees[4]!.identity;
      const running = pageSockets.get(inFlight.employeeInstanceId)!;
      const active = pageSockets.get(f.identity.employeeInstanceId)!;
      // The oldest parked slot is still generating, so hover must retire
      // the next idle one and only spend the replacement after close.
      const oldestIdle = pageSockets.get(
        employees[1]!.identity.employeeInstanceId,
      )!;
      const entry = page.locator(
        `[data-row-key="workspace:${sixth.employeeInstanceId}"]`,
      );
      await entry.hover();
      await expect
        .poll(() => employeeOpens.get(sixth.employeeInstanceId), {
          timeout: 12_000,
        })
        .toBe(1);
      expect(running.destroyed).toBe(false);
      expect(active.destroyed).toBe(false);
      expect(oldestIdle.destroyed).toBe(true);
      expect(prewarmStarts.at(-1)).toBe(sixth.employeeInstanceId);
      await expect
        .poll(() => documentLoads, { timeout: 15_000 })
        .toBe(before.documentLoads + 1);
      expect(await page.locator('iframe').count()).toBeLessThanOrEqual(5);
      const evicted = employees[1]!.identity;
      const keyboard = page.locator(
        `[data-row-key="workspace:${evicted.employeeInstanceId}"]`,
      );
      await keyboard.focus();
      await expect
        .poll(() => employeeOpens.get(evicted.employeeInstanceId), {
          timeout: 12_000,
        })
        .toBe(2);
      expect(running.destroyed).toBe(false);
      expect(active.destroyed).toBe(false);
      expect(page.url()).toBe(firstUrl);
      expect(await page.locator('html').getAttribute('data-wait-count')).toBe(
        '0',
      );
      console.info(
        'EMPLOYEE_BACKGROUND_PREWARM',
        JSON.stringify({
          timings,
          ...before,
          creates: 0,
          retainedRunningSlot: true,
        }),
      );
      f.loginRevoked.abort();
      await expect
        .poll(() =>
          [...f.pageSignals.values()].every((signal) => signal.aborted),
        )
        .toBe(true);
      await expect
        .poll(() =>
          [...pageSockets.values()].every((socket) => socket.destroyed),
        )
        .toBe(true);
      await context.close();
      return;
    }
    if (startupSelection) {
      try {
        if (scenario === 'outer-sidebar-startup-foreign') {
          await initialCatalog.promise;
          expect(workspaceBaselines).toHaveLength(0);
          expect([...streams.values()]).not.toContain('workspace/follow');
          expect(f.host.catalog.creationRequests).toHaveLength(0);
        }
      } finally {
        allowInitialCatalog.resolve();
      }
      await workbench
        .locator(
          '[data-conversation-session="root"] [data-composer-input][contenteditable="true"]',
        )
        .waitFor();
      await expect.poll(() => workspaceBaselines.length).toBeGreaterThan(0);
      expect(unary).not.toContain('session/create');
      expect(f.host.catalog.creationRequests).toHaveLength(0);
      console.info('COLD_OPEN_EXISTING_ROOT', scenario, 'nativeCreates=0');
      if (scenario === 'outer-sidebar-startup-empty') {
        const initialDocument = await workbench
          .locator('#app')
          .getAttribute('data-scope-id');
        await page.getByRole('button', { name: '和 小夯哥 开新会话' }).click();
        await page.waitForURL(
          (url) => url.searchParams.get('threadId') !== f.selection.threadId,
        );
        await editor.waitFor();
        expect(f.host.catalog.creationRequests).toHaveLength(1);
        expect(
          unary.filter((endpoint) => endpoint === 'session/create'),
        ).toHaveLength(1);
        expect(
          await workbench.locator('#app').getAttribute('data-scope-id'),
        ).toBe(initialDocument);
      }
      await context.close();
      return;
    }
    if (losesFirstAttach) {
      const getAttempts = () =>
        page.evaluate(() =>
          Number(Reflect.get(window, '__muxOfferAttempts') ?? 0),
        );
      // The outer page can finish loading before the iframe offers its port.
      await page.locator('html[data-mux-offer-observed]').waitFor({
        state: 'attached',
        timeout: 15_000,
      });
      await page.clock.runFor(250);
      await expect.poll(getAttempts).toBeGreaterThanOrEqual(2);
      expect(lastScopeId).toBeDefined();
      expect(nativeEventOpens).toBe(0);
      const offer = await page.evaluate(
        () => Reflect.get(window, '__firstMuxOffer') as Record<string, unknown>,
      );
      expect(offer.portId).toEqual(expect.any(String));
      // Exercise wrong scope, resource generation, binding and offered token
      // from the exact owned WindowProxy before the good retry is released.
      await workbench.locator('html').evaluate(
        (_, { offer, invalidPortId }) => {
          for (const changed of [
            { scopeId: 'older-document' },
            { bindingRef: 'older-binding' },
            { resourceScopeId: 'older-thread' },
            { portId: invalidPortId },
          ])
            Reflect.apply(window.postMessage, parent, [
              { ...offer, ...changed },
              location.origin,
            ]);
        },
        { offer, invalidPortId: mismatchedMuxOfferId },
      );
      const foreignOffers = await page.evaluate(async (offer) => {
        const offered = new Set<string>();
        const entries = ['same-origin-sibling', 'opaque-origin-sibling'];
        let resolve!: (value: string[]) => void;
        const done = new Promise<string[]>((finish) => {
          resolve = finish;
        });
        const receive = (event: MessageEvent) => {
          if (!entries.includes(event.data?.probe)) return;
          offered.add(
            event.origin === location.origin ? 'same-origin' : 'opaque-origin',
          );
          if (offered.size === entries.length) resolve([...offered].sort());
        };
        window.addEventListener('message', receive);
        const frames = entries.map((probe) => {
          const node = document.createElement('iframe');
          node.hidden = true;
          if (probe.startsWith('opaque')) node.sandbox.add('allow-scripts');
          const payload = JSON.stringify({ ...offer, probe }).replaceAll(
            '<',
            '\\u003c',
          );
          node.srcdoc =
            '<script>Reflect.apply(window.postMessage,parent,[' +
            payload +
            ', ' +
            JSON.stringify(location.origin) +
            '])<' +
            '/script>';
          document.body.appendChild(node);
          return node;
        });
        try {
          return await done;
        } finally {
          window.removeEventListener('message', receive);
          for (const node of frames) node.remove();
        }
      }, offer);
      expect(foreignOffers).toEqual(['opaque-origin', 'same-origin']);
      expect(nativeEventOpens).toBe(0);
      await page.evaluate(() => Reflect.set(window, '__acceptMuxOffer', true));
      await page.clock.runFor(250);
      await expect.poll(() => nativeEventOpens).toBe(1);
      const attempts = await getAttempts();
      expect(attempts).toBeGreaterThanOrEqual(3);
      await editor.waitFor();
      await workbench.locator('html').evaluate((_, offer) => {
        Reflect.apply(window.postMessage, parent, [offer, location.origin]);
      }, offer);
      await expect.poll(getAttempts).toBe(attempts + 1);
      expect(nativeEventOpens).toBe(1);
      expect(socketCount).toBe(1);
    }
    if (wrapsChildSocket) {
      await page
        .locator('iframe')
        .waitFor({ state: 'attached', timeout: 15_000 });
      expect(
        await page.evaluate(() => {
          const original = Function.prototype.toString;
          return {
            intrinsics: [window.postMessage, MessageChannel, WebSocket].map(
              (fn) => original.call(fn).includes('[native code]'),
            ),
            iframes: document.querySelectorAll('iframe').length,
          };
        }),
      ).toEqual({ intrinsics: [true, true, true], iframes: 1 });
      await workbench.locator('html[data-test-mux-open=yes]').waitFor();
      expect(
        await workbench
          .locator('html')
          .evaluate(() =>
            [WebSocket.CONNECTING, WebSocket.OPEN, WebSocket.CLOSED].map(
              (value) => typeof value,
            ),
          ),
      ).toEqual(['undefined', 'undefined', 'undefined']);
      await expect.poll(() => Boolean(lastScopeId)).toBe(true);
    }
    if (rejectsClone) {
      await page
        .getByRole('heading', { name: '暂时打不开工作台' })
        .waitFor({ timeout: 12_000 });
      expect(lastScopeId).toBeDefined();
      await expect.poll(() => joinedScopes.has(lastScopeId!)).toBe(true);
      await expect.poll(() => page.locator('iframe').count()).toBe(0);
      expect(
        await page.locator('html').getAttribute('data-wallet-attach'),
      ).toBe('true:true:0');
      expect(nativeEventOpens).toBe(0);
      expect(errors).not.toContain('Synthetic port transfer rejected');
      await context.close();
      return;
    }
    if (scenario === 'wallet-owned-error') {
      try {
        await page.getByRole('alert').waitFor({ timeout: 12_000 });
        expect(errors).toContain('Owned bundle registration failed');
        expect(
          await page.locator('html').getAttribute('data-wallet-error-owner'),
        ).toBe('bundle');
        expect(workspaceBaselines).toHaveLength(0);
      } catch (cause) {
        throw Error(
          JSON.stringify({
            errors,
            heading: await page.getByRole('heading').allInnerTexts(),
            scopedBundleReads,
            workspaces: workspaceBaselines.length,
          }),
          { cause },
        );
      }
      await context.close();
      return;
    }
    if (automationsReturn) {
      const sidebar = workbench.locator('#chat-sidebar');
      const session = sidebar.locator(
        `[data-row-key="session:${f.selection.threadId}"]`,
      );
      const automations = sidebar.getByRole('button', {
        name: '自动化任务',
        exact: true,
      });
      await editor.waitFor();
      await editor.fill('切回原会话保留草稿');
      expect(await session.getAttribute('aria-selected')).toBe('true');
      await expect.poll(() => lastScopeId).toEqual(expect.any(String));
      const originalScope = lastScopeId!;
      const original = { url: page.url(), documentLoads, socketCount };
      const mark = randomUUID();
      await workbench.locator('#app').evaluate((node, value) => {
        node.dataset.automationReturnDocument = value;
      }, mark);
      await automations.click();
      await expect
        .poll(() => automations.getAttribute('aria-current'))
        .toBe('page');
      await editor.waitFor({ state: 'hidden' });
      expect(await session.getAttribute('aria-selected')).toBe('false');
      expect(await sidebar.locator('[aria-selected="true"]').count()).toBe(0);
      await session.click();
      await editor.waitFor({ timeout: 5_000 });
      expect(await editor.isEditable()).toBe(true);
      expect(await editor.textContent()).toBe('切回原会话保留草稿');
      expect(await automations.getAttribute('aria-current')).toBeNull();
      expect(await session.getAttribute('aria-selected')).toBe('true');
      expect({ url: page.url(), documentLoads, socketCount }).toEqual(original);
      expect(lastScopeId).toBe(originalScope);
      expect(closedSockets.has(originalScope)).toBe(false);
      expect(
        await workbench
          .locator('#app')
          .getAttribute('data-automation-return-document'),
      ).toBe(mark);
      await context.close();
      return;
    }
    if (workflow) {
      await editor.waitFor({ timeout: 15_000 });
      await editor.fill('已写好的草稿');
      await workbench
        .locator('[data-conversation-header-corner]')
        .getByRole('button', { name: /^(打开右侧边栏|Open right sidebar)$/ })
        .click();
      await workbench
        .getByRole('button', { name: /^能力\s*打开这位员工的业务工作台$/ })
        .click();
      await workbench
        .getByRole('button', { name: '每周工作回顾', exact: true })
        .click();
      await workbench
        .getByRole('button', { name: '开始工作', exact: true })
        .click();
      await workbench
        .getByText('当前输入框已有草稿或正在提交，请先处理后再使用。', {
          exact: true,
        })
        .waitFor();
      expect(await editor.textContent()).toBe('已写好的草稿');
      await workbench
        .getByRole('button', { name: '返回能力列表', exact: true })
        .click();
      await editor.press('ControlOrMeta+a');
      await editor.press('Backspace');
      await expect
        .poll(async () => (await editor.textContent())?.trim())
        .toBe('');
      await workbench
        .getByRole('button', { name: '每周工作回顾', exact: true })
        .click();
      await workbench
        .getByRole('button', { name: '开始工作', exact: true })
        .click();
      await expect
        .poll(async () => (await editor.textContent())?.trim())
        .toBe('/weekly-review');
      expect(
        unary.filter((method) => method === 'skills/list').length,
      ).toBeGreaterThanOrEqual(2);
      expect(unary).not.toContain('session/prompt');
      await context.close();
      return;
    }
    if (skillsRefresh) {
      await editor.waitFor({ timeout: 15_000 });
      const originalCarrier = socketCount;
      const originalDocument = documentLoads;
      const mark = randomUUID();
      await workbench.locator('#app').evaluate((element, id) => {
        element.dataset.fixtureDocument = id;
      }, mark);
      await editor.click();
      await editor.press('/');
      await workbench
        .getByText('bound-qa-skill', { exact: false })
        .first()
        .waitFor();
      const originalReads = unary.filter(
        (method) => method === 'skills/list',
      ).length;
      expect(originalReads).toBeGreaterThan(0);
      await editor.press('Escape');
      await editor.fill('你好');
      await editor.press('Enter');
      await expect.poll(() => ongoingSkillPromptCount).toBe(1);
      expect(finishSkillTurn).toBeDefined();
      const priorSubscriptions = f.host.catalog.follows.length;
      // The same Host's outstanding turn completes during the page transport
      // reattachment. Let the real rc.2 follow snapshot recover its answer.
      f.host.catalog.beforeFollow = async () => {
        finishSkillTurn?.();
        finishSkillTurn = undefined;
      };
      f.setFixtureSkills([]);
      await expect
        .poll(() => f.host.catalog.follows.length, { timeout: 12_000 })
        .toBeGreaterThan(priorSubscriptions);
      await workbench
        .getByText('隔离会话的首条回复', { exact: true })
        .waitFor();
      expect(ongoingSkillPromptCount).toBe(1);
      await editor.waitFor();
      await editor.press('Escape');
      await editor.fill('');
      await editor.press('/');
      await expect
        .poll(() => unary.filter((method) => method === 'skills/list').length)
        .toBeGreaterThan(originalReads);
      expect(
        await workbench.getByText('bound-qa-skill', { exact: false }).count(),
      ).toBe(0);
      expect(
        await workbench.locator('#app').getAttribute('data-fixture-document'),
      ).toBe(mark);
      expect(documentLoads).toBe(originalDocument);
      expect(socketCount).toBe(originalCarrier);
      await context.close();
      return;
    }
    if (coldAssets) {
      const alert = page.getByRole('heading', { name: '工作台资源下载超时' });
      await expect
        .poll(() => readyAt ?? 0, { timeout: bench ? 105_000 : 20_000 })
        .toBeGreaterThan(0);
      const elapsed = bench ? 82_000 : 20_000;
      const outcome = await Promise.race([
        alert.waitFor({ timeout: elapsed }).then(() => 'timeout'),
        editor.waitFor({ timeout: elapsed }).then(() => 'editable'),
      ]).catch(
        async () =>
          'missing: ' + (await page.locator('body').innerText()).slice(0, 300),
      );
      console.info(
        'COLD_ASSET_BENCH ' +
          JSON.stringify({
            mode: bench || 'warming-test',
            outcome,
            errors,
            scopedBundleReads,
            readyToOutcomeMs: Math.round(performance.now() - readyAt!),
            prewarmToReadyMs: Math.round(readyAt! - prewarmAt!),
            browser: browser.version(),
            applicationStartsRelativeToReadyMs: applicationTransfers.map(
              ({ start }) => Math.round(start - readyAt!),
            ),
            iframeApplicationRelativeToReadyMs:
              frameApplicationAt === undefined
                ? null
                : Math.round(frameApplicationAt - readyAt!),
            initialTransferMs: applicationTransfers.map(({ start, end }) =>
              end === undefined ? null : Math.round(end - start),
            ),
            originApplicationBytes: applicationTransfers.map(
              ({ bytes }) => bytes,
            ),
            requests: Object.fromEntries(coldRequests),
            completedBeforeReady: coldPaths.filter(
              (url) => (coldFinished.get(url) ?? Infinity) < readyAt!,
            ).length,
          }),
      );
      if (bench === 'baseline') {
        expect(outcome).toBe('timeout');
        expect(applicationTransfers).toHaveLength(2);
        expect(
          applicationTransfers.every(({ bytes, end }) => bytes > 0 && !end),
        ).toBe(true);
        expect(scopedBundleReads).toBe(1);
      } else {
        expect(outcome).toBe('editable');
        await editor.fill('冷启动后的草稿');
        expect(await editor.isEditable()).toBe(true);
        expect(scopedBundleReads).toBe(0);
        if (bench === 'overlap') {
          expect(applicationTransfers).toHaveLength(1);
          expect(applicationTransfers[0]!.start).toBeLessThan(readyAt!);
          expect(frameApplicationAt).toBeGreaterThan(readyAt!);
          expect(frameApplicationAt).toBeLessThan(
            applicationTransfers[0]!.end!,
          );
        }
        if (bench !== 'progress')
          for (const url of coldPaths) {
            if (bench !== 'overlap')
              expect(coldFinished.get(url)).toBeLessThan(readyAt!);
            expect(coldRequests.get(url)).toBe(1);
          }
      }
      await context.close();
      return;
    }
    try {
      // The iframe loads its native bundles before opening workspace/follow.
      // Navigation alone does not mean the browser has even sent that open.
      await expect
        .poll(() => workspaceBaselines.length, { timeout: 15_000 })
        .toBeGreaterThan(0);
      expect(workspaceBaselines).toMatchObject([
        {
          items: [
            {
              workspaceId: nativeWorkspace.id,
              sessionIds:
                scenario === 'unattached'
                  ? []
                  : [
                      'root',
                      ...(switching || createAfterSwitch
                        ? ['root-' + otherThread]
                        : []),
                    ],
            },
          ],
        },
      ]);
      if (scenario === 'unattached') {
        await workbench
          .locator('[data-composer-input][contenteditable="false"]')
          .waitFor({ timeout: 15_000 });
        await workbench
          .getByText(/选择一个工作区开始|Choose a workspace to start/)
          .waitFor({ timeout: 15_000 });
        await context.close();
        return;
      }
      // A running root shows Stop only when its native composer is empty.
      if (memoryRefresh) await editor.waitFor({ timeout: 15_000 });
      else await editor.fill('未发送的原生草稿', { timeout: 15_000 });
    } catch (error) {
      throw Error(
        JSON.stringify({
          unary,
          streamEndpoints: [...streams.values()],
          firstItems,
          workspaceBaselines,
          carrierOpened: Boolean(lastScopeId),
          ...(wrapsChildSocket && {
            iframePortOpened: await workbench
              .locator('html')
              .getAttribute('data-test-mux-open'),
          }),
          ...(dropsPorts && {
            attach: await page
              .locator('html')
              .getAttribute('data-wallet-attach'),
          }),
          startupReplies: Object.fromEntries(startupReplies),
          errors,
          text: (
            await workbench
              .locator('body')
              .innerText({ timeout: 1_000 })
              .catch(() => '')
          ).slice(0, 300),
        }),
        { cause: error },
      );
    }
    expect(await editor.isEditable()).toBe(true);
    if (reconnect) {
      const diagnostic = (error: unknown) => {
        throw Error(
          JSON.stringify({ scenario, documentLoads, socketCount, errors }),
          { cause: error },
        );
      };
      const app = workbench.locator('#app');
      const oldScope = (await app.getAttribute('data-scope-id'))!;
      const before = { documentLoads, socketCount };
      const sidebar = workbench.locator('#chat-sidebar');
      if (scenario === 'reconnect-background') {
        await expect
          .poll(() => heartbeatPeers.size, { timeout: 32_000 })
          .toBe(2);
        expect({ documentLoads, socketCount }).toEqual(before);
        expect(await editor.isEditable()).toBe(true);
        expect(await sidebar.textContent()).toContain('第一条已存在对话');
        await workbench
          .getByLabel('工作台入口')
          .getByRole('button', { name: '记忆', exact: true })
          .click();
        await workbench
          .getByRole('region', { name: '个人记忆' })
          .getByRole('button', { name: /新增/ })
          .click();
        await workbench
          .getByRole('dialog', { name: /新增记忆/ })
          .getByLabel(/一句话/)
          .fill('掉线前尚未保存的记忆');
      }
      let logoutRequests = 0;
      if (scenario === 'reconnect-pending-logout') {
        await page.route('**/api/v1/auth/logout', async (route) => {
          logoutRequests++;
          await holdPromptReply.promise;
          await route.fulfill({ status: 204 }).catch(() => {});
        });
        await workbench
          .locator('#chat-sidebar')
          .getByRole('button', {
            name: '设置',
            exact: true,
          })
          .click();
        const settings = workbench.getByRole('dialog', {
          name: '设置',
          exact: true,
        });
        await settings
          .getByRole('button', { name: '账号管理', exact: true })
          .click();
        await settings
          .getByRole('button', { name: '退出登录', exact: true })
          .click();
        await expect.poll(() => logoutRequests).toBe(1);
      }
      if (scenario === 'reconnect-pending-write') {
        await editor.press('Enter');
        await expect.poll(() => promptWasAccepted).toBe(true);
      }
      // The original Worker did not negotiate reconnect. A replacement
      // must still negotiate it with the current Worker before rejoining.
      legacyUpstream = false;
      reconnectDenied = true;
      if (scenario === 'reconnect-foreground-probe') {
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
      } else {
        await page.evaluate(() =>
          Object.defineProperty(document, 'hidden', {
            configurable: true,
            value: true,
          }),
        );
        dropTransport!();
      }
      if (
        scenario === 'reconnect-pending-write' ||
        scenario === 'reconnect-pending-logout'
      ) {
        await page
          .getByRole('alert')
          .getByText('无法确认旧连接已关闭。', { exact: true })
          .waitFor();
        await page.evaluate(() => {
          Reflect.deleteProperty(document, 'hidden');
          document.dispatchEvent(new Event('visibilitychange'));
          window.dispatchEvent(new Event('online'));
        });
        expect(
          await page.getByRole('button', { name: '刷新页面' }).count(),
        ).toBe(1);
        expect({ documentLoads, socketCount }).toEqual(before);
        holdPromptReply.resolve();
        expect(
          unary.filter((method) => method === 'session/prompt'),
        ).toHaveLength(scenario === 'reconnect-pending-write' ? 1 : 0);
        expect(logoutRequests).toBe(
          scenario === 'reconnect-pending-logout' ? 1 : 0,
        );
        await context.close();
        return;
      }
      const held = page.locator('iframe[inert]:visible');
      await held.waitFor({ timeout: 15_000 }).catch(async (cause) => {
        throw Error(
          JSON.stringify({
            errors,
            unary,
            streams: [...streams.values()],
            status: await page.getByRole('alert').allInnerTexts(),
          }),
          { cause },
        );
      });
      expect(
        await page.getByText('无法确认旧连接已关闭。', { exact: true }).count(),
      ).toBe(0);
      expect(await held.count()).toBe(1);
      expect(
        await page.getByText('连接暂未恢复', { exact: true }).count(),
      ).toBe(0);
      expect(await app.getAttribute('data-scope-id')).toBe(oldScope);
      if (scenario === 'reconnect-background')
        expect(await sidebar.textContent()).toContain('第一条已存在对话');
      expect({ documentLoads, socketCount }).toEqual(before);
      await expect.poll(() => f.pageSignals.get(oldScope)?.aborted).toBe(true);
      expect(
        (await f.invoke(oldScope, sessionToken, { selection: f.selection }))
          .status,
      ).toBe(404);
      if (memoryDraftReconnect) {
        await page.evaluate(() => {
          Object.defineProperty(navigator, 'onLine', {
            configurable: true,
            value: false,
          });
          window.dispatchEvent(new Event('offline'));
        });
        await page
          .getByRole('status')
          .filter({ hasText: '连接暂未恢复' })
          .waitFor();
        expect(await held.count()).toBe(1);
        await page.evaluate(() => {
          Reflect.deleteProperty(navigator, 'onLine');
          window.dispatchEvent(new Event('online'));
        });
      }
      await page.evaluate(() => {
        Reflect.deleteProperty(document, 'hidden');
        document.dispatchEvent(new Event('visibilitychange'));
      });
      allowProbeRecovery.resolve();
      if (scenario === 'reconnect-exhausted') {
        for (let count = 1; count <= 5; count++) {
          await expect
            .poll(async () => {
              await page.evaluate(() =>
                window.dispatchEvent(new Event('online')),
              );
              return unavailableSessionReads;
            })
            .toBeGreaterThanOrEqual(count);
        }
        const retry = page.getByRole('button', { name: '重试连接' });
        await retry.waitFor();
        expect(unavailableSessionReads).toBe(5);
        expect(await page.locator('iframe[inert]:visible').count()).toBe(1);
        expect({ documentLoads, socketCount }).toEqual(before);
        reconnectDenied = false;
        await retry.click();
      }
      if (
        scenario === 'reconnect-background' ||
        scenario === 'reconnect-document-404' ||
        scenario === 'reconnect-document-503' ||
        scenario === 'reconnect-foreground-probe' ||
        scenario === 'reconnect-exhausted'
      ) {
        await held.waitFor({ state: 'detached' }).catch(diagnostic);
        await editor.fill('重连后可编辑', { timeout: 15_000 });
        await workbench
          .getByText(reconnectedEmployee, { exact: true })
          .waitFor()
          .catch(diagnostic);
        expect(await app.getAttribute('data-scope-id')).not.toBe(oldScope);
        expect(await app.getAttribute('data-thread-id')).toBe(
          f.selection.threadId,
        );
        const replacements =
          scenario === 'reconnect-document-503' ||
          scenario === 'reconnect-document-404'
            ? 2
            : 1;
        expect({ documentLoads, socketCount }).toEqual({
          documentLoads: before.documentLoads + replacements,
          socketCount: before.socketCount + replacements,
        });
        if (memoryDraftReconnect) {
          const draft = workbench
            .getByRole('dialog', { name: /新增记忆/ })
            .getByLabel(/一句话/);
          await expect
            .poll(() => draft.inputValue())
            .toBe('掉线前尚未保存的记忆');
        }
        holdPromptReply.resolve();
        expect(
          unary.filter((method) => method === 'session/prompt'),
        ).toHaveLength(0);
      } else {
        if (scenario === 'reconnect-401') {
          await page.waitForURL(
            (url) => url.pathname === '/chatflow/4.0' && !url.search,
          );
        } else {
          await page
            .getByRole('heading', { name: '当前请求未获授权' })
            .waitFor()
            .catch(diagnostic);
        }
        expect(await page.locator('iframe').count()).toBe(0);
        const replacements = scenario === 'reconnect-document-403' ? 1 : 0;
        expect({ documentLoads, socketCount }).toEqual({
          documentLoads: before.documentLoads + replacements,
          socketCount: before.socketCount + replacements,
        });
      }
      await context.close();
      return;
    }
    if (memoryRefresh) {
      const entry = workbench.getByLabel('工作台入口');
      const noPending = entry.getByRole('button', {
        name: '记忆',
        exact: true,
      });
      const hasPending = entry.getByRole('button', {
        name: '记忆，有待确认记忆',
        exact: true,
      });
      await noPending.click();
      const panel = workbench.getByRole('region', { name: '个人记忆' });
      const empty = panel.getByText('还没有记忆', { exact: true });
      await empty.waitFor();
      const composer = workbench.locator(
        `[data-conversation-session="${memoryRoot}"]`,
      );
      const send = composer.getByRole('button', {
        name: /^(发送消息|Send message)$/,
      });
      await expect.poll(() => send.isDisabled()).toBe(true);
      // The native Gateway registers this event consumer before sending ready.
      // An outbound open only shows that the browser asked to subscribe.
      await expect.poll(() => nativeEventsReady).toBe(true);
      await expect
        .poll(() => followed.has(`${memoryRoot}/${lastScopeId}`), {
          timeout: 15_000,
        })
        .toBe(true);
      // Prove the native remote-event stream is forwarding this root before
      // sending a real prompt. The first active status belongs to that turn.
      await expect
        .poll(
          () => {
            if (memoryStatusDelivered === undefined) setMemoryRunning(false);
            return memoryStatusDelivered;
          },
          { timeout: 15_000 },
        )
        .toBe(false);
      await editor.fill('你好');
      await editor.press('Enter');
      await expect.poll(() => memoryPromptCount, { timeout: 15_000 }).toBe(1);
      await expect
        .poll(() => memoryStatusDelivered, { timeout: 15_000 })
        .toBe(true);
      const running = workbench.locator('[data-chat-running]');
      await running.waitFor();
      await workbench
        .getByText('隔离会话的首条回复', { exact: true })
        .waitFor();
      // Make the candidate readable before the transcript settles. A turn
      // footer without an idle status must not trigger a memory read.
      const readsWhileRunning = memoryReads;
      memoryRow = candidate;
      completeMemoryTurn.resolve();
      await workbench
        .locator('[data-turn-tail="1"][data-actions-reveal]')
        .waitFor();
      expect(await running.isVisible()).toBe(true);
      expect(memoryReads).toBe(readsWhileRunning);
      setMemoryRunning(false);
      await expect
        .poll(() => memoryStatusDelivered, { timeout: 15_000 })
        .toBe(false);
      await running.waitFor({ state: 'detached' });
      await expect.poll(() => candidateReads, { timeout: 15_000 }).toBe(1);
      expect(await empty.isVisible()).toBe(true);
      expect(await panel.getByText('正在读取记忆…').count()).toBe(0);
      releaseCandidate.resolve();
      await hasPending.waitFor();
      const dot = hasPending.locator(':scope > span[aria-hidden=true]');
      expect(await dot.isVisible()).toBe(true);
      expect(
        await dot.evaluate(
          (element) => getComputedStyle(element).backgroundColor,
        ),
      ).not.toBe('rgba(0, 0, 0, 0)');
      const pending = panel.getByRole('region', {
        name: '待确认',
        exact: true,
      });
      await pending.getByText(candidate.summary, { exact: true }).waitFor();
      await pending.getByRole('button', { name: '确认', exact: true }).click();
      await expect.poll(() => promotedReads).toBeGreaterThan(0);
      await workbench
        .getByRole('tab', { name: /记忆/ })
        .getByRole('button', { name: /^(关闭|Close)$/ })
        .click();
      await panel.waitFor({ state: 'hidden' });
      await hasPending.click();
      const confirming = pending.getByRole('button', {
        name: '确认',
        exact: true,
      });
      await confirming.waitFor();
      expect(await confirming.isDisabled()).toBe(true);
      releasePromoted.resolve();
      await noPending.waitFor();
      await pending.waitFor({ state: 'detached' });
      await panel
        .getByRole('region', { name: '生效中' })
        .getByText(candidate.summary, { exact: true })
        .waitFor();
      await panel.getByText(candidate.summary, { exact: true }).click();
      await workbench
        .getByRole('dialog')
        .getByRole('button', { name: '修改', exact: true })
        .click();
      const draft = workbench.getByRole('dialog').getByLabel(/详细说明/);
      await draft.fill('原样保留的编辑草稿');
      // Exercise the actual dock collapse while the modal owns input focus.
      await workbench
        .locator(
          '[aria-label="收起右侧边栏"], [aria-label="Collapse right sidebar"]',
        )
        .dispatchEvent('click');
      await draft.waitFor({ state: 'hidden' });
      const readsBeforeActivation = memoryReads;
      await noPending.click();
      await draft.waitFor();
      await expect.poll(() => memoryReads).toBe(readsBeforeActivation + 1);
      expect(await draft.inputValue()).toBe('原样保留的编辑草稿');
      await workbench
        .locator('button[aria-label="交付成果"]')
        .dispatchEvent('click');
      await draft.waitFor({ state: 'hidden' });
      const readsBeforeSwitch = memoryReads;
      await noPending.click();
      await draft.waitFor();
      await expect.poll(() => memoryReads).toBe(readsBeforeSwitch + 1);
      expect(await draft.inputValue()).toBe('原样保留的编辑草稿');
      expect(memoryPromptCount).toBe(1);
      await context.close();
      return;
    }
    if (wrapsChildSocket || bindsChildPostMessage) {
      if (bindsChildPostMessage)
        expect(
          await workbench
            .locator('html')
            .evaluate(() => window.postMessage.name),
        ).toBe('bound postMessage');
      expect(nativeEventOpens).toBe(1);
      expect(socketCount).toBe(1);
      await context.close();
      return;
    }
    if (reopening || scenario === 'native-title') {
      const row = workbench.locator(
        `[data-row-key="session:${f.selection.threadId}"]`,
      );
      if (reopening) {
        await row.getByText(nativeTitle!, { exact: true }).waitFor();
        await vi.waitFor(() => expect(projectedTitles).toEqual([nativeTitle]));
        if (!lastScopeId) throw Error('Missing fixture page carrier');
        const title = '新的原生手动标题';
        const nativeRpc = (endpoint: string, request: object) =>
          page.request.post(`${f.origin}/api/v1/d-entry/native-rpc`, {
            data: {
              selection: f.selection,
              scopeId: lastScopeId,
              rpcId: randomUUID(),
              endpoint,
              payload: { args: { request } },
            },
          });
        const renameResponse = await nativeRpc('session/rename', {
          sessionId: 'root',
          title,
        });
        expect(await renameResponse.json()).toMatchObject({
          result: { ok: true, value: { title } },
        });
        expect(projectedTitles.at(-1)).toBe(title);

        const original = await f.root();
        f.findRoot.mockImplementation(async (_context, _identity, _vm, id) => {
          if (id === 'root') return original;
          const registration = f.registerRoot.mock.calls.findIndex(
            ([, , fact]) => fact.nativeSessionId === id,
          );
          return f.registerRoot.mock.results[registration]?.value;
        });
        forkTitle = '派生会话继承的标题';
        const forkResponse = await nativeRpc('session/fork', {
          sessionId: 'root',
        });
        expect(await forkResponse.json()).toMatchObject({
          result: { ok: true, value: { sessionId: 'native-forked' } },
        });
        const forkIndex = f.registerRoot.mock.calls.findIndex(
          ([, , fact]) => fact.nativeSessionId === 'native-forked',
        );
        expect(forkIndex).toBeGreaterThanOrEqual(0);
        const registered = await f.registerRoot.mock.results[forkIndex]!.value;
        expect(registered.rootNativeSessionId).toBe('native-forked');
        await vi.waitFor(() => expect(projectedTitles.at(-1)).toBe(forkTitle));
        const renamedFork = await nativeRpc('session/rename', {
          sessionId: 'native-forked',
          title: '另一个已登记的原生根',
        });
        expect(await renamedFork.json()).toMatchObject({
          result: { ok: true },
        });
        expect(projectedTitles.at(-1)).toBe('另一个已登记的原生根');
        expect(projectedThreads).toEqual([
          f.selection.threadId,
          f.selection.threadId,
          registered.thread.id,
          registered.thread.id,
        ]);
        // A baseline shell does not offer the directory subprotocol.
        expect(directoryNotices).toEqual([]);
        await context.close();
        return;
      }
      await row.getByText('第一条已存在对话', { exact: true }).waitFor();
      await vi.waitFor(() =>
        expect(titleChanges.listenerCount('projection')).toBe(1),
      );
      const titles = ['打招呼并询问助手身份', '我手动重命名的标题'];
      try {
        for (const [index, title] of titles.entries()) {
          nativeTitle = title;
          const seq = ++projectionSeq;
          titleChanges.emit('projection', {
            type: 'projection',
            sessionId: 'child',
            key: 'title',
            value: '子会话标题',
            seq,
          });
          titleChanges.emit('projection', {
            type: 'projection',
            sessionId: 'root',
            key: 'title',
            value: title,
            seq,
          });
          await row.getByText(title, { exact: true }).waitFor();
          if (index === 0) await titleRead.promise;
        }
        expect(projectedTitles).toEqual([]);
        expect(directoryNotices).toEqual([]);
      } finally {
        allowTitleWrite.resolve();
      }
      await vi.waitFor(() => expect(projectedTitles).toEqual(titles));
      await vi.waitFor(() =>
        expect(directoryNotices).toEqual([lastScopeId, lastScopeId]),
      );
      expect(projectedThreads).toEqual([
        f.selection.threadId,
        f.selection.threadId,
      ]);
      const observedTitle = '写入遇到锁超时的标题';
      const currentTitle = '一次写入超时后重读的标题';
      const readsBeforeTimeout = titleReads.length;
      titleAfterLockTimeout = currentTitle;
      nativeTitle = observedTitle;
      titleChanges.emit('projection', {
        type: 'projection',
        sessionId: 'root',
        key: 'title',
        value: nativeTitle,
        seq: ++projectionSeq,
      });
      await row.getByText(observedTitle, { exact: true }).waitFor();
      await vi.waitFor(() =>
        expect(projectedTitles).toEqual([...titles, currentTitle]),
      );
      await vi.waitFor(() =>
        expect(directoryNotices).toEqual([
          lastScopeId,
          lastScopeId,
          lastScopeId,
        ]),
      );
      expect(titleReads.slice(readsBeforeTimeout)).toEqual([
        observedTitle,
        currentTitle,
      ]);
      await context.close();
      return;
    }
    if (wallet) {
      if (dropsPorts) {
        const root = page.locator('html');
        await expect
          .poll(async () => root.getAttribute('data-wallet-attach'), {
            timeout: 15_000,
          })
          .not.toBeNull();
        expect(
          await root.getAttribute('data-wallet-attach'),
          JSON.stringify({
            carrierOpened: Boolean(lastScopeId),
            nativeEventOpens,
            errors,
          }),
        ).toBe('true:true:0');
        expect(nativeEventOpens).toBe(1);
        expect(socketCount).toBe(1);
      }
      expect(await editor.innerText()).toContain('未发送的原生草稿');
      await expect.poll(() => page.locator('iframe').isVisible()).toBe(true);
      expect(
        await page.getByRole('heading', { name: '工作台已就绪' }).count(),
      ).toBe(0);
      await page
        .locator('html[data-wallet-bursts]')
        .waitFor({ state: 'attached' });
      const childRoot = workbench.locator('html');
      expect(await childRoot.getAttribute('data-wallet-bursts')).toBeTruthy();
      expect(
        await childRoot.getAttribute('data-wallet-registration-noise'),
        JSON.stringify({ errors, scopedBundleReads, earlyUrls }),
      ).toBe('1');
      expect(errors).toContain('Wallet content script noise');
      expect(
        await page.locator('html').getAttribute('data-wallet-error-owner'),
      ).toBe('extension');
      expect(errors).not.toContain(
        'Access to storage is not allowed from this context',
      );
      await expect
        .poll(() => errors.includes('404 /wallet-extension-chunk.js'))
        .toBe(true);
      if (wrappedSwitch) {
        const id = 'root-' + otherThread;
        const row = workbench.locator(
          '[data-row-key="session:' + otherThread + '"]',
        );
        await row.press('Enter');
        await page.waitForURL(
          (url) => url.searchParams.get('threadId') === otherThread,
        );
        await workbench
          .locator(
            '[data-conversation-session="' +
              id +
              '"] [data-composer-input][contenteditable="true"]',
          )
          .waitFor();
        expect(await row.getAttribute('aria-selected')).toBe('true');
        expect(nativeEventOpens).toBe(1);
        expect(socketCount).toBe(1);
        expect(documentLoads).toBe(1);
      }
      if (scenario === 'wallet-write') {
        const persisted = await workbench
          .locator('#app')
          .evaluate((node: HTMLElement) => {
            const {
              organizationId,
              viewerId,
              workspaceId,
              employeeInstanceId,
              threadId,
            } = node.dataset;
            const employeeNamespace =
              'allrice:d-entry:conversation:v1:' +
              [organizationId, viewerId, workspaceId, employeeInstanceId].join(
                '/',
              ) +
              '/';
            const namespace = employeeNamespace + threadId + '/';
            const otherDraft = namespace + 'dsh.conversation.old';
            parent.localStorage.setItem(otherDraft, 'kept draft');
            const next = 'dsh.conversation.root';
            localStorage.setItem(next, 'volatile draft');
            const seen: string[] = [];
            window.addEventListener('storage', (event) => {
              if (
                event.key?.endsWith('/other/dsh.conversation.other') ||
                event.key === 'wallet-visible-preference'
              ) {
                seen.push(event.key);
                node.dataset.walletStorageEvents = JSON.stringify(seen);
              }
            });
            parent.localStorage.setItem(
              employeeNamespace + 'other/dsh.conversation.other',
              'other employee draft',
            );
            parent.localStorage.setItem(
              'wallet-visible-preference',
              'visible preference',
            );
            return {
              old: localStorage.getItem('dsh.conversation.old'),
              draft: localStorage.getItem(next),
              persisted: parent.localStorage.getItem(namespace + next),
            };
          });
        expect(persisted).toEqual({
          old: 'kept draft',
          draft: 'volatile draft',
          persisted: null,
        });
        await expect
          .poll(() =>
            workbench
              .locator('#app')
              .getAttribute('data-wallet-storage-events'),
          )
          .toBe(JSON.stringify(['wallet-visible-preference']));
      }
      await context.close();
      return;
    }
    if (automation) {
      const setAutomationAppearance = (theme: 'light' | 'dark') =>
        outerSidebar
          ? page.evaluate((value) => {
              const parent = window as Window & {
                setFixtureAppearance?(value: string): void;
              };
              if (!parent.setFixtureAppearance)
                throw Error('Missing fixture appearance writer');
              parent.setFixtureAppearance(value);
            }, theme)
          : page.emulateMedia({ colorScheme: theme });
      const currentWorkbench = () =>
        page.locator('iframe:visible').contentFrame();
      const openManager = async () => {
        await (outerSidebar ? page : currentWorkbench())
          .locator('#chat-sidebar')
          .getByRole('button', { name: '自动化任务', exact: true })
          .click();
        await currentWorkbench().getByTestId('task-manager-page').waitFor();
      };
      const taskRow = (name: string) =>
        currentWorkbench()
          .getByRole('button', { name: '喝水提醒', exact: true })
          .filter({ hasText: name });
      await editor.waitFor();
      if (outerSidebar) {
        const initialThread = f.selection.threadId;
        const sidebar = page.locator('#chat-sidebar');
        const row = (id: string) =>
          sidebar.locator(`[data-row-key="session:${id}"]`);
        await row(initialThread).waitFor();
        await page.evaluate(() => {
          const hold = (event: MessageEvent) => {
            if (event.data?.type !== 'allrice:d-entry:thread-selected') return;
            event.stopImmediatePropagation();
            window.removeEventListener('message', hold, true);
            document.documentElement.dataset.pausedSelection = JSON.stringify(
              event.data,
            );
          };
          window.addEventListener('message', hold, true);
        });
        const originalDocument = documentLoads;
        await row(otherThread).click();
        await page.locator('html[data-paused-selection]').waitFor();
        // The native document has reached B but its parent receipt has not.
        // A second explicit row choice must win without closing the document.
        await row(initialThread).click();
        const receipt = JSON.parse(
          (await page.locator('html').getAttribute('data-paused-selection'))!,
        );
        await currentWorkbench()
          .locator('#app')
          .evaluate(
            (_node, receipt) => parent.postMessage(receipt, location.origin),
            receipt,
          );
        await expect
          .poll(() => row(initialThread).getAttribute('aria-selected'))
          .toBe('true');
        await expect
          .poll(() => new URL(page.url()).searchParams.get('threadId'))
          .toBe(initialThread);
        expect(documentLoads).toBe(originalDocument);
      }
      if (unopenedAutomation)
        await currentWorkbench()
          .locator('#app')
          .evaluate((root) => {
            const observer = new MutationObserver(() => {
              if (
                Array.from(root.querySelectorAll('[role="status"]')).some(
                  (node) => node.textContent?.startsWith('暂未取得任务清单'),
                )
              )
                root.setAttribute('data-initial-automation-error', '');
            });
            observer.observe(root, { childList: true, subtree: true });
            window.addEventListener('pagehide', () => observer.disconnect(), {
              once: true,
            });
          });
      expect(scheduleStarts).toEqual([]);
      await openManager();
      await taskRow('小夯哥').waitFor();
      if (unopenedAutomation) {
        await taskRow('小力士').waitFor();
        await taskRow('很可以').waitFor();
        expect(scheduleStarts).toEqual([]);
        expect(
          await currentWorkbench()
            .getByText(/暂未取得任务清单/)
            .count(),
        ).toBe(0);
        expect(
          await currentWorkbench()
            .locator('#app')
            .getAttribute('data-initial-automation-error'),
        ).toBeNull();
        const recovered = employees.at(-1)!.identity.employeeInstanceId;
        unavailableSnapshot = recovered;
        notifyScheduleChange(f.binding, recovered);
        const notice = currentWorkbench()
          .getByRole('status')
          .filter({ hasText: '暂未取得任务清单：很可以' });
        await notice.waitFor();
        const output =
          process.env.ALLRICE_RUN_AUTOMATION_SHOTS === '1'
            ? await mkdtemp(join(tmpdir(), 'allrice-automation-notice-'))
            : undefined;
        if (output) console.log('AUTOMATION_NOTICE_SHOTS', output);
        for (const width of [1440, 390]) {
          await page.setViewportSize({ width, height: 900 });
          for (const theme of ['light', 'dark'] as const) {
            await setAutomationAppearance(theme);
            const taskPage =
              currentWorkbench().getByTestId('task-manager-page');
            await expect
              .poll(
                async () =>
                  (await currentWorkbench()
                    .locator('body')
                    .getAttribute('data-ds-dark-theme')) !== null,
              )
              .toBe(theme === 'dark');
            const alert = (await notice.boundingBox())!;
            const heading = (await taskPage
              .getByRole('heading', { name: '自动化任务' })
              .boundingBox())!;
            expect(Math.abs(alert.x - heading.x)).toBeLessThanOrEqual(0.5);
            expect(
              await notice.getByRole('button', { name: '重试' }).isVisible(),
            ).toBe(true);
            if (output)
              await page.screenshot({
                path: join(output, `notice-${width}-${theme}.png`),
                animations: 'disabled',
              });
          }
        }
        await setAutomationAppearance('light');
        await page.setViewportSize({ width: 1440, height: 1000 });
        unavailableSnapshot = undefined;
        await notice.getByRole('button', { name: '重试' }).click();
        await taskRow('很可以').waitFor();
        await notice.waitFor({ state: 'detached' });
        expect(scheduleStarts).toEqual([]);
      }
      if (cross) {
        await taskRow('大航哥').waitFor();
        if (process.env.ALLRICE_RUN_AUTOMATION_SHOTS === '1') {
          const output = await mkdtemp(
            join(tmpdir(), 'allrice-automation-shots-'),
          );
          console.log('AUTOMATION_SHOTS', output);
          for (const width of [1440, 390]) {
            await page.setViewportSize({
              width,
              height: width === 390 ? 844 : 900,
            });
            for (const theme of ['light', 'dark'] as const) {
              await setAutomationAppearance(theme);
              await expect
                .poll(
                  async () =>
                    (await currentWorkbench()
                      .locator('body')
                      .getAttribute('data-ds-dark-theme')) !== null,
                )
                .toBe(theme === 'dark');
              await page.screenshot({
                path: join(output, `automation-${width}-${theme}.png`),
                animations: 'disabled',
              });
              await currentWorkbench()
                .getByTestId('task-manager-page')
                .getByRole('button', { name: /新建/ })
                .first()
                .click();
              const picker = currentWorkbench().getByRole('dialog', {
                name: '选择员工',
              });
              await picker
                .getByRole('button', { name: '大航哥', exact: true })
                .waitFor();
              await page.screenshot({
                path: join(output, `picker-${width}-${theme}.png`),
                animations: 'disabled',
              });
              await picker
                .getByRole('button', { name: '关闭', exact: true })
                .click();
            }
          }
          await setAutomationAppearance('light');
          await page.setViewportSize({ width: 1440, height: 1000 });
        }
        await taskRow('大航哥').click();
        const title = currentWorkbench().getByRole('textbox', {
          name: '自动化任务名称',
        });
        expect(await title.inputValue()).toBe('喝水提醒');
        await title.fill('饭后喝水提醒');
        await currentWorkbench()
          .getByRole('button', { name: '保存修改' })
          .click();
        await expect
          .poll(() =>
            scheduleWrites.find(
              ({ endpoint }) => endpoint === 'schedule/update',
            ),
          )
          .toMatchObject({
            employeeId: cross.identity.employeeInstanceId,
            request: { title: '饭后喝水提醒', expected: { title: '喝水提醒' } },
          });
        if (unopenedAutomation)
          expect(scheduleStarts).toEqual([cross.identity.employeeInstanceId]);
        await currentWorkbench()
          .getByRole('tab', { name: '任务运行记录' })
          .click();
        await currentWorkbench().getByText('暂无任务运行记录').waitFor();
        expect(scheduleWrites.at(-1)?.employeeId).toBe(
          cross.identity.employeeInstanceId,
        );
        await currentWorkbench().getByRole('tab', { name: '规则' }).click();
        await title.fill('喝水提醒');
        await currentWorkbench()
          .getByRole('button', { name: '保存修改' })
          .click();
        await taskRow('大航哥').waitFor();
      }
      await taskRow('小夯哥').click();
      const linked = () =>
        currentWorkbench().getByRole('button', {
          name: /关联会话.*打开原会话|linked session.*open original session/i,
        });
      try {
        await linked().click({ timeout: 5_000 });
      } catch (cause) {
        throw Error(
          JSON.stringify({
            buttons: await currentWorkbench()
              .getByTestId('task-manager-page')
              .locator('button[aria-label]')
              .evaluateAll((rows) =>
                rows.map((row) => row.getAttribute('aria-label')),
              ),
            errors,
          }),
          { cause },
        );
      }
      await page.waitForURL(
        (url) => url.searchParams.get('threadId') === otherThread,
      );
      await currentWorkbench()
        .locator('#app')
        .getByRole('textbox')
        .first()
        .waitFor();
      await openManager();
      if (outerSidebar) {
        await page.locator(`[data-row-key="session:${otherThread}"]`).click();
        await currentWorkbench()
          .getByTestId('task-manager-page')
          .waitFor({ state: 'hidden' });
        expect(new URL(page.url()).searchParams.get('threadId')).toBe(
          otherThread,
        );
        await openManager();
      }
      if (cross) {
        await taskRow('大航哥').click();
        await linked().click();
        await page.waitForURL(
          (url) => url.searchParams.get('threadId') === cross.identity.threadId,
        );
        await expect
          .poll(() =>
            (outerSidebar ? page : currentWorkbench())
              .locator(`[data-row-key="session:${cross.identity.threadId}"]`)
              .getAttribute('aria-selected'),
          )
          .toBe('true');
        await openManager();
        await taskRow('小夯哥').waitFor();
        await taskRow('大航哥').waitFor();
        automationMissingLink = true;
        await taskRow('小夯哥').click();
        notifyScheduleChange(f.binding, f.selection.employeeInstanceId);
        await expect.poll(() => linked().isDisabled()).toBe(true);
        await currentWorkbench()
          .getByRole('button', { name: '自动化任务操作' })
          .click();
        await currentWorkbench()
          .getByRole('menuitem', { name: '删除任务' })
          .click();
        await currentWorkbench()
          .getByRole('button', { name: '确认删除' })
          .click();
        await taskRow('小夯哥').waitFor({ state: 'detached' });
        expect(scheduleWrites.at(-1)).toMatchObject({
          employeeId: f.selection.employeeInstanceId,
          endpoint: 'schedule/delete',
        });
      }
      expect(errors.join('\n')).not.toContain('ENTRY_ACTION_UNAVAILABLE');
      if (!cross) expect(scheduleWrites).toEqual([]);
      const newTask = currentWorkbench()
        .getByTestId('task-manager-page')
        .getByRole('button', { name: /新建/ })
        .first();
      await newTask.click();
      const picker = currentWorkbench().getByRole('dialog', {
        name: '选择员工',
      });
      if (cross) {
        await picker
          .getByRole('button', { name: '小夯哥', exact: true })
          .click();
        await page.waitForURL(
          (url) =>
            url.searchParams.get('employeeInstanceId') ===
            f.selection.employeeInstanceId,
        );
      } else {
        expect(await picker.count()).toBe(0);
      }
      await page.waitForURL((url) => {
        const thread = url.searchParams.get('threadId');
        return (
          !!thread &&
          thread !== f.selection.threadId &&
          thread !== otherThread &&
          thread !== cross?.identity.threadId
        );
      });
      await currentWorkbench()
        .locator(
          '[role="textbox"][data-composer-input][contenteditable="true"]',
        )
        .waitFor();
      if (outerSidebar) {
        const url = new URL(page.url());
        const previousThread = url.searchParams.get('threadId')!;
        const employee = url.searchParams.get('employeeInstanceId')!;
        const frame = page.locator('iframe:visible');
        const app = currentWorkbench().locator('#app');
        const originalScope = await app.getAttribute('data-scope-id');
        const nativeCreates = f.host.catalog.creationRequests.length;
        await page.getByRole('button', { name: '和 小夯哥 开新会话' }).click();
        try {
          await page.waitForURL(
            (next) => next.searchParams.get('threadId') !== previousThread,
          );
        } catch (cause) {
          throw Error(
            JSON.stringify({
              nativeCreates:
                f.host.catalog.creationRequests.length - nativeCreates,
              recentCalls: unary.slice(-10),
              errors: errors.slice(-5),
              visible: (await page.locator('body').innerText()).slice(-300),
            }),
            { cause },
          );
        }
        const currentThread = new URL(page.url()).searchParams.get('threadId')!;
        expect(await app.getAttribute('data-scope-id')).toBe(originalScope);
        const row = (id: string) =>
          page.locator(`[data-row-key="session:${id}"]`);
        if (!(await row(previousThread).isVisible()))
          await page
            .getByRole('button', { name: /展开其余 \d+ 个会话/ })
            .click();
        await frame.evaluate(
          (element, { type, threadId }) => {
            const iframe = element as HTMLIFrameElement;
            iframe.dataset.selectionToInterrupt = threadId;
            const settled = (event: MessageEvent) => {
              if (
                event.source !== iframe.contentWindow ||
                event.origin !== location.origin ||
                event.data?.type !== type ||
                !iframe.dataset.interruptedRequest ||
                event.data.nativeSelectionSettled !==
                  iframe.dataset.interruptedRequest
              )
                return;
              iframe.dataset.interruptedSelection = threadId;
              window.removeEventListener('message', settled);
            };
            window.addEventListener('message', settled);
          },
          { type: pageWorkbenchState, threadId: previousThread },
        );
        await row(previousThread).click();
        await expect
          .poll(() => frame.getAttribute('data-interrupted-selection'))
          .toBe(previousThread);
        expect(await row(previousThread).getAttribute('aria-selected')).toBe(
          'true',
        );
        expect(new URL(page.url()).searchParams.get('threadId')).toBe(
          currentThread,
        );
        pageSockets.get(employee)!.destroy();
        try {
          await expect
            .poll(
              async () => {
                const restored = await app
                  .getAttribute('data-scope-id', { timeout: 200 })
                  .catch(() => null);
                return !!restored && restored !== originalScope;
              },
              { timeout: 20_000 },
            )
            .toBe(true);
          await expect
            .poll(() =>
              row(currentThread)
                .getAttribute('aria-selected', { timeout: 200 })
                .catch(() => null),
            )
            .toBe('true');
        } catch (cause) {
          throw Error(
            JSON.stringify({
              search: new URL(page.url()).search,
              errors,
              visible: (await page.locator('body').innerText()).slice(0, 500),
              scope: await app
                .getAttribute('data-scope-id', { timeout: 200 })
                .catch(() => null),
              originalScope,
              documentLoads,
              socketCount,
            }),
            { cause },
          );
        }
        expect(new URL(page.url()).searchParams.get('threadId')).toBe(
          currentThread,
        );

        await page.getByRole('button', { name: '设置', exact: true }).click();
        const appearance = currentWorkbench()
          .getByRole('dialog')
          .getByRole('button', { name: '深色', exact: true });
        await appearance.waitFor();
        await context.addCookies([
          { name: 'allrice_session', value: otherToken, url: f.origin },
        ]);
        const refused = page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === '/api/v1/me/preferences' &&
            response.request().method() === 'PATCH' &&
            response.status() === 409,
        );
        await appearance.click();
        await refused;
        await page.waitForURL(
          (url) => url.pathname === '/chatflow/4.0' && !url.search,
        );
        expect(await page.locator('iframe').count()).toBe(0);
        expect(appearanceWrites).toEqual([]);
      }
      await context.close();
      return;
    }
    if (crossRetain) {
      const [second, third, fourth, fifth, sixth] = employees;
      const a = f.selection.employeeInstanceId;
      const b = second!.identity.employeeInstanceId;
      const c = third!.identity.employeeInstanceId;
      const d = fourth!.identity.employeeInstanceId;
      const app = workbench.locator('#app');
      expect(parentAssetWarms).toBeGreaterThan(0);
      const borrow = (
        scopeId: string,
        identity: typeof f.identity,
        token = sessionToken,
      ) =>
        f.invoke(scopeId, token, {
          selection: {
            workspaceId: identity.workspaceId,
            employeeInstanceId: identity.employeeInstanceId,
            threadId: identity.threadId,
          },
        });
      const scope = async () => (await app.getAttribute('data-scope-id'))!;
      const firstScope = await scope();
      const memoryProbe = outerSidebar
        ? await context.newCDPSession(page)
        : undefined;
      const memoryAt = async (frames: number) =>
        memoryProbe && {
          frames,
          heap: await memoryProbe.send('Runtime.getHeapUsage'),
          dom: await memoryProbe.send('Memory.getDOMCounters'),
        };
      const firstMemory = await memoryAt(1);
      const shots = process.env.ALLRICE_COMPOSITION_TEST_ARTIFACT_DIR;
      let outerSidebarNode:
        Awaited<ReturnType<typeof page.locator>> | undefined;
      if (outerSidebar) {
        outerSidebarNode = page.locator('#chat-sidebar');
        await outerSidebarNode.waitFor();
        await outerSidebarNode.evaluate((node) => {
          node.setAttribute('data-original-sidebar', 'true');
        });
        expect(await workbench.locator('#chat-sidebar').count()).toBe(0);
        expect(
          await workbench
            .locator('[data-conversation-region="chat"]')
            .evaluate((node) => {
              const layout = document.querySelector(
                '[data-shell-bottom]',
              )?.parentElement;
              if (!layout) throw Error('Missing native AppFrame grid');
              let column = node;
              while (column.parentElement && column.parentElement !== layout)
                column = column.parentElement;
              return (
                column.getBoundingClientRect().left -
                layout.getBoundingClientRect().left
              );
            }),
        ).toBe(0);
      }
      const scroll = workbench.locator('[data-conversation-scroll]');
      await workbench.getByText('供滚动验收的第14个回答').waitFor();
      const readingTop = await scroll.evaluate((node) => {
        // Cap the synthetic host viewport. The native replay supplies the overflow.
        Object.assign(node.style, {
          maxHeight: '400px',
          overflowY: 'auto',
          scrollBehavior: 'auto',
        });
        node.scrollTop = 173;
        return node.scrollTop;
      });
      expect(readingTop).toBe(173);
      await app.evaluate((node) => {
        node.dataset.testOriginalDocument = 'first';
      });
      await page.evaluate(() => {
        const update = () => {
          const root = document.documentElement;
          root.dataset.testPeakFrames = String(
            Math.max(
              Number(root.dataset.testPeakFrames ?? 0),
              document.querySelectorAll('iframe').length,
            ),
          );
        };
        new MutationObserver(update).observe(document.body, {
          childList: true,
          subtree: true,
        });
        update();
      });
      const sidebarRoot = outerSidebar ? page : workbench;
      const choose = async (employeeInstanceId: string) => {
        const employee = employees.find(
          ({ identity }) => identity.employeeInstanceId === employeeInstanceId,
        );
        const threadId = employee?.identity.threadId ?? f.selection.threadId;
        const heading = sidebarRoot.locator(
          '[data-row-key="workspace:' + employeeInstanceId + '"]',
        );
        const row = outerSidebar
          ? sidebarRoot.locator('[data-row-key="session:' + threadId + '"]')
          : heading;
        if (outerSidebar && !(await row.isVisible())) await heading.click();
        await row.evaluate((node) => {
          node.addEventListener(
            'click',
            () => parent.performance.mark('cross-employee-click'),
            { capture: true, once: true },
          );
        });
        await row.click();
      };
      const open = async (employeeInstanceId: string) => {
        await choose(employeeInstanceId);
        await page.waitForURL(
          (url) =>
            url.searchParams.get('employeeInstanceId') === employeeInstanceId,
          { timeout: 8_000 },
        );
        await workbench
          .locator(
            '#app[data-employee-instance-id="' + employeeInstanceId + '"]',
          )
          .waitFor({ timeout: 8_000 });
        expect(await editor.isEditable()).toBe(true);
        return page.evaluate(
          () =>
            new Promise<number>((resolve) =>
              requestAnimationFrame(() => {
                const start = performance
                  .getEntriesByName('cross-employee-click')
                  .at(-1)!.startTime;
                performance.clearMarks('cross-employee-click');
                resolve(Math.round(performance.now() - start));
              }),
            ),
        );
      };
      const bDocument = (url: URL) =>
        url.pathname === '/chatflow/4.0/document' &&
        url.searchParams.get('employeeInstanceId') === b;
      const reachDocument = deferred<string>();
      const resumeDocument = deferred<void>();
      await page.route(
        bDocument,
        async (route) => {
          reachDocument.resolve(
            new URL(route.request().url()).searchParams.get('scopeId')!,
          );
          await resumeDocument.promise;
          await route.abort().catch(() => {});
        },
        { times: 1 },
      );
      // Browser history remains a way to withdraw the selection. The old
      // employee sidebar is inaccessible while the new document is opening.
      await page.evaluate(() =>
        history.pushState(history.state, '', location.href),
      );
      await choose(b);
      const cancelledScope = await reachDocument.promise;
      const pending = page.getByRole(outerSidebar ? 'region' : 'dialog', {
        name: '打开员工工作台',
      });
      await pending.getByRole('heading', { name: '工作台已就绪' }).waitFor();
      expect(await page.locator('iframe:visible').count()).toBe(0);
      expect(await pending.boundingBox()).toEqual(
        outerSidebar
          ? await page
              .getByRole('region', { name: '员工工作台', exact: true })
              .boundingBox()
          : { x: 0, y: 0, ...page.viewportSize() },
      );
      try {
        if (warmThreads && shots) {
          const capture = (name: string) =>
            page.screenshot({
              path: join(shots, name + '.png'),
              animations: 'disabled',
            });
          for (const scheme of ['light', 'dark'] as const) {
            await page.evaluate((value) => {
              (
                window as Window & {
                  setFixtureAppearance?: (theme: string) => void;
                }
              ).setFixtureAppearance!(value);
            }, scheme);
            await expect
              .poll(() => page.locator('html').getAttribute('data-theme'))
              .toBe(scheme);
            await capture('cold-1440-' + scheme);
            await page.setViewportSize({ width: 390, height: 844 });
            await capture('cold-390-' + scheme);
            await page.getByRole('button', { name: '展开侧边栏' }).click();
            await page
              .getByRole('dialog', { name: '任务与历史' })
              .locator(`[data-row-key="workspace:${b}"]`)
              .waitFor();
            await page.keyboard.press('Escape');
            await page.setViewportSize({ width: 1440, height: 900 });
          }
        }
        if (outerSidebar) await choose(a);
        else await page.goBack();
        await pending.waitFor({ state: 'detached' });
        await expect.poll(() => page.locator('iframe').count()).toBe(1);
        await expect.poll(() => joinedScopes.has(cancelledScope)).toBe(true);
      } finally {
        resumeDocument.resolve();
      }
      expect((await borrow(cancelledScope, second!.identity)).status).toBe(404);
      expect(await scope()).toBe(firstScope);

      await open(b);
      await editor.fill('第二位员工的独立草稿');
      const secondScope = await scope();
      expect(secondScope).not.toBe(firstScope);
      const network = { documentLoads, socketCount };
      const first = page
        .frames()
        .find((frame) => frame.url().includes(firstScope))!;
      await first.locator('#app').evaluate(
        (node, selection) => {
          document.querySelector<HTMLElement>('[data-composer-input]')?.focus();
          parent.postMessage(
            {
              type: 'allrice:d-entry:navigate',
              scopeId: node.dataset.scopeId,
              resourceScopeId: node.dataset.scopeId,
              selection,
            },
            location.origin,
          );
        },
        {
          workspaceId: fourth!.identity.workspaceId,
          employeeInstanceId: d,
          threadId: fourth!.identity.threadId,
        },
      );
      const activeAfterBackground = await page.evaluate(
        () =>
          new Promise<string>((resolve) =>
            requestAnimationFrame(() => {
              const frame = document.activeElement as HTMLIFrameElement | null;
              resolve(
                frame?.contentDocument?.querySelector<HTMLElement>('#app')
                  ?.dataset.employeeInstanceId ?? '',
              );
            }),
          ),
      );
      expect(activeAfterBackground).toBe(b);
      expect(new URL(page.url()).searchParams.get('employeeInstanceId')).toBe(
        b,
      );

      const samples = [];
      for (let attempt = 0; attempt < 3; attempt++) {
        samples.push({ employee: 'A', elapsedMs: await open(a) });
        expect(await app.getAttribute('data-test-original-document')).toBe(
          'first',
        );
        expect(await scope()).toBe(firstScope);
        expect(await editor.innerText()).toBe('未发送的原生草稿');
        expect(await scroll.evaluate((node) => node.scrollTop)).toBe(
          readingTop,
        );
        expect(
          await editor.evaluate((node) => node === document.activeElement),
        ).toBe(true);
        samples.push({ employee: 'B', elapsedMs: await open(b) });
        expect(await scope()).toBe(secondScope);
        expect(await editor.innerText()).toBe('第二位员工的独立草稿');
      }
      expect(await pending.count()).toBe(0);
      if (outerSidebarNode) {
        expect(
          await outerSidebarNode.getAttribute('data-original-sidebar'),
        ).toBe('true');
        expect(await page.locator('#chat-sidebar').count()).toBe(1);
      }
      expect({ documentLoads, socketCount }).toEqual(network);
      expect(closedSockets.has(firstScope)).toBe(false);
      expect(closedSockets.has(secondScope)).toBe(false);
      console.info(
        'CROSS_EMPLOYEE_NATIVE_RETURN ' +
          JSON.stringify({
            browser: browser.version(),
            samples,
            documentLoads,
            socketCount,
          }),
      );

      if (warmBlank && warmHistory) {
        const bHeading = page.locator(`[data-row-key="workspace:${b}"]`);
        const bRow = (id: string) =>
          page.locator(`[data-row-key="session:${id}"]`);
        await open(a);
        if ((await bHeading.getAttribute('aria-expanded')) !== 'true')
          await bHeading.click();
        const currentURL = page.url();
        await bHeading.click();
        expect(await bHeading.getAttribute('aria-expanded')).toBe('false');
        expect(page.url()).toBe(currentURL);
        expect(await scope()).toBe(firstScope);
        await bHeading.click();
        expect(await bHeading.getAttribute('aria-expanded')).toBe('true');
        expect(page.url()).toBe(currentURL);
        expect(await scope()).toBe(firstScope);

        await open(c);
        await open(d);
        await open(a);
        const warmed = {
          documentLoads,
          socketCount,
          created: warmCreated.length,
        };
        expect(warmed.created).toBe(0);
        expect(await page.locator('iframe').count()).toBe(4);
        console.info(
          'WARM_EMPLOYEE_RENDERER_MEMORY',
          JSON.stringify([firstMemory, await memoryAt(4)]),
        );
        await memoryProbe?.detach();
        await page.evaluate(() => {
          const root = document.documentElement;
          root.dataset.warmTransitionCount = '0';
          new MutationObserver((records) => {
            for (const { addedNodes } of records)
              for (const node of addedNodes)
                if (
                  node instanceof Element &&
                  (node.hasAttribute('data-employee-transition') ||
                    node.querySelector('[data-employee-transition]'))
                )
                  root.dataset.warmTransitionCount = String(
                    Number(root.dataset.warmTransitionCount) + 1,
                  );
          }).observe(document.body, { childList: true, subtree: true });
        });
        const timings: number[] = [];
        const selectB = async (threadId: string, nativeId: string) => {
          const row = bRow(threadId);
          if (!(await row.isVisible()))
            await page
              .getByRole('button', { name: /展开其余 \d+ 个会话/ })
              .click();
          await row.evaluate((node) => {
            node.addEventListener(
              'click',
              () => {
                performance.clearMarks('warm-thread-click');
                performance.mark('warm-thread-click');
              },
              { capture: true, once: true },
            );
          });
          await row.click();
          const elapsed = await page.waitForFunction(
            ({ threadId, nativeId }) => {
              if (
                new URL(location.href).searchParams.get('threadId') !== threadId
              )
                return false;
              for (const frame of document.querySelectorAll('iframe')) {
                if (getComputedStyle(frame).visibility !== 'visible') continue;
                const composer = frame.contentDocument?.querySelector(
                  `[data-conversation-session="${nativeId}"] [data-composer-input][contenteditable="true"]`,
                );
                if (composer)
                  return (
                    performance.now() -
                    performance.getEntriesByName('warm-thread-click').at(-1)!
                      .startTime
                  );
              }
              return false;
            },
            { threadId, nativeId },
            { timeout: 8_000 },
          );
          timings.push(Math.round((await elapsed.jsonValue()) as number));
          await elapsed.dispose();
          expect(await row.getAttribute('aria-selected')).toBe('true');
          expect(await scope()).toBe(secondScope);
        };
        const beforeBlank = await page.evaluate(() => history.length);
        await selectB(warmBlank.threadId!, 'warm-blank');
        expect(await page.evaluate(() => history.length)).toBe(beforeBlank + 1);
        await workbench.locator('[data-allrice-hero-brand]').waitFor();
        expect(await editor.innerText()).toBe('');
        await editor.fill('空会话保留的独立草稿');
        const newB = page.getByRole('button', { name: '和 大航哥 开新会话' });
        const handoff = { started: deferred(), release: deferred() };
        const proofsBeforeHandoff = switchProofRequests;
        holdSwitchProof = handoff;
        try {
          await bRow(warmHistory.threadId!).click();
          await handoff.started.promise;
          await newB.click();
          await expect
            .poll(() => bRow(warmBlank.threadId!).getAttribute('aria-selected'))
            .toBe('true');
          await bRow(warmBlank.threadId!).click();
        } finally {
          holdSwitchProof = undefined;
          handoff.release.resolve();
        }
        await expect
          .poll(() => switchProofRequests)
          .toBe(proofsBeforeHandoff + 2);
        await expect
          .poll(() => editor.innerText())
          .toBe('空会话保留的独立草稿');
        expect(new URL(page.url()).searchParams.get('threadId')).toBe(
          warmBlank.threadId,
        );
        expect(warmCreated).toHaveLength(warmed.created);
        await open(a);
        await selectB(warmBlank.threadId!, 'warm-blank');
        expect(await editor.innerText()).toBe('空会话保留的独立草稿');
        await open(a);
        await selectB(warmHistory.threadId!, 'warm-history');
        await workbench.getByText('供滚动验收的第14个回答').waitFor();
        expect(await editor.innerText()).toBe('');
        await open(a);
        expect(warmCreated).toHaveLength(warmed.created);
        const beforeCreate = page.url();
        const beforeCreateHistory = await page.evaluate(() => history.length);
        await page.evaluate(
          ({ employee, type }) => {
            for (const frame of document.querySelectorAll('iframe')) {
              const app =
                frame.contentDocument?.querySelector<HTMLElement>('#app');
              if (!app || app.dataset.employeeInstanceId !== employee) continue;
              frame.dataset.fixtureCreationIntents = '0';
              frame.contentWindow?.addEventListener('message', (event) => {
                if (
                  event.source === window &&
                  event.origin === location.origin &&
                  event.data?.type === type &&
                  event.data.action === 'new-session'
                )
                  frame.dataset.fixtureCreationIntents = String(
                    Number(frame.dataset.fixtureCreationIntents) + 1,
                  );
              });
            }
          },
          { employee: b, type: pageWorkbenchCommand },
        );
        const creationIntents = () =>
          page
            .locator('iframe[data-fixture-creation-intents]')
            .getAttribute('data-fixture-creation-intents');
        holdCreatedResponse = true;
        try {
          await newB.click();
          await createdResponse.promise;
          await newB.click();
          await bRow(f.selection.threadId).click();
          await newB.click();
          await expect.poll(creationIntents).toBe('2');
          expect(await scope()).toBe(firstScope);
          expect(page.url()).toBe(beforeCreate);
          expect(await page.evaluate(() => history.length)).toBe(
            beforeCreateHistory,
          );
          expect(await pending.count()).toBe(0);
        } finally {
          deliverCreatedResponse.resolve();
        }
        await expect.poll(() => warmCreated.length).toBe(warmed.created + 1);
        const created = warmCreated.at(-1)!.threadId!;
        await page.waitForURL(
          (url) => url.searchParams.get('threadId') === created,
        );
        await workbench.locator('[data-allrice-hero-brand]').waitFor();
        expect(await editor.innerText()).toBe('');
        expect(await editor.isEditable()).toBe(true);
        expect(await scope()).toBe(secondScope);
        await expect
          .poll(() =>
            editor.evaluate((node) => node === document.activeElement),
          )
          .toBe(true);
        expect(await page.evaluate(() => history.length)).toBe(
          beforeCreateHistory + 1,
        );
        const createdRow = bRow(created);
        await createdRow.waitFor();
        expect(await createdRow.getAttribute('aria-selected')).toBe('true');
        await editor.fill('刚建会话的稿件');
        createdResponse = deferred();
        deliverCreatedResponse = deferred();
        const auth = { started: deferred(), release: deferred() };
        holdCreatedResponse = true;
        try {
          await newB.click();
          await createdResponse.promise;
          holdSwitchAuth = auth;
          await bRow(f.selection.threadId).click();
          await auth.started.promise;
          deliverCreatedResponse.resolve();
          await expect.poll(() => warmCreated.length).toBe(warmed.created + 2);
          await bRow(warmCreated.at(-1)!.threadId!).waitFor({
            state: 'attached',
          });
          expect(await scope()).toBe(secondScope);
          expect(await editor.innerText()).toBe('刚建会话的稿件');
          expect(new URL(page.url()).searchParams.get('threadId')).toBe(
            created,
          );
        } finally {
          deliverCreatedResponse.resolve();
          holdSwitchAuth = undefined;
          auth.release.resolve();
        }
        await expect.poll(scope).toBe(firstScope);
        await page.waitForURL(
          (url) => url.searchParams.get('threadId') === f.selection.threadId,
        );
        await page.goBack();
        await page.waitForURL(
          (url) => url.searchParams.get('threadId') === created,
        );
        await expect.poll(scope).toBe(secondScope);
        expect(await editor.innerText()).toBe('刚建会话的稿件');
        await open(a);
        await selectB(created, nativeIdsByThread.get(created)!);
        expect(await editor.innerText()).toBe('刚建会话的稿件');
        expect(
          await editor.evaluate((node) => node === document.activeElement),
        ).toBe(true);
        expect(warmCreated).toHaveLength(warmed.created + 2);
        const countCreates = () => ({
          rpc: unary.filter((endpoint) => endpoint === 'session/create').length,
          host: cross!.host.catalog.creationRequests.length,
        });
        const beforeRepeat = countCreates();
        await page.evaluate(() => {
          document.documentElement.dataset.fixtureCreationRepeated = 'pending';
        });
        await newB.click();
        await expect
          .poll(() =>
            page.locator('html').getAttribute('data-fixture-creation-repeated'),
          )
          .toBe('true');
        expect(warmCreated).toHaveLength(warmed.created + 3);
        const awaitingParent = warmCreated.at(-1)!.threadId!;
        await page.waitForURL(
          (url) => url.searchParams.get('threadId') === awaitingParent,
        );
        expect(await scope()).toBe(secondScope);
        expect(countCreates()).toEqual({
          rpc: beforeRepeat.rpc + 1,
          host: beforeRepeat.host + 1,
        });
        await newB.click();
        await expect.poll(() => warmCreated.length).toBe(warmed.created + 4);
        const nextCreated = warmCreated.at(-1)!.threadId!;
        expect(nextCreated).not.toBe(awaitingParent);
        await page.waitForURL(
          (url) => url.searchParams.get('threadId') === nextCreated,
        );
        expect(await scope()).toBe(secondScope);
        expect(await editor.isEditable()).toBe(true);
        expect(await editor.innerText()).toBe('');
        await open(a);
        await selectB(warmHistory.threadId!, 'warm-history');
        const priorAnswers = workbench.getByText(/供滚动验收的第\d+个回答/);
        await priorAnswers.first().waitFor();
        await page.goBack();
        await workbench
          .locator(`#app[data-employee-instance-id="${a}"]`)
          .waitFor();
        await page.goForward();
        await priorAnswers.first().waitFor();
        expect(await scope()).toBe(secondScope);
        for (const id of [c, a, d, c, a, d]) await open(id);
        expect({
          documentLoads,
          socketCount,
          created: warmCreated.length,
        }).toEqual({ ...warmed, created: warmed.created + 4 });
        expect(countCreates()).toEqual({
          rpc: beforeRepeat.rpc + 2,
          host: beforeRepeat.host + 2,
        });
        expect(await page.locator('iframe').count()).toBe(4);
        expect(
          await page.locator('html').getAttribute('data-warm-transition-count'),
        ).toBe('0');
        console.info('WARM_EMPLOYEE_THREAD_SWITCH_MS', JSON.stringify(timings));
        expect(Math.max(...timings)).toBeLessThan(warmSwitchBudgetMs);
        await context.close();
        return;
      }

      if (outerSidebar) {
        const launcher = page.getByRole('button', {
          name: '设置',
          exact: true,
        });
        const automationButton = page.getByRole('button', {
          name: '自动化任务',
          exact: true,
        });
        expect((await launcher.boundingBox())?.x).toBe(
          (await automationButton.boundingBox())?.x,
        );
        await launcher.click();
        const dialog = workbench.getByRole('dialog');
        await dialog.getByText('通用设置', { exact: true }).first().waitFor();
        await dialog.getByText('账号管理', { exact: true }).first().waitFor();
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden' });
        await expect
          .poll(() =>
            launcher.evaluate((node) => node === document.activeElement),
          )
          .toBe(true);
        await page.keyboard.press('Alt+Meta+Comma');
        await dialog.waitFor();
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden' });
        expect(appearanceWrites).toEqual([]);
        const setFixtureAppearance = (value: 'light' | 'dark' | 'system') =>
          page.evaluate((value) => {
            const parent = window as Window & {
              setFixtureAppearance?(value: string): void;
            };
            if (!parent.setFixtureAppearance)
              throw Error('Missing fixture appearance writer');
            parent.setFixtureAppearance(value);
          }, value);
        const theme = async (value: 'light' | 'dark') => {
          await expect
            .poll(() => page.locator('html').getAttribute('data-theme'))
            .toBe(value);
          await expect
            .poll(
              async () =>
                (await workbench
                  .locator('body')
                  .getAttribute('data-ds-dark-theme')) !== null,
            )
            .toBe(value === 'dark');
        };
        await launcher.click();
        await dialog.getByRole('button', { name: '深色', exact: true }).click();
        await theme('dark');
        await expect.poll(() => appearanceWrites).toEqual(['dark']);
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden' });
        await setFixtureAppearance('light');
        await theme('light');
        expect(appearanceWrites).toEqual(['dark']);
        await setFixtureAppearance('system');
        await page.emulateMedia({ colorScheme: 'dark' });
        await expect
          .poll(
            async () =>
              (await workbench
                .locator('body')
                .getAttribute('data-ds-dark-theme')) !== null,
          )
          .toBe(true);
        expect(await page.locator('html').getAttribute('data-appearance')).toBe(
          'system',
        );
        expect(appearanceWrites).toEqual(['dark']);
        await page.emulateMedia({ colorScheme: 'light' });
        const shots =
          process.env.ALLRICE_RUN_OUTER_SIDEBAR_SHOTS === '1'
            ? await mkdtemp(join(tmpdir(), 'allrice-outer-sidebar-shots-'))
            : undefined;
        if (shots) console.info('OUTER_SIDEBAR_SHOTS', shots);
        for (const width of [1440, 390]) {
          await page.setViewportSize({
            width,
            height: width === 1440 ? 900 : 844,
          });
          const toggle = page.getByRole('button', { name: '展开侧边栏' });
          for (const value of ['light', 'dark'] as const) {
            await setFixtureAppearance(value);
            await theme(value);
            if (width === 390) {
              await toggle.click();
              const drawer = page.getByRole('dialog', { name: '任务与历史' });
              await drawer.waitFor();
              await page.keyboard.press('Shift+Tab');
              expect(
                await drawer.evaluate((node) =>
                  node.contains(document.activeElement),
                ),
              ).toBe(true);
              expect(
                await workbench.locator('html').getAttribute('inert'),
              ).not.toBeNull();
            }
            expect((await launcher.boundingBox())?.x).toBe(
              (await automationButton.boundingBox())?.x,
            );
            if (shots)
              await page.screenshot({
                path: join(shots, width + '-' + value + '-sidebar.png'),
                animations: 'disabled',
              });
            await launcher.click();
            await dialog.waitFor();
            if (shots)
              await page.screenshot({
                path: join(shots, width + '-' + value + '-settings.png'),
                animations: 'disabled',
              });
            await page.keyboard.press('Escape');
            await dialog.waitFor({ state: 'hidden' });
            const refocus = width === 390 ? toggle : launcher;
            await expect
              .poll(() =>
                refocus.evaluate((node) => node === document.activeElement),
              )
              .toBe(true);
            if (width === 390) {
              await toggle.click();
              await page.keyboard.press('Escape');
              await expect
                .poll(() =>
                  toggle.evaluate((node) => node === document.activeElement),
                )
                .toBe(true);
            }
          }
        }
        await page.setViewportSize({ width: 1440, height: 900 });

        // A busy current conversation may be archived only after the user
        // acknowledges the existing native stop confirmation.
        const activeThread = second!.identity.threadId!;
        const archivePath = `/api/v1/sessions/${activeThread}`;
        let attempted = 0;
        await page.route(
          (url) => url.pathname === archivePath,
          async (route) => {
            expect(route.request().method()).toBe('PATCH');
            expect(
              route.request().headers()['x-allrice-expected-session-id'],
            ).toBe(f.context.sessionId);
            expect(route.request().postDataJSON()).toEqual({ archived: true });
            attempted++;
            await route.fulfill({
              status: 409,
              json: {
                error: { code: 'SESSION_ACTIVE', activity: [{ kind: 'run' }] },
              },
            });
          },
        );
        const activeRow = page.locator(
          `[data-row-key="session:${activeThread}"]`,
        );
        await activeRow.hover();
        await activeRow.locator('button[aria-label]').last().click();
        await page.getByText('归档会话', { exact: true }).click();
        const confirmation = page.getByRole('dialog', {
          name: '停止并归档此会话？',
        });
        await confirmation
          .getByRole('button', { name: '取消', exact: true })
          .click();
        expect(attempted).toBe(1);
        expect(new URL(page.url()).searchParams.get('threadId')).toBe(
          activeThread,
        );
        expect(await scope()).toBe(secondScope);
        expect(await editor.innerText()).toBe('第二位员工的独立草稿');
      }

      await open(c);
      const thirdScope = await scope();
      await open(a);
      await open(d);
      const fourthScope = await scope();
      expect(
        page.frames().some((frame) => frame.url().includes(secondScope)),
      ).toBe(true);
      await open(fifth!.identity.employeeInstanceId);
      if (memoryProbe) {
        console.info(
          'FIVE_KEEPALIVE_RENDERER_MEMORY',
          JSON.stringify([firstMemory, await memoryAt(5)]),
        );
        await memoryProbe.detach();
      }
      await open(sixth!.identity.employeeInstanceId);
      await open(d);
      expect(
        page.frames().some((frame) => frame.url().includes(secondScope)),
      ).toBe(false);
      expect((await borrow(secondScope, second!.identity)).status).toBe(404);
      expect(f.pageSignals.get(secondScope)?.aborted).toBe(true);
      await expect.poll(() => joinedScopes.has(secondScope)).toBe(true);
      expect(
        await page.locator('html').getAttribute('data-test-peak-frames'),
      ).toBe('5');

      third!.revoked.abort();
      await expect
        .poll(() =>
          page.frames().some((frame) => frame.url().includes(thirdScope)),
        )
        .toBe(false);
      expect((await borrow(thirdScope, third!.identity)).status).toBe(404);
      expect(await scope()).toBe(fourthScope);
      expect(await editor.isEditable()).toBe(true);

      if (outerSidebar) {
        await page
          .getByRole('button', { name: '创建员工', exact: true })
          .click();
        const create = page.getByRole('dialog', { name: '创建 AI 员工' });
        await create
          .getByPlaceholder('例如：文案专家、财务专员')
          .fill('运营专员');
        const seen = deferred<void>();
        const allowDocument = deferred<void>();
        await page.route(
          (url) =>
            url.pathname === '/chatflow/4.0/document' &&
            url.searchParams.get('employeeInstanceId') ===
              launchedEmployee?.identity.employeeInstanceId,
          async (route) => {
            seen.resolve();
            await allowDocument.promise;
            await route.continue();
          },
          { times: 1 },
        );
        try {
          await create.getByRole('button', { name: '确认创建' }).click();
          await Promise.race([
            seen.promise,
            delay(8_000).then(() => {
              throw Error('No document for created employee');
            }),
          ]);
          await pending.waitFor();
          expect(await page.locator('iframe:visible').count()).toBe(0);
          expect(await page.locator('#chat-sidebar').isVisible()).toBe(true);
          expect(
            await page
              .locator('#chat-sidebar')
              .evaluate((node) => node.closest('[inert]') === null),
          ).toBe(true);
          if (shots)
            await page.screenshot({
              path: join(shots, 'new-employee-cold.png'),
              animations: 'disabled',
            });
        } finally {
          allowDocument.resolve();
        }
        await pending.waitFor({ state: 'hidden' });
        await workbench.locator('[data-allrice-hero-brand]').waitFor();
        const created = page.locator(
          '[data-row-key="workspace:' +
            launchedEmployee!.identity.employeeInstanceId +
            '"]',
        );
        await created.waitFor();
        await open(d);
        await created.waitFor();
      }

      if (outerSidebar) {
        await open(a);
        await open(d);
        expect(pageSockets.get(a)?.destroyed).toBe(false);
      }
      await context.addCookies([
        { name: 'allrice_session', value: otherToken, url: f.origin },
      ]);
      const parkedSocket = pageSockets.get(a);
      const visibleSocket = pageSockets.get(d);
      const initialCreations = f.host.catalog.creationRequests.length;
      if (outerSidebar) {
        await page.getByRole('button', { name: '和 小夯哥 开新会话' }).click();
      } else if (parkedLoginChange) {
        // The background slot sees the new login first during recovery.
        expect(parkedSocket?.destroyed).toBe(false);
        expect(visibleSocket?.destroyed).toBe(false);
        parkedSocket!.destroy();
      } else f.loginRevoked.abort();

      try {
        await page.waitForURL(
          (url) => url.pathname === '/chatflow/4.0' && !url.search,
        );
      } catch (cause) {
        throw Error(
          JSON.stringify({
            path: new URL(page.url()).pathname,
            hasSelection: !!new URL(page.url()).search,
            frames: page.frames().length - 1,
            aborted: [...f.pageSignals.values()].filter(
              (signal) => signal.aborted,
            ).length,
            joined: joinedScopes.size,
            currentLoginRead: f.authenticate.mock.calls.some(
              ([token]) => token === otherToken,
            ),
            errors: errors.slice(-5),
          }),
          { cause },
        );
      }
      if (outerSidebar)
        expect(f.host.catalog.creationRequests).toHaveLength(initialCreations);
      if (parkedLoginChange || outerSidebar) f.loginRevoked.abort();
      await expect.poll(() => page.locator('iframe').count()).toBe(0);
      expect(f.pageSignals.get(firstScope)?.aborted).toBe(true);
      expect(f.pageSignals.get(fourthScope)?.aborted).toBe(true);
      await expect
        .poll(() =>
          parkedLoginChange
            ? [parkedSocket?.destroyed, visibleSocket?.destroyed]
            : [closedSockets.has(firstScope), closedSockets.has(fourthScope)],
        )
        .toEqual([true, true]);
      expect((await borrow(firstScope, f.identity)).status).toBe(401);
      expect((await borrow(fourthScope, fourth!.identity)).status).toBe(401);
      expect((await borrow(firstScope, f.identity, otherToken)).status).toBe(
        404,
      );
      expect(
        (await borrow(fourthScope, fourth!.identity, otherToken)).status,
      ).toBe(404);
      await context.close();
      return;
    }
    const dock = (nativeId: string) =>
      workbench.locator(
        '[data-sidebar-right-session="' +
          nativeId +
          '"][data-sidebar-right-panel]',
      );
    async function openWorkbenchPane(nativeId: string, name: string) {
      const entries = workbench.getByLabel('工作台入口', { exact: true });
      const entry = entries.getByRole('button', { name, exact: true });
      if (await entry.isVisible()) {
        await entry.click();
      } else {
        await workbench
          .locator('[data-conversation-header-corner]')
          .getByRole('button', { name: /^(打开右侧边栏|Open right sidebar)$/ })
          .click();
        await dock(nativeId)
          .getByRole('button')
          .filter({
            has: workbench.locator('strong').getByText(name, { exact: true }),
          })
          .click();
      }
    }
    async function closeWorkbenchPane(nativeId: string, name: string) {
      await dock(nativeId)
        .getByRole('tab', { name: new RegExp(name) })
        .getByRole('button', { name: /^(关闭|Close)$/ })
        .click();
    }
    async function useMaterial(nativeId: string, threadId: string) {
      const before = materialReads.length;
      const right = dock(nativeId);
      await openWorkbenchPane(nativeId, '企业资料');
      await right
        .locator(`[data-file-id="${reference.revisionId}"]`)
        .getByRole('button', { name: '引用到对话', exact: true })
        .click();
      const expectedScope = {
        threadId,
        workspaceId: f.identity.workspaceId,
        viewerId: f.identity.personId,
      };
      await expect
        .poll(() => materialReads.slice(before))
        .toEqual([
          { kind: 'catalog', ...expectedScope },
          { kind: 'selection', ...expectedScope },
        ]);
      const chip = editor.locator(
        '[data-composer-chip="allrice-panel-reference"]',
      );
      try {
        await chip.waitFor({ state: 'visible', timeout: 5_000 });
      } catch (cause) {
        const alerts = await right.getByRole('alert').allTextContents();
        throw Error(
          'Native reference insertion did not render: ' +
            JSON.stringify(alerts),
          { cause },
        );
      }
      expect(await chip.textContent()).toContain(reference.fileName);
      await closeWorkbenchPane(nativeId, '企业资料');
    }
    async function checkR3SelectedRoot(nativeId: string, threadId: string) {
      const before = reads.length;
      await workbench
        .locator('#chat-sidebar')
        .getByRole('button', {
          name: '设置',
          exact: true,
        })
        .click();
      const settings = workbench.getByRole('dialog', {
        name: '设置',
        exact: true,
      });
      await settings
        .getByRole('button', { name: '账号管理', exact: true })
        .waitFor();
      await page.keyboard.press('Escape');
      await settings.waitFor({ state: 'hidden' });
      await openWorkbenchPane(nativeId, '能力');
      await dock(nativeId)
        .getByRole('button', {
          name: '翻译校对',
          exact: true,
        })
        .waitFor();
      expect(reads.slice(before)).toEqual([
        expect.objectContaining({
          method: 'GET',
          path: skillsPath,
          thread: threadId,
          expectedViewer: f.identity.personId,
        }),
      ]);
      await closeWorkbenchPane(nativeId, '能力');
      await useMaterial(nativeId, threadId);
    }
    if (switching) {
      const frame = page.locator('iframe');
      const mark = randomUUID();
      await workbench.locator('#app').evaluate((node, value) => {
        node.dataset.fixtureDocument = value;
        const flashes = /重新连接中|连接成功|Reconnecting/u;
        const observe = new MutationObserver((mutations) => {
          if (
            mutations.some(
              ({ target, addedNodes }) =>
                (target.nodeType === Node.TEXT_NODE &&
                  flashes.test(target.textContent ?? '')) ||
                Array.from(addedNodes).some((added) =>
                  flashes.test(added.textContent ?? ''),
                ),
            )
          )
            node.dataset.fixtureConnectionFlash = 'yes';
        });
        observe.observe(document.body, {
          childList: true,
          characterData: true,
          subtree: true,
        });
      }, mark);
      const initialNativeEvents = nativeEventOpens;
      const cdp = await context.newCDPSession(page);
      await cdp.send('Network.enable');
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: 200,
        downloadThroughput: 1_250_000,
        uploadThroughput: 1_250_000,
      });
      const samples: number[] = [];
      for (let attempt = 0; attempt < 6; attempt++) {
        const other = attempt % 2 === 0;
        const target = other ? otherThread : f.selection.threadId;
        const nativeId = other ? 'root-' + otherThread : 'root';
        const row = workbench.locator(
          '[data-row-key="session:' + target + '"]',
        );
        const start = performance.now();
        await row.press('Enter');
        try {
          await page.waitForURL(
            (url) => url.searchParams.get('threadId') === target,
            { timeout: 8_000, waitUntil: 'commit' },
          );
          await workbench
            .locator(
              '[data-conversation-session="' +
                nativeId +
                '"] [data-composer-input][contenteditable="true"]',
            )
            .waitFor({ timeout: 8_000 });
        } catch (cause) {
          throw Error(
            JSON.stringify({
              attempt,
              scenario,
              socketCount,
              documentLoads,
              unary,
              errors,
            }),
            { cause },
          );
        }
        samples.push(Math.round(performance.now() - start));
        expect(await row.getAttribute('aria-selected')).toBe('true');
        if (scenario === 'switch') {
          expect(
            await workbench
              .locator('#app')
              .getAttribute('data-fixture-document'),
          ).toBe(mark);
          expect(documentLoads).toBe(1);
          expect(socketCount).toBe(1);
        }
        if (attempt === 0) await editor.fill('另一条会话的原生草稿');
        if (scenario === 'switch' && attempt === 0) {
          await checkR3SelectedRoot(nativeId, target!);
          await editor.fill('另一条会话的原生草稿');
          // The first history entry intentionally put threadId first.
          await page.goBack({ waitUntil: 'commit' });
          await expect.poll(() => editor.innerText()).toBe('未发送的原生草稿');
          expect(new URL(page.url()).searchParams.keys().next().value).toBe(
            'threadId',
          );
          await page.goForward({ waitUntil: 'commit' });
          await expect
            .poll(() => editor.innerText())
            .toBe('另一条会话的原生草稿');
          expect(documentLoads).toBe(1);
          expect(socketCount).toBe(1);
        }
      }
      expect(await editor.innerText()).toBe('未发送的原生草稿');
      expect(await frame.count()).toBe(1);
      if (scenario === 'baseline') {
        expect(documentLoads).toBe(7);
        expect(socketCount).toBe(7);
      } else {
        loseNextSwitchProofReply = true;
        await workbench
          .locator('[data-row-key="session:' + otherThread + '"]')
          .press('Enter');
        await page.waitForURL(
          (url) => url.searchParams.get('threadId') === otherThread,
        );
        expect(await editor.innerText()).toBe('另一条会话的原生草稿');
        await page.goBack({ waitUntil: 'commit' });
        await expect.poll(() => editor.innerText()).toBe('未发送的原生草稿');
        await page.goForward({ waitUntil: 'commit' });
        await expect
          .poll(() => editor.innerText())
          .toBe('另一条会话的原生草稿');
        expect(documentLoads).toBe(1);
        expect(socketCount).toBe(1);
      }
      console.info(
        'NATIVE_THREAD_SWITCH_BENCHMARK ' +
          JSON.stringify({
            scenario,
            browser: browser.version(),
            samples,
            documentLoads,
            socketCount,
            nativeEventOpens: nativeEventOpens - initialNativeEvents,
            flashed: await workbench
              .locator('#app')
              .getAttribute('data-fixture-connection-flash'),
          }),
      );
      if (scenario === 'switch') {
        expect(initialNativeEvents).toBeGreaterThan(0);
        expect(nativeEventOpens).toBe(initialNativeEvents);
        expect(
          await workbench
            .locator('#app')
            .getAttribute('data-fixture-connection-flash'),
        ).toBeNull();
      }
      if (cross) {
        const before = { documentLoads, socketCount };
        // The carrier's initial scope is distinct from the resource scope
        // selected by the most recent acknowledged in-document handoff.
        const original = lastScopeId!;
        expect(original).toBeTruthy();
        expect((await f.invokeThread(original, otherThread)).status).toBe(200);
        const next = {
          workspaceId: cross.identity.workspaceId,
          employeeInstanceId: cross.identity.employeeInstanceId,
          threadId: cross.identity.threadId,
        };
        await workbench.locator('#app').evaluate((node, selection) => {
          parent.postMessage(
            {
              type: 'allrice:d-entry:navigate',
              scopeId: node.dataset.scopeId,
              selection,
            },
            location.origin,
          );
        }, next);
        await page.waitForURL(
          (url) =>
            url.searchParams.get('employeeInstanceId') ===
            next.employeeInstanceId,
        );
        await editor.waitFor();
        expect(
          await workbench
            .locator('#app')
            .getAttribute('data-employee-instance-id'),
        ).toBe(next.employeeInstanceId);
        expect(
          await workbench.locator('#app').getAttribute('data-scope-id'),
        ).not.toBe(original);
        expect(await editor.innerText()).not.toContain('未发送的原生草稿');
        expect(documentLoads).toBe(before.documentLoads + 1);
        expect(socketCount).toBe(before.socketCount + 1);
        expect((await f.invokeThread(original, otherThread)).status).toBe(200);
        await workbench
          .locator(
            '[data-row-key="workspace:' + f.selection.employeeInstanceId + '"]',
          )
          .click();
        await page.waitForURL(
          (url) =>
            url.searchParams.get('employeeInstanceId') ===
              f.selection.employeeInstanceId &&
            url.searchParams.get('threadId') === otherThread,
          { waitUntil: 'commit' },
        );
        expect(
          await workbench.locator('#app').getAttribute('data-fixture-document'),
        ).toBe(mark);
        expect(await editor.innerText()).toBe('另一条会话的原生草稿');
        expect((await f.invokeThread(original, otherThread)).status).toBe(200);
        expect(documentLoads).toBe(before.documentLoads + 1);
        expect(socketCount).toBe(before.socketCount + 1);
        const restoreThread = f.selection.threadId;
        const restoreRelease = deferred<void>();
        const oldAddress = new URL(page.url());
        oldAddress.searchParams.set('threadId', restoreThread);
        const currentAddress = page.url();
        await page.evaluate(
          ({ previous, current }) => {
            history.replaceState(history.state, '', previous);
            history.pushState(history.state, '', current);
          },
          { previous: oldAddress.href, current: currentAddress },
        );
        let restoreRequested = false;
        await page.route(
          (url) =>
            url.pathname === '/api/v1/d-entry/profile/switch' &&
            url.searchParams.get('targetThreadId') === restoreThread,
          async (route) => {
            restoreRequested = true;
            await restoreRelease.promise;
            await route.continue();
          },
          { times: 1 },
        );
        const selectEmployee = async (employeeInstanceId: string) => {
          await workbench
            .locator('[data-row-key="workspace:' + employeeInstanceId + '"]')
            .click();
          await page.waitForURL(
            (url) =>
              url.searchParams.get('employeeInstanceId') === employeeInstanceId,
            { waitUntil: 'commit' },
          );
        };
        try {
          await page.goBack({ waitUntil: 'commit' });
          await expect.poll(() => restoreRequested).toBe(true);
          await selectEmployee(next.employeeInstanceId);
          await selectEmployee(f.selection.employeeInstanceId);
          expect(await editor.innerText()).toBe('另一条会话的原生草稿');
        } finally {
          restoreRelease.resolve();
        }
        await expect.poll(() => editor.innerText()).toBe('未发送的原生草稿');
        await page.waitForURL(
          (url) => url.searchParams.get('threadId') === restoreThread,
          { waitUntil: 'commit', timeout: 5_000 },
        );
        expect(
          await workbench.locator('#app').getAttribute('data-fixture-document'),
        ).toBe(mark);
        expect(documentLoads).toBe(before.documentLoads + 1);
        expect(socketCount).toBe(before.socketCount + 1);
        await page.goto(
          f.origin + '/chatflow/4.0?' + new URLSearchParams(f.selection),
        );
        await editor.waitFor();
        const originalLoginScope = await workbench
          .locator('#app')
          .getAttribute('data-scope-id');
        await context.addCookies([
          { name: 'allrice_session', value: otherToken, url: f.origin },
        ]);
        await workbench
          .locator('[data-row-key="session:' + otherThread + '"]')
          .press('Enter');
        await page
          .getByRole('heading', { name: '暂时打不开这条对话' })
          .waitFor();
        await expect.poll(() => page.locator('iframe').count()).toBe(0);
        expect(f.pageSignals.get(originalLoginScope!)?.aborted).toBe(true);
        await context.addCookies([
          { name: 'allrice_session', value: sessionToken, url: f.origin },
        ]);
        await page.goto(
          f.origin + '/chatflow/4.0?' + new URLSearchParams(f.selection),
        );
        await editor.waitFor();
        await workbench
          .locator('[data-row-key="session:' + otherThread + '"]')
          .press('Enter');
        await page.waitForURL(
          (url) => url.searchParams.get('threadId') === otherThread,
        );
        revokeOther!.abort();
        await expect.poll(() => page.locator('iframe:visible').count()).toBe(0);
      }
      await cdp.detach();
      await context.close();
      return;
    }
    expect(browserBootstrapReads).toBe(0);
    expect(socketCount).toBe(1);
    const bootstrapDownload = traffic.find(
      ({ kind }) => kind === 'public-bootstrap',
    );
    const applicationDownload = traffic.find(
      ({ kind }) => kind === 'public-application',
    );
    expect(earlyUrls).toHaveLength(2);
    expect(applicationDownload?.start).toBeLessThan(bootstrapDownload!.end!);
    expect(
      traffic.filter(({ kind }) => kind === 'public-bootstrap'),
    ).toHaveLength(1);
    expect(
      traffic.filter(({ kind }) => kind === 'public-application'),
    ).toHaveLength(1);
    console.info(
      'HOT_NATIVE_BENCHMARK ' +
        JSON.stringify({
          browser: browser.version(),
          publicDelayMs: 180,
          firstRpcMs: Math.round(firstRpc! - started),
          editableMs: Math.round(performance.now() - started),
          traffic: traffic.map(({ kind, start, end }) => ({
            kind,
            startMs: Math.round(start - started),
            endMs: typeof end === 'number' ? Math.round(end - started) : null,
          })),
        }),
    );
    const nativeSession = () =>
      editor.evaluate((node) =>
        node
          .closest('[data-conversation-session]')
          ?.getAttribute('data-conversation-session'),
      );
    if (outerCreate) {
      const firstThread = f.selection.threadId;
      const firstReply = workbench.getByText('隔离会话的首条回复', {
        exact: true,
      });
      await expect.poll(nativeSession).toBe('root');
      await editor.fill('你好');
      await editor.press('Enter');
      await expect
        .poll(() => promptReplies)
        .toMatchObject([
          { status: 200, result: { ok: true, value: { accepted: true } } },
        ]);
      await page.reload();
      try {
        await firstReply.waitFor({ timeout: 10_000 });
      } catch (cause) {
        throw Error(
          JSON.stringify({
            errors,
            firstItems,
            displayed: await nativeSession(),
          }),
          {
            cause,
          },
        );
      }
      await expect.poll(nativeSession).toBe('root');

      await workbench
        .locator('[data-presented-files-row]')
        .getByRole('button', { name: /hello-word\.md/ })
        .first()
        .click();
      await workbench.getByText('归档后的原始文档', { exact: true }).waitFor();
      expect(
        await workbench
          .getByText(
            /无法读取主机桌面信息|Could not read the Host desktop information/,
          )
          .count(),
      ).toBe(0);
      await closeWorkbenchPane('root', 'hello-word.md');
      const detail = workbench.getByRole('button', {
        name: '查看详情',
        exact: true,
      });
      try {
        await detail.first().click();
        await workbench
          .locator('[data-document-preview-loading]')
          .getByRole('status', { name: '正在读取交付成果…' })
          .waitFor();
      } finally {
        releaseDetailLookup.resolve();
      }
      await workbench.getByText('该次交付固定版本', { exact: true }).waitFor();
      await closeWorkbenchPane('root', '交付成果');
      expect(deliveryReads).toBe(2);
      await detail.last().click();
      await workbench
        .getByText('文件尚未归档到交付成果。', { exact: true })
        .waitFor();
      expect(deliveryReads).toBe(2);
      await closeWorkbenchPane('root', '交付成果');

      const mark = randomUUID();
      await workbench.locator('#app').evaluate((node, value) => {
        node.dataset.fixtureDocument = value;
      }, mark);
      const before = { documentLoads, socketCount };
      const initialProofs = switchProofRequests;
      const initialRegistrations = f.registerRoot.mock.calls.length;
      expectedNativeId = outerNativeId;
      await workbench
        .getByRole('button', {
          name: '和 Fixture employee 开新会话',
          exact: true,
        })
        .click();
      await page.waitForURL(
        (url) => url.searchParams.get('threadId') === otherThread,
        { timeout: 20_000 },
      );
      await expect.poll(nativeSession).toBe(outerNativeId);
      expect(f.registerRoot).toHaveBeenCalledTimes(initialRegistrations + 1);
      expect(switchProofRequests).toBe(initialProofs);
      expect(await editor.textContent()).toBe('');
      expect(await firstReply.count()).toBe(0);
      for (const [thread, nativeId] of [
        [firstThread, 'root'],
        [otherThread, outerNativeId],
        [firstThread, 'root'],
      ]) {
        await workbench
          .locator('[data-row-key="session:' + thread + '"]')
          .click();
        await page.waitForURL(
          (url) => url.searchParams.get('threadId') === thread,
        );
        await expect.poll(nativeSession).toBe(nativeId);
        if (thread === firstThread)
          await firstReply.waitFor({ timeout: 10_000 });
        else expect(await firstReply.count()).toBe(0);
      }
      expect({ documentLoads, socketCount }).toEqual(before);
      expect(
        await workbench.locator('#app').getAttribute('data-fixture-document'),
      ).toBe(mark);

      expectedNativeId = createdNativeId;
    }
    if (nativeCreate) {
      let oldOpeningStarted = false;
      let oldOpeningReleased = false;
      if (holdOldOpening) {
        f.host.catalog.beforeFollow = async ({ address }, signal) => {
          if (
            oldOpeningStarted ||
            address.kind !== 'session' ||
            address.sessionId !== createdNativeId
          )
            return;
          oldOpeningStarted = true;
          if (!signal.aborted)
            await new Promise<void>((resolve) => {
              signal.addEventListener('abort', () => resolve(), { once: true });
            });
          oldOpeningReleased = true;
        };
      }
      const mark = randomUUID();
      const frame = page.locator('iframe');
      const initialSockets = socketCount;
      const initialDocuments = documentLoads;
      const initialRegistrations = f.registerRoot.mock.calls.length;
      await frame.evaluate((node, mark) => {
        node.dataset.fixtureIdentity = mark;
      }, mark);
      await workbench.locator('#app').evaluate((node, mark) => {
        node.dataset.fixtureDocument = mark;
      }, mark);
      if (createAfterSwitch) {
        await workbench
          .locator('[data-row-key="session:' + otherThread + '"]')
          .click();
        await page.waitForURL(
          (url) => url.searchParams.get('threadId') === otherThread,
        );
        await editor.fill('切换后保留的草稿', { timeout: 15_000 });
        if (sidebarCreate) {
          expect(
            await workbench
              .locator(`[data-row-key="session:${otherThread}"]`)
              .getAttribute('aria-selected'),
          ).toBe('true');
          expect(
            await editor.evaluate((node) =>
              node
                .closest('[data-conversation-session]')
                ?.getAttribute('data-conversation-session'),
            ),
          ).toBe('root-' + otherThread);
        }
      }
      const platform = await editor.evaluate(
        (node) => node.ownerDocument.defaultView!.navigator.platform,
      );
      if (scenario === 'native-create-linux')
        expect(platform).toBe('Linux x86_64');
      const chord = /darwin|mac|iphone|ipad/iu.test(platform)
        ? 'Meta+Alt+N'
        : /win/iu.test(platform)
          ? 'Control+Alt+N'
          : 'Control+Shift+Period';
      const proofsBeforeCreate = switchProofRequests;
      if (sidebarCreate) expect(proofsBeforeCreate).toBeGreaterThan(0);
      try {
        if (createAfterSwitch && !sidebarCreate) {
          await workbench.locator('#app').evaluate((node) => {
            window.addEventListener('message', (event) => {
              if (
                event.source === parent &&
                event.data?.type === 'allrice:d-entry:thread-switch-prepare'
              )
                node.dataset.fixturePreparing = 'yes';
            });
          });
          holdCreatedResponse = true;
        }
        if (sidebarCreate) {
          // The first switch proved its new scope. The same-scope create
          // must open even if a redundant second handoff cannot complete.
          await page.evaluate(() => {
            document.documentElement.dataset.fixtureHoldSecondSwitch = 'yes';
          });
          await workbench
            .getByRole('button', {
              name: '和 Fixture employee 开新会话',
              exact: true,
            })
            .click();
        } else await editor.press(chord, { timeout: 10_000 });
        if (createAfterSwitch && !sidebarCreate) {
          try {
            await createdResponse.promise;
            const before = switchProofRequests;
            await workbench
              .locator('[data-row-key="session:' + f.selection.threadId + '"]')
              .click();
            await workbench
              .locator('#app[data-fixture-preparing="yes"]')
              .waitFor();
            expect(switchProofRequests).toBe(before);
          } finally {
            deliverCreatedResponse.resolve();
          }
          await page.waitForURL(
            (url) => url.searchParams.get('threadId') === f.selection.threadId,
          );
          await workbench
            .locator('[data-row-key="session:' + createdThread + '"]')
            .click();
        }
        await expect
          .poll(() => unary.includes('session/create'), { timeout: 15_000 })
          .toBe(true);
        if (holdOldOpening) {
          await expect.poll(() => oldOpeningStarted).toBe(true);
          await page
            .locator('html[data-fixture-held-native-selection="yes"]')
            .waitFor({ state: 'attached', timeout: 5_000 });
          expect(oldOpeningReleased).toBe(false);
          expect(new URL(page.url()).searchParams.get('threadId')).toBe(
            f.selection.threadId,
          );
          const originalScope = lastScopeId;
          await page.evaluate((threadId) => {
            const original = location.href;
            const target = new URL(original);
            target.searchParams.set('threadId', threadId);
            history.replaceState(history.state, '', target);
            history.pushState(history.state, '', original);
            history.back();
          }, createdThread);
          await expect.poll(() => lastScopeId).not.toBe(originalScope);
        }
        await page.waitForURL(
          (url) => url.searchParams.get('threadId') === createdThread,
          { timeout: 20_000 },
        );
        if (sidebarCreate) expect(switchProofRequests).toBe(proofsBeforeCreate);
      } catch (error) {
        deliverCreatedResponse.resolve();
        throw new Error(
          JSON.stringify({
            platform,
            chord,
            registered,
            createReplies,
            unary,
            errors,
            nativeSessions: await workbench
              .locator('[data-row-key^="session:"]')
              .evaluateAll((nodes) =>
                nodes.map((node) => node.getAttribute('data-row-key')),
              ),
            text: (
              await workbench
                .locator('body')
                .innerText({ timeout: 1_000 })
                .catch(() => '')
            ).slice(0, 450),
          }),
          { cause: error },
        );
      } finally {
        if (sidebarCreate)
          await page.evaluate(() => {
            delete document.documentElement.dataset.fixtureHoldSecondSwitch;
          });
      }
      const row = workbench.locator(
        '[data-row-key="session:' + createdThread + '"]',
      );
      await row.waitFor({ timeout: 15_000 });
      if (sidebarCreate)
        await row.and(workbench.locator('[aria-selected="true"]')).waitFor();
      await expect
        .poll(
          () =>
            editor.evaluate((node) =>
              node
                .closest('[data-conversation-session]')
                ?.getAttribute('data-conversation-session'),
            ),
          { timeout: 10_000 },
        )
        .toBe(createdNativeId);
      await expect
        .poll(() => followed.has(createdNativeId + '/' + lastScopeId))
        .toBe(true);
      if (holdOldOpening) expect(oldOpeningReleased).toBe(true);
      const draft = '原生新会话草稿';
      await editor.fill(draft, { timeout: 15_000 });
      const draftPrefix =
        'allrice:d-entry:conversation:v1:' +
        [
          f.identity.organizationId,
          f.identity.personId,
          f.identity.workspaceId,
          f.identity.employeeInstanceId,
        ].join('/') +
        '/';
      await expect
        .poll(
          () =>
            page.evaluate(
              (key) => localStorage.getItem(key),
              draftPrefix +
                createdThread +
                '/dsh.conversation.' +
                createdNativeId,
            ),
          { timeout: 10_000 },
        )
        .toContain(draft);
      expect(
        await page.evaluate(
          (key) => localStorage.getItem(key),
          draftPrefix +
            f.selection.threadId +
            '/dsh.conversation.' +
            createdNativeId,
        ),
      ).toBeNull();
      expect(await editor.isEditable()).toBe(true);
      expect(await frame.getAttribute('data-fixture-identity')).toBe(mark);
      expect(
        await workbench.locator('#app').getAttribute('data-fixture-document'),
      ).toBe(mark);
      expect(documentLoads).toBe(initialDocuments);
      expect(socketCount).toBe(initialSockets);
      if (createAfterSwitch) {
        await workbench
          .locator('[data-row-key="session:' + f.selection.threadId + '"]')
          .click();
        await page.waitForURL(
          (url) => url.searchParams.get('threadId') === f.selection.threadId,
        );
        await workbench
          .locator('[data-row-key="session:' + createdThread + '"]')
          .click();
        await page.waitForURL(
          (url) => url.searchParams.get('threadId') === createdThread,
        );
        await expect.poll(() => editor.textContent()).toBe(draft);
        expect(documentLoads).toBe(1);
        expect(socketCount).toBe(initialSockets);
        expect(
          await workbench.locator('#app').getAttribute('data-fixture-document'),
        ).toBe(mark);
      }
      expect(f.registerRoot).toHaveBeenCalledTimes(initialRegistrations + 1);
      await checkR3SelectedRoot(createdNativeId, createdThread);
      if (outerCreate) {
        await workbench
          .locator('[data-row-key="session:' + f.selection.threadId + '"]')
          .click();
        await page.waitForURL(
          (url) => url.searchParams.get('threadId') === f.selection.threadId,
        );
        await expect.poll(nativeSession).toBe('root');

        // Reopening the second thread must win over rc.2's saved first
        // selection, even though both roots are in the catalog.
        const secondUrl = new URL(page.url());
        secondUrl.searchParams.set('threadId', otherThread);
        await page.goto(secondUrl.href);
        expect(
          await workbench
            .locator('#app')
            .getAttribute('data-native-session-id'),
        ).toBe(outerNativeId);
        await expect
          .poll(nativeSession, { timeout: 10_000 })
          .toBe(outerNativeId);
        expect(
          await workbench
            .getByText('隔离会话的首条回复', { exact: true })
            .count(),
        ).toBe(0);
      }
      await context.close();
      return;
    }
    await expect
      .poll(() => firstItems)
      .toEqual(
        expect.arrayContaining([
          'session/control:baseline',
          'session/follow:snapshot',
        ]),
      );
    expect(startupReplies.get('session/list')).toMatchObject({
      ok: true,
      value: {
        items: expect.arrayContaining([
          expect.objectContaining({ sessionId: 'root', blank: true }),
        ]),
      },
    });
    await expect
      .poll(() => startupReplies.get('dynamicCordisRunner/inventory'))
      .toMatchObject({
        ok: true,
        value: [
          {
            pluginId,
            agentId: 'other',
            packages: [{ packageId, name: 'Fixture Cordis package' }],
          },
        ],
      });
    await expect
      .poll(() => startupReplies.get('dynamicCordisRunner/syncInspectManifest'))
      .toEqual({ ok: true, value: null });
    expect(unary).not.toContain('session/prompt');

    const refused = {
      ok: false,
      reason: 'rejected',
      message: 'Synthetic decision',
    };
    const blockedArgs = {
      runHostHalf: {
        agentId: 'other',
        pluginId,
        packageId,
        mode: 'run',
        requestId: null,
        approveFutureVersions: false,
      },
      resolveRequestRun: { requestId: 'fixture-request', resolution: refused },
      settleUserRun: { agentId: 'other', pluginId, resolution: refused },
    };
    if (!lastScopeId) throw Error('Missing fixture page carrier');
    for (const method of blockedMethods) {
      const endpoint = `dynamicCordisRunner/${method}`;
      const response = await page.request.post(
        `${f.origin}/api/v1/d-entry/native-rpc`,
        {
          data: {
            selection: f.selection,
            scopeId: lastScopeId,
            rpcId: randomUUID(),
            endpoint,
            payload: { args: blockedArgs[method] },
          },
        },
      );
      expect(unary).toContain(endpoint);
      expect(await response.json()).toMatchObject({
        result: {
          ok: false,
          error: {
            code: 'remote-access/denied',
            details: { action: endpoint, reason: 'plugin-management' },
          },
        },
      });
    }
    for (const handler of blockedHandlers)
      expect(handler).not.toHaveBeenCalled();
    expect(unary).not.toContain('session/prompt');
    if (scenario === 'attached') {
      const dock = workbench.locator(
        '[data-sidebar-right-session="root"][data-sidebar-right-panel]',
      );
      // rc.2 keeps the corner on blank sessions while omitting title actions.
      // Closing the guide's sole replacement collapses the original Dock again.
      const openAbilities = async () => {
        await workbench
          .locator('[data-conversation-header-corner]')
          .getByRole('button', { name: /^(打开右侧边栏|Open right sidebar)$/ })
          .click({ timeout: 5000 });
        await dock
          .getByRole('button', { name: /^能力\s*打开这位员工的业务工作台$/ })
          .click({ timeout: 5000 });
      };
      const panel = dock.getByRole('region', {
        name: 'Fixture employee · 能力',
      });
      const closeAbilityTab = () =>
        dock
          .getByRole('tab', { name: /能力/ })
          .getByRole('button', { name: /^(关闭|Close)$/ })
          .click();
      try {
        expect(
          await workbench.locator('html').evaluate(() => innerWidth),
        ).toBeGreaterThan(760);
        expect(
          await workbench.locator('[aria-label="工作台入口"]').count(),
        ).toBe(0);
        expect(reads).toHaveLength(0);
        await openAbilities();
        await expect.poll(() => reads.length).toBe(1);
        await closeAbilityTab();
        await workbench.locator('html[data-skill-read-aborted]').waitFor();
        await panel.waitFor({ state: 'hidden' });

        await openAbilities();
        await panel.getByText('技能读取失败，请重试。').waitFor();
        expect(
          await panel.getByRole('button', { name: '翻译校对' }).count(),
        ).toBe(0);
        await panel.getByRole('button', { name: '重试', exact: true }).click();
        await panel
          .getByRole('button', { name: '翻译校对', exact: true })
          .click();
        await panel
          .getByText('translation-review.zip', { exact: true })
          .waitFor();
        await panel.getByText('v0.3.0', { exact: true }).waitFor();
        expect(
          await panel
            .getByRole('button', { name: /添加|更新|卸载|开始工作/ })
            .count(),
        ).toBe(0);
        await panel
          .getByRole('button', { name: '返回能力列表', exact: true })
          .click();
        late.resolve();
        await workbench.locator('html[data-late-skill-read]').waitFor();
        await panel
          .getByRole('button', { name: '翻译校对', exact: true })
          .waitFor();
        expect(await panel.getByText('已关闭访次的技能').count()).toBe(0);
        expect(
          await panel.getByRole('button', { name: '添加技能' }).count(),
        ).toBe(0);
        expect(await panel.getByText('品牌自媒体').count()).toBe(0);
        await closeAbilityTab();
        expect((await editor.innerText()).trim()).toBe('未发送的原生草稿');
        expect(unary).not.toContain('session/prompt');
        expect(reads).toEqual(
          Array.from({ length: 3 }, () => ({
            method: 'GET',
            path: skillsPath,
            workspace: f.identity.workspaceId,
            thread: f.selection.threadId,
            expectedViewer: f.identity.personId,
            organization: f.identity.organizationId,
            workspaceHeader: f.identity.workspaceId,
          })),
        );
        await editor.fill('');
        await useMaterial('root', f.selection.threadId!);
      } catch (error) {
        const state = await workbench.locator('html').evaluate(() => ({
          viewportWidth: innerWidth,
          toolbar: Boolean(document.querySelector('[aria-label="工作台入口"]')),
          corner: document
            .querySelector('[data-sidebar-right-expand]')
            ?.getAttribute('aria-label'),
          dock: document
            .querySelector('[data-sidebar-right-panel]')
            ?.getAttribute('data-sidebar-right-panel'),
          tabs: [
            ...document.querySelectorAll(
              '[data-sidebar-right-panel] [role="tab"]',
            ),
          ].map((tab) => tab.textContent),
        }));
        throw Error(JSON.stringify({ state, reads: reads.length, errors }), {
          cause: error,
        });
      } finally {
        late.resolve();
      }
    }
    if (!warmRefresh)
      await page.evaluate(async () => {
        const finish: unknown = Reflect.get(window, 'finishCarrier');
        if (typeof finish !== 'function')
          throw Error('Fixture carrier unavailable');
        await finish();
      });

    const downloaded = () =>
      traffic.filter(({ kind }) => kind.startsWith('public-'));
    expect(downloaded()).toHaveLength(2);
    expect(scopedBundleReads).toBe(0);
    const refreshCdp = await context.newCDPSession(page);
    await refreshCdp.send('Network.enable');
    await refreshCdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 400,
      downloadThroughput: 1_250_000,
      uploadThroughput: 1_250_000,
    });
    const refreshedAt = performance.now();
    await page.reload({ waitUntil: 'commit' });
    await editor.fill('刷新后的原生编辑器', { timeout: 15_000 });
    const cached = await workbench.locator('#app').evaluate(
      (_, url) =>
        performance
          .getEntriesByName(url)
          .filter(
            (entry): entry is PerformanceResourceTiming =>
              entry instanceof PerformanceResourceTiming,
          )
          .map(({ transferSize, decodedBodySize }) => ({
            transferSize,
            decodedBodySize,
          })),
      f.origin + applicationPath,
    );
    expect(cached).toEqual([
      { transferSize: 0, decodedBodySize: expect.any(Number) },
    ]);
    expect(cached[0]!.decodedBodySize).toBeGreaterThan(1_000_000);
    expect(
      downloaded()
        .map(({ kind }) => kind)
        .sort(),
    ).toEqual(['public-application', 'public-bootstrap']);
    expect(scopedBundleReads).toBe(0);
    expect(browserBootstrapReads).toBe(0);
    expect(socketCount).toBe(2);
    const timings = () => ({
      navigation: performance.getEntriesByType('navigation').map((entry) => {
        const timing = entry as PerformanceNavigationTiming;
        return [timing.responseStart, timing.responseEnd];
      }),
      reads: performance.getEntriesByType('resource').map((entry) => {
        const timing = entry as PerformanceResourceTiming;
        const url = new URL(timing.name);
        return [
          url.pathname,
          Math.round(timing.startTime),
          Math.round(timing.responseStart),
          Math.round(timing.responseEnd),
          timing.transferSize,
        ];
      }),
    });
    console.info(
      'SEALED_PROFILE_REFRESH_WATERFALL ' +
        JSON.stringify({
          shell: await page.evaluate(timings),
          workbench: await workbench.locator('#app').evaluate(timings),
        }),
    );
    if (warmRefresh) {
      expect(parentAssetWarms).toBeGreaterThan(0);
      expect(
        (await page.evaluate(timings)).reads.map(([path]) => path),
      ).not.toContain('/api/v1/d-entry/native-prewarm');
    }
    console.info(
      'SEALED_PROFILE_REFRESH ' +
        JSON.stringify({
          browser: browser.version(),
          networkLatencyMs: 400,
          sealedBundleRequests: downloaded().length - 2,
          scopedBundleRequests: scopedBundleReads,
          applicationTransferBytes: cached[0]!.transferSize,
          sealedApplicationRevision: graph.batches.find(
            ({ phase }) => phase === 'application',
          )!.rev,
          liveApplicationRevision: application.rev,
          editableMs: Math.round(performance.now() - refreshedAt),
        }),
    );
    if (warmRefresh) {
      const proofAttempts = f.confirmVerifiedEditor.mock.calls.length;
      f.confirmVerifiedEditor.mockResolvedValueOnce(undefined);
      await page.reload({ waitUntil: 'commit' });
      await editor.fill('热校验拒绝后由原预热入口打开', { timeout: 15_000 });
      expect(f.confirmVerifiedEditor).toHaveBeenCalledTimes(proofAttempts + 1);
      expect(
        (await page.evaluate(timings)).reads.filter(
          ([path]) => path === '/api/v1/d-entry/native-prewarm',
        ),
      ).toHaveLength(1);
      if (refreshBenchmark) {
        await refreshCdp.detach();
        for (let sample = 1; sample <= 3; sample++) {
          for (const cache of ['cold', 'warm'] as const) {
            const cdp = await context.newCDPSession(page);
            await cdp.send('Network.enable');
            await cdp.send('Network.emulateNetworkConditions', {
              offline: false,
              latency: 400,
              downloadThroughput: 1_250_000,
              uploadThroughput: 1_250_000,
            });
            if (cache === 'cold') await cdp.send('Network.clearBrowserCache');
            await recordRefreshWaterfall(page, editor, cdp, sample, cache);
          }
        }
      }
      const releaseOpen = deferred();
      let openingPrincipal = false;
      const acquire = vi.mocked(f.owner.acquirePrincipal);
      const openPrincipal = acquire.getMockImplementation()!;
      acquire.mockImplementationOnce((...args) => {
        const activity = openPrincipal(...args);
        return {
          ...activity,
          async run(signal) {
            openingPrincipal = true;
            await releaseOpen.promise;
            return activity.run(signal);
          },
        };
      });
      await page.addInitScript((asset) => {
        if (window !== parent) return;
        const original = window.fetch.bind(window);
        window.fetch = (input, options) => {
          const signal = options?.signal;
          if (input !== asset || !signal || options?.credentials !== 'omit')
            return original(input, options);
          document.documentElement.dataset.warmAsset = 'pending';
          return new Promise<Response>((_, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                document.documentElement.dataset.warmAsset = 'aborted';
                reject(signal.reason);
              },
              { once: true },
            );
          });
        };
      }, applicationPath);
      try {
        await page.reload({ waitUntil: 'commit' });
        await page.locator('html[data-warm-asset="pending"]').waitFor();
        await expect.poll(() => openingPrincipal).toBe(true);
        await page
          .getByRole('button', { name: '取消等待', exact: true })
          .click();
        await page.locator('html[data-warm-asset="aborted"]').waitFor({
          timeout: 5_000,
        });
      } finally {
        releaseOpen.resolve();
      }
    }
    if (!warmRefresh)
      await page.evaluate(async () => {
        const finish: unknown = Reflect.get(window, 'finishCarrier');
        if (typeof finish !== 'function')
          throw Error('Fixture carrier unavailable');
        await finish();
      });

    await context.close();
  },
);

it.skipIf(!browserExecutable)(
  'joins the native page carrier in Chromium with the original browser Cookie',
  { timeout: 25_000 },
  async () => {
    const f = await fixture();
    f.web.on('request', (_, outgoing) => {
      outgoing.writeHead(200, { 'content-type': 'text/html' });
      outgoing.end('<!doctype html><title>Owned native carrier test</title>');
    });
    const require = createRequire(
      new URL(
        '../../../../packages/dsh-web-composition/package.json',
        import.meta.url,
      ),
    );
    const result: { outputFiles: { text: string }[] } =
      await require('esbuild').build({
        entryPoints: ['apps/web/lib/d-entry/page-carrier.ts'],
        bundle: true,
        platform: 'browser',
        format: 'iife',
        globalName: 'DEntryCarrier',
        write: false,
      });
    const browser = await chromium.launch({
      executablePath: browserExecutable,
    });
    closes.push(() => browser.close());
    const context = await browser.newContext();
    await context.addCookies([
      { name: 'allrice_session', value: sessionToken, url: f.origin },
    ]);
    const page = await context.newPage();
    await page.goto(f.origin);
    await page.addScriptTag({ content: result.outputFiles[0]!.text });
    const receipt = await page.evaluate(
      async ({ identity, selection }) => {
        const { openNativePageCarrier } = (
          window as unknown as {
            DEntryCarrier: {
              openNativePageCarrier(
                original: typeof identity,
                selectors: typeof selection,
                revoked: () => void,
              ): {
                ready: Promise<ReturnType<typeof DEntryPageOpenedSchema.parse>>;
                close(): Promise<void>;
              };
            };
          }
        ).DEntryCarrier;
        let revoked = false;
        const carrier = openNativePageCarrier(identity, selection, () => {
          revoked = true;
        });
        const opened = await carrier.ready;
        await carrier.close();
        return { opened, revoked };
      },
      { identity: f.identity, selection: f.selection },
    );
    expect(receipt).toMatchObject({
      opened: {
        type: 'opened',
        scopeReference: { scopeId: expect.any(String) },
        bindingRef: f.owner.bindingRef,
      },
      revoked: false,
    });
    expect(
      await f
        .invoke(receipt.opened.scopeReference.scopeId)
        .then((value) => value.status),
    ).toBe(404);
    expect(f.owner.acquirePrincipal).toHaveBeenCalledTimes(2);
    expect(
      vi
        .mocked(f.owner.acquirePrincipal)
        .mock.calls.map(([, issue]) => issue.identity.threadId),
    ).toEqual(expect.arrayContaining([null, f.selection.threadId]));
    await context.close();
  },
);

it.skipIf(!browserExecutable)(
  'waits for the real document dispose before navigation and cancels a partial bundle on child pagehide',
  { timeout: 30_000 },
  async () => {
    const f = await fixture();
    const root = process.cwd();
    const require = createRequire(
      new URL(
        '../../../../packages/dsh-web-composition/package.json',
        import.meta.url,
      ),
    );
    const { employeeWebKernelOptions } = (await import(
      new URL(
        '../../../../packages/dsh-web-composition/build-web-entry.mjs',
        import.meta.url,
      ).href
    )) as { employeeWebKernelOptions: { loader: Record<string, string> } };
    function bundle(resolveDir: string, source: string) {
      return require('esbuild')
        .build({
          ...employeeWebKernelOptions,
          stdin: { contents: source, resolveDir, loader: 'tsx' },
          format: 'esm',
          write: false,
          outdir: '/page-close-test',
          jsx: 'automatic',
          loader: Object.fromEntries(
            Object.keys(employeeWebKernelOptions.loader!).map((key) => [
              key,
              'dataurl',
            ]),
          ),
        })
        .then(
          (result: { outputFiles: { path: string; text: string }[] }) =>
            result.outputFiles.find((file) => file.path.endsWith('.js'))!.text,
        );
    }
    const [outer, child] = await Promise.all([
      bundle(
        join(root, 'apps/web'),
        `
        import { createRoot } from 'react-dom/client';
        import { EmployeeNativePage } from './app/chatflow/4.0/employee-native-page';
        const root = createRoot(document.getElementById('root'));
        window.updateEmployeeQuery = (query) => root.render(<EmployeeNativePage query={query} />);
        window.updateEmployeeQuery(location.search.slice(1));
      `,
      ),
      bundle(
        join(root, 'packages/dsh-web-composition'),
        `
        import { AppWebEntry } from '@deepseek-ai/dsh-client-web';
        const dispose = AppWebEntry.prototype.dispose;
        const gate = Promise.withResolvers();
        window.releaseDispose = gate.resolve;
        AppWebEntry.prototype.dispose = async function () {
          document.body.dataset.dispose = 'waiting';
          const shouldFail = document.body.dataset.autoDispose ? false : await gate.promise;
          await dispose.call(this);
          if (shouldFail) throw Error('Dispose outcome unknown');
        };
        await import('./src/employee-product-entry');
      `,
      ),
    ]);
    let transfer = deferred<ServerResponse>();
    let cancelled = deferred<void>();
    let firstScript = deferred<ServerResponse>();
    let firstStyle = deferred<ServerResponse>();
    let initialScriptClose = deferred<void>();
    let initialStyleClose = deferred<void>();
    let earlyTransfer = deferred<ServerResponse>();
    let earlyClose = deferred<void>();
    const heldPublicUrl =
      '/_next/static/dsh-profile/' +
      '1'.repeat(64) +
      '/bundles/' +
      '2'.repeat(64) +
      '.js';
    let startup:
      | 'style'
      | 'entry'
      | 'pending-elements'
      | 'document'
      | 'redirect'
      | 'claimed-sync'
      | 'draft-storage'
      | 'draft-key-collision'
      | 'claimed-async'
      | undefined;
    const directoryQueries: string[] = [];
    const bootstrapScopes: string[] = [];
    const knownScopes = new Map<string, string>();
    const graph = DEntryProfileGraphSchema.parse({
      rev: 'test-graph',
      release: { version: '0.2.1-rc.2' },
      entries: [{ id: 'held', url: 'plugins/??held', rev: 'held-entry' }],
      batches: [
        {
          phase: 'bootstrap',
          url: 'plugins/??held-batch',
          rev: 'held-batch',
          entries: ['held'],
        },
      ],
    });
    f.web.on('request', (request, response) => {
      const url = new URL(request.url!, f.origin);
      const send = (type: string, body: string) =>
        response.writeHead(200, { 'Content-Type': type }).end(body);
      if (url.pathname === '/outer.js')
        return send('application/javascript', outer);
      if (url.pathname === '/child.js')
        return send('application/javascript', child);
      if (url.pathname === heldPublicUrl) {
        expect(request.headers.cookie).toBeUndefined();
        response.once('close', () => earlyClose.resolve());
        response.writeHead(200, { 'content-type': 'text/javascript' });
        response.write('/* suspended early bootstrap */');
        earlyTransfer.resolve(response);
        return;
      }
      if (url.pathname === '/first.js') {
        if (startup === 'entry') return response.writeHead(503).end();
        response.once('close', () => initialScriptClose.resolve());
        response.writeHead(200, { 'content-type': 'application/javascript' });
        response.write('/* the managed module has not loaded */\n');
        firstScript.resolve(response);
        return;
      }
      if (url.pathname === '/first.css') {
        response.once('close', () => initialStyleClose.resolve());
        firstStyle.resolve(response);
        return;
      }
      if (url.pathname === '/api/v1/d-entry/identity') {
        directoryQueries.push(url.searchParams.get('threadId')!);
        return send(
          'application/json',
          JSON.stringify({
            identity: f.selectionIdentity(Object.fromEntries(url.searchParams)),
          }),
        );
      }
      if (url.pathname === '/chatflow/4.0/document') {
        const scope = url.searchParams.get('scopeId')!;
        const thread = url.searchParams.get('threadId')!;
        knownScopes.set(scope, thread);
        const mode = thread === f.selection.threadId ? startup : undefined;
        if (mode === 'document')
          return response
            .writeHead(503, { 'content-type': 'application/json' })
            .end('{}');
        if (mode === 'redirect')
          return response
            .writeHead(307, {
              location:
                '/chatflow/4.0/document/' + scope + '/proof/native/index.html',
            })
            .end();
        const fields = {
          'scope-id': scope,
          'thread-id': thread,
          'workspace-id': f.identity.workspaceId,
          'employee-instance-id': f.identity.employeeInstanceId,
          'organization-id': f.identity.organizationId,
          'viewer-id': f.identity.personId,
          'native-session-id':
            mode === 'draft-key-collision'
              ? 'contentWidth'
              : thread === f.selection.threadId
                ? 'root'
                : 'root-' + thread,
          'binding-ref': f.owner.bindingRef,
          'graph-rev': graph.rev,
        };
        const attributes = Object.entries(fields)
          .map(([key, value]) => `data-${key}="${value}"`)
          .join(' ');
        return send(
          'text/html',
          `<!doctype html><head><script data-scope-id="${scope}"${mode === 'pending-elements' ? ` data-public-startup-bundles='["${heldPublicUrl}"]'` : ''}>${initialDocumentLifecycle}</script>${mode === 'style' || mode === 'pending-elements' ? '<link rel="stylesheet" data-allrice-document-asset="style" href="/first.css">' : ''}</head><body ${mode === 'claimed-async' ? 'data-auto-dispose="1"' : ''}><div id="app" ${attributes}></div>${mode === 'claimed-sync' ? '<script>globalThis.__DSH_BOOT_READY__ = {};</script>' : mode === 'draft-storage' ? '<script>Object.defineProperty(Storage.prototype,"getItem",{value:Storage.prototype.getItem,writable:false,configurable:false})</script>' : ''}<script type="module" data-allrice-document-asset="entry" src="/${mode === 'style' || mode === 'entry' || mode === 'pending-elements' ? 'first' : 'child'}.js"></script></body>`,
        );
      }
      if (url.pathname.startsWith('/chatflow/4.0/document/'))
        return response
          .writeHead(503, { 'content-type': 'application/json' })
          .end('{}');
      if (url.pathname === '/api/v1/d-entry/profile/bootstrap') {
        bootstrapScopes.push(url.searchParams.get('scopeId')!);
        if (
          startup === 'claimed-async' &&
          knownScopes.get(url.searchParams.get('scopeId')!) ===
            f.selection.threadId
        )
          return response.writeHead(503).end();
        return send(
          'application/json',
          JSON.stringify({
            version: 1,
            scopeReference: { scopeId: url.searchParams.get('scopeId') },
            bindingRef: f.owner.bindingRef,
            graph,
            injections: [
              {
                kind: 'script-src',
                placement: 'head',
                src: graph.batches[0]!.url,
              },
            ],
          }),
        );
      }
      if (url.pathname === '/api/v1/d-entry/profile/assets') {
        const close = cancelled;
        response.once('close', () => close.resolve());
        response.writeHead(200, { 'Content-Type': 'application/javascript' });
        response.write('window.nativeLateRegistration = ');
        transfer.resolve(response);
        return;
      }
      // The next URL is enough to detect navigation. A second VM and launch
      // are outside this test's close boundary.
      if (url.pathname === '/chatflow/4.0')
        return send('text/html', '<!doctype html><p>Next selection</p>');
      return send(
        'text/html',
        '<!doctype html><div id="root"></div><script type="module" src="/outer.js"></script>',
      );
    });
    const browser = await chromium.launch({
      executablePath: browserExecutable,
    });
    closes.push(() => browser.close());
    const context = await browser.newContext();
    await context.addCookies([
      { name: 'allrice_session', value: sessionToken, url: f.origin },
    ]);
    const start = f.origin + '/old?' + new URLSearchParams(f.selection);
    const select = (page: Page, selection: typeof f.selection) =>
      page.evaluate(
        (query) =>
          (
            window as unknown as { updateEmployeeQuery(value: string): void }
          ).updateEmployeeQuery(query),
        new URLSearchParams(selection).toString(),
      );
    async function issued(page: Page, threadId: string, previous?: string) {
      let found: string | undefined;
      await expect
        .poll(async () => {
          const input = await page
            .locator('iframe')
            .evaluate(
              (node) => (node as HTMLIFrameElement).contentDocument?.URL,
            );
          if (!input) return false;
          const address = new URL(input, f.origin);
          const scope = address.searchParams.get('scopeId');
          if (
            address.searchParams.get('threadId') !== threadId ||
            !scope ||
            scope === previous
          )
            return false;
          found = scope;
          return (await f.invokeThread(scope, threadId)).status === 200;
        })
        .toBe(true);
      return found!;
    }
    async function finishLocal(
      frame: ReturnType<Page['frames']>[number],
      shouldFail: boolean,
    ) {
      await frame.evaluate(
        (fail) =>
          (
            window as unknown as { releaseDispose(fail: boolean): void }
          ).releaseDispose(fail),
        shouldFail,
      );
    }
    for (const scenario of [
      'navigate',
      'unknown',
      'synthetic-child-hide',
      'query',
      'query-unknown',
      'query-roundtrip',
    ] as const) {
      transfer = deferred<ServerResponse>();
      cancelled = deferred<void>();
      const page = await context.newPage();
      try {
        await page.goto(start);
        const blocked = await transfer.promise;
        expect(blocked.writableFinished).toBe(false);
        const frame = page
          .frames()
          .find((candidate) =>
            candidate.url().includes('/chatflow/4.0/document'),
          )!;
        const scopeId = new URL(frame.url()).searchParams.get('scopeId')!;
        expect((await f.invoke(scopeId)).status).toBe(200);
        const next = { ...f.selection, threadId: randomUUID() };
        f.registerThread(next.threadId);
        if (scenario.startsWith('query')) {
          await select(page, next);
        } else if (scenario === 'synthetic-child-hide') {
          await frame.evaluate(() =>
            window.dispatchEvent(new Event('pagehide')),
          );
          expect((await f.invoke(scopeId)).status).toBe(200);
          expect(blocked.destroyed).toBe(false);
          await page
            .locator('iframe')
            .evaluate((node: HTMLIFrameElement, scopeId) => {
              node.contentWindow!.postMessage(
                { type: 'allrice:d-entry:revoked', scopeId },
                location.origin,
              );
            }, scopeId);
        } else {
          await frame.evaluate(
            ({ scopeId, next }) =>
              parent.postMessage(
                { type: 'allrice:d-entry:navigate', scopeId, selection: next },
                location.origin,
              ),
            { scopeId, next },
          );
        }
        await cancelled.promise;
        expect(blocked.destroyed).toBe(true);
        expect(blocked.writableFinished).toBe(false);
        await frame.locator('body[data-dispose=waiting]').waitFor();
        expect((await f.invoke(scopeId)).status).toBe(404);
        expect(page.url()).toBe(start);
        expect(directoryQueries).not.toContain(next.threadId);
        expect(
          await frame.evaluate(() =>
            Object.hasOwn(window, 'nativeLateRegistration'),
          ),
        ).toBe(false);
        if (scenario === 'query-roundtrip') {
          await select(page, f.selection);
          transfer = deferred<ServerResponse>();
        }
        await finishLocal(
          frame,
          scenario === 'unknown' || scenario === 'query-unknown',
        );
        if (scenario === 'navigate')
          await page.waitForURL('**/chatflow/4.0?**');
        else if (scenario === 'query') {
          await issued(page, next.threadId, scopeId);
        } else if (scenario === 'query-roundtrip') {
          const fresh = await issued(page, f.selection.threadId, scopeId);
          await transfer.promise;
          const freshFrame = page
            .frames()
            .find((candidate) => candidate.url().includes(fresh))!;
          expect(directoryQueries).not.toContain(next.threadId);
          const final = { ...f.selection, threadId: randomUUID() };
          f.registerThread(final.threadId);
          await select(page, final);
          await finishLocal(freshFrame, false);
          await issued(page, final.threadId, fresh);
        } else if (scenario === 'unknown' || scenario === 'query-unknown') {
          await page.getByRole('alert').waitFor();
          expect(page.url()).toBe(start);
          expect(directoryQueries).not.toContain(next.threadId);
        }
      } finally {
        await page.close();
      }
    }
    for (const phase of [
      'style',
      'entry',
      'pending-elements',
      'document',
      'redirect',
      'claimed-sync',
      'draft-storage',
      'draft-key-collision',
      'claimed-async',
    ] as const) {
      startup = phase;
      firstScript = deferred<ServerResponse>();
      firstStyle = deferred<ServerResponse>();
      initialScriptClose = deferred();
      initialStyleClose = deferred();
      earlyTransfer = deferred();
      earlyClose = deferred();
      const page = await context.newPage();
      try {
        await page.goto(start, { waitUntil: 'commit' });
        const frameAddress = await page.locator('iframe').getAttribute('src');
        const scopeId = new URL(frameAddress!, f.origin).searchParams.get(
          'scopeId',
        )!;
        const next = { ...f.selection, threadId: randomUUID() };
        f.registerThread(next.threadId);
        if (phase === 'style' || phase === 'pending-elements') {
          const [script, style] = await Promise.all([
            firstScript.promise,
            firstStyle.promise,
          ]);
          expect(script.writableFinished).toBe(false);
          if (phase === 'style') style.writeHead(503).end();
          else {
            const early = await earlyTransfer.promise;
            // Resource requests can arrive before Playwright observes the
            // child document's navigation commit.
            await expect
              .poll(() =>
                page.frames().some((frame) => frame.url().includes(scopeId)),
              )
              .toBe(true);
            const child = page
              .frames()
              .find((frame) => frame.url().includes(scopeId));
            await child!.evaluate(() =>
              window.dispatchEvent(new Event('load')),
            );
            await select(page, next);
            await earlyClose.promise;
            expect(early.writableFinished).toBe(false);
          }
          await initialScriptClose.promise;
          expect(script.writableFinished).toBe(false);
          if (phase === 'pending-elements') {
            await initialStyleClose.promise;
            expect(style.writableFinished).toBe(false);
          }
        }
        if (phase !== 'pending-elements')
          await page.getByRole('alert').waitFor();
        await expect
          .poll(async () => (await f.invoke(scopeId)).status)
          .toBe(404);
        if (phase === 'draft-storage' || phase === 'draft-key-collision') {
          expect(bootstrapScopes).not.toContain(scopeId);
          const refused = page
            .frames()
            .find((frame) => frame.url().includes(scopeId));
          expect(
            await refused!.locator('textarea,[contenteditable=true]').count(),
          ).toBe(0);
        }
        if (phase !== 'pending-elements') await select(page, next);
        await issued(page, next.threadId, scopeId);
      } finally {
        await page.close();
      }
    }
    await context.close();
  },
);
