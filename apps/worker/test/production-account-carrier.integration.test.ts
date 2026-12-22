import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { EventEmitter, on, once } from 'node:events';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as PrincipalHost from '@allrice/d-entry-principal/host';
import { TYPERT_REMOTE as Principal } from '@allrice/d-entry-principal/remote';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import { mountFixtureSessionController } from './native-session-controller.fixture.js';
import type {
  SessionControlFrame,
  SessionFollowRequest,
  SessionRequestId,
  SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/types';
import LlmRuntime, {
  createUserMessage,
  LlmAdapter,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm';
import * as jsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import { pluginRecordOf, SessionStore } from '@deepseek-ai/dsh-session-store';
import { SessionLogOffset } from '@deepseek-ai/dsh-session';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import * as NativeTools from '@deepseek-ai/dsh-tool-registry-native';
import {
  ACCOUNT_OPENAI_SOL_HIGH,
  dEntryMemberCancelRecord,
  accountMuxSeatStream,
  accountMuxStreamLimit,
  dEntryEmployeeAgentPresetId,
  sameDEntryAccountHost,
  type DEntryAccountHostKey,
  type DEntryAccountWorkbenchRoot,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import {
  accountPublicationClaimMaxMs,
  authenticateSession,
  claimDEntryEmployeeSessionRoot,
  createChatSession,
  createDEntryAccountHostStore,
  createDEntryCutoverGateStore,
  createDEntryTaskQueue,
  finishDEntryA2Write,
  recordDEntryA2Write,
  createEmployeeInstance,
  createSession,
  DataAccessError,
  DEntryAccountModelPolicyBusy,
  DEntryAccountPublicationStale,
  dEntryReleasePolicyKey,
  lockDEntryAccountModelSelection,
  pinDEntryEmployeeSession,
  publishDEntryAccountOutput,
  readDEntryDelegationTeam,
  readDEntryEmployeeSessionOrigin,
  readDEntryAccountDirectory,
  readContentPrincipal,
  requireDEntryNativeIdentity,
  waitForDEntryAccountRead,
  withDatabaseShortRead,
  withContentPrincipalReadSnapshot,
} from '@allrice/database';
import { readDEntryTeamAccess } from '@allrice/database/team-task-plugin';
import { changeTeamTaskPlugin } from '../../../packages/database/src/team-task-plugin.fixture.ts';
import { expect, it, vi } from 'vitest';
import type {
  DEntryPageNativeCall,
  DEntryPageNativeResult,
} from '@allrice/d-entry-principal/types';
import {
  RemoteSnapshotStream,
  RemoteStream,
  RemoteStreamCarrierError,
} from '@deepseek-ai/dsh-api-gateway/client';
import { parseRemoteStreamServerMessage } from '@deepseek-ai/dsh-api-gateway/stream-protocol';
import { SessionId } from '@deepseek-ai/dsh-session';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import { chromium } from 'playwright-core';
import { WebSocket } from 'ws';
import * as database from '../../../packages/database/src/core/client.ts';
import * as authority from '../../../packages/database/src/d-entry-authority.ts';
import { createRuntimeFixtureDatabase } from '../../../packages/database/src/runtime.fixture.ts';
import { createRunAuthorityFixture } from '../../../packages/database/src/run-authority.fixture.ts';
import {
  closeServer,
  listen,
} from '../../../packages/model-gateway/src/gateway.fixture.js';
import {
  hostFixture,
  summary,
} from '../../../packages/d-entry-principal/test/host-fixture.js';
import { deferred } from '../src/d-entry/native-entry.fixture.js';
import * as profile from '../src/d-entry/released-profile.js';
import { createDEntryAccountWorkbenchHandlers } from '../src/d-entry/account-workbench-http.js';
import { createStageAAccountWorkbenchOwner } from '../src/d-entry/account-workbench-owner.js';
import type { BusinessTransaction } from '../src/person-vm/production-dentry-business.js';
import { createAccountTaskObserver } from '../src/native-web/account-task-observer.js';
import {
  readAccountNativeInbox,
  nativeInboxFacts,
  type NativeInboxLookup,
} from '../src/native-web/account-capabilities/native-proof.js';
import { createEmployeeTaskDispatcher } from '../src/native-web/employee-task-queue.js';
import { createProductionAccountCarrier } from '../src/native-web/production-account-carrier.js';
import { createDEntryNativeGateway } from '../../web/server/d-entry-native.mjs';
import {
  accountFramePrefix,
  type AccountBootstrap,
} from '../../web/lib/d-entry/account-workbench-wire.js';
import { startInstalledProfile } from '../../../packages/dsh-web-composition/tests/installed-profile.js';
import { processSession } from '../../../packages/dsh-web-composition/tests/native-history.mjs';

const nextCookie = vi.hoisted(() => ({
  get: (): string | undefined => undefined,
}));
vi.mock('../../web/node_modules/next/headers.js', () => ({
  async cookies() {
    return {
      get(name: string) {
        const value = nextCookie.get();
        if (name === 'allrice_session' && value) return { value };
      },
    };
  },
}));
const accountCookie = new AsyncLocalStorage<string>();
nextCookie.get = () => accountCookie.getStore();
const { host: subagentHost } = await import(
  new URL('./native-subagent/fixture.mjs', import.meta.url).href
);

type TestNativeRoot = Pick<
  DEntryAccountWorkbenchRoot,
  'nativeSessionId' | 'nativeWorkspaceId'
>;

async function accountResource(
  db: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>['db'],
) {
  const {
    org: organizationId,
    user: personId,
    workspace: workspaceId,
  } = await createRunAuthorityFixture(db, { configure: false });
  const cutover = createDEntryCutoverGateStore(db);
  const plan = {
    cutoverId: randomUUID(),
    generation: '41',
    fence: randomUUID(),
    plan: 'a'.repeat(64),
  };
  await cutover.freeze(plan);
  await cutover.openOnce(plan, 'b'.repeat(64), async () => 'b'.repeat(64));
  await db`insert into allrice_settings(scope_type,key,value)
      values ('system', ${dEntryReleasePolicyKey}, ${db.json({
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections: [{ organizationId, personId }],
      })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
  const login = await createSession(personId);
  const authenticated = await authenticateSession(login.token, {
    organizationId,
    workspaceId,
  });
  if (!authenticated) throw Error('Fixture login missing');
  const context = authenticated;
  const employee = await createEmployeeInstance(context, {
    expectedOwnerId: personId,
    workspaceId,
    requestId: randomUUID(),
    profile: { name: '实时会话验收' },
  });
  const host: DEntryAccountHostKey = {
    organizationId,
    personId,
    vmId: randomUUID(),
    instanceId: randomUUID(),
    generation: randomUUID(),
    leaseEpoch: 1,
  };
  const jobId = randomUUID();
  const nativeWorkspaceId = randomUUID();
  await db`insert into person_virtual_machines
      (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt,verified_web_slot_capacity)
      values (${personId},${host.vmId},${organizationId},'running','warm',true,
        ${host.instanceId},${host.leaseEpoch},'{}',20)`;
  await db`insert into allrice_d_entry_account_hosts
      (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
      values (${personId},${organizationId},${host.vmId},${host.instanceId},${host.leaseEpoch},
        ${host.generation},'running',${jobId},clock_timestamp())`;
  async function createRoot(
    name?: string,
    prepared?: DEntryIdentity,
    installed?: TestNativeRoot,
  ): Promise<DEntryAccountWorkbenchRoot> {
    const target = name
      ? await createEmployeeInstance(context, {
          expectedOwnerId: personId,
          workspaceId,
          requestId: randomUUID(),
          profile: { name },
        })
      : employee;
    const selection = { workspaceId, employeeInstanceId: target.id };
    const identity =
      prepared ?? (await requireDEntryNativeIdentity(context, selection));
    const threadId =
      prepared?.threadId ??
      (
        await createChatSession(
          context,
          { ...selection, title: '新建对话' },
          { executionGeneration: '4.0' },
        )
      ).id;
    const root = {
      ...selection,
      organizationId,
      personId,
      vmId: host.vmId,
      nativeWorkspaceId: installed?.nativeWorkspaceId ?? nativeWorkspaceId,
      threadId,
      nativeSessionId: installed?.nativeSessionId ?? randomUUID(),
      cwd: '/work/employees/' + target.id,
    };
    const preset = {
      agentPreset: dEntryEmployeeAgentPresetId(
        target.id,
        identity.employeeRevision,
        identity.employeeVersionId,
      ),
      employeeRevision: identity.employeeRevision,
      employeeVersionId: identity.employeeVersionId,
    };
    await db.begin(async (tx) => {
      await claimDEntryEmployeeSessionRoot(tx, root, {
        ...preset,
        instructions: 'Fixture only',
      });
      await pinDEntryEmployeeSession(tx, {
        ...root,
        parentNativeSessionId: null,
        preset,
      });
    });
    return root;
  }
  return { context, login, host, jobId, createRoot };
}

async function startNativeMemberTurn(
  identity: DEntryIdentity,
  nativeSessionId: string,
  requestId: string,
  attemptId: string,
  signal: AbortSignal,
  cleanup: (() => Promise<unknown>)[],
) {
  signal.throwIfAborted();
  const journal = await mkdtemp(join(tmpdir(), 'allrice-member-stop-'));
  cleanup.push(() => rm(journal, { recursive: true, force: true }));
  const issue = {
    scopeId: randomUUID(),
    access: 'page' as const,
    identity,
    root: {
      nativeSessionId,
      rootOriginDigest: 'fixture-member-origin',
      rootBindingRef: 'fixture-member-binding',
    },
  };
  const fixture = await hostFixture({ ...issue, access: 'execute' }, false);
  cleanup.push(() => fixture.close());
  const ctx = new Context();
  cleanup.push(() => ctx.fiber.dispose());
  await ctx.plugin(AgentRegistry);
  await ctx.plugin(jsonlPersistence, { root: journal, compression: 'none' });
  await ctx.plugin(SessionStore);
  await ctx.plugin(SessionData).await();
  await ctx.plugin(SessionProjectionRegistry).await();
  await ctx.plugin(SystemPrompt, {});
  await ctx.plugin(ToolRuntime, {}).await();
  await ctx.plugin(NativeTools).await();
  await ctx.plugin(LlmRuntime);
  await ctx.plugin(AgentLoop, {});
  fixture.host.provide('workspaceRegistry', {
    archivedSessionIds: [],
  } as unknown as typeof ctx.workspaceRegistry);
  fixture.host.provide('allriceAccountWorkspaceScope', {
    permits: async (target) =>
      target.employeeInstanceId === identity.employeeInstanceId,
  });
  const controller = await mountFixtureSessionController(ctx, journal);
  fixture.host.provide('agents', ctx.agents);
  fixture.host.provide('sessions', ctx.sessions);
  fixture.host.provide('sessionQuery', ctx.sessionQuery);
  Object.assign(fixture.catalog, {
    cancel: controller.cancel.bind(controller),
  });
  fixture.catalog.items = [summary(nativeSessionId)];

  await fixture.host.plugin(PrincipalHost, {
    ...fixture.config,
    profile: [fixture.config.profile],
  });
  const graph = fixture.host.allricePrincipal.observeProfileGraph({
    graph: () => ({ rev: 'member-cancellation-fixture' }),
    onGraphChanged: () => () => {},
  });
  fixture.host.effect(() => graph.close);
  await graph.ready;
  const started = deferred<void>();
  const release = deferred<void>();
  cleanup.push(async () => {
    release.resolve();
  });
  class HeldModel extends LlmAdapter {
    async *stream(request: GenerateOptions): AsyncGenerator<StreamChunk> {
      started.resolve();
      await release.promise;
      request.signal?.throwIfAborted();
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  ctx.llm.registerAdapter(['fixture'], new HeldModel());
  const id = SessionId(nativeSessionId);
  const { agent } = await ctx.agents.create({
    sessionId: id,
    meta: { cwd: journal },
    agentOptions: { provider: 'fixture', model: 'test' },
  });
  const message = createUserMessage({
    source: {
      kind: 'user',
      rpcId: requestId as SessionRequestId,
      principal: { kind: 'allrice-d-entry', scopeId: attemptId },
    },
    content: [{ type: 'text', text: '等待取消的成员任务' }],
  });
  const cursor = agent.session.seq;
  agent.send(message, 'next-turn', true);
  await Promise.race([
    started.promise,
    agent.whenIdle().then(() => {
      throw Error('Member became idle before cancellation');
    }),
  ]);
  const boundary = agent.session
    .snapshotEvents()
    .findLast(({ type }) => type === 'turn/start');
  if (boundary?.type !== 'turn/start') throw Error('Missing real active turn');

  const handle = Principal.methods['allricePrincipal/openScope'].invoke(
    fixture.node.remote,
    { issue },
  );
  const frames = handle[Symbol.asyncIterator]();
  expect(await frames.next()).toMatchObject({ value: { type: 'opened' } });
  cleanup.push(async () => {
    handle.send('close');
    handle.end();
    await frames.next();
    await frames.next();
  });
  return {
    agent,
    message,
    cursor,
    boundary,
    release,
    holdStopFlush(messageId: string) {
      const entered = deferred<void>();
      const release = deferred<void>();
      const flush = ctx.sessions.flush.bind(ctx.sessions);
      const hook = vi
        .spyOn(ctx.sessions, 'flush')
        .mockImplementation(async (session) => {
          if (
            session === agent.session &&
            session.snapshotEvents().some((event) => {
              const record = pluginRecordOf(event);
              if (record?.type !== dEntryMemberCancelRecord) return false;
              return (
                (record.data as { messageId?: string }).messageId === messageId
              );
            })
          ) {
            hook.mockRestore();
            entered.resolve();
            await release.promise;
          }
          return flush(session);
        });
      cleanup.push(async () => {
        hook.mockRestore();
        release.resolve();
      });
      return { entered: entered.promise, release: release.resolve };
    },
    follow: (request: SessionFollowRequest, active: AbortSignal) =>
      controller.follow(request, active),
    async invoke(
      call: DEntryPageNativeCall,
      checking: AbortSignal,
    ): Promise<DEntryPageNativeResult> {
      const result = await Principal.methods[
        'allricePrincipal/invokeScoped'
      ].invoke(
        fixture.node.remote,
        { call: { ...call, scopeId: issue.scopeId } },
        checking,
      );
      if (!result.ok)
        throw new RemoteError(
          result.error.code,
          result.error.message,
          result.error.details,
        );
      const value: unknown = result.value;
      if (
        typeof value !== 'object' ||
        value === null ||
        !('kind' in value) ||
        value.kind !== 'page'
      )
        throw Error('Missing scoped native page result');
      return value as DEntryPageNativeResult;
    },
    readInbox: (root: string, wanted: NativeInboxLookup, active: AbortSignal) =>
      readAccountNativeInbox(
        {
          agents: ctx.agents,
          sessions: ctx.sessions,
          get: ctx.get.bind(ctx),
          sessionQuery: ctx.sessionQuery,
          sessionPersistence: ctx.sessionPersistence,
          sessionController: controller,
        },
        { id: root, ...wanted },
        active,
      ),
  };
}

async function openTeamCancelProfile(cleanup: (() => Promise<unknown>)[]) {
  const fixtures = new URL(
    '../../../packages/dsh-web-composition/tests/fixtures/',
    import.meta.url,
  );
  const profile = await startInstalledProfile(
    new URL('team-cancel-client.js', fixtures),
    {
      stockLayout: true,
      hostFixture: {
        source: new URL('account-workbench-host.js', fixtures),
        patch: [
          {
            id: 'composition-test-fixture',
            config: { thirdEmployee: true, teamLeadSession: processSession },
          },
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
  cleanup.push(() => profile.close());
  const roots = await vi.waitFor(
    async () => {
      const ready = JSON.parse(
        await readFile(
          join(profile.root, 'fixture-plugin/account-workbench.json'),
          'utf8',
        ),
      ) as {
        roots?: TestNativeRoot[];
        teamLead?: TestNativeRoot;
        error?: string;
      };
      if (ready.roots?.length !== 3 || !ready.teamLead)
        throw Error(ready.error ?? 'Missing native roots');
      return [ready.teamLead, ready.roots[1]!, ready.roots[2]!];
    },
    { timeout: 15_000 },
  );
  return { ...profile, roots };
}

async function clickTeamCancel(input: {
  profile: Awaited<ReturnType<typeof openTeamCancelProfile>>;
  bootstrap: AccountBootstrap;
  loginId: string;
  token: string;
  webOrigin: string;
  member: string;
  turn: Awaited<ReturnType<typeof startNativeMemberTurn>>;
  cleanup: (() => Promise<unknown>)[];
}) {
  const {
    profile,
    bootstrap,
    loginId,
    token,
    webOrigin,
    member,
    turn,
    cleanup,
  } = input;
  const require = createRequire(
    new URL(
      '../../../packages/dsh-web-composition/package.json',
      import.meta.url,
    ),
  );
  const bundle: { outputFiles: { path: string; text: string }[] } =
    await require('esbuild').build({
      bundle: true,
      outdir: 'team-cancel-browser',
      write: false,
      define: { 'process.env.NODE_ENV': '"production"' },
      stdin: {
        resolveDir: fileURLToPath(new URL('../../../', import.meta.url)),
        contents: `
        import { createAccountWorkbenchBrowser } from './apps/web/lib/d-entry/account-workbench-browser';
        const { workbench, profileTransport } = createAccountWorkbenchBrowser(
          ${JSON.stringify(bootstrap)}, ${JSON.stringify(loginId)}, { root: '', bundles: [] },
        );
        const nativeFetch = window.fetch.bind(window);
        window.fetch = async (request, init) => {
          const path = new URL(request instanceof Request ? request.url : request, document.baseURI);
          if (path.pathname !== '/api/session/cancel') return nativeFetch(request, init);
          const options = request instanceof Request
            ? { method: request.method, signal: request.signal, body: await request.clone().text(), ...init }
            : init;
          return profileTransport.transport.fetch('api/session/cancel', options);
        };
        window.__ALLRICE_ACCOUNT_WORKBENCH__ = {
          ...workbench,
          sidebar: { openEmployeeSettings() {} },
        };
        const wire = new URL('/api/remote.mux', location.href);
        wire.protocol = wire.protocol === 'https:' ? 'wss:' : 'ws:';
        profileTransport.transport.createWebSocket(wire.href);
      `,
      },
    });

  const browser = await chromium.launch({
    executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
  });
  cleanup.push(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('response', (response) => {
    if (response.status() >= 400)
      errors.push(`${response.status()} ${new URL(response.url()).pathname}`);
  });
  await page.goto(profile.authUrl);
  const proceed = page.getByRole('button', { name: /^(Continue|继续)$/ });
  if (await proceed.isVisible()) await proceed.click();

  // Keep the installed AppFrame and its native catalog. Only the member
  // follow is backed by the same live SessionController that receives Stop.
  await page.routeWebSocket(/\/api\/remote\.mux/, (socket) => {
    const upstream = socket.connectToServer();
    const follows = new Map<string, AbortController>();
    socket.onClose(() => {
      for (const stop of follows.values()) stop.abort();
      upstream.close();
    });
    socket.onMessage((raw) => {
      const frame = typeof raw === 'string' ? JSON.parse(raw) : null;
      const request = frame?.payload?.args?.request as
        SessionFollowRequest | undefined;
      if (
        frame?.type === 'open' &&
        frame.endpoint === 'session/follow' &&
        request?.address.kind === 'session' &&
        request.address.sessionId === member
      ) {
        const stop = new AbortController();
        const id = frame.streamId as string;
        follows.set(id, stop);
        void (async () => {
          try {
            for await (const value of turn.follow(request, stop.signal))
              socket.send(
                JSON.stringify({ type: 'item', streamId: id, value }),
              );
          } catch (error) {
            if (!stop.signal.aborted)
              socket.send(
                JSON.stringify({
                  type: 'error',
                  streamId: id,
                  error: {
                    code: 'gateway/internal',
                    message: String(error),
                    details: {},
                  },
                }),
              );
          } finally {
            follows.delete(id);
          }
        })();
      } else if (frame && follows.has(frame.streamId)) {
        if (frame.type === 'close' || frame.type === 'cancel')
          follows.get(frame.streamId)?.abort();
      } else upstream.send(raw);
    });
  });
  await page.routeWebSocket('**/api/v1/d-entry/account-mux?*', (socket) => {
    socket.send(
      accountFramePrefix +
        JSON.stringify({
          type: 'directory',
          directory: bootstrap.directory,
          brandMediaConnectionId: randomUUID(),
        }),
    );
  });
  await page.route('**/api/v1/d-entry/account/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const response = await route.fetch({
      url: webOrigin + url.pathname + url.search,
      headers: {
        ...request.headers(),
        cookie: 'allrice_session=' + token,
        origin: webOrigin,
      },
    });
    await route.fulfill({ response });
  });
  await page.route(
    (url) => url.pathname === '/api/v1/me/native-task-queue',
    (route) =>
      route.fulfill({ json: { activeLimit: 16, tasks: [], nextCursor: null } }),
  );
  const { workspaceId, organizationId, viewerId } =
    bootstrap.directory.workspace;
  await page.route('**/api/v1/me/industry-packs?*', (route) =>
    route.fulfill({
      json: { workspaceId, organizationId, viewerId, packs: [] },
    }),
  );
  await page.route('**/subagent-plugin?*', (route) =>
    route.fulfill({
      json: { installed: false, revision: 1, enabledEmployeeIds: [] },
    }),
  );
  await page.route(/\/api\/v1\/employee-instances\/[^/]+\/modules\?/, (route) =>
    route.fulfill({ json: { bindings: [] } }),
  );
  await page.route(/\/api\/v1\/d-entry\/panels\/[^/]+\/modules\?/, (route) =>
    route.fulfill({
      json: {
        instanceId: new URL(route.request().url()).pathname.split('/').at(-2),
        modules: [],
      },
    }),
  );
  await page.route('**/deliverables?*', (route) =>
    route.fulfill({ json: { viewerId, objectIds: [] } }),
  );
  await page.addInitScript({
    content: bundle.outputFiles.find(({ path }) => path.endsWith('.js'))!.text,
  });
  await page.goto(profile.origin);
  const roster = page.getByRole('dialog', { name: '智能体团队' });
  const openRoster = () =>
    page.getByRole('button', { name: '智能体团队', exact: true }).click();
  await openRoster().catch(async (cause: unknown) => {
    throw Error(
      JSON.stringify({
        path: new URL(page.url()).pathname,
        errors,
        body: (await page.locator('body').ariaSnapshot()).slice(0, 3000),
      }),
      { cause },
    );
  });
  const currentTag = roster.getByText('当前会话', { exact: true });
  const labelFits = await currentTag.evaluate((tag) => {
    const nameRow = tag.parentElement!;
    const name = tag.previousElementSibling!;
    const rowWidth = nameRow.style.inlineSize;
    const originalName = name.textContent;
    try {
      nameRow.style.inlineSize = '130px';
      name.textContent = '负责排期和预算以及跨团队沟通的牵头员工';
      return {
        uncutTag: tag.clientWidth >= tag.scrollWidth,
        abbreviatedName: name.clientWidth < name.scrollWidth,
      };
    } finally {
      nameRow.style.inlineSize = rowWidth;
      name.textContent = originalName;
    }
  });
  expect(labelFits).toEqual({ uncutTag: true, abbreviatedName: true });
  const card = roster.getByRole('article').filter({ hasText: '委派成员' });
  const received = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/v1/d-entry/account/rpc' &&
      response.request().postDataJSON()?.endpoint === 'session/cancel',
  );
  await card.getByRole('button', { name: '取消任务', exact: true }).click();
  const reply = await received;
  return {
    page,
    openRoster,
    card,
    status: reply.status(),
    bytes: await reply.text(),
  };
}

it.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'shares workbench content authority within one exact login snapshot',
  { timeout: 30_000 },
  async () => {
    const fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    const { db } = fixture;
    vi.spyOn(database, 'getDatabase').mockReturnValue(db);
    try {
      const { context } = await accountResource(db);
      await db.begin('isolation level repeatable read read only', (tx) =>
        withContentPrincipalReadSnapshot(tx, context, async () => {
          const principal = await readContentPrincipal(context, tx);
          expect(principal?.writable).toBe(true);
          await expect(readContentPrincipal({ ...context }, tx)).resolves.toBe(
            principal,
          );
          await expect(
            readContentPrincipal(
              {
                ...context,
                sessionId: randomUUID(),
              },
              tx,
            ),
          ).resolves.toBeNull();
        }),
      );
    } finally {
      vi.restoreAllMocks();
      await fixture.close();
    }
  },
);

it.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'publishes account stop and archive receipts only for the admitted root and live login',
  { timeout: 90_000 },
  async () => {
    const fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    const { db } = fixture;
    vi.spyOn(database, 'getDatabase').mockReturnValue(db);
    vi.stubEnv('DATABASE_URL', process.env.ALLRICE_TEST_DATABASE_URL);
    vi.spyOn(profile, 'readWorkerEmployeeWebSeal').mockResolvedValue({
      directory: 'test-profile',
    } as Awaited<ReturnType<typeof profile.readWorkerEmployeeWebSeal>>);
    vi.spyOn(profile, 'holdReleasedProfile').mockResolvedValue({
      injections: [],
    } as unknown as Awaited<ReturnType<typeof profile.holdReleasedProfile>>);
    const stop = new AbortController();
    const active = stop.signal;
    const cleanup: (() => Promise<unknown>)[] = [];
    let beforeRecheck: ((signal: AbortSignal) => Promise<void>) | undefined;
    const watch = authority.watchDEntryPrincipalAuthority;
    vi.spyOn(authority, 'watchDEntryPrincipalAuthority').mockImplementation(
      async (...args) => {
        const observed = await watch(...args);
        return {
          ...observed,
          async assertCurrent(signal) {
            await beforeRecheck?.(signal);
            return observed.assertCurrent(signal);
          },
        };
      },
    );
    try {
      const { context, login, host, jobId, createRoot } =
        await accountResource(db);
      const browserProfile =
        process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
          ? await openTeamCancelProfile(cleanup)
          : undefined;
      const initial = await createRoot(
        undefined,
        undefined,
        browserProfile?.roots[0],
      );
      const sibling = await createRoot(
        undefined,
        undefined,
        browserProfile?.roots[2],
      );
      const member = await createRoot(
        '委派成员',
        undefined,
        browserProfile?.roots[1],
      );
      const acceptedMessage = randomUUID();
      await db`insert into allrice_d_entry_task_quotas(person_id,next_position)
        values (${host.personId},3)`;
      await db`insert into allrice_d_entry_task_queue
        (position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,
         thread_id,vm_id,native_session_id,source,request_id,login_session_id,input)
        values (1,1,${host.personId},${host.organizationId},${initial.workspaceId},
          ${initial.employeeInstanceId},${initial.threadId},${host.vmId},${initial.nativeSessionId},
          'prompt',${randomUUID()},${login.id},'{}'),
         (2,2,${host.personId},${host.organizationId},${initial.workspaceId},
          ${initial.employeeInstanceId},${initial.threadId},${host.vmId},${initial.nativeSessionId},
          'prompt',${randomUUID()},${login.id},'{}')`;
      const accept = (
        position: number,
        messageId: string,
        cursor = 1,
        claim = randomUUID(),
      ) => {
        return db`update allrice_d_entry_task_queue set state='running',claim_id=${claim},
        claim_generation=${host.generation},claim_instance_id=${host.instanceId},claim_epoch=${host.leaseEpoch},
        native_attempt_id=${claim},native_operation='dispatch',native_instance_id=${host.instanceId},
        native_generation=${host.generation},native_epoch=${host.leaseEpoch},native_message_id=${messageId},
        native_receipt_id=${messageId},native_cursor=${cursor},
        input=case when source='delegation' then jsonb_set(input,'{nativeDispatchScopeId}',to_jsonb(${claim}::text)) else input end
        where person_id=${host.personId} and position=${position}`;
      };
      await accept(1, acceptedMessage);
      let guestOccurrence = acceptedMessage;
      let guestTurnStart = 0;
      let browserTurnStart: number | null = 0;
      let liveCancel: ReturnType<typeof startNativeMemberTurn> | undefined;
      const invokePage = vi.fn(
        async (
          call: DEntryPageNativeCall,
          checking: AbortSignal,
        ): Promise<DEntryPageNativeResult> => {
          if (liveCancel) return (await liveCancel).invoke(call, checking);
          if (
            call.args.allriceOccurrence !== guestOccurrence ||
            call.args.allriceTurnStart !== guestTurnStart
          )
            throw new RemoteError('session/not-found', 'Turn ended', {
              sessionId: SessionId(initial.nativeSessionId),
            });
          return {
            kind: 'page',
            endpoint: 'session/cancel',
            value: { accepted: true },
            attachments: [],
          };
        },
      );
      type OpenNative = Parameters<typeof createProductionAccountCarrier>[0];
      let beforeOpen: (() => Promise<void>) | undefined;
      const native = {
        host,
        jobId,
        revoked: active,
        async assertCurrent(_context: unknown, signal: AbortSignal) {
          signal.throwIfAborted();
        },
        async readTeamAccess(
          _context: RequestContext,
          id: string,
          signal: AbortSignal,
        ) {
          const origin = await readDEntryEmployeeSessionOrigin(
            { ...host, nativeSessionId: id },
            db,
          );
          signal.throwIfAborted();
          if (!origin || origin.binding.parentNativeSessionId !== null)
            throw new DataAccessError('authorization_denied');
          const { epoch } = await db.begin((tx) =>
            readDEntryTeamAccess(tx, origin.binding),
          );
          signal.throwIfAborted();
          return { epoch };
        },
        owner: {
          acquirePrincipal: () => ({
            async run() {
              await beforeOpen?.();
              return { revoked: active, invokePage };
            },
            async close() {},
          }),
        },
      } as unknown as Awaited<ReturnType<OpenNative>>;
      let guestArchived = false;
      const archive = vi.fn(
        async (
          id: string,
          next: boolean,
          _stop: boolean,
          _signal: AbortSignal,
          beforeWrite: () => Promise<void>,
        ) => {
          await beforeWrite();
          expect(id).toBe(initial.nativeSessionId);
          guestArchived = next;
          return { archived: guestArchived };
        },
      );
      type Runtime = Parameters<
        typeof createStageAAccountWorkbenchOwner
      >[0]['runtime'];
      const guest = {
        host,
        jobId,
        history: { archive, readArchived: async () => guestArchived },
      } as unknown as Awaited<ReturnType<Runtime['runningControl']>>;
      const readRoute = vi.fn<NonNullable<Runtime['checkWorkbenchRoute']>>(
        async (_route, _binding, signal, check, _observe, verifyBinding) => {
          await withDatabaseShortRead(
            signal,
            (tx, active) =>
              withContentPrincipalReadSnapshot(tx, context, async () => {
                await verifyBinding?.(tx, active);
              }),
            db,
            { repeatableRead: true },
          );
          await check(guest, signal);
        },
      );
      const roots = [initial, sibling, member];
      const owner = createStageAAccountWorkbenchOwner({
        lifetime: active,
        openCarrier: createProductionAccountCarrier(async () => native),
        runtime: {
          service: {
            resolve: async () => host,
            assertCurrentBinding: async () => {},
            assertCurrentBindingInTransaction: async () => () => {},
          },
          openWorkbenchRoot: async (
            _context: unknown,
            _binding: unknown,
            identity: DEntryIdentity,
          ) => {
            const existing = roots.find(
              (root) => root.threadId === identity.threadId,
            );
            if (existing) return existing;
            const created = await createRoot(undefined, identity);
            roots.push(created);
            return created;
          },
          runningControl: async () => guest,
          checkWorkbenchRoute: readRoute,
        } as unknown as Runtime,
      });
      cleanup.push(() => owner.close());
      const bootstrap = await owner.bootstrap(
        context,
        {
          workspaceId: initial.workspaceId,
          employeeInstanceId: initial.employeeInstanceId,
          threadId: initial.threadId,
        },
        active,
      );
      const { accountId } = bootstrap;
      const handlers = createDEntryAccountWorkbenchHandlers(active, {
        owner: () => owner,
        authenticate: authenticateSession,
        assertOpen: async () => {},
      });
      cleanup.push(() => handlers.close());
      const server = createServer((request, response) => {
        void handlers.handle(request, response).then(
          (handled) => {
            if (!handled) response.writeHead(404).end();
          },
          (error: unknown) => {
            response.destroy(error as Error);
          },
        );
      });
      const origin = await listen(server);
      cleanup.push(() => closeServer(server));
      const post = (
        endpoint: string,
        input: string | Record<string, unknown>,
        organizationId = host.organizationId,
        rpcId = randomUUID(),
        teamThreadId?: string,
      ) =>
        fetch(origin + '/internal/d-entry/account/rpc', {
          method: 'POST',
          signal: active,
          headers: {
            authorization: `Bearer ${login.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            accountId,
            organizationId,
            endpoint,
            ...(teamThreadId && { teamThreadId }),
            envelope: JSON.stringify({
              type: 'client-request',
              rpcId,
              method: endpoint,
              payload: {
                args:
                  typeof input === 'string'
                    ? {
                        request: { sessionId: input },
                        ...(endpoint === 'session/cancel' && {
                          allriceTurnStart: browserTurnStart,
                        }),
                      }
                    : input,
              },
            }),
          }),
        });
      const [
        { handleDEntryBrowserHttp },
        { bindBrowserReply, controlAccountWorkbench },
      ] = await Promise.all([
        vi.importActual<{
          handleDEntryBrowserHttp(
            request: IncomingMessage,
            response: ServerResponse,
            work: () => Promise<void>,
            publish: typeof publishDEntryAccountOutput,
          ): Promise<void>;
        }>('../../web/server.mjs'),
        vi.importActual<{
          bindBrowserReply(
            request: Request,
            upstream: Response,
            input: { context: RequestContext },
            selection: { accountId: string },
          ): unknown;
          controlAccountWorkbench(
            request: Request,
            operation: string,
          ): Promise<Response>;
        }>('../../web/lib/d-entry/account-workbench-http.ts'),
      ]);
      async function sendThroughWeb(
        upstream: Response,
        beforePublish?: () => Promise<unknown>,
      ) {
        const web = createServer((request, response) => {
          void handleDEntryBrowserHttp(
            request,
            response,
            async () => {
              bindBrowserReply(
                new Request(`http://${request.headers.host}${request.url}`),
                upstream,
                { context },
                { accountId },
              );
              response.setHeader('content-type', 'application/json');
              response.end(Buffer.from(await upstream.clone().arrayBuffer()));
            },
            async (proof, token, signal, write) => {
              await beforePublish?.();
              await publishDEntryAccountOutput(proof, token, signal, write, db);
            },
          ).catch((error: unknown) => response.destroy(error as Error));
        });
        const address = await listen(web);
        try {
          const result = await fetch(address + '/api/v1/d-entry/account/rpc', {
            method: 'POST',
            signal: active,
            headers: { cookie: `allrice_session=${login.token}` },
          });
          return { status: result.status, bytes: await result.text() };
        } finally {
          await closeServer(web);
        }
      }
      const cancel = (sessionId = initial.nativeSessionId) =>
        post('session/cancel', sessionId);
      const wrongRoot = await cancel(sibling.nativeSessionId);
      expect(await wrongRoot.json()).toMatchObject({ result: { ok: false } });
      const wrongTenant = await post(
        'session/cancel',
        initial.nativeSessionId,
        randomUUID(),
      );
      expect(wrongTenant.ok).toBe(false);
      await wrongTenant.arrayBuffer();
      for (const value of ['interrupt', 'steer']) {
        const invalidSetting = await post('settings/mutate', {
          ns: 'ui-conversation',
          ops: [{ op: 'set', path: ['busyEnter'], value }],
        });
        expect(await invalidSetting.json()).toMatchObject({
          result: {
            ok: false,
            error: {
              code: 'gateway/arguments-invalid',
              message: 'Set busyEnter to queue.',
              details: { field: 'ops' },
            },
          },
        });
      }
      expect(invokePage).not.toHaveBeenCalled();

      const document = (await owner.lookup(accountId))!;
      const select = (root: DEntryAccountWorkbenchRoot) =>
        document.select(
          context,
          {
            accountId,
            selection: {
              workspaceId: root.workspaceId,
              employeeInstanceId: root.employeeInstanceId,
              threadId: root.threadId,
            },
          },
          active,
        );
      const operationId = randomUUID();
      const newSession = await document.select(
        context,
        {
          accountId,
          selection: {
            workspaceId: initial.workspaceId,
            employeeInstanceId: initial.employeeInstanceId,
          },
          operationId,
        },
        active,
      );
      expect(newSession.threadId).toBe(operationId);
      expect(newSession.directory.roots).toContainEqual(
        expect.objectContaining({
          threadId: operationId,
          nativeSessionId: roots.at(-1)?.nativeSessionId,
        }),
      );
      const switched = await select(initial);
      expect(switched.directory.revision).toBeGreaterThan(
        newSession.directory.revision,
      );
      expect(switched.directory.roots).toContainEqual(
        expect.objectContaining({
          threadId: initial.threadId,
          employeeInstanceId: initial.employeeInstanceId,
          vmId: initial.vmId,
          nativeSessionId: initial.nativeSessionId,
          nativeWorkspaceId: initial.nativeWorkspaceId,
        }),
      );
      expect(readRoute).toHaveBeenCalled();
      const opening = deferred<void>();
      const releaseOpening = deferred<void>();
      beforeOpen = async () => {
        opening.resolve();
        await releaseOpening.promise;
      };
      const overtaken = cancel();
      try {
        await opening.promise;
        await select(sibling);
      } finally {
        beforeOpen = undefined;
        releaseOpening.resolve();
      }
      expect((await (await overtaken).json()).result.ok).toBe(false);
      expect(invokePage).not.toHaveBeenCalled();
      await select(initial);

      const rpcId = randomUUID();
      const stopOnce = () =>
        post(
          'session/cancel',
          initial.nativeSessionId,
          host.organizationId,
          rpcId,
        );
      const stopped = await stopOnce();
      const stopBytes = await sendThroughWeb(stopped);
      expect(stopBytes.status).toBe(200);
      expect(JSON.parse(stopBytes.bytes), stopBytes.bytes).toMatchObject({
        result: { ok: true, value: { accepted: true } },
      });
      expect(invokePage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          endpoint: 'session/cancel',
          args: {
            request: { sessionId: initial.nativeSessionId },
            allriceOccurrence: acceptedMessage,
            allriceTurnStart: 0,
          },
        }),
        expect.any(AbortSignal),
      );
      expect(
        await db`select state from allrice_d_entry_task_queue
        where person_id=${host.personId} and position=2`,
      ).toEqual([{ state: 'queued' }]);
      const readingFirst = deferred<void>();
      const releaseFirst = deferred<void>();
      beforeRecheck = async () => {
        readingFirst.resolve();
        await releaseFirst.promise;
      };
      const pendingId = randomUUID();
      const pendingStop = () =>
        post(
          'session/cancel',
          initial.nativeSessionId,
          host.organizationId,
          pendingId,
        );
      const firstPending = pendingStop();
      try {
        await readingFirst.promise;
        await db`update allrice_d_entry_task_queue set state='succeeded',
          claim_id=null,claim_instance_id=null,claim_epoch=null,claim_generation=null
          where person_id=${host.personId} and position=1`;
        guestOccurrence = randomUUID();
        await accept(2, guestOccurrence);
        const concurrent = await pendingStop();
        expect(await concurrent.json()).toMatchObject({
          result: { ok: false },
        });
        expect(invokePage).toHaveBeenCalledOnce();
      } finally {
        beforeRecheck = undefined;
        releaseFirst.resolve();
      }
      expect(await (await firstPending).json()).toMatchObject({
        result: { ok: false, error: { code: 'session/not-found' } },
      });
      expect(invokePage).toHaveBeenCalledTimes(2);
      expect(
        invokePage.mock.calls.map(([call]) => call.args.allriceOccurrence),
      ).toEqual([acceptedMessage, acceptedMessage]);
      const replay = await stopOnce();
      expect(await replay.json()).toMatchObject({ result: { ok: false } });
      expect(invokePage).toHaveBeenCalledTimes(2);

      const rechecking = deferred<AbortSignal>();
      const releaseRecheck = deferred<void>();
      beforeRecheck = async (checking) => {
        rechecking.resolve(checking);
        await releaseRecheck.promise;
      };
      const changeAssignment = (enabled: boolean) =>
        db`update allrice_employee_assignments set active=${enabled}
          where id=(select assignment_id from allrice_employee_instances where id=${initial.employeeInstanceId})`;
      const withdrawing = cancel();
      try {
        const checking = await rechecking.promise;
        await changeAssignment(false);
        await expect.poll(() => checking.aborted).toBe(true);
        expect(invokePage).toHaveBeenCalledTimes(2);
      } finally {
        beforeRecheck = undefined;
        releaseRecheck.resolve();
      }
      expect(
        (await (await withdrawing).text()).includes('"accepted":true'),
      ).toBe(false);
      await changeAssignment(true);

      // The current selected employee is the only writable root. A delegated
      // turn additionally needs its issuing prompt and exact execution fence.
      const [lead] = await db`select id from allrice_d_entry_task_queue
        where person_id=${host.personId} and position=2`;
      const delegated = randomUUID();
      const memberMessage = randomUUID();
      const memberInput = {
        delegation: {
          runId: lead!.id as string,
          nativeSessionId: initial.nativeSessionId,
          callId: 'delegate-member',
        },
      };
      await db`insert into allrice_d_entry_task_queue
        (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,
         thread_id,vm_id,native_session_id,source,request_id,login_session_id,input)
        values (${delegated},3,3,${host.personId},${host.organizationId},${member.workspaceId},
          ${member.employeeInstanceId},${member.threadId},${host.vmId},${member.nativeSessionId},
          'delegation',${'d'.repeat(64)},${login.id},${db.json(memberInput)})`;
      await accept(3, memberMessage);
      expect(await (await cancel(member.nativeSessionId)).json()).toMatchObject(
        {
          result: { ok: false },
        },
      );
      await select(member);
      const memberCancel = () => cancel(member.nativeSessionId);
      async function expectMissingMemberOccurrence() {
        expect(await (await memberCancel()).json()).toMatchObject({
          result: { ok: false, error: { code: 'session/not-found' } },
        });
        expect(invokePage).toHaveBeenCalledTimes(2);
      }
      await expectMissingMemberOccurrence();
      await db`insert into allrice_d_entry_account_execution_fences
        (person_id,organization_id,execution_id,generation,vm_id,native_session_id,stage,message_id,cursor)
        values (${host.personId},${host.organizationId},${delegated},${host.generation},
          ${host.vmId},${member.nativeSessionId},'streaming',${memberMessage},1)`;
      await db`update allrice_d_entry_task_queue set
        input=jsonb_set(input,'{teamReturnToLead}','true') where id=${delegated}`;
      await expectMissingMemberOccurrence();
      await db`update allrice_d_entry_task_queue set
        input=jsonb_set(input - 'teamReturnToLead','{delegation,nativeSessionId}',to_jsonb(${sibling.nativeSessionId}::text))
        where id=${delegated}`;
      await expectMissingMemberOccurrence();
      const otherLogin = await createSession(host.personId);
      await db`update allrice_d_entry_task_queue set
        input=jsonb_set(input,'{delegation,nativeSessionId}',to_jsonb(${initial.nativeSessionId}::text)),
        login_session_id=${otherLogin.id} where id=${delegated}`;
      await expectMissingMemberOccurrence();
      await db`update allrice_d_entry_task_queue set login_session_id=${login.id},
        native_receipt_id=${randomUUID()} where id=${delegated}`;
      await expectMissingMemberOccurrence();
      await db`update allrice_d_entry_task_queue set native_receipt_id=${memberMessage},
        input=jsonb_set(input,'{nativeDispatchScopeId}',to_jsonb(${randomUUID()}::text))
        where id=${delegated}`;
      await expectMissingMemberOccurrence();
      await db`update allrice_d_entry_task_queue set
        input=jsonb_set(input,'{nativeDispatchScopeId}',to_jsonb(native_attempt_id::text))
        where id=${delegated}`;
      guestOccurrence = memberMessage;
      const memberReply = await sendThroughWeb(await memberCancel());
      expect(memberReply.status).toBe(200);
      expect(JSON.parse(memberReply.bytes)).toMatchObject({
        result: { ok: true, value: { accepted: true } },
      });
      expect(invokePage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          endpoint: 'session/cancel',
          args: {
            request: { sessionId: member.nativeSessionId },
            allriceOccurrence: memberMessage,
            allriceTurnStart: 0,
            allriceMemberAttemptId: (
              await db`select native_attempt_id from allrice_d_entry_task_queue where id=${delegated}`
            )[0]!.native_attempt_id,
          },
        }),
        expect.any(AbortSignal),
      );
      expect(
        await db`select state from allrice_d_entry_task_queue where id=${lead!.id}`,
      ).toEqual([{ state: 'running' }]);
      expect(invokePage).toHaveBeenCalledTimes(3);

      const beforeSample = deferred<void>();
      const releaseSample = deferred<void>();
      const successor = randomUUID();
      await db`insert into allrice_d_entry_task_queue
        (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,
         thread_id,vm_id,native_session_id,source,request_id,login_session_id,input)
        values (${successor},4,4,${host.personId},${host.organizationId},${member.workspaceId},
          ${member.employeeInstanceId},${member.threadId},${host.vmId},${member.nativeSessionId},
          'prompt',${randomUUID()},${login.id},'{}')`;
      beforeOpen = async () => {
        beforeSample.resolve();
        await releaseSample.promise;
      };
      const lateStop = memberCancel();
      try {
        await beforeSample.promise;
        await db`update allrice_d_entry_task_queue set state='succeeded',
          claim_id=null,claim_generation=null,claim_instance_id=null,claim_epoch=null
          where id=${delegated}`;
        guestOccurrence = randomUUID();
        guestTurnStart = 9;
        await accept(4, guestOccurrence);
      } finally {
        beforeOpen = undefined;
        releaseSample.resolve();
      }
      expect(await (await lateStop).json()).toMatchObject({
        result: { ok: false, error: { code: 'session/not-found' } },
      });
      expect(invokePage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          args: {
            request: { sessionId: member.nativeSessionId },
            allriceOccurrence: guestOccurrence,
            allriceTurnStart: 0,
          },
        }),
        expect.any(AbortSignal),
      );
      expect(
        await db`select state from allrice_d_entry_task_queue where id=${successor}`,
      ).toEqual([{ state: 'running' }]);
      browserTurnStart = guestTurnStart;
      expect(await (await memberCancel()).json()).toMatchObject({
        result: { ok: true, value: { accepted: true } },
      });
      await select(initial);

      // The team contract admits exactly the member named by the verified
      // board and the current delegated occurrence, with the lead still focused.
      const leadIdentity = await requireDEntryNativeIdentity(context, {
        workspaceId: initial.workspaceId,
        employeeInstanceId: initial.employeeInstanceId,
      });
      const installedTeam = await changeTeamTaskPlugin(
        context,
        leadIdentity,
        {
          operation: 'install',
          revision: 0,
          employeeIds: [initial.employeeInstanceId],
        },
        active,
        db,
      );
      await document.delegationTeam!(context, initial.threadId, active);
      const teamRequest = (root = member, teamThreadId = initial.threadId) =>
        post(
          'session/cancel',
          root.nativeSessionId,
          host.organizationId,
          randomUUID(),
          teamThreadId,
        );
      const beforeTeam = invokePage.mock.calls.length;
      expect(await (await teamRequest()).json()).toMatchObject({
        result: { ok: false, error: { code: 'session/not-found' } },
      });
      expect(await (await teamRequest(sibling)).json()).toMatchObject({
        result: { ok: false },
      });
      expect(
        await (await teamRequest(member, sibling.threadId)).json(),
      ).toMatchObject({ result: { ok: false } });
      expect(invokePage).toHaveBeenCalledTimes(beforeTeam);
      await db`update allrice_d_entry_task_queue set state='succeeded',
        claim_id=null,claim_generation=null,claim_instance_id=null,claim_epoch=null
        where id=${successor}`;
      await accept(3, memberMessage);
      guestOccurrence = memberMessage;
      guestTurnStart = 21;
      browserTurnStart = 20;
      expect(await (await teamRequest()).json()).toMatchObject({
        result: { ok: false, error: { code: 'session/not-found' } },
      });
      const attemptId = randomUUID();
      const memberIdentity = await requireDEntryNativeIdentity(context, {
        workspaceId: member.workspaceId,
        employeeInstanceId: member.employeeInstanceId,
        threadId: member.threadId,
      });
      liveCancel = startNativeMemberTurn(
        { ...memberIdentity, threadId: member.threadId },
        member.nativeSessionId,
        'd'.repeat(64),
        attemptId,
        active,
        cleanup,
      );
      const turn = await liveCancel;
      await accept(3, turn.message.id, turn.cursor, attemptId);
      await db`update allrice_d_entry_account_execution_fences
        set stage='streaming', message_id=${turn.message.id}, cursor=${turn.cursor}
        where execution_id=${delegated} and generation=${host.generation}`;
      const memberStatus = async (sessionId: string) => {
        const board = await readDEntryDelegationTeam(
          { ...context, sessionId },
          host,
          initial.threadId,
          active,
        );
        return board.tasks.find(({ id }) => id === delegated);
      };
      expect(await memberStatus(login.id)).toMatchObject({
        state: 'running',
        canCancel: true,
      });
      const memberInAnotherLogin = await memberStatus(otherLogin.id);
      expect(memberInAnotherLogin).toMatchObject({
        id: delegated,
        state: 'running',
      });
      expect(memberInAnotherLogin?.canCancel).toBeUndefined();
      await expect(db`update allrice_d_entry_task_queue set state='cancelled',
          claim_id=null,claim_generation=null,claim_instance_id=null,claim_epoch=null
        where id=${delegated}`).rejects.toMatchObject({
        code: '23514',
        constraint_name: 'allrice_d_entry_task_queue_cancel_receipt_check',
      });
      browserTurnStart = turn.boundary.seq;
      const hostStore = createDEntryAccountHostStore(db);
      const queue = createDEntryTaskQueue(db, hostStore);
      const writeId = randomUUID();
      const originProof = await readDEntryEmployeeSessionOrigin(member, db);
      if (!originProof) throw Error('Missing persisted member binding');
      await hostStore.withWriter(host, ({ tx }) =>
        recordDEntryA2Write(tx, host, jobId, originProof.binding, writeId),
      );
      const unused = async () => {
        throw Error('Unexpected dispatch in the observer fixture');
      };
      const dispatcher = createEmployeeTaskDispatcher({
        host,
        queue,
        lifetime: active,
        sessionAuthority: { dispatch: unused },
        sessionNative: {
          create: unused,
          ensurePreset: unused,
          inspect: unused,
          selectBlankPreset: unused,
        },
        scheduleAuthority: { withCurrent: unused },
        recoveryAuthority: { withCurrent: unused },
        nativeInbox: {
          send: unused,
          resume: unused,
          observe: createAccountTaskObserver({
            host,
            readInbox: turn.readInbox,
            readCheckpoint: async () => null,
            readTeam: async () => ({ busy: false, revision: 0 }),
            readActivity: async () => ({ complete: true, work: new Set() }),
          }),
        },
      });
      const clickCancel = async () => sendThroughWeb(await teamRequest());
      const runningFlush = turn.holdStopFlush(turn.message.id);
      let browserAttempt: ReturnType<typeof clickTeamCancel> | undefined;
      if (browserProfile) {
        vi.stubEnv('ALLRICE_WORKER_INTERNAL_URL', origin);
        const web = createServer((request, response) => {
          void handleDEntryBrowserHttp(
            request,
            response,
            async () => {
              const url = new URL(
                request.url!,
                'http://' + request.headers.host,
              );
              const data: Buffer[] = [];
              for await (const chunk of request) data.push(Buffer.from(chunk));
              const browserRequest = new Request(url, {
                method: request.method,
                headers: request.headers as Record<string, string>,
                body: data.length
                  ? Uint8Array.from(Buffer.concat(data))
                  : undefined,
              });
              const token = (request.headers.cookie ?? '')
                .split('; ')
                .find((cookie) => cookie.startsWith('allrice_session='))
                ?.slice('allrice_session='.length);
              if (token !== login.token) {
                response.writeHead(401).end();
                return;
              }
              const reply = await accountCookie.run(token, () =>
                controlAccountWorkbench(
                  browserRequest,
                  url.pathname.split('/').at(-1)!,
                ),
              );
              response.writeHead(
                reply.status,
                Object.fromEntries(reply.headers),
              );
              response.end(Buffer.from(await reply.arrayBuffer()));
            },
            (proof, token, signal, write) =>
              publishDEntryAccountOutput(proof, token, signal, write, db),
          ).catch((error: Error) => response.destroy(error));
        });
        const webOrigin = await listen(web);
        cleanup.push(() => closeServer(web));
        browserAttempt = clickTeamCancel({
          profile: browserProfile,
          bootstrap,
          loginId: login.id,
          token: login.token,
          webOrigin,
          member: member.nativeSessionId,
          turn,
          cleanup,
        });
      }
      const stopRequest = browserAttempt ?? clickCancel();
      try {
        await Promise.race([
          runningFlush.entered,
          stopRequest.then(() => {
            throw Error('Running member stop replied before its native flush');
          }),
        ]);
      } finally {
        runningFlush.release();
      }
      const confirmed = await stopRequest;
      const browserProof = await browserAttempt;
      expect(confirmed.status).toBe(200);
      expect(JSON.parse(confirmed.bytes), confirmed.bytes).toMatchObject({
        result: { ok: true, value: { accepted: true } },
      });
      expect(
        await db`select state from allrice_d_entry_task_queue where id=${delegated}`,
      ).toEqual([{ state: 'running' }]);
      expect(invokePage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          endpoint: 'session/cancel',
          args: {
            request: { sessionId: member.nativeSessionId },
            allriceOccurrence: turn.message.id,
            allriceTurnStart: turn.boundary.seq,
            allriceMemberAttemptId: attemptId,
          },
        }),
        expect.any(AbortSignal),
      );
      turn.release.resolve();
      await turn.agent.whenIdle();
      expect(
        turn.agent.session
          .snapshotEvents()
          .findLast(({ type }) => type === 'turn/end'),
      ).toMatchObject({
        data: {
          turn: turn.boundary.data.turn,
          reason: { kind: 'aborted', reason: { kind: 'user' } },
        },
      });
      const journal = turn.agent.session.snapshotEvents();
      const wanted = {
        source: 'delegation',
        requestId: 'd'.repeat(64),
        messageId: turn.message.id,
        terminalDetails: true,
        settlement: { cursor: turn.cursor, dispatchScopeId: attemptId },
      } as const;
      const inheritedEventCount = SessionLogOffset(0);
      expect(
        nativeInboxFacts({ events: journal, inheritedEventCount }, wanted)
          ?.terminal,
      ).toBe('cancelled');
      expect(
        nativeInboxFacts(
          {
            events: journal.filter(
              (event) =>
                pluginRecordOf(event)?.type !== dEntryMemberCancelRecord,
            ),
            inheritedEventCount,
          },
          wanted,
        )?.terminal,
      ).toBe('failed');
      expect(
        nativeInboxFacts(
          { events: journal, inheritedEventCount },
          {
            ...wanted,
            settlement: { cursor: turn.cursor, dispatchScopeId: randomUUID() },
          },
        )?.terminal,
      ).toBe('failed');
      await dispatcher.observeRunning(active, [delegated]);
      expect(
        await db`select state from allrice_d_entry_task_queue where id=${delegated}`,
      ).toEqual([{ state: 'running' }]);
      if (browserProof) {
        const pending = browserProof.card.getByRole('button', {
          name: '正在取消…',
          exact: true,
        });
        await pending.waitFor();
        expect(await pending.isDisabled()).toBe(true);
      }
      await hostStore.withWriter(host, ({ tx }) =>
        finishDEntryA2Write(tx, host, jobId, member.nativeSessionId, writeId),
      );
      const [memberClaim] = await queue.readActiveAttempts(host, active, {
        ids: [delegated],
      });
      if (!memberClaim) throw Error('Missing member claim before settlement');
      await expect(
        queue.terminal(
          host,
          memberClaim,
          'cancelled',
          turn.message.id,
          {
            receiptId: turn.message.id,
            messageId: turn.message.id,
            cursor: turn.cursor + 1,
          },
          turn.boundary.data.turn,
        ),
      ).resolves.toBe(false);
      await dispatcher.observeRunning(active, [delegated]);
      expect(
        await db`select q.state, f.stage from allrice_d_entry_task_queue q
        join allrice_d_entry_account_execution_fences f on f.execution_id=q.id
        and f.generation=${host.generation} where q.id=${delegated}`,
      ).toEqual([{ state: 'cancelled', stage: 'finished' }]);
      if (browserProof) {
        await browserProof.page.reload();
        await browserProof.openRoster();
        const { card } = browserProof;
        await card.getByText('已取消', { exact: true }).waitFor();
        expect(await card.locator('[data-state="idle"]').count()).toBe(1);
        expect(
          await card
            .getByRole('button', { name: '取消任务', exact: true })
            .count(),
        ).toBe(0);
      }
      for (const resumed of [false, true]) {
        const pendingMemberId = randomUUID();
        const pendingAttemptId = randomUUID();
        const pendingRequestId = (resumed ? 'f' : 'c').repeat(64);
        const position = resumed ? 7 : 6;
        const pendingMessage = createUserMessage({
          source: {
            kind: 'user',
            rpcId: pendingRequestId as SessionRequestId,
            principal: { kind: 'allrice-d-entry', scopeId: pendingAttemptId },
          },
          content: [{ type: 'text', text: '仍未被原生驱动认领的成员任务' }],
        });
        const pendingCursor = turn.agent.session.seq;
        turn.agent.send(pendingMessage, 'next-turn', false);
        if (resumed) {
          expect(turn.agent.inbox.remove(pendingMessage.id)).toBe(true);
          turn.agent.send(pendingMessage, 'next-turn', false);
        }
        expect(turn.agent.status).toBe('idle');
        await db`insert into allrice_d_entry_task_queue
          (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,
            thread_id,vm_id,native_session_id,source,request_id,login_session_id,input)
          values (${pendingMemberId},${position},${position},${host.personId},${host.organizationId},${member.workspaceId},
            ${member.employeeInstanceId},${member.threadId},${host.vmId},${member.nativeSessionId},
            'delegation',${pendingRequestId},${login.id},${db.json(memberInput)})`;
        await accept(
          position,
          pendingMessage.id,
          pendingCursor,
          pendingAttemptId,
        );
        if (resumed) {
          const currentAttempt = randomUUID();
          await db`update allrice_d_entry_task_queue
            set native_operation='resume', native_attempt_id=${currentAttempt},
                claim_id=${currentAttempt}
            where id=${pendingMemberId}`;
        }
        await db`insert into allrice_d_entry_account_execution_fences
          (person_id,organization_id,execution_id,generation,vm_id,native_session_id,stage,message_id,cursor)
          values (${host.personId},${host.organizationId},${pendingMemberId},${host.generation},
            ${host.vmId},${member.nativeSessionId},'accepted',${pendingMessage.id},${pendingCursor})`;
        await document.delegationTeam!(context, initial.threadId, active);
        browserTurnStart = null;
        const flush = turn.holdStopFlush(pendingMessage.id);
        const cancel = clickCancel();
        try {
          await Promise.race([
            flush.entered,
            cancel.then(() => {
              throw Error('Stop replied before its native flush');
            }),
          ]);
          expect(
            await db`select state from allrice_d_entry_task_queue where id=${pendingMemberId}`,
          ).toEqual([{ state: 'running' }]);
        } finally {
          flush.release();
        }
        const pendingReply = await cancel;
        expect(pendingReply.status, pendingReply.bytes).toBe(200);
        expect(JSON.parse(pendingReply.bytes)).toMatchObject({
          result: { ok: true, value: { accepted: true } },
        });
        expect(turn.agent.inbox.nextTurn).toEqual([]);
        await dispatcher.observeRunning(active, [pendingMemberId]);
        expect(
          await db`select q.state, q.input->'nativeTerminalTurn' as turn, f.stage
            from allrice_d_entry_task_queue q
            join allrice_d_entry_account_execution_fences f on f.execution_id=q.id
            and f.generation=${host.generation} where q.id=${pendingMemberId}`,
        ).toEqual([{ state: 'cancelled', turn: null, stage: 'finished' }]);
      }
      liveCancel = undefined;
      const invalidLocale = await post('settings/mutate', {
        ns: 'locale',
        ops: [{ op: 'set', path: ['language'], value: 'zh-x-allrice' }],
      });
      expect(await invalidLocale.json()).toMatchObject({
        result: {
          ok: false,
          error: { code: 'gateway/arguments-invalid' },
        },
      });
      const teamMutation = await post(
        'settings/mutate',
        {
          ns: 'ui-chat',
          ops: [{ op: 'set', path: ['performanceUsage'], value: 'detailed' }],
        },
        host.organizationId,
        randomUUID(),
        initial.threadId,
      );
      expect(teamMutation.status).toBe(400);
      await teamMutation.arrayBuffer();
      await select(member);
      const stoppedByLead = invokePage.mock.calls.length;
      expect(
        await (await teamRequest(member, member.threadId)).json(),
      ).toMatchObject({
        result: { ok: false },
      });
      expect(invokePage).toHaveBeenCalledTimes(stoppedByLead);
      // Exercise grant withdrawal against a different active task. Keep the
      // cancellation above durable so no test rewrites its terminal row.
      const nextMember = randomUUID();
      const nextMessage = randomUUID();
      await db`insert into allrice_d_entry_task_queue
        (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,
         thread_id,vm_id,native_session_id,source,request_id,login_session_id,input)
        values (${nextMember},5,5,${host.personId},${host.organizationId},${member.workspaceId},
          ${member.employeeInstanceId},${member.threadId},${host.vmId},${member.nativeSessionId},
          'delegation',${'e'.repeat(64)},${login.id},${db.json(memberInput)})`;
      await accept(5, nextMessage);
      await db`insert into allrice_d_entry_account_execution_fences
        (person_id,organization_id,execution_id,generation,vm_id,native_session_id,stage,message_id,cursor)
        values (${host.personId},${host.organizationId},${nextMember},${host.generation},
          ${host.vmId},${member.nativeSessionId},'streaming',${nextMessage},1)`;
      await select(initial);
      await document.delegationTeam!(context, initial.threadId, active);
      beforeRecheck = async () => {
        beforeRecheck = undefined;
        await changeTeamTaskPlugin(
          context,
          leadIdentity,
          { operation: 'uninstall', revision: installedTeam.revision },
          active,
          db,
        );
      };
      const teamRevoked = await teamRequest();
      const revokedBody = await teamRevoked.json();
      expect(teamRevoked.status, JSON.stringify(revokedBody)).toBe(404);
      expect(revokedBody).toMatchObject({
        error: { code: 'RESOURCE_NOT_FOUND' },
      });
      expect(beforeRecheck).toBeUndefined();
      expect(invokePage).toHaveBeenCalledTimes(stoppedByLead);

      const archived = await post(
        'workspace/archiveSession',
        initial.nativeSessionId,
      );
      const archiveBytes = await sendThroughWeb(archived);
      expect(archiveBytes.status).toBe(200);
      expect(JSON.parse(archiveBytes.bytes)).toMatchObject({
        result: {
          ok: true,
          value: { archivedSessionIds: [initial.nativeSessionId] },
        },
      });
      expect(archive).toHaveBeenCalledOnce();
      const [session] = await db`select archived_at from allrice_chat_sessions
        where id=${initial.threadId}`;
      expect(session?.archived_at).toBeInstanceOf(Date);
      const afterArchive = await cancel();
      expect((await afterArchive.text()).includes('"accepted":true')).toBe(
        false,
      );
      expect(invokePage).toHaveBeenCalledTimes(beforeTeam + 4);
      expect(await sendThroughWeb(stopped)).toMatchObject({ bytes: '' });
      const deniedArchive = await sendThroughWeb(archived, () =>
        changeAssignment(true),
      );
      expect(deniedArchive.status).toBe(403);
      expect(deniedArchive.bytes).toBe('');
      const revoked = await sendThroughWeb(
        archived,
        () =>
          db`update allrice_sessions set revoked_at=clock_timestamp() where id=${login.id}`,
      );
      expect(revoked.status).toBeGreaterThanOrEqual(400);
      expect(revoked.bytes).toBe('');
    } finally {
      stop.abort();
      try {
        for (const close of cleanup.reverse()) await close();
      } finally {
        try {
          await authority.closeDEntryAuthorityFeeds();
        } finally {
          vi.unstubAllEnvs();
          vi.restoreAllMocks();
          await fixture.close();
        }
      }
    }
  },
);

it.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'publishes running status and persists the title for a new selection on the open account mux',
  { timeout: 30_000 },
  async () => {
    const fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    const { db } = fixture;
    vi.spyOn(database, 'getDatabase').mockReturnValue(db);
    const stop = new AbortController();
    const firstPrompt = deferred<void>();
    const releaseList = deferred<void>();
    const titleReadStarted = deferred<void>();
    const releaseTitleRead = deferred<void>();
    const revokedPrompt = deferred<void>();
    const releaseRevokedFrame = deferred<void>();
    const afterArchive = deferred<void>();
    const afterDirectory = deferred<void>();
    const openFocusedEvents = deferred<void>();
    const finish = deferred<void>();
    let closeCarrier: (() => Promise<void>) | undefined;
    let mux: Promise<void> | undefined;
    try {
      const { context, login, host, jobId, createRoot } =
        await accountResource(db);
      const initial = await createRoot();
      const nativeTitle = '整理本周交付清单';
      const titleReads: string[] = [];
      const foreignId = randomUUID();
      const hosts = createDEntryAccountHostStore(db);
      let selected = initial;
      let listRequested = false;
      let frameWaiting = false;
      let subscribedEvents = 0;
      let focusedEventsWatching = false;
      const event = (id: string, running: boolean) => ({
        type: 'emit',
        event: 'api-session/status',
        args: [id, running],
      });
      const title = (sessionId: string, seq: number) => ({
        type: 'projection',
        sessionId,
        seq,
        changes: [{ key: 'title', val: '控制帧中的标题提示' }],
      });
      const workspace = {
        workspaceId: initial.nativeWorkspaceId,
        sessionIds: [initial.nativeSessionId],
      };
      const workspaceDelta = {
        type: 'upsert',
        workspace: { ...workspace, label: '仍获授权的工作区' },
      };
      const workspaceOrder = {
        type: 'order',
        workspaceIds: [workspace.workspaceId],
      };
      type OpenNative = Parameters<typeof createProductionAccountCarrier>[0];
      const native = {
        host,
        jobId,
        revoked: stop.signal,
        async assertCurrent(
          _context: unknown,
          signal: AbortSignal,
          tx?: BusinessTransaction,
        ) {
          const current = await hosts.read(host.personId, tx);
          if (
            !current ||
            current.phase !== 'running' ||
            current.jobId !== jobId ||
            !sameDEntryAccountHost(current.key, host)
          )
            throw Error('Fixture Host is unavailable');
          signal.throwIfAborted();
        },
        owner: {
          acquirePrincipal: ({ scopeId }: { scopeId: string }) => ({
            async run() {
              return {
                revoked: stop.signal,
                async *stream() {
                  const focusedEvents = ++subscribedEvents > 1;
                  yield {
                    scopeId,
                    value: {
                      type: 'ready',
                      clientId: 'fixture',
                      host: { home: '/work' },
                    },
                  };
                  if (focusedEvents) {
                    focusedEventsWatching = true;
                    await finish.promise;
                    return;
                  }
                  await firstPrompt.promise;
                  yield { scopeId, value: event(foreignId, true) };
                  yield {
                    scopeId,
                    value: event(selected.nativeSessionId, true),
                  };
                  await revokedPrompt.promise;
                  yield {
                    scopeId,
                    value: event(selected.nativeSessionId, false),
                  };
                },
                async *streamPage({ endpoint }: { endpoint: string }) {
                  if (endpoint === 'workspace/follow') {
                    yield {
                      scopeId,
                      value: {
                        type: 'baseline',
                        value: {
                          items: [workspace],
                          archivedSessionIds: [],
                          pinnedSessionIds: [],
                        },
                      },
                    };
                    await afterArchive.promise;
                    yield { scopeId, value: workspaceDelta };
                    yield { scopeId, value: workspaceOrder };
                    await finish.promise;
                    return;
                  }
                  yield {
                    scopeId,
                    value: { type: 'baseline', value: { projections: {} } },
                  };
                  await firstPrompt.promise;
                  yield {
                    scopeId,
                    value: {
                      type: 'baseline',
                      value: {
                        projections: Object.fromEntries(
                          [initial, selected].map(({ nativeSessionId }) => [
                            nativeSessionId,
                            {
                              kind: 'sequenced',
                              asOfSeq: 0,
                              values: { title: '基线标题提示' },
                            },
                          ]),
                        ),
                      },
                    },
                  };
                  await titleReadStarted.promise;
                  yield {
                    scopeId,
                    value: title(selected.nativeSessionId, 1),
                  };
                  yield { scopeId, value: title(selected.nativeSessionId, 2) };
                  await afterArchive.promise;
                  yield { scopeId, value: title(initial.nativeSessionId, 2) };
                  await afterDirectory.promise;
                  yield { scopeId, value: title(selected.nativeSessionId, 3) };
                  yield { scopeId, value: title(initial.nativeSessionId, 3) };
                  await finish.promise;
                },
                async invokePage({
                  endpoint,
                  args,
                }: {
                  endpoint: string;
                  args: unknown;
                }) {
                  switch (endpoint) {
                    case 'session/list': {
                      expect(args).toEqual({ _request: {} });
                      const snapshot = {
                        value: {
                          items: [
                            summary(initial.nativeSessionId),
                            summary(selected.nativeSessionId),
                            summary(foreignId),
                          ],
                        },
                        attachments: [],
                      };
                      if (!listRequested) {
                        listRequested = true;
                        await releaseList.promise;
                      }
                      return snapshot;
                    }
                    case 'session/projections': {
                      const {
                        request: { sessionId },
                      } = args as { request: { sessionId: string } };
                      titleReads.push(sessionId);
                      if (titleReads.length === 1) {
                        titleReadStarted.resolve();
                        await releaseTitleRead.promise;
                      }
                      return {
                        value: {
                          kind: 'sequenced',
                          asOfSeq: 2,
                          values: {
                            title:
                              sessionId === initial.nativeSessionId
                                ? '新建对话'
                                : nativeTitle,
                          },
                        },
                        attachments: [],
                      };
                    }
                    default:
                      throw Error('Unexpected fixture RPC ' + endpoint);
                  }
                },
              };
            },
            async close() {},
          }),
        },
      } as unknown as Awaited<ReturnType<OpenNative>>;
      vi.spyOn(profile, 'readWorkerEmployeeWebSeal').mockResolvedValue({
        directory: 'test-profile',
      } as Awaited<ReturnType<typeof profile.readWorkerEmployeeWebSeal>>);
      vi.spyOn(profile, 'holdReleasedProfile').mockResolvedValue({
        injections: [],
      } as unknown as Awaited<ReturnType<typeof profile.holdReleasedProfile>>);
      const accountId = randomUUID();
      const carrier = await createProductionAccountCarrier(async () => native)({
        host,
        jobId,
        workspaceId: initial.workspaceId,
        context,
        signal: stop.signal,
        initial,
      });
      closeCarrier = carrier.close;
      const directory = () =>
        readDEntryAccountDirectory(context, selected, host.vmId, stop.signal, {
          allowArchivedAnchor: true,
        });
      const originalDirectory = await directory();
      carrier.didPublishDirectory?.({ revision: 1, ...originalDirectory });
      const frames: { type: string; streamId: string }[] = [];
      let denied: unknown;
      mux = carrier
        .mux({
          signal: stop.signal,
          publication: true,
          current: async (signal) => {
            signal.throwIfAborted();
            return context;
          },
          publish: async () => {},
          async send(serialized, _guard, signal, _publish, sources) {
            const frame = JSON.parse(serialized);
            if (frame.value?.type === 'order')
              expect(sources).toEqual([
                { employeeInstanceId: initial.employeeInstanceId },
              ]);
            const revokeDuringPublish =
              frame.value?.event === 'api-session/status' &&
              frame.value.args[1] === false;
            if (revokeDuringPublish) {
              frameWaiting = true;
              await releaseRevokedFrame.promise;
            }
            try {
              await publishDEntryAccountOutput(
                {
                  organizationId: initial.organizationId,
                  workspaceId: initial.workspaceId,
                  personId: initial.personId,
                  loginSessionId: login.id,
                  owner: {
                    accountId,
                    jobId,
                    vmId: host.vmId,
                    instanceId: host.instanceId,
                    generation: host.generation,
                    leaseEpoch: host.leaseEpoch,
                  },
                  sources: sources ?? [],
                },
                login.token,
                signal ?? stop.signal,
                () => frames.push(frame),
              );
            } catch (error) {
              if (revokeDuringPublish) denied = error;
              throw error;
            }
          },
          incoming: (async function* () {
            for (const endpoint of [
              '$events',
              'session/control',
              'workspace/follow',
            ])
              yield {
                type: 'open' as const,
                endpoint,
                streamId: endpoint,
                payload: { args: {} },
              };
            await openFocusedEvents.promise;
            yield {
              type: 'open' as const,
              endpoint: '$events',
              streamId: 'focused-events',
              payload: { args: {} },
            };
            await finish.promise;
          })(),
        })
        .catch((error) => {
          if (!stop.signal.aborted) throw error;
        });
      await expect
        .poll(() =>
          frames
            .slice(1)
            .map(({ streamId, type }) => ({ streamId, type }))
            .sort((a, b) => a.streamId.localeCompare(b.streamId)),
        )
        .toEqual([
          { type: 'item', streamId: '$events' },
          { type: 'item', streamId: 'session/control' },
          { type: 'item', streamId: 'workspace/follow' },
        ]);
      expect(frames[0]).toEqual({
        type: 'item',
        streamId: accountMuxSeatStream,
        value: { type: 'mux-seats', limit: accountMuxStreamLimit },
      });

      // The browser has selected its new admitted root while the last
      // published directory still contains just the original root.
      const queuedDirectory = { revision: 2, ...(await directory()) };
      selected = await createRoot();
      carrier.setSelection?.(selected, queuedDirectory.revision);
      carrier.didPublishDirectory?.(queuedDirectory);
      await expect.poll(() => listRequested).toBe(true);
      firstPrompt.resolve();
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: '$events',
          value: event(selected.nativeSessionId, true),
        });
      releaseList.resolve();
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: '$events',
          value: {
            type: 'emit',
            event: 'api-session/added',
            args: [
              {
                ...summary(selected.nativeSessionId),
                running: true,
                agentAvailable: true,
              },
            ],
          },
        });
      expect(frames).not.toContainEqual({
        type: 'item',
        streamId: '$events',
        value: event(foreignId, true),
      });
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'session/control',
          value: title(selected.nativeSessionId, 1),
        });
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'session/control',
          value: title(selected.nativeSessionId, 2),
        });
      expect(titleReads).toHaveLength(1);
      releaseTitleRead.resolve();
      await expect
        .poll(async () => {
          const [session] =
            await db`select title from allrice_chat_sessions where id=${selected.threadId}`;
          return {
            title: session?.title,
            streamErrors: frames.filter(({ type }) => type === 'error'),
          };
        })
        .toEqual({ title: nativeTitle, streamErrors: [] });
      await expect
        .poll(() => titleReads.filter((id) => id === initial.nativeSessionId))
        .toHaveLength(1);
      expect(
        titleReads.filter((id) => id === selected.nativeSessionId).length,
      ).toBeLessThanOrEqual(3);
      const list = await carrier.rpc(
        context,
        {
          accountId,
          endpoint: 'session/list',
          envelope: JSON.stringify({
            type: 'client-request',
            rpcId: 'new-session-list',
            method: 'session/list',
            payload: { args: { _request: {} } },
          }),
        },
        stop.signal,
      );
      expect(
        (await list.json()).result.value.items.map(
          (item: { sessionId: string }) => item.sessionId,
        ),
      ).toEqual([initial.nativeSessionId, selected.nativeSessionId]);

      const bothRoots = await directory();
      carrier.didPublishDirectory?.({
        revision: 3,
        ...bothRoots,
        roots: bothRoots.roots.toSorted(
          (left, right) =>
            Number(right.nativeSessionId === selected.nativeSessionId) -
            Number(left.nativeSessionId === selected.nativeSessionId),
        ),
      });
      openFocusedEvents.resolve();
      await expect.poll(() => focusedEventsWatching).toBe(true);
      revokedPrompt.resolve();
      await expect.poll(() => frameWaiting).toBe(true);
      await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${selected.threadId}`;
      afterArchive.resolve();
      // The unrelated root can still publish while the directory is stale.
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'session/control',
          value: title(initial.nativeSessionId, 2),
        });
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'workspace/follow',
          value: workspaceDelta,
        });
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'workspace/follow',
          value: workspaceOrder,
        });
      carrier.didPublishDirectory?.({
        revision: 4,
        ...(await directory()),
        nextCursor: 'current',
      });
      // Neither an old response nor an out-of-order page may bring the
      // archived root back into the projection of the new directory.
      carrier.didPublishDirectory?.({ revision: 3, ...bothRoots }, 'current');
      carrier.didPublishDirectory?.({ revision: 4, ...bothRoots }, 'stale');
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'focused-events',
          value: { type: 'emit', event: 'schedule/changed', args: [] },
        });
      afterDirectory.resolve();
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'session/control',
          value: title(initial.nativeSessionId, 3),
        });
      expect(frames).not.toContainEqual({
        type: 'item',
        streamId: 'session/control',
        value: title(selected.nativeSessionId, 3),
      });
      releaseRevokedFrame.resolve();
      await expect
        .poll(() => denied)
        .toMatchObject({ code: 'authorization_denied' });
      expect(frames).not.toContainEqual({
        type: 'item',
        streamId: '$events',
        value: event(selected.nativeSessionId, false),
      });
    } finally {
      stop.abort();
      firstPrompt.resolve();
      releaseList.resolve();
      titleReadStarted.resolve();
      releaseTitleRead.resolve();
      revokedPrompt.resolve();
      releaseRevokedFrame.resolve();
      afterArchive.resolve();
      afterDirectory.resolve();
      openFocusedEvents.resolve();
      finish.resolve();
      try {
        try {
          await mux;
        } finally {
          await closeCarrier?.();
        }
      } finally {
        vi.restoreAllMocks();
        await fixture.close();
      }
    }
  },
);

it.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'keeps the account mux live through directory, model, control and follow publication races',
  { timeout: 30_000 },
  async () => {
    const fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    const { db } = fixture;
    vi.spyOn(database, 'getDatabase').mockReturnValue(db);
    vi.stubEnv('DATABASE_URL', process.env.ALLRICE_TEST_DATABASE_URL);
    vi.spyOn(profile, 'readWorkerEmployeeWebSeal').mockResolvedValue({
      directory: 'test-profile',
    } as Awaited<ReturnType<typeof profile.readWorkerEmployeeWebSeal>>);
    vi.spyOn(profile, 'holdReleasedProfile').mockResolvedValue({
      injections: [],
    } as unknown as Awaited<ReturnType<typeof profile.holdReleasedProfile>>);
    const stopping = new AbortController();
    const signal = stopping.signal;
    const cleanup: (() => Promise<unknown> | void)[] = [];
    const showActivity = deferred<void>();
    const updateUsage = deferred<void>();
    const afterFollowFailure = deferred<void>();
    const publishWithdrawnChild = deferred<void>();
    const webReachedChild = deferred<void>();
    const releaseWeb = deferred<void>();
    const claimStarted = deferred<void>();
    const showStaleEvent = deferred<void>();
    const finishParallel = deferred<void>();
    const finishReconnect = deferred<void>();
    const parallelRunningPublished = deferred<void>();
    const parallelDetached = deferred<void>();
    const controlCancelled = deferred<void>();
    const controlStream = 'after-focused-withdrawal';
    const controlStreamId = controlStream + '-1';
    let drainCancelledControl = false;
    try {
      const { context, login, host, jobId, createRoot } =
        await accountResource(db);
      const initial = await createRoot();
      const other = await createRoot('另一位员工');
      const directoryOnly = await createRoot('目录中撤回的员工会话');
      const workerDirectoryOnly = await createRoot('Worker 发布前撤回的会话');
      const controlSource = await createRoot();
      const eventSource = await createRoot();
      const { binding } = (await readDEntryEmployeeSessionOrigin(initial, db))!;
      const leaf: string = randomUUID();
      const branch: string = randomUUID();
      const grandchild = randomUUID();
      const foreign = randomUUID();
      const running = new Set<string>();
      let reconnecting = false;
      const {
        ctx: nativeContext,
        directory,
      }: { ctx: Context; directory: string } = await subagentHost({
        rootId: initial.nativeSessionId,
        model: async ({ sessionId }: GenerateOptions) => {
          if (!sessionId) throw Error('Fixture model has no session');
          running.add(sessionId);
          await (reconnecting ? finishReconnect : finishParallel).promise;
          return [{ type: 'text', text: '验证并行终态完成' }];
        },
      });
      const controller = await mountFixtureSessionController(
        nativeContext,
        directory,
      );
      const terminalFrames = new Map<string, SessionControlFrame>();
      cleanup.push(
        nativeContext.sessionProjections.onChanged(
          (session, key, value, seq) => {
            if (key !== 'subagentTiming') return;
            const timing = value as {
              lastTurnCompleted?: boolean;
              settledMs: number;
            };
            if (timing.lastTurnCompleted)
              terminalFrames.set(session.id, {
                type: 'projection',
                sessionId: session.id,
                changes: [{ key, val: timing }],
                seq,
              });
          },
        ),
      );
      const parent = nativeContext.agents.get(
        SessionId(initial.nativeSessionId),
      );
      if (!parent) throw Error('Fixture root agent is unavailable');
      const activations = await Promise.all(
        ['调研 A', '调研 B'].map((label) =>
          nativeContext.subagents.startActivation({
            provider: 'spawn',
            label,
            delivery: 'caller',
            signal,
            parent,
            prompt: [{ type: 'text', text: label }],
          }),
        ),
      );
      const parallelIds: string[] = activations.map(({ childId }) => childId);
      await expect
        .poll(() => parallelIds.every((id) => running.has(id)))
        .toBe(true);
      const liveRows = (): Promise<SessionSummary[]> =>
        Promise.all(
          parallelIds.map(async (id) => {
            const sessionId = SessionId(id);
            const projections = await controller.projections(
              { sessionId },
              signal,
            );
            expect(projections?.kind).toBe('sequenced');
            expect(nativeContext.agents.get(sessionId)?.status).toBe('running');
            return {
              ...summary(id, initial.nativeSessionId),
              running: true,
              agentAvailable: true,
              ...(projections?.kind === 'sequenced' && { projections }),
            };
          }),
        );
      const coldRows = (rows: SessionSummary[]): SessionSummary[] =>
        rows.map((row) => ({
          ...row,
          running: false,
          agentAvailable: false,
          ...(row.projections && {
            projections: { ...row.projections, kind: 'cached' },
          }),
        }));
      const duringFirst = await liveRows();
      const pageIssue = {
        access: 'page' as const,
        scopeId: randomUUID(),
        identity: {
          organizationId: initial.organizationId,
          personId: initial.personId,
          workspaceId: initial.workspaceId,
          employeeInstanceId: initial.employeeInstanceId,
          threadId: initial.threadId,
          employeeRevision: binding.preset.employeeRevision,
          employeeVersionId: binding.preset.employeeVersionId,
        },
        root: {
          nativeSessionId: initial.nativeSessionId,
          rootBindingRef: 'parallel-activity-origin',
          rootOriginDigest: 'parallel-activity-binding',
        },
      };
      const guest = await hostFixture(
        { ...pageIssue, access: 'execute' },
        false,
      );
      cleanup.push(guest.close);
      guest.host.provide('workspaceRegistry', {
        archivedSessionIds: [],
        async archiveSession() {},
      } as unknown as Context['workspaceRegistry']);
      guest.host.provide('allriceAccountWorkspaceScope', {
        permits: async () => true,
      });
      guest.catalog.items = [summary(initial.nativeSessionId), ...duringFirst];
      let failRecheck = true;
      let failedRechecks = 0;
      Object.assign(guest.catalog, {
        async projections(
          request: Parameters<typeof controller.projections>[0],
          caller: AbortSignal,
        ) {
          const cut = await controller.projections(request, caller);
          if (request.sessionId === parallelIds[0] && failRecheck) {
            failRecheck = false;
            guest.catalog.beforeList = async () => {
              guest.catalog.beforeList = undefined;
              failedRechecks++;
              throw Error(
                'temporary native catalog read failure after exact projection',
              );
            };
          }
          return cut;
        },
      });
      await guest.host.plugin(PrincipalHost, {
        ...guest.config,
        profile: [guest.config.profile],
      });
      const graph = guest.host.allricePrincipal.observeProfileGraph({
        graph: () => ({ rev: 'parallel-terminal-projections' }),
        onGraphChanged: () => () => {},
      });
      guest.host.effect(() => graph.close);
      await graph.ready;
      const pageScope = Principal.methods['allricePrincipal/openScope'].invoke(
        guest.node.remote,
        { issue: pageIssue },
      );
      const pageFrames = pageScope[Symbol.asyncIterator]();
      expect(await pageFrames.next()).toMatchObject({
        value: { type: 'opened' },
      });
      cleanup.push(async () => {
        pageScope.send('close');
        pageScope.end();
        await pageFrames.return?.();
      });
      await db.begin(async (tx) => {
        for (const [id, parent] of [
          [leaf, initial.nativeSessionId],
          [branch, initial.nativeSessionId],
          [grandchild, branch],
          ...parallelIds.map((id) => [id, initial.nativeSessionId]),
        ])
          await pinDEntryEmployeeSession(tx, {
            ...binding,
            nativeSessionId: id!,
            parentNativeSessionId: parent!,
          });
      });
      const tokenUsage = {
        uncachedInputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };
      const subagentTiming = {
        settledMs: 1000,
        lastTurnCompleted: false,
        active: { since: 1000, through: 1300 },
      };
      let sequence = 4;
      const row = (id: string, parent: string) => ({
        ...summary(id, parent),
        running: true,
        agentAvailable: true,
        projections: {
          kind: 'sequenced',
          asOfSeq: sequence,
          values: {
            tokenUsage: {
              ...tokenUsage,
              outputTokens: sequence === 4 ? 20 : 32,
            },
            subagentTiming,
            subagentCatalog:
              id === branch
                ? [{ id: grandchild, mode: 'one-shot', createdAt: 1 }]
                : [],
          },
        },
      });
      const status = (id: string) => ({
        type: 'emit',
        event: 'api-session/status',
        args: [id, true],
      });
      const removed = (id: string) => ({
        type: 'emit',
        event: 'api-session/removed',
        args: [id],
      });
      const claims = new Map<
        string,
        {
          target: string;
          sequence: number;
          timeout: boolean;
          withdraw?: () => void;
        }
      >();
      let initialHistory = 0;
      let withdrawal: 'page-error' | 'follow-revoked' | undefined;
      let protectWithdrawnChild = false;
      let withdrawDirectory = true;
      let withdrawWorkerDirectory = true;
      let withdrawOrdinaryFrame: 'opening' | 'open' | undefined;
      let withdrawEvent = false;
      let replaySurvivor = false;
      const modelPublicationFailures: Error[] = [];
      let modelPublicationAttempts = 0;
      const { connectionId, model, provider, reasoningEffort } =
        ACCOUNT_OPENAI_SOL_HIGH;
      const ordinaryProjection = {
        type: 'projection',
        sessionId: other.nativeSessionId,
        changes: [{ key: 'tokenUsage', val: tokenUsage }],
        seq: 1,
      };
      const invokePage = vi.fn(
        async (call: DEntryPageNativeCall, caller: AbortSignal) => {
          switch (call.endpoint) {
            case 'allrice/follow-publication': {
              const offered = claims.get(String(call.args.frameId))!;
              expect(claims.delete(String(call.args.frameId))).toBe(true);
              if (offered.withdraw) {
                offered.withdraw();
                caller.throwIfAborted();
              }
              if (offered.timeout) {
                claimStarted.resolve();
                if (!caller.aborted) await once(caller, 'abort');
                throw caller.reason;
              }
              return {
                endpoint: call.endpoint,
                attachments: [],
                value: {
                  validForMs: 750,
                  observedMs: 0,
                  value: { target: offered.target, sequence: offered.sequence },
                },
              };
            }
            case 'allrice/subagent-publication': {
              const targets = call.args.targets as [string, string][];
              if (targets.some(([id]) => parallelIds.includes(id))) {
                const result = await Principal.methods[
                  'allricePrincipal/invokeScoped'
                ].invoke(
                  guest.node.remote,
                  { call: { ...call, scopeId: pageIssue.scopeId } },
                  caller,
                );
                if (!result.ok)
                  throw new RemoteError(
                    result.error.code,
                    result.error.message,
                    result.error.details,
                  );
                return result.value as DEntryPageNativeResult;
              }
              expect(
                targets.every(
                  ([id, parent]) =>
                    [leaf, branch].includes(id) &&
                    parent === initial.nativeSessionId,
                ),
              ).toBe(true);
              return {
                endpoint: call.endpoint,
                attachments: [],
                value: {
                  validForMs: 750,
                  observedMs: 0,
                  removed: [],
                  list: {
                    items: targets.map(([id, parent]) => row(id, parent)),
                  },
                },
              };
            }
            case 'session/list':
              return {
                endpoint: call.endpoint,
                attachments: [],
                value: {
                  items: [
                    summary(initial.nativeSessionId),
                    summary(other.nativeSessionId),
                    row(leaf, initial.nativeSessionId),
                    row(branch, initial.nativeSessionId),
                    row(foreign, 'foreign-parent'),
                    row(grandchild, branch),
                    ...(reconnecting ? guest.catalog.items.slice(1) : []),
                  ],
                },
              };
            default:
              throw Error('Unexpected Guest RPC ' + call.endpoint);
          }
        },
      );
      type OpenNative = Parameters<typeof createProductionAccountCarrier>[0];
      const native = {
        host,
        jobId,
        revoked: signal,
        adapter: {
          accountModelSelection: { connectionId, openAiSolHigh: () => true },
        },
        async assertCurrent(_context: unknown, active: AbortSignal) {
          active.throwIfAborted();
        },
        owner: {
          acquirePrincipal: ({
            scopeId,
            root,
          }: {
            scopeId: string;
            root: { nativeSessionId: string };
          }) => ({
            async run() {
              const target = root.nativeSessionId;
              function offer(
                sequence: number,
                timeout = false,
                withdraw?: () => void,
              ) {
                const id = randomUUID();
                claims.set(id, { target, sequence, timeout, withdraw });
                return { scopeId, value: { allriceFollowFrame: id } };
              }
              return {
                opened: { followWithdrawals: true },
                revoked: signal,
                invokePage,
                async *stream(_call: unknown, active: AbortSignal) {
                  yield {
                    scopeId,
                    value: {
                      type: 'ready',
                      clientId: 'fixture',
                      host: { home: '/work' },
                    },
                  };
                  if (reconnecting) {
                    if (!active.aborted) await once(active, 'abort');
                    return;
                  }
                  await showActivity.promise;
                  yield { scopeId, value: status(leaf) }; // missed native added
                  yield { scopeId, value: status(branch) };
                  yield { scopeId, value: status(foreign) };
                  yield { scopeId, value: status(grandchild) };
                  for (const id of parallelIds)
                    yield { scopeId, value: status(id) };
                  parallelRunningPublished.resolve();
                  await parallelDetached.promise;
                  // A misses the final usage delta. B misses the entire
                  // terminal control edge but still has native disposal.
                  yield { scopeId, value: removed(parallelIds[1]!) };
                  await showStaleEvent.promise;
                  yield { scopeId, value: status(eventSource.nativeSessionId) };
                  yield { scopeId, value: status(other.nativeSessionId) };
                  await publishWithdrawnChild.promise;
                  yield { scopeId, value: removed(parallelIds[1]!) };
                },
                streamPage(call: DEntryPageNativeCall, active: AbortSignal) {
                  const failed = new AbortController();
                  const loss = withdrawal;
                  const controlMode = withdrawOrdinaryFrame;
                  const replay = replaySurvivor;
                  async function* frames() {
                    if (call.endpoint === 'session/control') {
                      if (controlMode === 'opening') {
                        yield { scopeId, value: ordinaryProjection };
                        return;
                      }
                      yield {
                        scopeId,
                        value: {
                          type: 'baseline',
                          value: {
                            projections:
                              replay && target === initial.nativeSessionId
                                ? {
                                    [leaf]: {
                                      asOfSeq: sequence,
                                      values: { tokenUsage },
                                    },
                                  }
                                : {},
                          },
                        },
                      };
                      if (controlMode === 'open') {
                        yield {
                          scopeId,
                          value: {
                            ...ordinaryProjection,
                            sessionId: controlSource.nativeSessionId,
                          },
                        };
                        return;
                      }
                      if (replay) {
                        yield {
                          scopeId,
                          value: { ...ordinaryProjection, seq: 2 },
                        };
                        await new Promise<void>((resolve) => {
                          if (active.aborted) resolve();
                          else
                            active.addEventListener('abort', () => resolve(), {
                              once: true,
                            });
                        });
                        return;
                      }
                      await updateUsage.promise;
                      yield {
                        scopeId,
                        value: {
                          type: 'projection',
                          sessionId: leaf,
                          changes: [{ key: 'tokenUsage', val: tokenUsage }],
                          seq: sequence,
                        },
                      };
                      await parallelDetached.promise;
                      yield {
                        scopeId,
                        value: terminalFrames.get(parallelIds[0]!),
                      };
                      return;
                    }
                    expect(call.endpoint).toBe('session/follow');
                    expect(call.args.allriceFollowPublication).toBe(true);
                    yield offer(
                      1,
                      target === initial.nativeSessionId &&
                        ++initialHistory === 1,
                      loss &&
                        (() => {
                          const error = {
                            code: 'remote-access/denied' as const,
                            message: 'Native session follow unavailable',
                            details: {
                              action: 'session/follow',
                              reason: 'session-changed' as const,
                            },
                          };
                          failed.abort(
                            loss === 'page-error'
                              ? error
                              : new RemoteError(
                                  error.code,
                                  error.message,
                                  error.details,
                                ),
                          );
                        }),
                    );
                    if (target === other.nativeSessionId) {
                      await afterFollowFailure.promise;
                      yield offer(2);
                    }
                  }
                  return Object.assign(frames(), { failed: failed.signal });
                },
              };
            },
            async close() {},
          }),
        },
      } as unknown as Awaited<ReturnType<OpenNative>>;
      const openCarrier = createProductionAccountCarrier(async () => native);
      let accountCarrier: Awaited<ReturnType<typeof openCarrier>> | undefined;
      const owner = createStageAAccountWorkbenchOwner({
        lifetime: signal,
        async openCarrier(...args) {
          accountCarrier = await openCarrier(...args);
          const carrier = accountCarrier;
          return {
            ...carrier,
            mux: (socket) =>
              carrier.mux({
                ...socket,
                incoming: (async function* () {
                  for await (const frame of socket.incoming) {
                    yield frame;
                    if (
                      frame.type === 'cancel' &&
                      frame.streamId === controlStreamId
                    )
                      controlCancelled.resolve();
                  }
                })(),
              }),
          };
        },
        runtime: {
          service: {
            resolve: async () => host,
            assertCurrentBinding: async () => {},
          },
          openWorkbenchRoot: async () => initial,
          runningControl: async () => ({ host, jobId }),
        } as unknown as Parameters<
          typeof createStageAAccountWorkbenchOwner
        >[0]['runtime'],
      });
      cleanup.push(() => owner.close());
      const { accountId } = await owner.bootstrap(
        context,
        {
          workspaceId: initial.workspaceId,
          employeeInstanceId: initial.employeeInstanceId,
          threadId: initial.threadId,
        },
        signal,
      );
      const handlers = createDEntryAccountWorkbenchHandlers(signal, {
        owner: () => owner,
        authenticate: authenticateSession,
        assertOpen: async () => {},
        async publishAccount(
          proof,
          token,
          active,
          write,
          sql,
          budget,
          streamTerminal,
        ) {
          if (
            withdrawWorkerDirectory &&
            proof.sources.some(
              ({ threadId }) => threadId === workerDirectoryOnly.threadId,
            )
          ) {
            withdrawWorkerDirectory = false;
            await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${workerDirectoryOnly.threadId}`;
          }
          const publish = () =>
            publishDEntryAccountOutput(
              proof,
              token,
              active,
              write,
              sql ?? db,
              budget,
              streamTerminal,
            );
          if (
            drainCancelledControl &&
            proof.sources.length === 1 &&
            proof.sources[0]?.threadId === other.threadId
          ) {
            drainCancelledControl = false;
            await publish();
            // Hold the publication's return after enqueue and outside the
            // database transaction until the browser cancels this stream.
            await waitForDEntryAccountRead(controlCancelled.promise, active);
            active.throwIfAborted();
            return;
          }
          const projectsModel = proof.sources.some(
            ({ modelSelectionRevision }) =>
              modelSelectionRevision !== undefined,
          );
          const attempt = projectsModel ? ++modelPublicationAttempts : 0;
          try {
            if (attempt === 1) {
              // Commit the first picker choice after the carrier observed an
              // empty picker and before the Worker locks it for publication.
              await db`insert into allrice_d_entry_account_model_selections
                (organization_id,workspace_id,person_id,employee_instance_id,connection_id,model,effort,revision)
                values (${initial.organizationId},${initial.workspaceId},${initial.personId},${initial.employeeInstanceId},
                  ${connectionId},${model},${reasoningEffort},1)`;
            } else if (attempt === 3) {
              await db.begin(async (tx) => {
                await lockDEntryAccountModelSelection(tx, initial, true);
                await publish();
              });
              return;
            }
            await publish();
          } catch (error) {
            if (projectsModel && error instanceof Error)
              modelPublicationFailures.push(error);
            throw error;
          }
        },
      });
      cleanup.push(() => handlers.close());
      const worker = createServer((request, response) => {
        void handlers.handle(request, response).then(
          (handled) => {
            if (!handled) response.writeHead(404).end();
          },
          (error: unknown) => response.destroy(error as Error),
        );
      });
      worker.on('upgrade', (request, socket, head) => {
        void handlers.upgrade(request, socket, head);
      });
      const workerOrigin = await listen(worker);
      vi.stubEnv('ALLRICE_WORKER_INTERNAL_URL', workerOrigin);
      cleanup.push(() => closeServer(worker));

      const web = createServer((request, response) => {
        if (request.url === '/') {
          response.writeHead(200, { 'content-type': 'text/html' });
          response.end('<!doctype html><title>Account mux fixture</title>');
        } else response.writeHead(404).end();
      });
      const webOrigin = await listen(web);
      const port = Number(new URL(webOrigin).port);
      const gateway = createDEntryNativeGateway({
        port,
        probe: async () => new Response(null, { status: 204 }),
        publishAccount: async (
          proof: Parameters<typeof publishDEntryAccountOutput>[0],
          token: string,
          active: AbortSignal,
          write: () => void,
          sql?: typeof db,
          budget?: Parameters<typeof publishDEntryAccountOutput>[5],
          streamTerminal?: true,
        ) => {
          if (
            withdrawDirectory &&
            proof.sources.some(
              ({ threadId }) => threadId === directoryOnly.threadId,
            )
          ) {
            withdrawDirectory = false;
            await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${directoryOnly.threadId}`;
          }
          const sourceThread =
            proof.sources.length === 1 ? proof.sources[0]?.threadId : undefined;
          const archivedSource =
            withdrawOrdinaryFrame === 'open' &&
            sourceThread === controlSource.threadId
              ? controlSource
              : withdrawEvent && sourceThread === eventSource.threadId
                ? eventSource
                : undefined;
          if (archivedSource) {
            if (archivedSource === controlSource) replaySurvivor = true;
            withdrawEvent = false;
            withdrawOrdinaryFrame = undefined;
            await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${archivedSource.threadId}`;
          }
          if (
            withdrawOrdinaryFrame === 'opening' &&
            sourceThread === other.threadId
          ) {
            withdrawOrdinaryFrame = undefined;
            // Simulate a stale observation between Worker and Web. The real
            // database publication must reject the mismatched root binding.
            proof = {
              ...proof,
              sources: proof.sources.map((source) =>
                source.nativeSessionId === other.nativeSessionId
                  ? { ...source, nativeWorkspaceId: randomUUID() }
                  : source,
              ),
            };
          }
          if (
            protectWithdrawnChild &&
            proof.sources.some(({ directSubagentIds }) =>
              directSubagentIds?.includes(parallelIds[1]!),
            )
          ) {
            webReachedChild.resolve();
            await releaseWeb.promise;
          }
          await publishDEntryAccountOutput(
            proof,
            token,
            active,
            write,
            sql ?? db,
            budget,
            streamTerminal,
          );
        },
      });
      web.on('upgrade', (request, socket, head) => {
        void gateway.upgrade(request, socket, head);
      });
      cleanup.push(async () => {
        await gateway.close();
        await closeServer(web);
      });
      const muxUrl =
        webOrigin.replace('http:', 'ws:') +
        '/api/v1/d-entry/account-mux?' +
        new URLSearchParams({
          accountId,
          organizationId: host.organizationId,
          workspaceId: initial.workspaceId,
        });
      const frames: unknown[] = [];
      const directories: string[] = [];
      const closeCodes: number[] = [];
      const received = new EventEmitter();
      const receive = (raw: string) => {
        if (raw.startsWith('allrice-account-v1 ')) directories.push(raw);
        else {
          const frame = parseRemoteStreamServerMessage(raw);
          frames.push(frame);
          received.emit(frame.streamId, frame);
        }
      };
      let send: (value: string) => void | Promise<void>;
      let closeClient: () => Promise<void>;
      if (process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1') {
        const browser = await chromium.launch({
          executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
        });
        cleanup.push(() => browser.close());
        const page = await browser.newPage();
        await page
          .context()
          .addCookies([
            { name: 'allrice_session', value: login.token, url: webOrigin },
          ]);
        await page.goto(webOrigin);
        await page.exposeFunction('recordMuxFrame', receive);
        await page.exposeFunction('recordMuxClose', (code: number) =>
          closeCodes.push(code),
        );
        const client = await page.evaluateHandle(async (url) => {
          const browser = window as unknown as {
            recordMuxFrame(value: string): void;
            recordMuxClose(code: number): void;
          };
          const socket = new window.WebSocket(url);
          socket.addEventListener('message', (event) =>
            browser.recordMuxFrame(event.data),
          );
          socket.addEventListener('close', (event) =>
            browser.recordMuxClose(event.code),
          );
          await new Promise<void>((resolve, reject) => {
            socket.addEventListener('open', () => resolve(), { once: true });
            socket.addEventListener(
              'error',
              () => reject(Error('Chromium mux upgrade failed')),
              { once: true },
            );
          });
          return socket;
        }, muxUrl);
        send = (value) =>
          client.evaluate((socket, frame) => socket.send(frame), value);
        closeClient = () =>
          client.evaluate(
            (socket) =>
              new Promise<void>((resolve) => {
                socket.addEventListener('close', () => resolve(), {
                  once: true,
                });
                socket.close(1000);
              }),
          );
      } else {
        const browser = new WebSocket(muxUrl, {
          headers: {
            origin: webOrigin,
            cookie: 'allrice_session=' + login.token,
          },
        });
        cleanup.push(() => browser.terminate());
        browser.on('message', (data) => receive(String(data)));
        browser.on('close', (code) => closeCodes.push(code));
        await once(browser, 'open');
        send = (value) => browser.send(value);
        closeClient = async () => {
          const closed = once(browser, 'close');
          browser.close(1000);
          await closed;
        };
      }
      const open = (streamId: string, endpoint: string, args = {}) =>
        send(
          JSON.stringify({
            type: 'open',
            streamId,
            endpoint,
            payload: { args },
          }),
        );
      function observeControl(prefix: string) {
        type Baseline = { type: 'baseline'; value: unknown };
        type Delta = {
          type: 'projection';
          sessionId: string;
          seq: number;
          changes: { key: string; val: unknown }[];
        };
        let count = 0;
        const baselines: Baseline[] = [];
        const deltas: Delta[] = [];
        const failures: unknown[] = [];
        const stream = new RemoteStream<Baseline | Delta>(
          {
            generation: {
              getSnapshot: () => ({ id: 1, host: { home: '/work' } }),
              subscribe: () => () => {},
            },
          },
          {
            name: 'session control stream',
            async *open(active) {
              const streamId = `${prefix}-${++count}`;
              const incoming = on(received, streamId, { signal: active });
              let ended = false;
              try {
                await open(streamId, 'session/control');
                for await (const [item] of incoming) {
                  const frame = item as ReturnType<
                    typeof parseRemoteStreamServerMessage
                  >;
                  if (frame.type === 'item')
                    yield frame.value as Baseline | Delta;
                  else {
                    ended = true;
                    if (frame.type === 'error')
                      throw new Error(frame.error.message, {
                        cause: frame.error,
                      });
                    return;
                  }
                }
              } finally {
                await incoming.return?.();
                if (!ended && !signal.aborted && !closeCodes.length)
                  await send(JSON.stringify({ type: 'cancel', streamId }));
              }
            },
            ended: (accepted) =>
              accepted
                ? new RemoteStreamCarrierError(
                    'session control stream ended without a terminal result',
                  )
                : new Error(
                    'session control stream ended before its opening snapshot',
                  ),
          },
        );
        const snapshots = new RemoteSnapshotStream<Baseline, Delta>(stream, {
          name: 'session control stream',
          isSnapshot: (value): value is Baseline => value.type === 'baseline',
          replace: (baseline) => baselines.push(baseline),
          update: (delta) => deltas.push(delta),
          failed: (error) => failures.push(error),
        });
        cleanup.push(() => snapshots.dispose());
        snapshots.start();
        return { snapshots, baselines, deltas, failures };
      }
      const follow = (sessionId: string) => ({
        request: { address: { kind: 'session', sessionId } },
      });
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: accountMuxSeatStream,
          value: { type: 'mux-seats', limit: accountMuxStreamLimit },
        });
      await expect.poll(() => directories.join('\n')).toContain(other.threadId);
      expect(directories.join('\n')).toContain(initial.threadId);
      expect(directories.join('\n')).not.toContain(directoryOnly.threadId);
      expect(directories.join('\n')).not.toContain(
        workerDirectoryOnly.threadId,
      );
      expect(withdrawDirectory).toBe(false);
      expect(withdrawWorkerDirectory).toBe(false);
      await open('events', '$events');
      await open('control', 'session/control');
      await expect
        .poll(() => frames)
        .toContainEqual(
          expect.objectContaining({
            type: 'item',
            streamId: 'events',
            value: expect.objectContaining({ type: 'ready' }),
          }),
        );
      const expectedModel = (streamId: string) => ({
        type: 'item',
        streamId,
        value: expect.objectContaining({
          type: 'projection',
          sessionId: initial.nativeSessionId,
          changes: [
            {
              key: 'modelSelection',
              val: {
                next: { model, provider, reasoningEffort },
                lastUsed: null,
              },
            },
          ],
        }),
      });
      await expect.poll(() => frames).toContainEqual(expectedModel('control'));
      expect(modelPublicationFailures[0]).toBeInstanceOf(
        DEntryAccountPublicationStale,
      );
      await open('policy-control', 'session/control');
      await expect
        .poll(() => frames)
        .toContainEqual(expectedModel('policy-control'));
      expect(modelPublicationFailures[1]).toBeInstanceOf(
        DEntryAccountModelPolicyBusy,
      );
      expect(closeCodes).toEqual([]);
      const coldList = await fetch(
        workerOrigin + '/internal/d-entry/account/rpc',
        {
          method: 'POST',
          signal,
          headers: {
            authorization: `Bearer ${login.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            accountId,
            organizationId: host.organizationId,
            endpoint: 'session/list',
            envelope: JSON.stringify({
              type: 'client-request',
              rpcId: randomUUID(),
              method: 'session/list',
              payload: { args: { _request: {} } },
            }),
          }),
        },
      );
      expect(coldList.status).toBe(200);
      expect(await coldList.json()).toMatchObject({ result: { ok: true } });
      await open('history', 'session/follow', follow(initial.nativeSessionId));
      await open('other', 'session/follow', follow(other.nativeSessionId));
      await claimStarted.promise;
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'other',
          value: { target: other.nativeSessionId, sequence: 1 },
        });
      await expect
        .poll(() => frames)
        .toContainEqual(
          expect.objectContaining({
            type: 'item',
            streamId: 'events',
            value: {
              type: 'emit',
              event: 'api-session/added',
              args: [
                expect.objectContaining({
                  sessionId: leaf,
                  parentSessionId: initial.nativeSessionId,
                  running: true,
                  agentAvailable: true,
                  projections: {
                    kind: 'sequenced',
                    asOfSeq: 4,
                    values: { tokenUsage, subagentTiming, subagentCatalog: [] },
                  },
                }),
              ],
            },
          }),
        );
      expect(frames).not.toContainEqual({
        type: 'item',
        streamId: 'events',
        value: status(leaf),
      });
      showActivity.resolve();
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'events',
          value: status(leaf),
        });
      await expect
        .poll(() => frames)
        .toContainEqual(
          expect.objectContaining({
            streamId: 'events',
            value: {
              type: 'emit',
              event: 'api-session/added',
              args: [
                expect.objectContaining({
                  sessionId: branch,
                  projections: {
                    kind: 'sequenced',
                    asOfSeq: 4,
                    values: { tokenUsage, subagentTiming },
                  },
                }),
              ],
            },
          }),
        );
      sequence = 19;
      updateUsage.resolve();
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'control',
          value: {
            type: 'projection',
            sessionId: leaf,
            seq: 19,
            changes: [
              { key: 'tokenUsage', val: { ...tokenUsage, outputTokens: 32 } },
            ],
          },
        });
      await parallelRunningPublished.promise;
      for (const row of duringFirst) {
        await expect
          .poll(() => frames)
          .toContainEqual({
            type: 'item',
            streamId: 'events',
            value: status(row.sessionId),
          });
      }
      finishParallel.resolve();
      await Promise.all(activations.map(({ result }) => result));
      const expectSettled = async (streamId: string, outputTokens: number) => {
        const frame = (id: string, projections: unknown) => ({
          type: 'item',
          streamId,
          value: {
            type: 'emit',
            event: 'api-session/added',
            args: [
              expect.objectContaining({
                sessionId: id,
                running: false,
                projections,
              }),
            ],
          },
        });
        for (const id of parallelIds) {
          const sessionId = SessionId(id);
          expect(nativeContext.sessions.get(sessionId)).toBeUndefined();
          // First prove the account client received a terminal cut. Reading
          // exact projections here beforehand could warm the cold cache.
          await expect
            .poll(() => frames)
            .toContainEqual(
              frame(
                id,
                expect.objectContaining({
                  kind: 'sequenced',
                  values: expect.objectContaining({
                    subagentTiming: {
                      lastTurnCompleted: true,
                      lastTurnEndedAt: expect.any(Number),
                      settledMs: expect.any(Number),
                    },
                    tokenUsage: expect.objectContaining({ outputTokens }),
                  }),
                }),
              ),
            );
          const cut = await controller.projections({ sessionId }, signal);
          if (cut?.kind !== 'sequenced')
            throw Error('Missing cold native projection');
          expect(frames).toContainEqual(
            frame(id, {
              kind: 'sequenced',
              asOfSeq: cut.asOfSeq,
              values: expect.objectContaining({
                tokenUsage: cut.values.tokenUsage,
                subagentTiming: cut.values.subagentTiming,
              }),
            }),
          );
        }
      };
      // The directory can still serve a checkpoint taken during the turn.
      // Neither child can be opened by this browser-side mux client.
      guest.catalog.items = [
        summary(initial.nativeSessionId),
        ...coldRows(duringFirst),
      ];
      parallelDetached.resolve();
      await expectSettled('events', 7);
      expect(failedRechecks).toBe(1);
      expect(closeCodes).toEqual([]);
      await expect
        .poll(() => frames, { timeout: accountPublicationClaimMaxMs + 2_000 })
        .toContainEqual({
          type: 'error',
          streamId: 'history',
          error: {
            code: 'gateway/unavailable',
            message: 'ENTRY_ACTION_UNAVAILABLE',
            details: {
              stage: 'follow-claim-timeout',
              claimTiming: {
                offerSendMs: expect.any(Number),
                webWaitMs: expect.any(Number),
                guestWaitMs: expect.any(Number),
              },
            },
          },
        });
      expect(closeCodes).toEqual([]);
      const replayedHistory = frames.filter(
        (frame) => (frame as { streamId: string }).streamId === 'history',
      );
      expect(replayedHistory).toHaveLength(1);
      expect(
        invokePage.mock.calls.filter(
          ([call]) => call.endpoint === 'allrice/follow-publication',
        ),
      ).toHaveLength(2);
      await open(
        'reopened-history',
        'session/follow',
        follow(initial.nativeSessionId),
      );
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'reopened-history',
          value: { target: initial.nativeSessionId, sequence: 1 },
        });
      for (const first of ['page-error', 'follow-revoked'] as const) {
        withdrawal = first;
        await open(first, 'session/follow', follow(initial.nativeSessionId));
        await expect
          .poll(() => frames)
          .toContainEqual(
            expect.objectContaining({
              type: 'error',
              streamId: first,
              error: expect.objectContaining({ code: 'remote-access/denied' }),
            }),
          );
        expect(closeCodes).toEqual([]);
      }
      withdrawal = undefined;
      const baseline = { type: 'baseline', value: { projections: {} } };
      withdrawOrdinaryFrame = 'opening';
      await open('opening-control', 'session/control');
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'opening-control',
          value: baseline,
        });
      expect(frames).not.toContainEqual(
        expect.objectContaining({
          type: 'item',
          streamId: accountMuxSeatStream,
          value: { type: 'stream-released', streamId: 'opening-control' },
        }),
      );
      const scheduleInvalidations = () =>
        frames.filter((frame) =>
          isDeepStrictEqual(frame, {
            type: 'item',
            streamId: 'events',
            value: { type: 'emit', event: 'schedule/changed', args: [] },
          }),
        ).length;
      const beforeControlWithdrawal = scheduleInvalidations();
      withdrawOrdinaryFrame = 'open';
      const recovered = observeControl('active-control');
      await expect
        .poll(() => recovered.deltas)
        .toContainEqual({ ...ordinaryProjection, seq: 2 });
      expect(recovered.baselines).toEqual([baseline, baseline]);
      expect(recovered.failures).toEqual([]);
      expect(frames).toContainEqual({
        type: 'end',
        streamId: 'active-control-1',
      });
      expect(directories.at(-1)).not.toContain(controlSource.threadId);
      expect(directories.at(-1)).toContain(other.threadId);
      expect(recovered.deltas).toContainEqual({
        type: 'projection',
        sessionId: leaf,
        seq: sequence,
        changes: Object.entries(
          row(leaf, initial.nativeSessionId).projections.values,
        ).map(([key, val]) => ({ key, val })),
      });
      await expect
        .poll(scheduleInvalidations)
        .toBe(beforeControlWithdrawal + 1);
      await recovered.snapshots.dispose();
      expect(frames).not.toContainEqual({
        type: 'item',
        streamId: 'opening-control',
        value: ordinaryProjection,
      });
      expect(frames).not.toContainEqual({
        type: 'item',
        streamId: 'active-control-1',
        value: {
          ...ordinaryProjection,
          sessionId: controlSource.nativeSessionId,
        },
      });
      const beforeEventWithdrawal = scheduleInvalidations();
      withdrawEvent = true;
      showStaleEvent.resolve();
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'events',
          value: status(other.nativeSessionId),
        });
      expect(frames).not.toContainEqual({
        type: 'item',
        streamId: 'events',
        value: status(eventSource.nativeSessionId),
      });
      expect(directories.at(-1)).not.toContain(eventSource.threadId);
      expect(withdrawEvent).toBe(false);
      expect(closeCodes).toEqual([]);
      // The authorized directory replay also invalidates schedule reads.
      // Drain that notification before fencing the blocked child update.
      await expect.poll(scheduleInvalidations).toBe(beforeEventWithdrawal + 1);
      const previousEvents = frames.filter(
        (frame) => (frame as { streamId: string }).streamId === 'events',
      );
      protectWithdrawnChild = true;
      publishWithdrawnChild.resolve();
      await webReachedChild.promise;
      await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${initial.threadId}`;
      releaseWeb.resolve();
      afterFollowFailure.resolve();
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'other',
          value: { target: other.nativeSessionId, sequence: 2 },
        });
      expect(
        frames.filter(
          (frame) =>
            (frame as { streamId: string; type: string }).streamId ===
              'events' && (frame as { type: string }).type !== 'end',
        ),
      ).toEqual(previousEvents);
      expect(JSON.stringify(frames)).not.toContain(foreign);
      expect(JSON.stringify(frames)).not.toContain(grandchild);
      await db`update allrice_employee_instances set archived_at=clock_timestamp() where id=${initial.employeeInstanceId}`;
      const refreshed = await fetch(
        workerOrigin + '/internal/d-entry/account/status',
        {
          method: 'POST',
          signal,
          headers: {
            authorization: `Bearer ${login.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            accountId,
            organizationId: host.organizationId,
            workspaceId: initial.workspaceId,
          }),
        },
      );
      expect(refreshed.status).toBe(200);
      const refreshedBody = await refreshed.text();
      expect(refreshedBody).not.toContain(initial.threadId);
      expect(refreshedBody).toContain(other.threadId);
      // The HTTP body can arrive before the Worker records its published
      // directory. Open the shared stream after the carrier sees the cut.
      await expect
        .poll(
          () => {
            const roots = accountCarrier?.publishedDirectoryRootIds?.();
            return (
              roots && {
                withdrawn: !roots.includes(initial.nativeSessionId),
                surviving: roots.includes(other.nativeSessionId),
              }
            );
          },
          { timeout: 5_000 },
        )
        .toEqual({ withdrawn: true, surviving: true });
      drainCancelledControl = true;
      const afterWithdrawal = observeControl(controlStream);
      await expect
        .poll(() => afterWithdrawal.deltas)
        .toContainEqual({ ...ordinaryProjection, seq: 2 });
      expect(afterWithdrawal.baselines).toEqual([baseline]);
      expect(afterWithdrawal.failures).toEqual([]);
      await afterWithdrawal.snapshots.dispose();
      expect(drainCancelledControl).toBe(false);
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: accountMuxSeatStream,
          value: { type: 'stream-released', streamId: controlStreamId },
        });
      expect(closeCodes).toEqual([]);
      // Restore only the fixture's previous grants. Lose the socket while
      // both next turns are live, then re-open against their stale checkpoints.
      await db`update allrice_employee_instances set archived_at=null where id=${initial.employeeInstanceId}`;
      await db`update allrice_chat_sessions set archived_at=null where id=${initial.threadId}`;
      protectWithdrawnChild = false;
      reconnecting = true;
      running.clear();
      await Promise.all(
        parallelIds.map((id) =>
          nativeContext.subagents.sendMessage(
            parent,
            SessionId(id),
            [{ type: 'text', text: '断线期间继续调研' }],
            { signal },
          ),
        ),
      );
      await expect
        .poll(() => parallelIds.every((id) => running.has(id)))
        .toBe(true);
      const duringReconnect = await liveRows();
      await closeClient();
      await expect.poll(() => closeCodes).toEqual([1000]);
      finishReconnect.resolve();
      await expect
        .poll(() =>
          parallelIds.every((id) => !nativeContext.sessions.get(SessionId(id))),
        )
        .toBe(true);
      guest.catalog.items = [
        summary(initial.nativeSessionId),
        ...coldRows(duringReconnect),
      ];
      const secondSocket = new WebSocket(muxUrl, {
        headers: {
          origin: webOrigin,
          cookie: 'allrice_session=' + login.token,
        },
      });
      cleanup.push(() => secondSocket.terminate());
      secondSocket.on('message', (data) => receive(String(data)));
      await once(secondSocket, 'open');
      await expect.poll(() => directories.at(-1)).toContain(initial.threadId);
      secondSocket.send(
        JSON.stringify({
          type: 'open',
          streamId: 'reconnect-events',
          endpoint: '$events',
          payload: { args: {} },
        }),
      );
      await expectSettled('reconnect-events', 14);
      const secondClosed = once(secondSocket, 'close');
      secondSocket.close(1000);
      expect((await secondClosed)[0]).toBe(1000);
    } finally {
      stopping.abort();
      showActivity.resolve();
      updateUsage.resolve();
      finishParallel.resolve();
      finishReconnect.resolve();
      parallelDetached.resolve();
      showStaleEvent.resolve();
      publishWithdrawnChild.resolve();
      releaseWeb.resolve();
      afterFollowFailure.resolve();
      controlCancelled.resolve();
      try {
        for (const close of cleanup.reverse()) await close();
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        await fixture.close();
      }
    }
  },
);
