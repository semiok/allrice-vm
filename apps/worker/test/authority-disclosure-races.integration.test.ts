import type { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocket as WsClient } from 'ws';
import { SessionId } from '@deepseek-ai/dsh-session';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import { ReasoningEffortId, ToolCallId } from '@deepseek-ai/dsh-llm';
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace';
import * as PrincipalHost from '@allrice/d-entry-principal/host';
import {
  accountBrowserPresencePing,
  accountAttachmentRequestIdHeader,
  accountFramePrefix,
  accountMuxSeatStream,
  accountMuxStreamLimit,
  accountDisabledSocketCode,
  accountEntrySessionHeader,
  sessionRevocationReasonHeader,
  accountPortalDeadlineHeader,
  brandMediaRelease,
  brandMediaConversationSelector,
  BrandMediaAiTicketSchema,
  encodeEmployeeFileMention,
  DEntryAccountWorkbenchRootSchema,
  DEntryModelDisclosureSchema,
  type DEntryEmployeeSessionBinding,
  type DEntryIdentity,
  type DEntryModelDisclosure,
  dEntryEmployeeAgentPresetId,
  type DEntryAccountDirectory,
  type DEntryAccountHostKey,
  type DEntryModelDisclosureProof,
  type RequestContext,
} from '@allrice/contracts';
import {
  accountNavigationClaimPrefix,
  accountNavigationReleasePrefix,
  accountPublicationKindHeader,
  accountPublicationPeerHeader,
  addEmployeeInstanceModule,
  assertDEntryAccountHostReader,
  assertDEntryAccountBrowserRelease,
  assertDEntryBrandMediaCutoverAdmission,
  authenticateSession,
  claimDEntryEmployeeSessionRoot,
  closeDEntryAuthorityFeeds,
  commandBrandMediaUser,
  createChatSession,
  createDEntryCutoverGateStore,
  createDEntryAccountHostStore,
  createDEntryTaskQueue,
  createEmployeeInstance,
  createSession,
  DEntryAccountPublicationSourceDenied,
  dEntryReleasePolicyKey,
  listOrganizationPeople,
  pinDEntryEmployeeSession,
  publishDEntryAccountOutput,
  publishDEntryBrandMediaBootstrap,
  readAccountBrandMediaGrant,
  readDEntryAccountDirectory,
  readLockedPersonVmEmployeeInstructions,
  readPlatformModelSettings,
  requireEmployeePanelsAccess,
  revokeSession,
  setEmployeeInstanceModuleEnabled,
  setOrganizationAccountStatus,
  type DEntryAccountPublicationSource,
  type DEntryAccountPublication,
} from '@allrice/database';
import { expect, it, vi } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright-core';
import * as database from '../../../packages/database/src/core/client.ts';
import { ensureGeneralEmployeeInstance } from '../../../packages/database/src/employees/employee-instances.ts';
import { createRunAuthorityFixture } from '../../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../packages/database/src/runtime.fixture.ts';
import { deferred } from '../../../packages/model-gateway/src/gateway.fixture.ts';
import {
  hostFixture,
  issue,
  summary,
} from '../../../packages/d-entry-principal/test/host-fixture.js';
import { createDEntryPrincipalControl } from '../src/d-entry/principal-control.js';
import * as releasedProfile from '../src/d-entry/released-profile.js';
import { renderEmployeeInstructions } from '../src/native-web/employee-instructions.js';
import { createProductionAccountCarrier } from '../src/native-web/production-account-carrier.js';
import * as productionModel from '../src/person-vm/production-native-model-execution.js';
import * as gatewayModule from '@allrice/model-gateway';
import { createProductionPersonVmAuthority } from '../src/person-vm/production-authority.js';
import { PersonVmError } from '@allrice/person-vm';
import { accountBrandMediaDescriptor } from '../src/native-web/account-brand-media-descriptor.js';
import { withAccountPromptScope } from '../src/native-web/account-prompt-scope.js';
import { setupNativeWebFixture } from '../src/native-web/owner.native.fixture.js';
import { publishBrandMediaReference } from './account-brand-media-reference.fixture.js';
import { enqueueBrandMediaFixture } from './account-brand-media-ai.fixture.js';
import { openBrandMediaControlFixture } from './account-brand-media-control.fixture.js';
import { openBrandMediaModelFixture } from './account-brand-media-model.fixture.js';
import { AccountWorkbenchCarrierLoginDenied } from '../src/native-web/account-authority-cache.js';
import {
  captureDEntryAccountPublicationOwner,
  captureDEntryAccountPublicationSource,
  captureDEntryModelDisclosure,
  createDEntryAccountWorkbenchHandlers,
  type DEntryAccountDocument,
} from '../src/d-entry/account-workbench-http.js';
type Emit = typeof publishDEntryAccountOutput;
type PanelHandler = (
  request: Request,
  route: { params: Promise<{ panelEmployeeInstanceId: string }> },
) => Promise<Response>;
type RealtimeGateway = {
  matches(request: IncomingMessage): boolean;
  upgrade: (
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ) => Promise<void>;
  close(): Promise<void>;
};
type RelayServer = Server & { dEntryNativeGateway: RealtimeGateway | null };
// Resolve Next in the Web workspace. The request stores and body writer are
// the same modules used by the custom server's real route handlers.
const nextModule = createRequire(
  new URL('../../web/package.json', import.meta.url),
);
nextModule('next/dist/server/node-environment-baseline.js');
const { workAsyncStorage } = nextModule(
  'next/dist/server/app-render/work-async-storage.external.js',
) as { workAsyncStorage: AsyncLocalStorage<{ route: string }> };
const { workUnitAsyncStorage } = nextModule(
  'next/dist/server/app-render/work-unit-async-storage.external.js',
) as { workUnitAsyncStorage: AsyncLocalStorage<object> };
const { createRequestStoreForAPI } = nextModule(
  'next/dist/server/async-storage/request-store.js',
) as { createRequestStoreForAPI(request: IncomingMessage, url: URL): object };
const { pipeToNodeResponse } = nextModule(
  'next/dist/server/pipe-readable.js',
) as {
  pipeToNodeResponse(
    body: ReadableStream<Uint8Array>,
    response: ServerResponse,
  ): Promise<void>;
};

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('fixture listener');
  return 'http://127.0.0.1:' + address.port;
}

function closeServer(server: Server) {
  server.closeAllConnections();
  return new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

/** The provider returns a tool call and its answer. DSH owns the accepted
 * input, tool result, model references, journal receipts and history page. */
async function runBrandHistoryTurn(input: {
  db: ReturnType<typeof database.getDatabase>;
  context: RequestContext;
  binding: DEntryEmployeeSessionBinding;
  host: DEntryAccountHostKey;
  jobId: string;
  identity: DEntryIdentity;
  privateTitle: string;
  articleId: string;
  material: { mention: string; text: string };
  signal: AbortSignal;
}) {
  const { db, context, binding, host, jobId, identity, signal } = input;
  const sessionId = SessionId(binding.nativeSessionId);
  const toolName = accountBrandMediaDescriptor.readTool.name;
  const question = `${brandMediaConversationSelector}\n请结合我选的资料读取这篇品牌文章，并告诉我文章标题。`;
  const prompt = question + '\n' + input.material.mention;
  const ordinaryReply = '已收到你的品牌工作台查询。';
  const derivedReply = '当前文章标题为 ' + input.privateTitle;
  const store = createDEntryAccountHostStore(db, undefined, {
    requireCutover: true,
  });
  const queue = createDEntryTaskQueue(db, store, { requireCutover: true });
  const relay = await openBrandMediaControlFixture(host, store, db, jobId);
  const cleanup: (() => Promise<void>)[] = [() => relay.close()];
  const roots: string[] = [];
  let turn:
    | {
        accepted: ReturnType<typeof deferred<void>>;
        referenceArrived: ReturnType<typeof deferred<void>>;
        model: Awaited<ReturnType<typeof openBrandMediaModelFixture>>;
      }
    | undefined;
  const errors: unknown[] = [];
  const server = createServer((req, res) => {
    const current = turn;
    if (req.url === '/v1/reference') current?.referenceArrived.resolve();
    const serve =
      req.url === '/v1/account-control'
        ? relay.handle(req, res)
        : current
          ? current.accepted.promise.then(() => current.model.handle(req, res))
          : Promise.reject(Error('Model call outside the current turn'));
    void serve.catch((error: unknown) => {
      errors.push(error);
      res.destroy(error instanceof Error ? error : undefined);
    });
  });
  try {
    const origin = await listen(server);
    const {
      configuration: { connectionId },
    } = await readPlatformModelSettings(db);
    await db`update allrice_model_connections set status='ready' where id=${connectionId}`;
    const cli = createRequire(
      new URL(
        '../../../packages/dsh-web-composition/package.json',
        import.meta.url,
      ),
    ).resolve('@deepseek-ai/dsh/package.json');
    const fixture = await setupNativeWebFixture(
      join(dirname(cli), 'lib/bin.js'),
      roots,
      cleanup,
      undefined,
      {
        accountHost: true,
        accountHostKey: host,
        accountControlSecret: relay.secret,
        accountBrandMedia: 'production-control',
        nativeMemoryEnabled: true,
        accountVocationalControl: true,
        accountSubagentControl: true,
        identity,
        loginSessionId: context.sessionId,
        startupTimeoutMs: 20_000,
      },
      {
        origin,
        capability: relay.capability,
        provider: 'openai-codex',
        model: 'gpt-6.2-sol',
        accountModelSelection: { connectionId },
        modelInfo: {
          provider: 'openai-codex',
          id: 'gpt-6.2-sol',
          name: 'BrandMedia provider fixture',
          reasoning: {
            efforts: [{ id: ReasoningEffortId('high'), name: 'High' }],
            defaultEffort: ReasoningEffortId('high'),
          },
        },
      },
    );
    expect(
      await fixture.owner.createRootFor(context, { sessionId }, signal),
    ).toMatchObject({ ok: true, value: { sessionId } });
    const continuationReply = '第 1 篇是 ' + input.privateTitle;
    async function runTurn(
      text: string,
      scenario: 'brand' | 'combined' | 'continuation',
    ) {
      const selectBrand = scenario === 'combined';
      const probe = scenario === 'brand';
      const writeGates: boolean[] = [];
      const requestId = randomUUID();
      const request = {
        sessionId,
        requestId,
        mode: 'queue' as const,
        content: [{ type: 'text' as const, text }],
      };
      const task = await queue.enqueuePrompt(
        context,
        binding,
        { requestId, input: { request } },
        signal,
      );
      const claimed = await queue.reserve(host);
      if (!claimed || claimed.id !== task.id) throw Error('Missing A4 claim');
      const armed = await queue.arm(host, claimed, 'dispatch');
      if (!armed?.attempt) throw Error('Missing A4 attempt');
      let rounds = 0;
      const accepted = deferred<void>();
      const referenceArrived = deferred<void>();
      // The AI fixture does not ordinarily need current @file input preparation.
      // Pass through the same installed reference preparer as the production Worker.
      type Attach = ReturnType<
        typeof productionModel.createProductionNativeModelExecution
      >['attach'];
      let prepare: Awaited<ReturnType<Attach>>['prepareReferences'];
      const makeModel = productionModel.createProductionNativeModelExecution;
      const installModel = vi
        .spyOn(productionModel, 'createProductionNativeModelExecution')
        .mockImplementation(() => {
          const original = makeModel();
          return {
            ...original,
            async attach(...args) {
              const installed = await original.attach(...args);
              prepare = installed.prepareReferences;
              return installed;
            },
          };
        });
      const makeGateway = gatewayModule.createModelGateway;
      const routeGateway = vi
        .spyOn(gatewayModule, 'createModelGateway')
        .mockImplementation((options) =>
          makeGateway({
            ...options,
            authority: {
              ...options.authority,
              requiresCompleteModelRequest(call) {
                const required =
                  options.authority.requiresCompleteModelRequest!(call);
                if (call.native.attemptKind === 'assistant')
                  writeGates.push(required);
                return required;
              },
            },
            prepareReferences(...args) {
              if (!prepare)
                throw Error('The native file source is not installed');
              return prepare(...args);
            },
          }),
        );
      let model;
      try {
        model = await openBrandMediaModelFixture({
          context,
          host,
          binding,
          runId: task.id,
          fixture,
          cleanup,
          origin,
          signal,
          verifyWireInput(text, tools) {
            if (probe) {
              expect(text).not.toContain(input.material.text);
              expect(tools).toContainEqual(
                expect.objectContaining({ name: toolName }),
              );
              return;
            }
            const memory = [
              'mcp__allrice__memory_read',
              'mcp__allrice__memory_remember',
            ];
            if (rounds === 0)
              expect(tools).toEqual(
                expect.arrayContaining(
                  memory.map((name) => expect.objectContaining({ name })),
                ),
              );
            if (!selectBrand) {
              expect(text).toContain(derivedReply);
              return;
            }
            expect(text).toContain(input.material.text);
            if (rounds === 0) {
              expect(text).toContain(JSON.stringify(question).slice(1, -1));
              expect(tools).toContainEqual(
                expect.objectContaining({ name: toolName }),
              );
            } else {
              expect(text).toContain(input.privateTitle);
            }
          },
          async *stream(_call, request) {
            const round = rounds++;
            if (probe) {
              yield { type: 'text-delta', index: 0, text: '收到。' };
              yield { type: 'finish', reason: { kind: 'stop' } };
              return;
            }
            if (!selectBrand) {
              expect(JSON.stringify(request.messages)).toContain(derivedReply);
              expect(request.messages).toContainEqual(
                expect.objectContaining({
                  role: 'user',
                  content: expect.arrayContaining([
                    { type: 'text', text: '1' },
                  ]),
                }),
              );
              yield { type: 'text-delta', index: 0, text: continuationReply };
              yield { type: 'finish', reason: { kind: 'stop' } };
            } else if (round === 0) {
              expect(request.tools?.map(({ name }) => name)).toContain(
                toolName,
              );
              yield { type: 'text-delta', index: 0, text: ordinaryReply };
              yield {
                type: 'tool-call-delta',
                index: 1,
                id: ToolCallId(randomUUID()),
                name: toolName,
                argumentsDelta: JSON.stringify({
                  view: 'article',
                  articleId: input.articleId,
                }),
              };
              yield { type: 'finish', reason: { kind: 'tool-calls' } };
            } else {
              expect(JSON.stringify(request.messages)).toContain(
                input.privateTitle,
              );
              expect(JSON.stringify(request.messages)).toContain(
                input.material.text,
              );
              yield { type: 'text-delta', index: 0, text: derivedReply };
              yield { type: 'finish', reason: { kind: 'stop' } };
            }
          },
        });
      } finally {
        routeGateway.mockRestore();
        installModel.mockRestore();
      }
      turn = { accepted, referenceArrived, model };
      const issue = {
        scopeId: armed.attempt.attemptId,
        access: 'execute' as const,
        identity,
        root: {
          nativeSessionId: sessionId,
          rootOriginDigest: 'fixture-native-brand-source',
          rootBindingRef: 'fixture-owner-root',
        },
      };
      try {
        const ack = await withAccountPromptScope(
          fixture.owner,
          issue,
          context,
          requestId,
          { memory: true },
          signal,
          async (principal, observer, markAccepted) => {
            await principal.invoke(
              {
                endpoint: 'session/prompt',
                scopeId: issue.scopeId,
                args: TYPERT_REMOTE.methods['session/prompt']
                  .input({ strict: true })
                  .create()
                  .parse({ request }),
              },
              signal,
            );
            markAccepted();
            const messageId = await observer.readInsertedMessageId(signal);
            if (!messageId) throw Error('Missing Guest inbox evidence');
            await Promise.race([
              referenceArrived.promise,
              observer.settled.then((outcome) => {
                throw Error(
                  'Native prompt ended before reference issuance: ' + outcome,
                );
              }),
            ]);
            const proof = await fixture.owner.readNativeAttemptFor(
              context,
              { kind: 'session', sessionId },
              signal,
            );
            if (!proof) throw Error('Missing Guest occurrence evidence');
            const receipt = {
              receiptId: messageId,
              messageId,
              cursor: proof.cursor,
            };
            expect(await queue.accepted(host, armed, receipt)).toBe(true);
            accepted.resolve();
            return { kind: 'accepted', settled: observer.settled, receipt };
          },
        );
        await expect(ack.settled).resolves.toBe('ended');
        expect(errors).toEqual([]);
        expect(rounds).toBe(selectBrand ? 2 : 1);
        expect(writeGates).toEqual(Array<boolean>(rounds).fill(true));
        await model.finish();
        expect(
          await queue.terminal(
            host,
            armed,
            'succeeded',
            ack.receipt.receiptId,
            ack.receipt,
          ),
        ).toBe(true);
      } finally {
        accepted.resolve();
      }
      return issue;
    }
    await runTurn(
      `${brandMediaConversationSelector}\n打开品牌工作台。`,
      'brand',
    );
    await runTurn(prompt, 'combined');
    const issue = await runTurn('1', 'continuation');
    const pageIssue = {
      ...issue,
      scopeId: randomUUID(),
      access: 'page' as const,
    };
    const reader = fixture.owner.acquirePrincipal(pageIssue, signal, context);
    try {
      const principal = await reader.run(signal);
      const result = await principal.invokePage(
        {
          kind: 'page',
          scopeId: pageIssue.scopeId,
          endpoint: 'session/events',
          args: {
            request: { address: { kind: 'session', sessionId } },
          },
        },
        signal,
      );
      expect(result.attachments).toEqual([]);
      const followId = randomUUID();
      const follow = principal.streamPage(
        {
          kind: 'page',
          scopeId: pageIssue.scopeId,
          endpoint: 'session/follow',
          followId,
          args: {
            allriceFollowPublication: true,
            request: { address: { kind: 'session', sessionId } },
          },
        },
        signal,
      );
      const stream = follow[Symbol.asyncIterator]();
      try {
        const snapshot = await stream.next();
        if (snapshot.done) throw Error('Missing native follow snapshot');
        const offer = snapshot.value.value as { allriceFollowFrame?: string };
        if (!offer.allriceFollowFrame)
          throw Error('Missing native follow offer');
        const pinned = await principal.invokePage(
          {
            kind: 'page',
            scopeId: pageIssue.scopeId,
            endpoint: 'allrice/follow-publication',
            args: { followId, frameId: offer.allriceFollowFrame },
          },
          signal,
        );
        expect(pinned.attachments).toEqual([]);
        const frame = pinned.value as { value: unknown; history: unknown };
        expect(frame.value).toMatchObject({ type: 'snapshot' });
        return {
          proof: DEntryModelDisclosureSchema.parse(result.modelDisclosure),
          page: result.value,
          follow: {
            value: frame.value,
            proof: DEntryModelDisclosureSchema.parse(frame.history),
          },
          prompt,
          ordinaryReply,
          derivedReply,
          continuationReply,
        };
      } finally {
        await stream.return?.();
      }
    } finally {
      await reader.close();
    }
  } finally {
    turn?.accepted.resolve();
    if (server.listening) await closeServer(server);
    for (const close of cleanup.reverse()) await close();
    await Promise.all(
      roots.map((dir) => rm(dir, { recursive: true, force: true })),
    );
  }
}

type AuthoritySink =
  'http-body' | 'ws-mux' | 'directory' | 'model-delta' | 'native-terminal';
type Receipt =
  | {
      kind:
        'native-start' | 'revoke-committed' | 'backpressure' | 'worker-handoff';
    }
  | { kind: 'handoff'; ordinal: number; terminal?: true };
type AuthoritySample = {
  sink: AuthoritySink;
  revoked: boolean;
  expectedNativeStarts: number;
  expectedItems: number;
  expectedTerminal: boolean;
  backpressured: boolean;
  receipts: Receipt[];
};
type Trial = {
  sink: AuthoritySink;
  login: Awaited<ReturnType<typeof createSession>>;
  attempt: number;
  holdAt?: number;
  holdBeforeClaim?: true;
  holdModelFollow?: true;
  webCredential?: 'missing-credential' | 'invalid-credential';
  followPg?: { worker: number; web: number };
  receipts: Receipt[];
  observed: string[];
  atGate?: ReturnType<typeof deferred<void>>;
  resume?: ReturnType<typeof deferred<void>>;
  beforeWorkerPublication?: (proof: DEntryAccountPublication) => Promise<void>;
  beforeBrandView?: () => Promise<void>;
  beforePanelWrite?: () => void;
  nativeHistory?: {
    proof: DEntryModelDisclosure;
    page: unknown;
    follow: { value: unknown; proof: DEntryModelDisclosure };
  };
  modelHistory?: {
    protectedText: string;
    proof: DEntryModelDisclosureProof;
  };
  attachmentRequestId?: string;
  closeCode?: number;
  readDirectory?: (
    login: RequestContext,
    signal: AbortSignal,
  ) => Promise<DEntryAccountDirectory>;
  beforeCurrent?: (login: RequestContext, signal: AbortSignal) => Promise<void>;
  refresh?: {
    ready: Promise<void>;
    read(
      login: RequestContext,
      signal: AbortSignal,
    ): Promise<DEntryAccountDirectory>;
  };
};

function isScopedDenial(trial: Trial, proof: DEntryAccountPublication) {
  // The fixture's only account-only mux output after source revocation is
  // the error receipt. Its exact payload is asserted at the browser below.
  return (
    proof.sources.length === 0 &&
    (trial.sink === 'ws-mux' || trial.sink === 'native-terminal') &&
    trial.receipts.some(({ kind }) => kind === 'revoke-committed')
  );
}

function queueTrial(
  sink: AuthoritySink,
  login: Trial['login'],
  revoked: boolean,
): Trial {
  return {
    sink,
    login,
    attempt: 0,
    receipts: [],
    observed: [],
    ...(revoked && { atGate: deferred<void>(), resume: deferred<void>() }),
  };
}

it.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'orders durable revocation against actual account browser body and mux writes',
  { timeout: 120_000 },
  async () => {
    const fixture = await createRuntimeFixtureDatabase({
      ownDatabase: true,
      ownSchemaOnly: true,
    });
    const { db, databaseUrl } = fixture;
    if (!databaseUrl) throw Error('Missing isolated authority feed database');
    vi.stubEnv('DATABASE_URL', databaseUrl);
    vi.stubEnv('ALLRICE_STORAGE_ROOT', fixture.storageRoot);
    vi.stubEnv(
      'ALLRICE_D_ENTRY_WEB_PUBLICATION_SECRET',
      randomBytes(32).toString('hex'),
    );
    const databaseMock = vi.spyOn(database, 'getDatabase').mockReturnValue(db);
    const stop = new AbortController();
    const peers = new Set<WsClient>();
    let worker: Server | undefined;
    let web: RelayServer | undefined;
    let handlers:
      ReturnType<typeof createDEntryAccountWorkbenchHandlers> | undefined;
    let owner: DEntryAccountDocument | undefined;
    let expiredDocument: DEntryAccountDocument | undefined;
    let trial: Trial | undefined;
    let browser: Browser | undefined;
    let guest: Awaited<ReturnType<typeof hostFixture>> | undefined;
    let principal: ReturnType<typeof createDEntryPrincipalControl> | undefined;
    let carrier:
      | Awaited<ReturnType<ReturnType<typeof createProductionAccountCarrier>>>
      | undefined;
    try {
      const [
        { AllRiceHttpServer, handleDEntryBrowserHttp },
        { createDEntryNativeGateway },
        { controlAccountWorkbench, probeAccountWorkbench },
        { PATCH: patchSession },
        {
          commandEmployeeBrandMedia,
          readEmployeeBrandMedia,
          readEmployeeBrandMediaContext,
          employeeBrandMediaAi,
        },
        { readCapabilityBrandMedia },
        { authoritySinks, verifyAuthorityAcceptance },
      ] = await Promise.all([
        vi.importActual<{
          AllRiceHttpServer: new () => RelayServer;
          handleDEntryBrowserHttp(
            request: IncomingMessage,
            response: ServerResponse,
            work: () => Promise<void>,
            publish: Emit,
          ): Promise<void>;
        }>('../../web/server.mjs'),
        vi.importActual<{
          createDEntryNativeGateway(input: {
            port: number;
            connect?: (url: URL, options: object) => WsClient;
            publishAccount: Emit;
          }): RealtimeGateway;
        }>('../../web/server/d-entry-native.mjs'),
        vi.importActual<{
          controlAccountWorkbench(
            request: Request,
            operation: string,
          ): Promise<Response>;
          probeAccountWorkbench(request: Request): Promise<Response>;
        }>('../../web/lib/d-entry/account-workbench-http.ts'),
        vi.importActual<{
          PATCH(
            request: Request,
            route: { params: Promise<{ id: string }> },
          ): Promise<Response>;
        }>('../../web/app/api/v1/sessions/[id]/route.ts'),
        vi.importActual<{
          commandEmployeeBrandMedia: PanelHandler;
          readEmployeeBrandMedia: PanelHandler;
          readEmployeeBrandMediaContext: PanelHandler;
          employeeBrandMediaAi: PanelHandler;
        }>('../../web/lib/d-entry/employee-brand-media-http.ts'),
        vi.importActual<{
          readCapabilityBrandMedia: PanelHandler;
        }>('../../web/lib/d-entry/employee-capability-reads.ts'),
        // Benchmark tooling is loaded with its own TS runtime settings.
        vi.importActual<{
          authoritySinks: readonly AuthoritySink[];
          verifyAuthorityAcceptance(samples: AuthoritySample[]): unknown[];
        }>('../../../scripts/bench-42-speed/authority-acceptance.ts'),
      ]);
      const policy = createDEntryCutoverGateStore(db);
      const plan = {
        cutoverId: randomUUID(),
        generation: '41',
        fence: randomUUID(),
        plan: 'a'.repeat(64),
      };
      await policy.freeze(plan);
      await policy.openOnce(plan, 'b'.repeat(64), async () => 'b'.repeat(64));
      const {
        org: organizationId,
        user: personId,
        workspace: workspaceId,
        assignment,
      } = await createRunAuthorityFixture(db, { configure: false });
      await ensureGeneralEmployeeInstance(db, assignment);
      await db`insert into allrice_settings(scope_type,key,value)
        values ('system', ${dEntryReleasePolicyKey}, ${db.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: [{ organizationId, personId }],
        })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
      const setBrowserRelease = (active: boolean) =>
        db`update allrice_settings set value=${db.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: active ? [{ organizationId, personId }] : [],
        })} where scope_type='system' and key=${dEntryReleasePolicyKey}`;
      const login = await createSession(personId);
      const context = await authenticateSession(login.token, {
        organizationId,
        workspaceId,
      });
      if (!context) throw Error('fixture login');
      const employee = await createEmployeeInstance(context, {
        expectedOwnerId: personId,
        workspaceId,
        requestId: randomUUID(),
        profile: { name: 'publication fixture' },
      });
      const thread = await createChatSession(
        context,
        {
          workspaceId,
          employeeInstanceId: employee.id,
          title: 'publication fixture',
        },
        { executionGeneration: '4.0' },
      );
      const identity = await requireEmployeePanelsAccess(context, {
        workspaceId,
        employeeInstanceId: employee.id,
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
      const brandRoot = DEntryAccountWorkbenchRootSchema.parse({
        organizationId,
        personId,
        vmId: host.vmId,
        workspaceId,
        employeeInstanceId: employee.id,
        threadId: thread.id,
        nativeWorkspaceId: randomUUID(),
        nativeSessionId: randomUUID(),
      });
      const root = {
        ...brandRoot,
        cwd: `/work/employees/${employee.id}`,
      };
      const preset = {
        agentPreset: dEntryEmployeeAgentPresetId(
          employee.id,
          identity.employeeRevision,
          identity.employeeVersionId,
        ),
        employeeRevision: identity.employeeRevision,
        employeeVersionId: identity.employeeVersionId,
      };
      await db.begin(async (tx) => {
        await tx`insert into person_virtual_machines
          (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
          values (${personId},${host.vmId},${organizationId},'running','warm',true,
            ${host.instanceId},${host.leaseEpoch},'{}')`;
        await tx`insert into allrice_d_entry_account_hosts
          (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
          values (${personId},${organizationId},${host.vmId},${host.instanceId},${host.leaseEpoch},
            ${host.generation},'running',${jobId},clock_timestamp())`;
        const profile = await readLockedPersonVmEmployeeInstructions(
          tx,
          identity,
        );
        await claimDEntryEmployeeSessionRoot(tx, root, {
          ...preset,
          instructions: renderEmployeeInstructions(profile),
        });
        await pinDEntryEmployeeSession(tx, {
          ...root,
          parentNativeSessionId: null,
          preset,
        });
      });
      const source: DEntryAccountPublicationSource = {
        employeeInstanceId: root.employeeInstanceId,
        threadId: root.threadId,
        nativeWorkspaceId: root.nativeWorkspaceId,
        nativeSessionId: root.nativeSessionId,
      };
      const followSource = {
        ...source,
        employeeVersionId: preset.employeeVersionId,
        employeeRevision: preset.employeeRevision,
      };
      function recordFollowPg(
        active: Trial,
        proof: DEntryAccountPublication,
        hop: 'worker' | 'web',
      ) {
        if (
          active.followPg &&
          proof.sources.some(
            ({ employeeVersionId }) =>
              employeeVersionId === preset.employeeVersionId,
          )
        )
          active.followPg[hop]++;
      }
      let scope = { accountId: randomUUID(), organizationId, workspaceId };
      const connectedAccounts = new Set<string>();
      const directory: DEntryAccountDirectory = {
        revision: 1,
        workspace: {
          organizationId,
          workspaceId,
          viewerId: personId,
          employees: [],
          sessions: [],
        },
        roots: [],
      };
      const privateBody = JSON.stringify({
        receipt: 'fixture-only-'.repeat(8_192),
      });
      function document(login: RequestContext): DEntryAccountDocument {
        const documentScope = scope;
        return {
          scope: documentScope,
          personId,
          loginSessionId: login.sessionId!,
          vmId: host.vmId,
          revoked: stop.signal,
          setConnected(connected) {
            if (connected) connectedAccounts.add(documentScope.accountId);
            else connectedAccounts.delete(documentScope.accountId);
          },
          browserPresence: {
            assertEligible: assertDEntryAccountBrowserRelease,
            track: async (_active, _checking, proof) => {
              await proof;
            },
          },
          assertCurrent: async (caller, signal) => {
            signal.throwIfAborted();
            await trial?.beforeCurrent?.(caller, signal);
            captureDEntryAccountPublicationOwner({ host, jobId }, source);
          },
          async directory(initial, signal) {
            return trial?.readDirectory
              ? trial.readDirectory(initial, signal)
              : directory;
          },
          async select(_login, _input, _signal, publish) {
            const result = {
              directory: { ...directory, roots: [brandRoot] },
              threadId: root.threadId,
            };
            await publish?.(result, () => {});
            return result;
          },
          async uploadAttachment(login, input, body, signal) {
            trial!.receipts.push({ kind: 'native-start' });
            expect(input.sessionId).toBe(root.nativeSessionId);
            trial!.attachmentRequestId = login.requestId;
            for await (const chunk of body(signal))
              expect(chunk.byteLength).toBeGreaterThan(0);
            return { sessionId: input.sessionId, requestId: login.requestId };
          },
          async rpc() {
            trial!.receipts.push({ kind: 'native-start' });
            captureDEntryAccountPublicationSource(() => source);
            const observed = trial!.nativeHistory;
            if (observed) {
              captureDEntryModelDisclosure(observed.proof);
              return Response.json({
                type: 'server-response',
                rpcId: 'portal-directory-fixture',
                result: { ok: true, value: observed.page },
              });
            }
            const history = trial!.modelHistory;
            if (history) {
              captureDEntryModelDisclosure({
                sourceNativeSessionId: root.nativeSessionId,
                proofs: [history.proof],
                records: [[1, 0]],
              });
              return Response.json({
                type: 'server-response',
                rpcId: 'portal-directory-fixture',
                result: {
                  ok: true,
                  value: {
                    records: [
                      {
                        type: 'event',
                        event: {
                          seq: 1,
                          time: 1,
                          type: 'assistant/message',
                          data: { text: history.protectedText },
                        },
                      },
                    ],
                    hasMore: false,
                  },
                },
              });
            }
            return new Response(privateBody, {
              headers: { 'content-type': 'application/json' },
            });
          },
          async bundle() {
            return Buffer.alloc(0);
          },
          async brandMediaBootstrap(context, { calendar }, signal, deliver) {
            captureDEntryAccountPublicationSource(() => source);
            await trial?.beforeBrandView?.();
            await publishDEntryBrandMediaBootstrap(
              context,
              brandRoot,
              calendar,
              signal,
              async (tx) => {
                await assertDEntryBrandMediaCutoverAdmission(tx);
                await assertDEntryAccountHostReader(tx, host, jobId, signal);
              },
              (view, assertFresh) => {
                deliver(view, assertFresh);
                trial!.receipts.push({ kind: 'worker-handoff' });
                return undefined;
              },
              db,
            );
          },
          async changeSession(_context, input) {
            if (!('archived' in input.change))
              return {
                state: 'active',
                activity: [{ kind: 'turn', items: [{ id: 'isolated-turn' }] }],
              };
            const [state] = await db<{ archived_at: Date | null }[]>`
              update allrice_chat_sessions
              set archived_at = case when ${input.change.archived} then clock_timestamp() else null end
              where id=${thread.id} returning archived_at`;
            return {
              state: 'changed',
              session: {
                ...thread,
                archivedAt: state?.archived_at?.toISOString() ?? null,
              },
            };
          },
          async mux(socket) {
            const refresh = trial?.refresh;
            if (refresh) {
              await refresh.ready;
              await socket.publish(refresh.read(login, socket.signal));
            }
            for await (const input of socket.incoming) {
              if (input.type !== 'open') continue;
              const running = trial!;
              running.receipts.push({ kind: 'native-start' });
              const streamId = input.streamId;
              if (
                input.endpoint === 'session/follow' &&
                running.nativeHistory
              ) {
                const { value, proof } = running.nativeHistory.follow;
                await socket.sendPinned!(
                  [followSource],
                  socket.signal,
                  async (active) => {
                    active.throwIfAborted();
                    return {
                      deadline: performance.now() + 750,
                      observedMs: 0,
                      validForMs: 750,
                      frame: JSON.stringify({ type: 'item', streamId, value }),
                      modelDisclosure: proof,
                    };
                  },
                  streamId,
                  'root-follow',
                );
                await socket.finishFollow!(
                  JSON.stringify({ type: 'end', streamId }),
                  socket.signal,
                );
                continue;
              }
              // Exercise the actual Worker/Web claim protocol. The isolated
              // Guest archive holder itself is exercised in host.test.ts.
              const sendDelta = (ordinal: number) =>
                socket.sendPinned!(
                  [followSource],
                  socket.signal,
                  async (signal) => {
                    signal.throwIfAborted();
                    return {
                      deadline: performance.now() + 750,
                      observedMs: 0,
                      validForMs: 750,
                      frame: JSON.stringify({
                        type: 'item',
                        streamId,
                        value: ['fixture-delta', ordinal],
                      }),
                    };
                  },
                  streamId,
                  'root-follow',
                );
              try {
                await sendDelta(0);
                if (running.sink !== 'native-terminal') await sendDelta(1);
                // Web holds the second item until revocation commits. Let the
                // Worker check the terminal against the committed assignment.
                if (running.sink === 'ws-mux' && running.resume)
                  await running.resume.promise;
                await socket.sendBatch!(
                  [JSON.stringify({ type: 'end', streamId })],
                  socket.signal,
                  [source],
                  streamId,
                );
              } catch (error) {
                if (!(error instanceof DEntryAccountPublicationSourceDenied))
                  throw error;
                await socket.send(
                  JSON.stringify({
                    type: 'error',
                    streamId,
                    error: {
                      code: 'gateway/forbidden',
                      message: 'ENTRY_ACTION_UNAVAILABLE',
                      details: {},
                    },
                  }),
                  undefined,
                  undefined,
                  undefined,
                  [],
                );
              }
            }
          },
        };
      }
      const installed = {
        lookup: () => owner,
        expired: (id: string) =>
          expiredDocument?.scope.accountId === id ? expiredDocument : undefined,
        prepare: async () => ({ state: 'preparing' as const }),
        firstEntry: async () => ({ state: 'preparing' as const }),
        async bootstrap(): Promise<never> {
          throw Error('unexpected fixture bootstrap');
        },
      };
      handlers = createDEntryAccountWorkbenchHandlers(stop.signal, {
        owner: () => installed,
        authenticate: authenticateSession,
        assertOpen: async () => {},
        publishAccount: async (proof, token, signal, write) => {
          const active = trial!;
          recordFollowPg(active, proof, 'worker');
          if (active.beforeWorkerPublication)
            await active.beforeWorkerPublication(proof);
          return publishDEntryAccountOutput(
            proof,
            token,
            signal,
            () => {
              write();
              if (!isScopedDenial(active, proof))
                active.receipts.push({ kind: 'worker-handoff' });
            },
            db,
          );
        },
      });
      worker = createServer((request, response) => {
        void handlers!.handle(request, response).then((matched) => {
          if (!matched) response.writeHead(404).end();
        });
      });
      worker.on('upgrade', (request, socket, head) => {
        const header = 'x-allrice-account-web-publication-v1';
        if (trial?.webCredential === 'missing-credential')
          delete request.headers[header];
        else if (trial?.webCredential === 'invalid-credential')
          request.headers[header] = '0'.repeat(64);
        void handlers!.upgrade(request, socket, head);
      });
      const workerOrigin = await listen(worker);
      vi.stubEnv('ALLRICE_WORKER_INTERNAL_URL', workerOrigin);
      const panel = '/api/v1/d-entry/panels/' + employee.id + '/brand-media';
      const panelReads = new Map([
        [panel, readCapabilityBrandMedia],
        [panel + '/workspace', readEmployeeBrandMedia],
        [panel + '/workspace/context', readEmployeeBrandMediaContext],
        [panel + '/workspace/ai', employeeBrandMediaAi],
      ]);
      web = new AllRiceHttpServer();
      const origin = await listen(web);
      let page: Page | undefined;
      if (process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1') {
        browser = await chromium.launch({
          headless: true,
          executablePath:
            process.env.ALLRICE_BROWSER_EXECUTABLE ??
            (process.platform === 'darwin'
              ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
              : undefined),
        });
        page = await browser.newPage();
      }
      const gate: typeof publishDEntryAccountOutput = async (
        proof,
        token,
        signal,
        write,
      ) => {
        if (proof.brandMediaPanel) {
          const active = trial!;
          active.beforePanelWrite?.();
          if (active.atGate) {
            active.atGate.resolve();
            await active.resume!.promise;
          }
          return publishDEntryAccountOutput(proof, token, signal, write, db);
        }
        if (!proof.owner && !proof.navigation && !proof.renewedAccountId)
          return publishDEntryAccountOutput(proof, token, signal, write, db);
        const active = trial!;
        recordFollowPg(active, proof, 'web');
        const attempt = active.attempt++;
        // A mux always receives a directory frame before opening a stream.
        const offset =
          active.sink === 'http-body' || active.sink === 'directory' ? 0 : 1;
        const ordinal = attempt - offset;
        const holdPublication = active.holdModelFollow
          ? proof.modelDisclosure !== undefined && active.followPg?.web === 1
          : ordinal ===
            (active.holdAt ?? (active.sink === 'directory' ? 0 : 1));
        if (holdPublication && active.atGate && !active.holdBeforeClaim) {
          active.atGate.resolve();
          await active.resume!.promise;
        }
        await publishDEntryAccountOutput(
          proof,
          token,
          signal,
          (visibility) => {
            write(visibility);
            if (ordinal >= 0 && !isScopedDenial(active, proof))
              active.receipts.push({
                kind: 'handoff',
                ordinal,
                ...((active.sink === 'native-terminal'
                  ? ordinal === 1
                  : active.sink === 'ws-mux' || active.sink === 'model-delta'
                    ? ordinal === 2
                    : false) && { terminal: true as const }),
              });
          },
          db,
        );
      };
      web.dEntryNativeGateway = createDEntryNativeGateway({
        port: Number(new URL(origin).port),
        publishAccount: gate,
      });
      web.on('upgrade', (_request: unknown, socket: { destroy(): void }) =>
        socket.destroy(),
      );
      web.on(
        'request',
        (request: IncomingMessage, response: ServerResponse) => {
          if (request.url === '/') {
            response.setHeader('content-type', 'text/html');
            response.end(
              '<!doctype html><title>Account publication fixture</title>',
            );
            return;
          }
          const browserTrial = trial;
          const browserWrite = response.write.bind(response);
          response.write = ((
            ...parameters: Parameters<ServerResponse['write']>
          ) => {
            const ready = browserWrite(...parameters);
            if (
              !ready &&
              !trial!.receipts.some(({ kind }) => kind === 'backpressure')
            )
              trial!.receipts.push({ kind: 'backpressure' });
            return ready;
          }) as ServerResponse['write'];
          void handleDEntryBrowserHttp(
            request,
            response,
            async () => {
              const url = new URL(request.url!, origin);
              const headers = new Headers();
              for (const [key, value] of Object.entries(request.headers)) {
                if (typeof value === 'string') headers.set(key, value);
              }
              const chunks: Buffer[] = [];
              for await (const chunk of request)
                chunks.push(Buffer.from(chunk));
              const input = new Request(url, {
                method: request.method,
                headers,
                ...(chunks.length && { body: Buffer.concat(chunks) }),
              });
              const result = await workAsyncStorage.run(
                { route: url.pathname },
                () =>
                  workUnitAsyncStorage.run(
                    createRequestStoreForAPI(request, url),
                    () =>
                      request.method === 'PATCH'
                        ? patchSession(input, {
                            params: Promise.resolve({ id: thread.id }),
                          })
                        : request.method === 'GET'
                          ? (panelReads.get(url.pathname)?.(input, {
                              params: Promise.resolve({
                                panelEmployeeInstanceId: employee.id,
                              }),
                            }) ?? probeAccountWorkbench(input))
                          : url.pathname === panel + '/workspace/ai'
                            ? employeeBrandMediaAi(input, {
                                params: Promise.resolve({
                                  panelEmployeeInstanceId: employee.id,
                                }),
                              })
                            : url.pathname.endsWith('/brand-media/workspace')
                              ? commandEmployeeBrandMedia(input, {
                                  params: Promise.resolve({
                                    panelEmployeeInstanceId: employee.id,
                                  }),
                                })
                              : controlAccountWorkbench(
                                  input,
                                  url.pathname.split('/').at(-1)!,
                                ),
                  ),
              );
              response.statusCode = result.status;
              for (const [key, value] of result.headers)
                response.setHeader(key, value);
              if (!result.body) {
                response.end();
                return;
              }
              // Force two writes across Next's actual Node bridge. The first
              // chunk exceeds the socket high water mark.
              const bytes = Buffer.from(await result.arrayBuffer());
              if (browserTrial?.holdBeforeClaim) {
                browserTrial.atGate!.resolve();
                await browserTrial.resume!.promise;
              }
              await pipeToNodeResponse(
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.enqueue(bytes.subarray(0, 65_536));
                    if (bytes.length > 65_536)
                      controller.enqueue(bytes.subarray(65_536));
                    controller.close();
                  },
                }),
                response,
              );
            },
            gate,
          ).catch((error: unknown) => {
            console.error('[authority-acceptance] Web response failed', error);
            response.destroy();
          });
        },
      );
      await page?.goto(origin);
      trial = queueTrial('http-body', login, false);
      const prepared = await fetch(origin + '/api/v1/d-entry/account/prepare', {
        method: 'POST',
        headers: {
          cookie: 'allrice_session=' + login.token,
          origin,
          'content-type': 'application/json',
          'x-allrice-expected-session-id': context.sessionId!,
          'x-allrice-organization-id': organizationId,
          'x-allrice-workspace-id': workspaceId,
        },
        body: JSON.stringify({
          selection: {
            workspaceId,
            employeeInstanceId: employee.id,
            threadId: thread.id,
          },
        }),
      });
      expect(prepared.status).toBe(200);
      expect(await prepared.json()).toEqual({ state: 'preparing' });
      owner = document(context);
      const change = (
        change: object,
        currentLogin = login,
        extra: Record<string, string> = {},
      ) => {
        const target = new URL('/api/v1/sessions/' + thread.id, origin);
        target.search = new URLSearchParams({
          entry: '4.0',
          workspaceId,
          employeeInstanceId: employee.id,
        }).toString();
        return fetch(target, {
          method: 'PATCH',
          headers: {
            cookie: 'allrice_session=' + currentLogin.token,
            origin,
            'content-type': 'application/json',
            'x-allrice-account-id': scope.accountId,
            'x-allrice-expected-session-id': currentLogin.id,
            'x-allrice-organization-id': organizationId,
            'x-allrice-workspace-id': workspaceId,
            ...extra,
          },
          body: JSON.stringify(change),
        });
      };
      for (const archived of [true, false]) {
        const response = await change({ archived });
        expect(response.status).toBe(200);
        const { session } = await response.json();
        expect(Boolean(session.archivedAt)).toBe(archived);
      }
      const heldSource = (trial = queueTrial('http-body', login, true));
      heldSource.holdAt = 0;
      const previousActivity = change({ title: 'Source changed' });
      await Promise.race([
        heldSource.atGate!.promise,
        previousActivity.then(({ status }) => {
          throw Error('session source handoff ended early: ' + status);
        }),
      ]);
      await db`update allrice_employee_instances set revision=revision+1 where id=${employee.id}`;
      heldSource.resume!.resolve();
      const oldActivity = await previousActivity;
      expect(oldActivity.status).toBe(403);
      expect(await oldActivity.text()).toBe('');
      await db`update allrice_employee_instances set revision=${identity.employeeRevision} where id=${employee.id}`;
      const heldResponse = (trial = queueTrial('http-body', login, true));
      heldResponse.holdAt = 0;
      const activity = change({ title: 'Waiting activity' });
      await Promise.race([
        heldResponse.atGate!.promise,
        activity.then(({ status }) => {
          throw Error('session handoff ended early: ' + status);
        }),
      ]);
      await revokeSession(login.token);
      heldResponse.resume!.resolve();
      const withdrawn = await activity;
      expect(withdrawn.status).toBe(401);
      expect(await withdrawn.text()).toBe('');
      expect(
        heldResponse.receipts.filter(({ kind }) => kind === 'handoff'),
      ).toEqual([]);

      function readAccountResponse(
        login: Trial['login'],
        extra: Record<string, string> = {},
        operation: 'status' | 'rpc' = 'status',
      ) {
        return fetch(origin + '/api/v1/d-entry/account/' + operation, {
          method: 'POST',
          headers: {
            origin,
            cookie: 'allrice_session=' + login.token,
            'content-type': 'application/json',
            'x-allrice-organization-id': organizationId,
            'x-allrice-workspace-id': workspaceId,
            ...extra,
          },
          body: JSON.stringify({
            accountId: scope.accountId,
            ...(operation === 'status'
              ? { workspaceId }
              : {
                  endpoint: 'session/events',
                  envelope: JSON.stringify({
                    type: 'client-request',
                    rpcId: 'portal-directory-fixture',
                    method: 'session/events',
                    payload: { args: {} },
                  }),
                }),
          }),
        });
      }
      function whileReleaseReaderBlocked(
        resume: () => void,
        check: (pid: number) => Promise<void>,
      ) {
        return db.begin(async (hold) => {
          await hold`select key from allrice_settings where scope_type='system' and key=${dEntryReleasePolicyKey} for update`;
          const [blockedBy] = await hold<
            { pid: number }[]
          >`select pg_backend_pid() as pid`;
          if (!blockedBy) throw Error('publication blocker missing');
          resume();
          const reader = await vi.waitFor(
            async () => {
              const readers = await db<
                { pid: number }[]
              >`select pid from pg_stat_activity
              where usename=current_user and ${blockedBy.pid}=any(pg_blocking_pids(pid))
              and query like '%allrice_settings%'`;
              expect(readers).toHaveLength(1);
              return readers[0]!;
            },
            { timeout: 400, interval: 10 },
          );
          await check(reader.pid);
        });
      }
      for (const status of [503, 401, 403]) {
        const login = await createSession(personId);
        const context = await authenticateSession(login.token, {
          organizationId,
          workspaceId,
        });
        if (!context) throw Error('missing directory status login');
        scope = { ...scope, accountId: randomUUID() };
        owner = document(context);
        const active = (trial = queueTrial('http-body', login, true));
        active.holdAt = 0;
        const directoryStatus = readAccountResponse(login);
        await Promise.race([
          active.atGate!.promise,
          directoryStatus.then((reply) => {
            throw Error(
              'directory did not reach the Web gate: ' + reply.status,
            );
          }),
        ]);
        if (status === 503) {
          // The Worker has published its directory. End only the Web PG
          // reader stopped at this fixture schema's release row.
          await whileReleaseReaderBlocked(
            active.resume!.resolve,
            async (pid) => {
              const [closed] = await db<
                { stopped: boolean }[]
              >`select pg_terminate_backend(${pid}) as stopped`;
              expect(closed?.stopped).toBe(true);
            },
          );
        } else {
          if (status === 401) await revokeSession(login.token);
          if (status === 403)
            await db`update allrice_memberships set active=false where organization_id=${organizationId} and user_id=${personId}`;
          active.resume!.resolve();
        }
        const response = await directoryStatus;
        if (status === 403)
          await db`update allrice_memberships set active=true where organization_id=${organizationId} and user_id=${personId}`;
        expect(response.status).toBe(status);
        expect(await response.text()).toBe('');
        expect(
          active.receipts.filter(({ kind }) => kind === 'worker-handoff'),
        ).toHaveLength(1);
        expect(
          active.receipts.filter(({ kind }) => kind === 'handoff'),
        ).toHaveLength(0);
      }

      const boundLogin = await createSession(personId);
      const boundContext = await authenticateSession(boundLogin.token, {
        organizationId,
        workspaceId,
      });
      if (!boundContext) throw Error('missing directory publication login');
      scope = { ...scope, accountId: randomUUID() };
      owner = document(boundContext);
      const requestHeaders = {
        origin,
        cookie: 'allrice_session=' + boundLogin.token,
        'content-type': 'application/json',
        'x-allrice-organization-id': organizationId,
        'x-allrice-workspace-id': workspaceId,
        'x-allrice-expected-session-id': boundLogin.id,
      };
      const selection = {
        workspaceId,
        employeeInstanceId: employee.id,
        threadId: thread.id,
      };
      trial = queueTrial('http-body', boundLogin, false);
      const unprovedSelect = await fetch(
        origin + '/api/v1/d-entry/account/select',
        {
          method: 'POST',
          headers: requestHeaders,
          body: JSON.stringify({ accountId: scope.accountId, selection }),
        },
      );
      expect(unprovedSelect.status).toBe(404);
      expect(trial.receipts).toEqual([]);
      const originalDocument = owner;
      try {
        owner = undefined;
        for (const status of [409, 401, 410, 404]) {
          const retiredLogin = await createSession(personId);
          const retiredContext = await authenticateSession(retiredLogin.token, {
            organizationId,
            workspaceId,
          });
          if (!retiredContext) throw Error('missing retired account fixture');
          expiredDocument = document(retiredContext);
          const held = status === 401 || status === 410;
          const active = (trial = queueTrial('http-body', retiredLogin, held));
          active.holdAt = 0;
          const proof = vi.fn(async (proof: DEntryAccountPublication) => {
            expect(proof.renewedAccountId).toBe(scope.accountId);
            expect(proof.loginSessionId).toBe(retiredContext.sessionId);
            expect(proof.owner).toBeUndefined();
          });
          active.beforeWorkerPublication = proof;
          const pending = fetch(origin + '/api/v1/d-entry/account/select', {
            method: 'POST',
            headers: {
              ...requestHeaders,
              cookie: 'allrice_session=' + retiredLogin.token,
              'x-allrice-expected-session-id': retiredLogin.id,
            },
            body: JSON.stringify({
              accountId: status === 404 ? randomUUID() : scope.accountId,
              selection,
            }),
          });
          if (held) {
            await Promise.race([
              active.atGate!.promise,
              pending.then((reply) => {
                throw Error(
                  'renewal ended before the Web gate: ' + reply.status,
                );
              }),
            ]);
            if (status === 401) await revokeSession(retiredLogin.token);
            else await setBrowserRelease(false);
            active.resume!.resolve();
          }
          const reply = await pending;
          expect(reply.status).toBe(status);
          expect(reply.headers.has('x-allrice-account-renew')).toBe(
            status === 409,
          );
          if (status === 409)
            expect(await reply.json()).toEqual({ state: 'renew' });
          if (held) expect(await reply.text()).toBe('');
          expect(proof).toHaveBeenCalledTimes(Number(status !== 404));
          expect(
            active.receipts.filter(({ kind }) => kind === 'worker-handoff'),
          ).toHaveLength(Number(status !== 404));
          expect(
            active.receipts.filter(({ kind }) => kind === 'handoff'),
          ).toHaveLength(Number(status === 409));
          if (status === 410) await setBrowserRelease(true);
        }
      } finally {
        trial?.resume?.resolve();
        expiredDocument = undefined;
        owner = originalDocument;
        await setBrowserRelease(true);
      }
      for (const operation of ['prepare', 'first-entry'] as const) {
        const active = (trial = queueTrial('http-body', boundLogin, true));
        active.holdBeforeClaim = true;
        const opening = fetch(origin + '/api/v1/d-entry/account/' + operation, {
          method: 'POST',
          headers: requestHeaders,
          body: JSON.stringify(
            operation === 'prepare'
              ? { selection }
              : { workspaceId, phase: 'prepare' },
          ),
        });
        try {
          await Promise.race([
            active.atGate!.promise,
            opening.then((reply) => {
              throw Error(
                'startup completed before the Web gate: ' + reply.status,
              );
            }),
          ]);
          await setBrowserRelease(false);
          active.resume!.resolve();
          const reply = await opening;
          expect(reply.status).toBe(403);
          expect(await reply.text()).toBe('');
          expect(active.receipts).toEqual([{ kind: 'worker-handoff' }]);
        } finally {
          active.resume!.resolve();
          await setBrowserRelease(true);
        }
      }
      const selectionPeer = await openNavigation(boundLogin);
      let sequence = 0;
      function selectBody() {
        return JSON.stringify({
          accountId: scope.accountId,
          selection,
          navigation: {
            connectionId: selectionPeer.connectionId,
            sequence: ++sequence,
          },
        });
      }
      trial = queueTrial('http-body', boundLogin, false);
      const allowedSelect = await fetch(
        origin + '/api/v1/d-entry/account/select',
        {
          method: 'POST',
          headers: requestHeaders,
          body: selectBody(),
        },
      );
      expect(allowedSelect.status).toBe(200);
      expect(await allowedSelect.json()).toMatchObject({ threadId: thread.id });
      for (const operation of ['select', 'attachment'] as const) {
        for (const boundary of ['worker', 'web'] as const) {
          const active = (trial = queueTrial(
            'http-body',
            boundLogin,
            boundary === 'web',
          ));
          active.holdAt = 0;
          const verify = vi.fn(async (proof: DEntryAccountPublication) => {
            expect(proof.owner?.accountId).toBe(scope.accountId);
            if (boundary === 'worker') await setBrowserRelease(false);
          });
          active.beforeWorkerPublication = verify;
          const upload = operation === 'attachment';
          const path = upload
            ? 'attachment?' +
              new URLSearchParams({
                accountId: scope.accountId,
                sessionId: root.nativeSessionId,
              })
            : 'select';
          const pending = fetch(origin + '/api/v1/d-entry/account/' + path, {
            method: 'POST',
            headers: upload
              ? {
                  ...requestHeaders,
                  'content-type': 'application/octet-stream',
                }
              : requestHeaders,
            body: upload ? Uint8Array.of(1) : selectBody(),
          });
          try {
            if (boundary === 'web') {
              await Promise.race([
                active.atGate!.promise,
                pending.then((reply) => {
                  throw Error(
                    operation +
                      ' completed before the Web gate: ' +
                      reply.status,
                  );
                }),
              ]);
              await setBrowserRelease(false);
              active.resume!.resolve();
            }
            const reply = await pending;
            expect(
              verify,
              operation + ' at ' + boundary,
            ).toHaveBeenCalledOnce();
            expect(reply.status, operation + ' at ' + boundary).toBe(410);
            const body = await reply.text();
            if (boundary === 'web') expect(body).toBe('');
            if (upload) {
              const requestId = reply.headers.get(
                accountAttachmentRequestIdHeader,
              );
              expect(active.attachmentRequestId).toMatch(/^[0-9a-f-]{36}$/u);
              expect(requestId).toBe(active.attachmentRequestId);
              if (boundary === 'worker')
                expect(JSON.parse(body).error.requestId).toBe(requestId);
            }
            expect(
              active.receipts.filter(({ kind }) => kind === 'native-start'),
            ).toHaveLength(Number(upload));
            expect(
              active.receipts.filter(({ kind }) => kind === 'worker-handoff'),
            ).toHaveLength(Number(boundary === 'web'));
            expect(
              active.receipts.filter(({ kind }) => kind === 'handoff'),
            ).toEqual([]);
          } finally {
            active.resume?.resolve();
            await setBrowserRelease(true);
          }
        }
      }
      selectionPeer.socket.close();
      const revokedBeforeWorker = (trial = queueTrial(
        'http-body',
        boundLogin,
        false,
      ));
      const revokeAtWorker = vi.fn(async () => {
        await db`update allrice_memberships set active=false where organization_id=${organizationId} and user_id=${personId}`;
      });
      revokedBeforeWorker.beforeWorkerPublication = revokeAtWorker;
      try {
        const response = await readAccountResponse(boundLogin);
        expect(response.status).toBe(403);
        expect(await response.text()).toBe('');
        expect(revokeAtWorker).toHaveBeenCalledOnce();
        expect(revokedBeforeWorker.receipts).toEqual([]);
      } finally {
        await db`update allrice_memberships set active=true where organization_id=${organizationId} and user_id=${personId}`;
      }
      const revokedBeforeDirectoryCheck = (trial = queueTrial(
        'http-body',
        boundLogin,
        false,
      ));
      const revokeOnDirectoryRead = vi.fn(async () => {
        await db`update allrice_memberships set active=false where organization_id=${organizationId} and user_id=${personId}`;
        return directory;
      });
      revokedBeforeDirectoryCheck.readDirectory = revokeOnDirectoryRead;
      try {
        const response = await readAccountResponse(boundLogin);
        expect(response.status).toBe(403);
        expect(await response.text()).toBe('');
        expect(revokeOnDirectoryRead).toHaveBeenCalledOnce();
        expect(revokedBeforeDirectoryCheck.receipts).toEqual([]);
      } finally {
        await db`update allrice_memberships set active=true where organization_id=${organizationId} and user_id=${personId}`;
      }
      const expiredDirectoryLogin = await createSession(personId);
      const expiredDirectoryContext = await authenticateSession(
        expiredDirectoryLogin.token,
        {
          organizationId,
          workspaceId,
        },
      );
      if (!expiredDirectoryContext) throw Error('missing directory read login');
      owner = document(expiredDirectoryContext);
      const expiredOnRead = (trial = queueTrial(
        'http-body',
        expiredDirectoryLogin,
        false,
      ));
      const signOutBeforeDirectoryRead = vi.fn(
        async (login: RequestContext, signal: AbortSignal) => {
          await revokeSession(expiredDirectoryLogin.token);
          const view = await readDEntryAccountDirectory(
            login,
            {
              workspaceId,
              employeeInstanceId: root.employeeInstanceId,
              threadId: root.threadId,
            },
            host.vmId,
            signal,
            { allowArchivedAnchor: true },
          );
          return { revision: directory.revision, ...view };
        },
      );
      expiredOnRead.readDirectory = signOutBeforeDirectoryRead;
      const expiredDirectory = await readAccountResponse(expiredDirectoryLogin);
      expect(expiredDirectory.status).toBe(401);
      expect(expiredOnRead.receipts).toEqual([]);
      expect(signOutBeforeDirectoryRead).toHaveBeenCalledOnce();
      const personVm = createProductionPersonVmAuthority();
      try {
        for (const expected of [401, 403]) {
          const login = await createSession(personId);
          const context = await authenticateSession(login.token, {
            organizationId,
            workspaceId,
          });
          if (!context) throw Error('missing PersonVM revalidation login');
          owner = document(context);
          const active = (trial = queueTrial('http-body', login, false));
          const loseAuthority = vi.fn(
            async (current: RequestContext, signal: AbortSignal) => {
              if (expected === 401) await revokeSession(login.token);
              else
                await db`update allrice_memberships set active=false where organization_id=${organizationId} and user_id=${personId}`;
              await personVm.authority.authorize(current, 'read', signal);
            },
          );
          let reads = 0;
          active.beforeCurrent = async (current, signal) => {
            if (++reads === 2) await loseAuthority(current, signal);
          };
          try {
            const response = await readAccountResponse(login);
            expect(response.status).toBe(expected);
            expect(loseAuthority).toHaveBeenCalledOnce();
            expect(active.receipts).toEqual([]);
          } finally {
            if (expected === 403)
              await db`update allrice_memberships set active=true where organization_id=${organizationId} and user_id=${personId}`;
          }
        }
      } finally {
        await personVm.close();
      }
      owner = document(boundContext);

      const portalEnabled = process.env.ALLRICE_PORTAL_AUTH_ENABLED;
      const portalSecret = process.env.ALLRICE_PORTAL_SESSION_SECRET;
      const localPortal = process.env.ALLRICE_LOCAL_PORTAL;
      const platformAdmins = process.env.ALLRICE_PLATFORM_ADMIN_EMAILS;
      vi.stubEnv('ALLRICE_PORTAL_AUTH_ENABLED', '1');
      vi.stubEnv(
        'ALLRICE_PORTAL_SESSION_SECRET',
        'fixture-signing-key-for-directory-status',
      );
      vi.stubEnv('ALLRICE_LOCAL_PORTAL', 'snow');
      try {
        const [
          { resolvePortal },
          { createPortalSession, portalSessionCookieName },
        ] = await Promise.all([
          vi.importActual<{
            resolvePortal(host: string): object | null;
          }>('../../web/lib/portal/config.ts'),
          vi.importActual<{
            createPortalSession(input: {
              portal: object;
              subject: string;
              organizationId: string;
              workspaceId: string;
            }): { value: string; expiresAt: Date };
            portalSessionCookieName: string;
          }>('../../web/lib/portal/session.ts'),
        ]);
        const portal = resolvePortal(new URL(origin).host);
        if (!portal) throw Error('missing fixture tenant portal');
        const signed = createPortalSession({
          portal,
          subject: personId,
          organizationId,
          workspaceId,
        });
        const extra = {
          cookie: `allrice_session=${boundLogin.token}; ${portalSessionCookieName}=${signed.value}`,
          [accountPublicationKindHeader]: 'platform_admin',
          [accountPortalDeadlineHeader]: '9999999999999',
        };
        trial = queueTrial('http-body', boundLogin, false);
        const valid = await readAccountResponse(boundLogin, extra, 'rpc');
        expect(valid.status).toBe(200);
        expect(await valid.text()).toBe(privateBody);
        for (const [operation, boundary] of [
          ['status', 'worker'],
          ['rpc', 'worker'],
          ['rpc', 'web'],
        ] as const) {
          const active = (trial = queueTrial('http-body', boundLogin, true));
          active.holdAt = 0;
          const verifyWorker = vi.fn(
            async (proof: DEntryAccountPublication) => {
              expect(proof).toMatchObject({
                loginSessionId: boundContext.sessionId,
                accountKind: 'employee',
                portalExpiresAt: signed.expiresAt.getTime(),
              });
              if (boundary === 'worker') {
                active.atGate!.resolve();
                await active.resume!.promise;
              }
            },
          );
          active.beforeWorkerPublication = verifyWorker;
          const response = readAccountResponse(boundLogin, extra, operation);
          await Promise.race([
            active.atGate!.promise,
            response.then((reply) => {
              throw Error(
                'portal did not reach the publication gate: ' + reply.status,
              );
            }),
          ]);
          let restoreClock: (() => void) | undefined;
          try {
            await whileReleaseReaderBlocked(
              active.resume!.resolve,
              async () => {
                const clock = vi
                  .spyOn(Date, 'now')
                  .mockReturnValue(signed.expiresAt.getTime());
                restoreClock = () => clock.mockRestore();
              },
            );
            const failed = await response;
            expect(failed.status).toBe(401);
            expect(verifyWorker).toHaveBeenCalledOnce();
            expect(
              active.receipts.filter(({ kind }) => kind === 'worker-handoff'),
            ).toHaveLength(Number(boundary === 'web'));
            expect(
              active.receipts.filter(({ kind }) => kind === 'handoff'),
            ).toHaveLength(0);
          } finally {
            restoreClock?.();
          }
        }
        const [accountUser] = await db<
          { email: string }[]
        >`select email from allrice_users where id=${personId}`;
        if (!accountUser) throw Error('missing portal fixture user');
        const promoted = 'directory-kind-change@fixture.invalid';
        vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', promoted);
        trial = queueTrial('http-body', boundLogin, false);
        const changed = await change({ archived: true }, boundLogin, extra);
        expect(changed.status).toBe(200);
        expect((await changed.json()).session.archivedAt).toBeTruthy();
        for (const boundary of ['worker', 'web'] as const) {
          const active = (trial = queueTrial(
            'http-body',
            boundLogin,
            boundary === 'web',
          ));
          active.holdAt = 0;
          const promote = () =>
            db`update allrice_users set email=${promoted} where id=${personId}`;
          const validateWorkerKind = vi.fn(
            async (proof: DEntryAccountPublication) => {
              expect(proof.accountKind).toBe('employee');
              if (boundary === 'worker') await promote();
            },
          );
          active.beforeWorkerPublication = validateWorkerKind;
          try {
            const updated = change(
              { archived: boundary === 'web' },
              boundLogin,
              extra,
            );
            if (boundary === 'web') {
              await Promise.race([
                active.atGate!.promise,
                updated.then((reply) => {
                  throw Error(
                    'role change did not reach Web gate: ' + reply.status,
                  );
                }),
              ]);
              await promote();
              active.resume!.resolve();
            }
            const reply = await updated;
            expect(reply.status).toBe(410);
            expect(validateWorkerKind).toHaveBeenCalledOnce();
            expect(
              active.receipts.filter(({ kind }) => kind === 'worker-handoff'),
            ).toHaveLength(Number(boundary === 'web'));
            expect(
              active.receipts.filter(({ kind }) => kind === 'handoff'),
            ).toHaveLength(0);
          } finally {
            await db`update allrice_users set email=${accountUser.email} where id=${personId}`;
          }
        }
        trial = queueTrial('http-body', boundLogin, false);
        expect(
          (await change({ archived: false }, boundLogin, extra)).status,
        ).toBe(200);
        expect(
          await authenticateSession(boundLogin.token, {
            organizationId,
            workspaceId,
          }),
        ).not.toBeNull();
      } finally {
        vi.stubEnv('ALLRICE_PORTAL_AUTH_ENABLED', portalEnabled);
        vi.stubEnv('ALLRICE_PORTAL_SESSION_SECRET', portalSecret);
        vi.stubEnv('ALLRICE_LOCAL_PORTAL', localPortal);
        vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', platformAdmins);
      }

      const currentPersonVm = createProductionPersonVmAuthority();
      try {
        const adminId = randomUUID();
        const adminEmail = adminId + '@fixture.invalid';
        await db`insert into allrice_users(id,email,display_name,password_hash) values(${adminId},${adminEmail},'Fixture administrator','not-a-login')`;
        await db`insert into allrice_memberships(organization_id,workspace_id,user_id,role,active) values(${organizationId},${workspaceId},${adminId},'admin',true)`;
        const admin = await createSession(adminId);
        const adminContext = await authenticateSession(admin.token, {
          organizationId,
          workspaceId,
        });
        if (!adminContext) throw Error('missing fixture administrator');
        async function disableAccount() {
          vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', adminEmail);
          try {
            const { people } = await listOrganizationPeople(
              adminContext!,
              organizationId,
            );
            const member = people.find((person) => person.userId === personId);
            if (!member) throw Error('missing fixture target member');
            await setOrganizationAccountStatus(
              adminContext!,
              organizationId,
              personId,
              {
                active: false,
                expectedVersion: member.version,
              },
            );
          } finally {
            vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', platformAdmins);
          }
        }
        try {
          const login = await createSession(personId);
          const context = await authenticateSession(login.token, {
            organizationId,
            workspaceId,
          });
          if (!context) throw Error('missing login before account disable');
          owner = document(context);
          const active = (trial = queueTrial('http-body', login, false));
          let reads = 0;
          const disable = vi.fn(
            async (current: RequestContext, signal: AbortSignal) => {
              await disableAccount();
              await currentPersonVm.authority.authorize(
                current,
                'read',
                signal,
              );
            },
          );
          active.beforeCurrent = async (current, signal) => {
            if (++reads === 2) await disable(current, signal);
          };
          const response = await readAccountResponse(login);
          expect(response.status).toBe(403);
          expect(response.headers.get(accountEntrySessionHeader)).toBe(
            context.sessionId,
          );
          expect(response.headers.get(sessionRevocationReasonHeader)).toBe(
            'ACCOUNT_DISABLED',
          );
          expect(await response.json()).toMatchObject({
            error: { code: 'ACCOUNT_DISABLED' },
          });
          expect(disable).toHaveBeenCalledOnce();
          expect(active.receipts).toEqual([]);
        } finally {
          await db`update allrice_users set status='active' where id=${personId}`;
        }

        for (const expected of [4401, 4403, 1011]) {
          const login = await createSession(personId);
          const context = await authenticateSession(login.token, {
            organizationId,
            workspaceId,
          });
          if (!context) throw Error('missing fixture mux login');
          scope = { ...scope, accountId: randomUUID() };
          owner = document(context);
          const active = (trial = queueTrial('directory', login, false));
          const loseAtDirectory = vi.fn(
            async (current: RequestContext, signal: AbortSignal) => {
              if (expected === 4401) await revokeSession(login.token);
              if (expected === 4403)
                await db`update allrice_memberships set active=false where organization_id=${organizationId} and user_id=${personId}`;
              await currentPersonVm.authority.authorize(
                current,
                'read',
                signal,
              );
              if (expected !== 1011)
                throw Error('principal read should have been refused');
              throw new PersonVmError('AUTHORIZATION_DENIED');
            },
          );
          active.readDirectory = loseAtDirectory;
          const peer = new WsClient(
            origin.replace('http:', 'ws:') +
              '/api/v1/d-entry/account-mux?' +
              new URLSearchParams(scope),
            {
              headers: { origin, cookie: 'allrice_session=' + login.token },
            },
          );
          peers.add(peer);
          peer.on('error', () => {});
          const frames: string[] = [];
          peer.on('message', (frame) => frames.push(frame.toString()));
          try {
            const [code] = await once(peer, 'close', {
              signal: AbortSignal.timeout(8_000),
            });
            expect(code).toBe(expected);
            expect(loseAtDirectory).toHaveBeenCalledOnce();
            expect(frames).toEqual(
              expected === 4403
                ? [
                    accountFramePrefix +
                      JSON.stringify({
                        type: 'revoked',
                      }),
                  ]
                : [],
            );
            expect(active.receipts).toEqual([]);
          } finally {
            peers.delete(peer);
            peer.terminate();
            if (expected === 4403)
              await db`update allrice_memberships set active=true where organization_id=${organizationId} and user_id=${personId}`;
          }
        }

        for (const phase of ['http', 'first', 'refresh', 'presence'] as const) {
          for (const disabled of [false, true]) {
            const login = await createSession(personId);
            const context = await authenticateSession(login.token, {
              organizationId,
              workspaceId,
            });
            if (!context) throw Error('missing login for browser revalidation');
            scope = { ...scope, accountId: randomUUID() };
            owner = document(context);
            const active = (trial = queueTrial(
              phase === 'http' ? 'http-body' : 'directory',
              login,
              false,
            ));
            const lose = async () => {
              if (disabled) await disableAccount();
              else await revokeSession(login.token);
            };
            const failedCarrier = vi.fn(
              async (current: RequestContext, signal: AbortSignal) => {
                await currentPersonVm.authority.authorize(
                  current,
                  'read',
                  signal,
                );
                await lose();
                throw new AccountWorkbenchCarrierLoginDenied();
              },
            );
            const refresh = deferred<void>();
            try {
              if (phase === 'http') {
                let reads = 0;
                active.beforeCurrent = async (current, signal) => {
                  if (++reads === 2) await failedCarrier(current, signal);
                };
                const reply = await readAccountResponse(login);
                expect(reply.status).toBe(disabled ? 403 : 401);
                if (disabled)
                  expect(reply.headers.get(accountEntrySessionHeader)).toBe(
                    context.sessionId,
                  );
                expect(failedCarrier).toHaveBeenCalledOnce();
                expect(active.receipts).toEqual([]);
                continue;
              }
              if (phase === 'first') active.readDirectory = failedCarrier;
              if (phase === 'refresh')
                active.refresh = {
                  ready: refresh.promise,
                  read: failedCarrier,
                };
              const presence = phase === 'presence';
              const endpoint = presence
                ? '/internal/d-entry/account/mux?'
                : '/api/v1/d-entry/account-mux?';
              const peer = new WsClient(
                (presence ? workerOrigin : origin).replace('http:', 'ws:') +
                  endpoint +
                  new URLSearchParams(scope),
                {
                  headers: presence
                    ? {
                        authorization: 'Bearer ' + login.token,
                        [accountPublicationPeerHeader]: randomUUID(),
                      }
                    : { origin, cookie: 'allrice_session=' + login.token },
                },
              );
              peers.add(peer);
              peer.on('error', () => {});
              try {
                const closed = once(peer, 'close', {
                  signal: AbortSignal.timeout(8_000),
                });
                if (phase !== 'first') {
                  await once(peer, 'message', {
                    signal: AbortSignal.timeout(8_000),
                  });
                  if (presence) {
                    await lose();
                    peer.ping(accountBrowserPresencePing);
                  } else refresh.resolve();
                }
                const [code, reason] = await closed;
                expect(code).toBe(disabled ? accountDisabledSocketCode : 4401);
                if (disabled) expect(reason.toString()).toBe(context.sessionId);
                if (!presence) expect(failedCarrier).toHaveBeenCalledOnce();
                expect(
                  active.receipts.filter(
                    ({ kind }) => kind === 'worker-handoff',
                  ),
                ).toHaveLength(Number(phase !== 'first'));
                expect(
                  active.receipts.filter(({ kind }) => kind === 'handoff'),
                ).toHaveLength(Number(phase === 'refresh'));
              } finally {
                refresh.resolve();
                peers.delete(peer);
                peer.terminate();
              }
            } finally {
              if (disabled)
                await db`update allrice_users set status='active' where id=${personId}`;
            }
          }
        }
      } finally {
        await currentPersonVm.close();
      }

      const samples: AuthoritySample[] = [];
      for (const sink of authoritySinks)
        for (const scenario of sink === 'ws-mux'
          ? ([
              'allow',
              'revoke',
              'archive',
              'logout',
              'missing-credential',
              'invalid-credential',
            ] as const)
          : (['allow', 'revoke'] as const)) {
          const revoked =
            scenario === 'revoke' ||
            scenario === 'archive' ||
            scenario === 'logout';
          const login = await createSession(personId);
          const context = await authenticateSession(login.token, {
            organizationId,
            workspaceId,
          });
          if (!context) throw Error('missing trial login');
          scope = { ...scope, accountId: randomUUID() };
          owner = document(context);
          const active = (trial = queueTrial(sink, login, revoked));
          if (sink !== 'http-body' && sink !== 'directory')
            active.followPg = { worker: 0, web: 0 };
          if (
            scenario === 'missing-credential' ||
            scenario === 'invalid-credential'
          )
            active.webCredential = scenario;
          const cookie = 'allrice_session=' + login.token;
          const stop = AbortSignal.timeout(8_000);
          let completed: Promise<void>;
          if (page) {
            await page
              .context()
              .addCookies([
                { name: 'allrice_session', value: login.token, url: origin },
              ]);
            if (sink === 'http-body') {
              completed = page
                .evaluate(
                  async ({ scope }) => {
                    const response = await fetch(
                      '/api/v1/d-entry/account/rpc',
                      {
                        method: 'POST',
                        headers: {
                          'content-type': 'application/json',
                          'x-allrice-organization-id': scope.organizationId,
                          'x-allrice-workspace-id': scope.workspaceId,
                        },
                        body: JSON.stringify({
                          accountId: scope.accountId,
                          endpoint: 'session/events',
                          envelope: JSON.stringify({
                            type: 'client-request',
                            rpcId: 'receipt-fixture',
                            method: 'session/events',
                            payload: { args: {} },
                          }),
                        }),
                      },
                    );
                    return {
                      status: response.status,
                      body: await response.text().catch(() => null),
                    };
                  },
                  { scope },
                )
                .then(({ body, status }) => {
                  expect(status).toBe(200);
                  expect(body).toBe(revoked ? null : privateBody);
                });
            } else {
              completed = page
                .evaluate(
                  ({ scope, sink }) =>
                    new Promise<{ frames: string[]; code: number }>(
                      (resolve, reject) => {
                        const target = new URL(
                          '/api/v1/d-entry/account-mux',
                          location.href,
                        );
                        target.protocol = 'ws:';
                        target.search = new URLSearchParams(scope).toString();
                        const peer = new WebSocket(target);
                        const deadline = setTimeout(() => {
                          peer.close();
                          reject(Error('browser publication deadline'));
                        }, 8_000);
                        const frames: string[] = [];
                        peer.onerror = () =>
                          reject(Error('browser publication socket failed'));
                        peer.onclose = ({ code }) => {
                          clearTimeout(deadline);
                          resolve({ frames, code });
                        };
                        peer.onmessage = ({ data }) => {
                          const frame = String(data);
                          if (frame.startsWith('allrice-account-v1 ')) {
                            if (sink === 'directory') {
                              frames.push(frame);
                              peer.close();
                            } else {
                              peer.send(
                                JSON.stringify({
                                  type: 'open',
                                  streamId: 'fixture-stream',
                                  endpoint: 'session/follow',
                                  payload: { args: {} },
                                }),
                              );
                            }
                          } else {
                            frames.push(frame);
                            if (
                              ['end', 'error'].includes(JSON.parse(frame).type)
                            )
                              peer.close(1000);
                          }
                        };
                      },
                    ),
                  { scope, sink },
                )
                .then(({ frames, code }) => {
                  active.observed.push(...frames);
                  active.closeCode = code;
                });
            }
          } else if (sink === 'http-body') {
            completed = (async () => {
              const response = await fetch(
                origin + '/api/v1/d-entry/account/rpc',
                {
                  method: 'POST',
                  headers: {
                    cookie,
                    origin,
                    'content-type': 'application/json',
                    'x-allrice-organization-id': organizationId,
                    'x-allrice-workspace-id': workspaceId,
                  },
                  body: JSON.stringify({
                    accountId: scope.accountId,
                    endpoint: 'session/events',
                    envelope: JSON.stringify({
                      type: 'client-request',
                      rpcId: 'receipt-fixture',
                      method: 'session/events',
                      payload: { args: {} },
                    }),
                  }),
                  signal: stop,
                },
              );
              expect(response.status).toBe(200);
              if (revoked) await expect(response.text()).rejects.toThrow();
              else expect(await response.text()).toBe(privateBody);
            })();
          } else {
            const browser = new WsClient(
              origin.replace('http:', 'ws:') +
                '/api/v1/d-entry/account-mux?' +
                new URLSearchParams(scope),
              { headers: { origin, cookie } },
            );
            peers.add(browser);
            browser.once('close', (code) => {
              active.closeCode = code;
            });
            browser.on('error', () => {});
            completed = (async () => {
              for await (const [message] of on(browser, 'message', {
                signal: stop,
                close: ['close'],
              })) {
                const text = message.toString();
                if (text.startsWith('allrice-account-v1 ')) {
                  expect(text).toContain('"type":"directory"');
                  if (sink === 'directory') {
                    active.observed.push(text);
                    browser.close();
                  } else
                    browser.send(
                      JSON.stringify({
                        type: 'open',
                        streamId: 'fixture-stream',
                        endpoint: 'session/follow',
                        payload: { args: {} },
                      }),
                    );
                } else {
                  active.observed.push(text);
                  if (['end', 'error'].includes(JSON.parse(text).type))
                    browser.close(1000);
                }
              }
              peers.delete(browser);
            })();
          }
          if (revoked) {
            await Promise.race([
              active.atGate!.promise,
              completed.then(() => {
                throw Error('trial did not reach held publication');
              }),
            ]);
            if (scenario === 'archive')
              await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${thread.id}`;
            else if (scenario === 'logout') await revokeSession(login.token);
            else if (sink === 'ws-mux')
              await db`update allrice_employee_assignments set active=false where id=${employee.assignmentId}`;
            else if (sink === 'model-delta')
              await db`update allrice_d_entry_account_hosts set job_id=${randomUUID()} where person_id=${personId}`;
            else if (sink === 'native-terminal')
              await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${thread.id}`;
            else await revokeSession(login.token);
            active.receipts.push({ kind: 'revoke-committed' });
            active.resume!.resolve();
          }
          await completed;
          if (active.followPg)
            expect(active.followPg, scenario).toEqual({
              worker: active.webCredential ? 2 : 0,
              web: sink === 'native-terminal' ? 1 : 2,
            });
          const streamRevoked =
            revoked &&
            scenario !== 'logout' &&
            (sink === 'ws-mux' || sink === 'native-terminal');
          if (streamRevoked) expect(active.closeCode).toBe(1000);
          if (scenario === 'logout') expect(active.closeCode).toBe(4401);
          if (revoked && sink === 'native-terminal') {
            trial = queueTrial('directory', login, false);
            const current = await readAccountResponse(login);
            expect(current.status).toBe(200);
            expect(await current.json()).toEqual(directory);
          }
          if (scenario === 'archive')
            await db`update allrice_chat_sessions set archived_at=null where id=${thread.id}`;
          if (scenario === 'revoke' && sink === 'ws-mux')
            await db`update allrice_employee_assignments set active=true where id=${employee.assignmentId}`;
          if (revoked && sink === 'model-delta')
            await db`update allrice_d_entry_account_hosts set job_id=${jobId} where person_id=${personId}`;
          const expectedItems =
            sink === 'directory'
              ? Number(!revoked)
              : sink === 'native-terminal' || revoked
                ? 1
                : 2;
          if (sink === 'directory') {
            expect(
              active.observed.map((frame) =>
                JSON.parse(frame.slice('allrice-account-v1 '.length)),
              ),
            ).toEqual(revoked ? [] : [{ type: 'directory', directory }]);
          } else if (sink !== 'http-body') {
            const expected = Array.from(
              { length: expectedItems },
              (_, index) => ({
                type: 'item',
                streamId: 'fixture-stream',
                value: ['fixture-delta', index],
              }),
            );
            const terminal = streamRevoked
              ? [
                  {
                    type: 'error',
                    streamId: 'fixture-stream',
                    error: {
                      code: 'gateway/forbidden',
                      message: 'ENTRY_ACTION_UNAVAILABLE',
                      details: {},
                    },
                  },
                ]
              : revoked
                ? []
                : [{ type: 'end', streamId: 'fixture-stream' }];
            expect(active.observed.map((frame) => JSON.parse(frame))).toEqual([
              ...expected,
              ...terminal,
            ]);
          }
          samples.push({
            sink,
            revoked,
            expectedItems,
            expectedNativeStarts: Number(sink !== 'directory'),
            expectedTerminal:
              sink !== 'http-body' && sink !== 'directory' && !revoked,
            backpressured: sink === 'http-body',
            receipts: active.receipts,
          });
        }
      // The preceding revoked terminal case archived this business thread.
      // Start the isolated production follow with an active root.
      await db`update allrice_chat_sessions set archived_at=null where id=${thread.id}`;
      if (page) {
        const followLogin = await createSession(personId);
        const followContext = await authenticateSession(followLogin.token, {
          organizationId,
          workspaceId,
        });
        if (!followContext) throw Error('missing native follow login');
        scope = { ...scope, accountId: randomUUID() };
        const nativeSessionId = SessionId(root.nativeSessionId);
        guest = await hostFixture(issue(), false);
        let workspaceState = {
          initialized: true,
          workspaceIds: [],
          archivedSessionIds: [] as SessionId[],
          pinnedSessionIds: [],
        };
        guest.host.provide('storageDomain', {
          open: async () => ({
            table: () => new Map(),
            global: {
              get: () => workspaceState,
              set: async (next: typeof workspaceState) => {
                workspaceState = next;
              },
            },
            close: async () => {},
          }),
        });
        guest.host.provide('sessionPersistence', {
          list: async () => [
            { header: { id: nativeSessionId, cwd: '/tmp', createdAt: 1 } },
          ],
        });
        await guest.host.plugin(WorkspaceRegistry);
        guest.host.provide('allriceAccountWorkspaceScope', {
          permits: async () => true,
        });
        guest.catalog.items = [summary(nativeSessionId)];
        guest.catalog.finishFollow = nativeSessionId;
        await guest.host.plugin(PrincipalHost, {
          ...guest.config,
          profile: [
            {
              workspaceId,
              employeeInstanceId: identity.employeeInstanceId,
              employeeRevision: identity.employeeRevision,
              employeeVersionId: identity.employeeVersionId,
            },
          ],
          binding: {
            organizationId,
            personId,
            vmId: host.vmId,
            instanceId: host.instanceId,
            leaseEpoch: host.leaseEpoch,
          },
        });
        const graph = guest.host.allricePrincipal.observeProfileGraph({
          graph: () => ({ rev: 'native-follow-fixture' }),
          onGraphChanged: () => () => {},
        });
        guest.host.effect(() => graph.close);
        await graph.ready;
        const ownedPrincipal = (principal = createDEntryPrincipalControl(
          guest.node,
          {
            carrier: stop.signal,
            cleanupTimeoutMs: 4_000,
          },
        ));
        type OpenNative = Parameters<typeof createProductionAccountCarrier>[0];
        const native = {
          host,
          jobId,
          revoked: stop.signal,
          assertCurrent: async () => {
            stop.signal.throwIfAborted();
          },
          owner: { acquirePrincipal: ownedPrincipal.acquire },
        } as unknown as Awaited<ReturnType<OpenNative>>;
        const readSeal = vi
          .spyOn(releasedProfile, 'readWorkerEmployeeWebSeal')
          .mockResolvedValue({ directory: 'isolated-native-follow' } as Awaited<
            ReturnType<typeof releasedProfile.readWorkerEmployeeWebSeal>
          >);
        const holdSeal = vi
          .spyOn(releasedProfile, 'holdReleasedProfile')
          .mockResolvedValue({ injections: [] } as unknown as Awaited<
            ReturnType<typeof releasedProfile.holdReleasedProfile>
          >);
        try {
          carrier = await createProductionAccountCarrier(async () => native)({
            host,
            jobId,
            workspaceId,
            context: followContext,
            signal: stop.signal,
            initial: brandRoot,
          });
        } finally {
          readSeal.mockRestore();
          holdSeal.mockRestore();
        }
        owner = { ...document(followContext), mux: carrier.mux };
        await page
          .context()
          .addCookies([
            { name: 'allrice_session', value: followLogin.token, url: origin },
          ]);
        const openFollow = () =>
          page!.evaluate(
            ({ socketUrl, nativeSessionId, seatStream }) =>
              new Promise<{
                frames: unknown[];
                code: number;
                directory: unknown;
                seatLimit: unknown;
              }>((resolve, reject) => {
                const client = new globalThis.WebSocket(socketUrl);
                const frames: unknown[] = [];
                let directory: unknown;
                let seatLimit: unknown;
                const limit = globalThis.setTimeout(() => {
                  client.close();
                  reject(Error('native follow did not finish'));
                }, 6_000);
                client.onmessage = ({ data }) => {
                  if (String(data).startsWith('allrice-account-v1 ')) {
                    const frame = JSON.parse(
                      String(data).slice('allrice-account-v1 '.length),
                    );
                    if (frame.type === 'directory') {
                      directory = frame;
                      client.send(
                        JSON.stringify({
                          type: 'open',
                          streamId: 'ordinary-follow',
                          endpoint: 'session/follow',
                          payload: {
                            args: {
                              request: {
                                address: {
                                  kind: 'session',
                                  sessionId: nativeSessionId,
                                },
                              },
                            },
                          },
                        }),
                      );
                    }
                    return;
                  }
                  const frame = JSON.parse(String(data));
                  if (frame.type === 'item' && frame.streamId === seatStream) {
                    if (frame.value?.type === 'mux-seats') {
                      seatLimit = frame.value.limit;
                      return;
                    }
                    if (
                      frame.value?.type === 'stream-released' &&
                      frame.value.streamId === 'ordinary-follow'
                    )
                      return;
                  }
                  frames.push(frame);
                  if (frame.type === 'end' || frame.type === 'error')
                    client.close(1000);
                };
                client.onclose = ({ code }) => {
                  globalThis.clearTimeout(limit);
                  resolve({ frames, code, directory, seatLimit });
                };
              }),
            {
              socketUrl:
                origin.replace('http:', 'ws:') +
                '/api/v1/d-entry/account-mux?' +
                new URLSearchParams({ ...scope, displaySnapshots: '1' }),
              nativeSessionId,
              seatStream: accountMuxSeatStream,
            },
          );
        const snapshotDirectory = {
          type: 'directory',
          directory,
          hostGeneration: host.generation,
        };
        for (const webCredential of [
          'missing-credential',
          undefined,
        ] as const) {
          scope = { ...scope, accountId: randomUUID() };
          owner = { ...document(followContext), mux: carrier.mux };
          const active = (trial = queueTrial('ws-mux', followLogin, false));
          active.webCredential = webCredential;
          active.followPg = { worker: 0, web: 0 };
          const connections = new Set<number>();
          let sqlCount = 0;
          const debug = db.options.debug;
          db.options.debug = (connection) => {
            connections.add(connection);
            sqlCount++;
          };
          const started = performance.now();
          try {
            const openedFollow = await openFollow();
            expect(active.followPg).toEqual({
              worker: Number(Boolean(webCredential)),
              web: 1,
            });
            expect(openedFollow.directory).toEqual(snapshotDirectory);
            expect(openedFollow.seatLimit).toBe(accountMuxStreamLimit);
            expect(openedFollow.frames).toMatchObject([
              {
                type: 'item',
                streamId: 'ordinary-follow',
                value: { type: 'snapshot', header: { id: nativeSessionId } },
              },
              { type: 'end', streamId: 'ordinary-follow' },
            ]);
            console.info('[root-follow-publication]', {
              path: webCredential ? 'worker-pg' : 'web-relay',
              ...active.followPg,
              sqlCount,
              connectionsUsed: connections.size,
              elapsedMs: Math.round(performance.now() - started),
            });
          } finally {
            db.options.debug = debug;
          }
        }
        // Hold the Web fence while Guest archive waits out its native pin.
        scope = { ...scope, accountId: randomUUID() };
        owner = { ...document(followContext), mux: carrier.mux };
        const heldNative = (trial = queueTrial('ws-mux', followLogin, true));
        // The mux advertises capacity before the native follow snapshot.
        heldNative.holdAt = 1;
        heldNative.followPg = { worker: 0, web: 0 };
        const withdrawing = openFollow();
        await Promise.race([
          heldNative.atGate!.promise,
          withdrawing.then(({ frames }) => {
            throw Error(
              'native follow handoff ended early: ' + JSON.stringify(frames),
            );
          }),
        ]);
        await guest.host.workspaceRegistry.archiveSession(nativeSessionId, {
          stopActivity: true,
        });
        expect(workspaceState.archivedSessionIds).toEqual([nativeSessionId]);
        heldNative.resume!.resolve();
        await expect(withdrawing).resolves.toEqual({
          code: 1000,
          directory: snapshotDirectory,
          seatLimit: accountMuxStreamLimit,
          frames: [
            {
              type: 'error',
              streamId: 'ordinary-follow',
              error: {
                code: 'gateway/unavailable',
                message: 'ENTRY_ACTION_UNAVAILABLE',
                // Archive waits for the native publication pin to expire.
                details: { stage: 'follow-pin-expired' },
              },
            },
          ],
        });
        expect(heldNative.followPg).toEqual({ worker: 0, web: 1 });
        expect(guest.catalog.follows).toHaveLength(3);
      }
      // Open the public BrandMedia route against the real Worker and the
      // same isolated PostgreSQL module: revoke the binding before Web E.
      const brandLogin = await createSession(personId);
      const brandContext = await authenticateSession(brandLogin.token, {
        organizationId,
        workspaceId,
      });
      if (!brandContext?.sessionId) throw Error('missing BrandMedia login');
      const module = await addEmployeeInstanceModule(
        brandContext,
        {
          workspaceId,
          instanceId: employee.id,
          requestId: randomUUID(),
          release: brandMediaRelease,
        },
        db,
      );
      scope = { ...scope, accountId: randomUUID() };
      owner = document(brandContext);
      async function openNavigation(login: Trial['login']) {
        trial = queueTrial('directory', login, false);
        const socket = new WsClient(
          origin.replace('http:', 'ws:') +
            '/api/v1/d-entry/account-mux?' +
            new URLSearchParams({ ...scope, brandMedia: '1' }),
          { headers: { origin, cookie: 'allrice_session=' + login.token } },
        );
        peers.add(socket);
        const [directoryMessage] = await once(socket, 'message', {
          signal: AbortSignal.timeout(5_000),
        });
        const frame = JSON.parse(
          directoryMessage.toString().slice('allrice-account-v1 '.length),
        );
        expect(frame.type).toBe('directory');
        expect(typeof frame.brandMediaConnectionId).toBe('string');
        return { socket, connectionId: String(frame.brandMediaConnectionId) };
      }
      let navigation = await openNavigation(brandLogin);
      const heldSelect = (trial = queueTrial('http-body', brandLogin, true));
      heldSelect.holdBeforeClaim = true;
      const pendingSelect = fetch(origin + '/api/v1/d-entry/account/select', {
        method: 'POST',
        headers: {
          ...requestHeaders,
          cookie: 'allrice_session=' + brandLogin.token,
          'x-allrice-expected-session-id': brandLogin.id,
        },
        body: JSON.stringify({
          accountId: scope.accountId,
          selection,
          navigation: { connectionId: navigation.connectionId, sequence: 1 },
        }),
      });
      try {
        await Promise.race([
          heldSelect.atGate!.promise,
          pendingSelect.then(({ status }) => {
            throw Error('select ended before the final gate: ' + status);
          }),
        ]);
        const replaced = navigation;
        const closed = once(replaced.socket, 'close', {
          signal: AbortSignal.timeout(4_000),
        });
        replaced.socket.close();
        await closed;
        await vi.waitFor(() =>
          expect(connectedAccounts.has(scope.accountId)).toBe(false),
        );
        navigation = await openNavigation(brandLogin);
        expect(navigation.connectionId).not.toBe(replaced.connectionId);
      } finally {
        heldSelect.resume!.resolve();
      }
      const staleSelect = await pendingSelect;
      // The old navigation lost its publication lease. The target's authority
      // was never withdrawn, so a new navigation can retry without draft loss.
      expect(staleSelect.status).toBe(503);
      expect(staleSelect.headers.has('x-allrice-entry-draft-scope')).toBe(
        false,
      );
      expect(
        staleSelect.headers.has('x-allrice-account-selection-denied'),
      ).toBe(false);
      expect(await staleSelect.text()).toBe('');
      expect(heldSelect.receipts).toEqual([{ kind: 'worker-handoff' }]);

      const brandBootstrap = (sequence: number, login = brandLogin) =>
        fetch(
          origin +
            '/api/v1/d-entry/panels/' +
            employee.id +
            '/brand-media/workspace?operation=bootstrap&workspaceId=' +
            workspaceId +
            '&threadId=' +
            thread.id,
          {
            method: 'POST',
            headers: {
              origin,
              cookie: 'allrice_session=' + login.token,
              'content-type': 'application/json',
              'x-allrice-expected-viewer-id': personId,
              'x-allrice-expected-session-id': login.id,
              'x-allrice-organization-id': organizationId,
              'x-allrice-workspace-id': workspaceId,
            },
            body: JSON.stringify({
              accountId: scope.accountId,
              calendar: { month: '2026-11', timezone: 'UTC' },
              navigation: {
                connectionId: navigation.connectionId,
                sequence,
              },
            }),
          },
        );
      trial = queueTrial('http-body', brandLogin, false);
      const allowedBrand = await brandBootstrap(1);
      expect(allowedBrand.status).toBe(200);
      expect(await allowedBrand.json()).toMatchObject({
        root: brandRoot,
        bindingRevision: module.binding.revision,
      });
      const superseded = (trial = queueTrial('http-body', brandLogin, true));
      superseded.holdBeforeClaim = true;
      const previousBrand = brandBootstrap(2);
      try {
        await Promise.race([
          superseded.atGate!.promise,
          previousBrand.then(({ status }) => {
            throw Error('navigation handoff ended early: ' + status);
          }),
        ]);
        trial = queueTrial('http-body', brandLogin, false);
        const latestBrand = await brandBootstrap(3);
        expect(latestBrand.status).toBe(200);
        await latestBrand.arrayBuffer();
      } finally {
        superseded.resume!.resolve();
      }
      const staleBrand = await previousBrand;
      expect(staleBrand.status).toBe(403);
      expect(await staleBrand.text()).toBe('');
      const heldBrand = (trial = queueTrial('http-body', brandLogin, true));
      heldBrand.holdAt = 0;
      const oldBrand = brandBootstrap(4);
      await Promise.race([
        heldBrand.atGate!.promise,
        oldBrand.then(({ status }) => {
          throw Error('BrandMedia handoff ended early: ' + status);
        }),
      ]);
      const disabledModule = await setEmployeeInstanceModuleEnabled(
        brandContext,
        {
          workspaceId,
          instanceId: employee.id,
          requestId: randomUUID(),
          release: brandMediaRelease,
          expectedRevision: module.binding.revision,
          enabled: false,
        },
        {
          identity: { ...identity, threadId: thread.id },
          signal: AbortSignal.timeout(4_000),
        },
        db,
      );
      heldBrand.resume!.resolve();
      const withdrawnBrand = await oldBrand;
      expect(withdrawnBrand.status).toBe(403);
      expect(await withdrawnBrand.text()).toBe('');
      expect(
        heldBrand.receipts.filter(({ kind }) => kind === 'handoff'),
      ).toEqual([]);
      trial = queueTrial('http-body', brandLogin, false);
      const moduleError = await brandBootstrap(5);
      expect(moduleError.status).toBe(403);
      expect(await moduleError.json()).toMatchObject({
        error: {
          code: 'AUTHORIZATION_DENIED',
          message: '当前员工的品牌自媒体授权已撤回。',
        },
      });
      const workerError = (trial = queueTrial('http-body', brandLogin, false));
      const withdrawRelease = vi.fn(async (proof: DEntryAccountPublication) => {
        expect(proof.owner?.accountId).toBe(scope.accountId);
        expect(proof.navigation?.sequence).toBe(6);
        expect(proof.brandMedia).toBeUndefined();
        await setBrowserRelease(false);
      });
      workerError.beforeWorkerPublication = withdrawRelease;
      try {
        const withdrawn = await brandBootstrap(6);
        expect(withdrawn.status).toBe(410);
        expect(await withdrawn.text()).not.toContain(
          '当前员工的品牌自媒体授权已撤回',
        );
        expect(withdrawRelease).toHaveBeenCalledOnce();
        expect(workerError.receipts).toEqual([]);
      } finally {
        await setBrowserRelease(true);
      }
      for (const boundary of ['worker', 'web'] as const) {
        const active = (trial = queueTrial(
          'http-body',
          brandLogin,
          boundary === 'web',
        ));
        active.holdAt = 0;
        const withdrawTarget = () =>
          db`update allrice_employee_assignments set active=false where id=${employee.assignmentId}`;
        if (boundary === 'worker')
          active.beforeWorkerPublication = async () => {
            await withdrawTarget();
          };
        const opened = brandBootstrap(boundary === 'worker' ? 7 : 8);
        try {
          if (boundary === 'web') {
            await Promise.race([
              active.atGate!.promise,
              opened.then(({ status }) => {
                throw Error('BrandMedia source ended before Web: ' + status);
              }),
            ]);
            await withdrawTarget();
            active.resume!.resolve();
          }
          const reply = await opened;
          expect(reply.status).toBe(403);
          expect(await reply.text()).not.toContain(
            '当前员工的品牌自媒体授权已撤回',
          );
          expect(
            active.receipts.filter(({ kind }) => kind === 'worker-handoff'),
          ).toHaveLength(Number(boundary === 'web'));
          expect(
            active.receipts.filter(({ kind }) => kind === 'handoff'),
          ).toEqual([]);
        } finally {
          active.resume?.resolve();
          await db`update allrice_employee_assignments set active=true where id=${employee.assignmentId}`;
        }
      }
      const revokedView = (trial = queueTrial('http-body', brandLogin, false));
      revokedView.beforeBrandView = async () => {
        await setBrowserRelease(false);
      };
      try {
        const reply = await brandBootstrap(9);
        expect(reply.status).toBe(410);
        expect(revokedView.receipts).toEqual([]);
      } finally {
        await setBrowserRelease(true);
      }
      const heldError = (trial = queueTrial('http-body', brandLogin, true));
      heldError.holdAt = 0;
      const privateError = brandBootstrap(10);
      await Promise.race([
        heldError.atGate!.promise,
        privateError.then(({ status }) => {
          throw Error('BrandMedia error handoff ended early: ' + status);
        }),
      ]);
      await revokeSession(brandLogin.token);
      heldError.resume!.resolve();
      const withdrawnError = await privateError;
      expect(withdrawnError.status).toBe(401);
      expect(await withdrawnError.text()).toBe('');
      expect(heldError.receipts).toEqual([{ kind: 'worker-handoff' }]);
      navigation.socket.close();

      const viewLogin = await createSession(personId);
      const viewContext = await authenticateSession(viewLogin.token, {
        organizationId,
        workspaceId,
      });
      if (!viewContext) throw Error('missing BrandMedia view login');
      const enabledModule = await setEmployeeInstanceModuleEnabled(
        viewContext,
        {
          workspaceId,
          instanceId: employee.id,
          requestId: randomUUID(),
          release: brandMediaRelease,
          expectedRevision: disabledModule.binding.revision,
          enabled: true,
        },
        {
          identity: { ...identity, threadId: thread.id },
          signal: AbortSignal.timeout(4_000),
        },
        db,
      );
      scope = { ...scope, accountId: randomUUID() };
      owner = document(viewContext);
      navigation = await openNavigation(viewLogin);
      const heldView = (trial = queueTrial('http-body', viewLogin, true));
      heldView.holdAt = 0;
      const privateView = brandBootstrap(1, viewLogin);
      try {
        await Promise.race([
          heldView.atGate!.promise,
          privateView.then(({ status }) => {
            throw Error('BrandMedia view ended before Web: ' + status);
          }),
        ]);
        await revokeSession(viewLogin.token);
      } finally {
        heldView.resume!.resolve();
      }
      const signedOutView = await privateView;
      expect(signedOutView.status).toBe(401);
      expect(await signedOutView.text()).toBe('');
      expect(heldView.receipts).toEqual([{ kind: 'worker-handoff' }]);
      navigation.socket.close();

      const historyLogin = await createSession(personId);
      const historyContext = await authenticateSession(historyLogin.token, {
        organizationId,
        workspaceId,
      });
      if (!historyContext) throw Error('missing history login');
      scope = { ...scope, accountId: randomUUID() };
      owner = document(historyContext);
      navigation = await openNavigation(historyLogin);

      const protectedText = 'U5C current brand topic evidence';
      const { result: topic } = await commandBrandMediaUser(
        historyContext,
        {
          workspaceId,
          instanceId: employee.id,
          requestId: randomUUID(),
          operation: 'topic.add',
          candidate: { title: protectedText, summary: 'fixture' },
          sourceRunId: null,
          publicationPlatform: 'wechat',
        },
        db,
        {
          identity: { ...identity, threadId: thread.id },
          bindingRevision: enabledModule.binding.revision,
          signal: AbortSignal.timeout(4_000),
        },
      );
      if (topic.kind !== 'topic') throw Error('missing protected topic');
      const { result: article } = await commandBrandMediaUser(
        historyContext,
        {
          workspaceId,
          instanceId: employee.id,
          requestId: randomUUID(),
          operation: 'article.start',
          topicId: topic.topic.id,
          expectedRevision: topic.topic.revision,
          requirements: 'Protected panel draft',
          references: [],
        },
        db,
        {
          identity: { ...identity, threadId: thread.id },
          bindingRevision: enabledModule.binding.revision,
          signal: stop.signal,
        },
      );
      if (article.kind !== 'article') throw Error('missing panel article');
      const grant = await db.begin((tx) =>
        readAccountBrandMediaGrant(tx, root),
      );
      if (!grant) throw Error('missing protected brand binding');
      const brandMedia = {
        rootNativeSessionId: root.nativeSessionId,
        grant,
        sources: [
          {
            kind: 'topic' as const,
            id: topic.topic.id,
            revision: topic.topic.revision,
          },
        ],
      };
      for (const proof of [
        { unconfirmed: true as const },
        { brandMedia: { ...brandMedia, rootNativeSessionId: randomUUID() } },
      ]) {
        trial = queueTrial('http-body', historyLogin, false);
        trial.modelHistory = { proof, protectedText };
        const response = await readAccountResponse(historyLogin, {}, 'rpc');
        const body = await response.text();
        expect(response.status).toBe(200);
        expect(body).not.toContain(protectedText);
      }
      const reference = await publishBrandMediaReference(
        fixture,
        historyContext,
      );
      const [pinned] = await db<{ checksum: string; revision: number }[]>`
        select o.checksum, r.revision from allrice_knowledge_revisions r
        join allrice_storage_objects o on o.id=r.file_object_id
        where r.id=${reference.pin.revisionId}`;
      if (!pinned) throw Error('Missing exact @file source');
      const observedNative = await runBrandHistoryTurn({
        db,
        context: historyContext,
        binding: { ...root, parentNativeSessionId: null, preset },
        host,
        jobId,
        identity: { ...identity, threadId: thread.id },
        privateTitle: protectedText,
        articleId: article.article.id,
        material: {
          text: reference.text,
          mention: encodeEmployeeFileMention({
            threadId: thread.id,
            label: reference.fileName,
            pin: {
              kind: 'material',
              sourceId: reference.pin.sourceId,
              revisionId: reference.pin.revisionId,
              ...pinned,
            },
          }),
        },
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(40_000)]),
      });
      const raw = TYPERT_REMOTE.methods['session/events'].result
        .create()
        .parse(observedNative.page);
      const internalTypes = [
        'plugin:allrice/model-disclosure',
        'plugin:allrice/account-history-proof',
      ];
      const privateMarkers = [
        protectedText,
        observedNative.ordinaryReply,
        observedNative.derivedReply,
        observedNative.continuationReply,
        article.article.id,
        topic.topic.id,
        reference.text,
        grant,
      ];
      const proofMarkers = [...internalTypes, grant];
      const containsPrivate = (value: unknown, markers = privateMarkers) => {
        const bytes = JSON.stringify(value) ?? '';
        return markers.some((marker) => bytes.includes(marker));
      };
      type RawRecords = {
        records: ReadonlyArray<{
          type: string;
          event: {
            type: string;
            seq: number;
            data: unknown;
          };
        }>;
      };
      function assertRawHistory(
        original: RawRecords,
        projected: RawRecords,
        revoked: boolean,
      ) {
        const expected = original.records.filter(
          ({ event }) =>
            internalTypes.includes(event.type) ||
            (revoked && containsPrivate(event.data)),
        );
        expect(expected.map(({ event }) => event.type)).toContain(
          internalTypes[0],
        );
        if (revoked)
          expect(expected.map(({ event }) => event.type)).toEqual(
            expect.arrayContaining(['tool/result', 'assistant/message']),
          );
        expect(projected.records.map(({ event }) => event.seq)).toEqual(
          original.records.map(({ event }) => event.seq),
        );
        let protectedBytes = 0;
        for (const { event: originalEvent } of expected) {
          const event = projected.records.find(
            ({ event }) => event.seq === originalEvent.seq,
          )?.event;
          expect(event).toEqual({
            seq: originalEvent.seq,
            type: 'plugin:allrice/history-unavailable',
            time: 0,
            ignorable: true,
            data: {},
          });
          if (
            event?.data != null &&
            (typeof event.data !== 'object' ||
              Object.keys(event.data).length > 0)
          )
            protectedBytes += Buffer.byteLength(JSON.stringify(event.data));
        }
        expect(protectedBytes).toBe(0);
        expect(
          containsPrivate(
            projected,
            revoked ? [...privateMarkers, ...internalTypes] : proofMarkers,
          ),
        ).toBe(false);
        return protectedBytes;
      }
      const readFollow = async (
        failure?: 'source-denied' | 'pg-contention',
      ) => {
        const previous = { scope, owner };
        scope = { ...scope, accountId: randomUUID() };
        owner = document(historyContext);
        const active = (trial = queueTrial(
          'ws-mux',
          historyLogin,
          Boolean(failure),
        ));
        active.nativeHistory = observedNative;
        active.followPg = { worker: 0, web: 0 };
        if (failure) active.holdModelFollow = true;
        const peer = new WsClient(
          origin.replace('http:', 'ws:') +
            '/api/v1/d-entry/account-mux?' +
            new URLSearchParams({ ...scope, displaySnapshots: '1' }),
          {
            headers: {
              origin,
              cookie: 'allrice_session=' + historyLogin.token,
            },
          },
        );
        peers.add(peer);
        const receive = (stage: string) =>
          once(peer, 'message', { signal: AbortSignal.timeout(5_000) }).catch(
            (cause: unknown) => {
              throw Error(
                `History follow ${failure ?? 'allowed'} waiting for ${stage}, socket=${peer.readyState}, Web attempts=${active.attempt}, followed=${active.followPg?.web}`,
                { cause },
              );
            },
          );
        try {
          const [directoryFrame] = await receive('directory');
          expect(directoryFrame.toString()).toContain('"type":"directory"');
          const open = async (streamId: string) => {
            const opened = receive(streamId);
            peer.send(
              JSON.stringify({
                type: 'open',
                streamId,
                endpoint: 'session/follow',
                payload: {
                  args: {
                    request: {
                      address: {
                        kind: 'session',
                        sessionId: root.nativeSessionId,
                      },
                    },
                  },
                },
              }),
            );
            const [bytes] = await opened;
            return JSON.parse(bytes.toString());
          };
          let streamId = 'brand-follow';
          let pending = open(streamId);
          if (failure) {
            await Promise.race([
              active.atGate!.promise,
              pending.then(() => {
                throw Error('history did not reach its Web PG gate');
              }),
            ]);
            const assertIsolated = async () => {
              active.resume!.resolve();
              expect(await pending).toEqual({
                type: 'error',
                streamId,
                error: {
                  code:
                    failure === 'source-denied'
                      ? 'gateway/forbidden'
                      : 'gateway/unavailable',
                  message: 'ENTRY_ACTION_UNAVAILABLE',
                  details:
                    failure === 'source-denied'
                      ? {}
                      : { stage: 'publication-read-unavailable' },
                },
              });
              expect(peer.readyState).toBe(WsClient.OPEN);
              expect(active.followPg).toEqual({ worker: 0, web: 1 });
            };
            if (failure === 'source-denied') {
              await db`update allrice_employee_assignments set active=false where id=${employee.assignmentId}`;
              try {
                await assertIsolated();
              } finally {
                await db`update allrice_employee_assignments set active=true where id=${employee.assignmentId}`;
              }
            } else {
              await db.begin(async (tx) => {
                await tx`select id from allrice_employee_assignments where id=${employee.assignmentId} for update`;
                await assertIsolated();
              });
            }
            streamId = 'sibling-follow';
            pending = open(streamId);
          }
          const frame = await pending;
          expect(frame).toMatchObject({
            type: 'item',
            streamId,
            value: { type: 'snapshot' },
          });
          expect(active.followPg).toEqual({ worker: 0, web: failure ? 2 : 1 });
          return frame.value as RawRecords;
        } finally {
          active.resume?.resolve();
          peer.close();
          ({ scope, owner } = previous);
        }
      };
      expect(observedNative.proof.proofs).toContainEqual(
        expect.objectContaining({
          brandMedia: {
            rootNativeSessionId: root.nativeSessionId,
            grant,
            sources: expect.arrayContaining([
              {
                kind: 'article',
                id: article.article.id,
                revision: article.article.revision,
              },
            ]),
          },
        }),
      );
      trial = queueTrial('http-body', historyLogin, false);
      trial.nativeHistory = observedNative;
      const allowedHistory = await readAccountResponse(historyLogin, {}, 'rpc');
      expect(allowedHistory.status).toBe(200);
      const allowedText = await allowedHistory.text();
      expect(allowedText).toContain(observedNative.derivedReply);
      expect(allowedText).toContain(
        JSON.stringify(observedNative.prompt).slice(1, -1),
      );
      expect(allowedText).toContain(observedNative.continuationReply);
      assertRawHistory(raw, JSON.parse(allowedText).result.value, false);
      const rawFollow = observedNative.follow.value as RawRecords;
      const allowedFollow = await readFollow();
      expect(JSON.stringify(allowedFollow)).toContain(
        observedNative.continuationReply,
      );
      assertRawHistory(rawFollow, allowedFollow, false);
      for (const failure of ['source-denied', 'pg-contention'] as const)
        assertRawHistory(rawFollow, await readFollow(failure), false);
      const foreign = await createRunAuthorityFixture(db, { configure: false });
      const foreignLogin = await createSession(foreign.user);
      const foreignRead = await readAccountResponse(foreignLogin, {}, 'rpc');
      expect([401, 403]).toContain(foreignRead.status);
      const foreignBody = await foreignRead.text();
      expect(foreignBody).not.toContain(protectedText);
      expect(foreignBody).not.toContain(article.article.id);
      expect(foreignBody).not.toContain(grant);
      const heldHistory = (trial = queueTrial('http-body', historyLogin, true));
      heldHistory.holdAt = 0;
      heldHistory.nativeHistory = observedNative;
      const pendingHistory = readAccountResponse(historyLogin, {}, 'rpc');
      try {
        await Promise.race([
          heldHistory.atGate!.promise,
          pendingHistory.then(({ status }) => {
            throw Error('Brand history ended before Web: ' + status);
          }),
        ]);
        expect(
          heldHistory.receipts.filter(({ kind }) => kind === 'worker-handoff'),
        ).toEqual([{ kind: 'worker-handoff' }]);
        await setEmployeeInstanceModuleEnabled(
          historyContext,
          {
            workspaceId,
            instanceId: employee.id,
            requestId: randomUUID(),
            release: brandMediaRelease,
            expectedRevision: enabledModule.binding.revision,
            enabled: false,
          },
          {
            identity: { ...identity, threadId: thread.id },
            signal: AbortSignal.timeout(4_000),
          },
          db,
        );
      } finally {
        heldHistory.resume!.resolve();
      }
      const historyResponse = await pendingHistory;
      expect(historyResponse.status).toBe(200);
      const output = await historyResponse.json();
      expect(output).toMatchObject({
        type: 'server-response',
        rpcId: 'portal-directory-fixture',
        result: { ok: true },
      });
      const wire = JSON.stringify(output);
      expect(wire).toContain(
        JSON.stringify(observedNative.prompt).slice(1, -1),
      );
      expect(wire).toContain('"text":"1"');
      const protectedBytes = assertRawHistory(raw, output.result.value, true);
      const withdrawnFollow = await readFollow();
      expect(JSON.stringify(withdrawnFollow)).toContain('"text":"1"');
      assertRawHistory(rawFollow, withdrawnFollow, true);
      navigation.socket.close();
      console.info('[U5-C] Brand history Web release', { protectedBytes });

      const setBrand = (revision: number, enabled: boolean) =>
        setEmployeeInstanceModuleEnabled(
          historyContext,
          {
            workspaceId,
            instanceId: employee.id,
            requestId: randomUUID(),
            release: brandMediaRelease,
            expectedRevision: revision,
            enabled,
          },
          {
            identity: { ...identity, threadId: thread.id },
            signal: stop.signal,
          },
          db,
        );
      let revision = (await setBrand(enabledModule.binding.revision + 1, true))
        .binding.revision;
      const readPanel = (
        path: string,
        query: Record<string, string | undefined>,
        expectedRevision = revision,
      ) => {
        const url = new URL(path, origin);
        url.searchParams.set('threadId', thread.id);
        url.searchParams.set('workspaceId', workspaceId);
        for (const [key, value] of Object.entries(query))
          if (value !== undefined) url.searchParams.set(key, value);
        return fetch(url, {
          signal: AbortSignal.timeout(5_000),
          headers: {
            origin,
            cookie: 'allrice_session=' + historyLogin.token,
            'x-allrice-expected-session-id': historyLogin.id,
            'x-allrice-expected-viewer-id': personId,
            'x-allrice-organization-id': organizationId,
            'x-allrice-workspace-id': workspaceId,
            'x-allrice-module-binding-revision': String(expectedRevision),
            'x-allrice-employee-revision': String(identity.employeeRevision),
            'x-allrice-employee-version-id': identity.employeeVersionId,
          },
        });
      };
      const workspacePanel = panel + '/workspace';
      trial = queueTrial('http-body', historyLogin, false);
      const missing = await readPanel(workspacePanel, {
        view: 'article',
        articleId: randomUUID(),
      });
      expect(missing.status).toBe(404);
      expect(missing.headers.get('x-allrice-brand-media-reason')).toBe(
        'not_found',
      );
      expect(await missing.json()).toMatchObject({
        error: { code: 'RESOURCE_NOT_FOUND' },
      });

      const stale = await readPanel(
        workspacePanel,
        {
          view: 'article',
          articleId: article.article.id,
        },
        revision - 1,
      );
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({
        error: { code: 'VERSION_CONFLICT' },
      });

      const another = await commandBrandMediaUser(
        historyContext,
        {
          workspaceId,
          instanceId: employee.id,
          requestId: randomUUID(),
          operation: 'topic.add',
          candidate: {
            title: 'Second scheduled brand article',
            summary: 'fixture',
          },
          sourceRunId: null,
          publicationPlatform: 'wechat',
        },
        db,
        {
          identity: { ...identity, threadId: thread.id },
          bindingRevision: revision,
          signal: stop.signal,
        },
      );
      if (another.result.kind !== 'topic') throw Error('Missing second topic');
      const second = await commandBrandMediaUser(
        historyContext,
        {
          workspaceId,
          instanceId: employee.id,
          requestId: randomUUID(),
          operation: 'article.start',
          topicId: another.result.topic.id,
          expectedRevision: another.result.topic.revision,
          requirements: 'Second draft',
          references: [],
        },
        db,
        {
          identity: { ...identity, threadId: thread.id },
          bindingRevision: revision,
          signal: stop.signal,
        },
      );
      if (second.result.kind !== 'article')
        throw Error('Missing second article');
      const firstId = article.article.id;
      const secondId = second.result.article.id;
      await db`update allrice_brand_media_articles
        set state='scheduled',timezone='UTC',revision=revision+1,
            planned_at=case when id=${firstId}::uuid then timestamptz '2030-04-01T12:00:00Z' else timestamptz '2030-04-02T12:00:00Z' end
        where id=any(${[firstId, secondId]}::uuid[])`;
      const topics = [topic.topic.id, another.result.topic.id];
      await db.begin(async (hold) => {
        await hold`select id from allrice_brand_media_topics
          where id=any(${topics}::uuid[]) order by id for share`;
        // Both writers reach the final gate before proceeding. An exclusive
        // topic pin would fail with the two existing share locks held here.
        const atWriter = (trial = queueTrial('http-body', historyLogin, true));
        const bothReady = deferred<void>();
        let arrivals = 0;
        atWriter.beforePanelWrite = () => {
          if (++arrivals === 2) bothReady.resolve();
        };
        const reading = Promise.all([
          readPanel(workspacePanel, { view: 'articles' }),
          readPanel(workspacePanel, {
            view: 'calendar',
            month: '2030-04',
            timezone: 'UTC',
          }),
        ]);
        try {
          await Promise.race([
            bothReady.promise,
            reading.then(() => {
              throw Error('List and calendar did not both reach Web');
            }),
          ]);
        } finally {
          atWriter.resume!.resolve();
        }
        const [list, calendar] = await reading;
        expect([list.status, calendar.status]).toEqual([200, 200]);
        const ids = async (response: Response) =>
          (await response.json()).items.map(({ id }: { id: string }) => id);
        expect(await ids(list)).toEqual([secondId, firstId]);
        expect(await ids(calendar)).toEqual([firstId, secondId]);
      });

      trial = queueTrial('http-body', historyLogin, false);
      await db.begin(async (hold) => {
        await hold`select id from allrice_brand_media_topics where id=${topics[0]!} for update`;
        const busy = await readPanel(workspacePanel, {
          view: 'article',
          articleId: firstId,
        });
        expect(busy.status).toBe(503);
        expect(busy.headers.get('retry-after')).toBe('1');
        const body = await busy.text();
        expect(JSON.parse(body)).toMatchObject({
          error: { code: 'DEPENDENCY_UNAVAILABLE', retryable: true },
        });
        expect(containsPrivate(JSON.parse(body))).toBe(false);
      });

      const fixed = await commandBrandMediaUser(
        historyContext,
        {
          workspaceId,
          instanceId: employee.id,
          requestId: randomUUID(),
          operation: 'article.references',
          articleId: secondId,
          expectedRevision: second.result.article.revision + 1,
          references: [reference.pin],
        },
        db,
        {
          identity: { ...identity, threadId: thread.id },
          bindingRevision: revision,
          signal: stop.signal,
        },
      );
      if (fixed.result.kind !== 'article') throw Error('Missing fixed article');
      const sourceArticle = {
        view: 'article',
        articleId: secondId,
      };
      const admittedArticle = await readPanel(workspacePanel, sourceArticle);
      expect(admittedArticle.status).toBe(200);
      expect(await admittedArticle.json()).toMatchObject({
        article: { references: [reference.pin] },
      });
      await reference.revoke();
      const withdrawnArticle = await readPanel(workspacePanel, sourceArticle);
      expect(withdrawnArticle.status).toBe(409);
      expect(withdrawnArticle.headers.get('x-allrice-brand-media-reason')).toBe(
        'source_unavailable',
      );
      const withdrawnBody = await withdrawnArticle.text();
      expect(JSON.parse(withdrawnBody)).toMatchObject({
        error: { code: 'CONFLICT', retryable: false },
      });
      for (const privateValue of [
        fixed.result.article.title,
        secondId,
        reference.pin.revisionId,
        reference.text,
      ])
        expect(withdrawnBody).not.toContain(privateValue);
      const readerCases = [
        { path: panel, query: { view: 'topics' }, marker: '"view":"topics"' },
        {
          path: panel + '/workspace',
          query: { view: 'article', articleId: article.article.id },
          marker: article.article.id,
        },
        {
          path: panel + '/workspace/context',
          query: {},
          marker: 'publicationPlatforms',
        },
        {
          path: panel + '/workspace/ai',
          query: { articleId: article.article.id },
          marker: '[]',
        },
      ];
      for (const [index, { path, query, marker }] of readerCases.entries()) {
        const read = () => readPanel(path, query);
        trial = queueTrial('http-body', historyLogin, false);
        const allowed = await read();
        expect(allowed.status, path).toBe(200);
        expect(await allowed.text(), path).toContain(marker);
        const held = (trial = queueTrial('http-body', historyLogin, true));
        const reading = read();
        try {
          await Promise.race([
            held.atGate!.promise,
            reading.then(({ status }) => {
              throw Error(
                path + ' ended before the physical writer: ' + status,
              );
            }),
          ]);
          revision = (await setBrand(revision, false)).binding.revision;
        } finally {
          held.resume!.resolve();
        }
        const withdrawn = await reading;
        expect(withdrawn.status, path).toBe(403);
        expect((await withdrawn.arrayBuffer()).byteLength, path).toBe(0);
        if (index + 1 < readerCases.length)
          revision = (await setBrand(revision, true)).binding.revision;
      }

      revision = (await setBrand(revision, true)).binding.revision;
      const aiStore = createDEntryAccountHostStore(db, undefined, {
        requireCutover: true,
      });
      const aiQueue = createDEntryTaskQueue(db, aiStore, {
        requireCutover: true,
      });
      const direction = '待发送的品牌 AI 任务方向';
      const ai = await enqueueBrandMediaFixture({
        context: historyContext,
        ticket: BrandMediaAiTicketSchema.parse({
          identity: { ...identity, threadId: thread.id },
          bindingRevision: revision,
          input: { operation: 'topics', requestId: randomUUID(), direction },
        }),
        host,
        store: aiStore,
        nativeWorkspaceId: root.nativeWorkspaceId,
        queue: aiQueue,
        signal: stop.signal,
      });
      const aiUrl = new URL(panel + '/workspace/ai', origin);
      aiUrl.searchParams.set('threadId', thread.id);
      aiUrl.searchParams.set('workspaceId', workspaceId);
      const aiHeaders = {
        origin,
        cookie: 'allrice_session=' + historyLogin.token,
        'x-allrice-expected-session-id': historyLogin.id,
        'x-allrice-expected-viewer-id': personId,
        'x-allrice-organization-id': organizationId,
        'x-allrice-workspace-id': workspaceId,
        'x-allrice-module-binding-revision': String(revision),
        'x-allrice-employee-revision': String(identity.employeeRevision),
        'x-allrice-employee-version-id': identity.employeeVersionId,
      };
      trial = queueTrial('http-body', historyLogin, false);
      const pendingAi = await fetch(aiUrl, { headers: aiHeaders });
      expect(pendingAi.status).toBe(200);
      expect(await pendingAi.json()).toContainEqual(
        expect.objectContaining({
          id: ai.task.id,
          state: 'queued',
          input: expect.objectContaining({ direction }),
        }),
      );
      const heldAi = (trial = queueTrial('http-body', historyLogin, true));
      const cancellingAi = fetch(aiUrl, {
        method: 'POST',
        headers: { ...aiHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'cancel', id: ai.task.id }),
      });
      try {
        await Promise.race([
          heldAi.atGate!.promise,
          cancellingAi.then(({ status }) => {
            throw Error('Brand AI cancellation ended before Web: ' + status);
          }),
        ]);
        expect(
          await db`select state from allrice_d_entry_task_queue where id=${ai.task.id}`,
        ).toEqual([{ state: 'cancelled' }]);
        await setBrand(revision, false);
      } finally {
        heldAi.resume!.resolve();
      }
      const deniedAi = await cancellingAi;
      expect(deniedAi.status).toBe(403);
      expect((await deniedAi.arrayBuffer()).byteLength).toBe(0);

      const result = verifyAuthorityAcceptance(samples);
      expect(result).toHaveLength(14);
      console.info(
        '[authority-acceptance]',
        JSON.stringify({
          recipient: browser ? 'chromium' : 'browser-wire',
          samples,
          result,
        }),
      );
    } finally {
      trial?.resume?.resolve();
      stop.abort();
      peers.forEach((peer) => peer.terminate());
      await browser?.close();
      await web?.dEntryNativeGateway?.close();
      await handlers?.close();
      await carrier?.close();
      await principal?.close();
      await guest?.close();
      if (web) await closeServer(web);
      if (worker) await closeServer(worker);
      databaseMock.mockRestore();
      await closeDEntryAuthorityFeeds();
      vi.unstubAllEnvs();
      await fixture.close();
    }
  },
);

it.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'releases navigation publication leases on write completion and upholds all six race boundaries with real PG',
  { timeout: 60_000 },
  async () => {
    const fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    const { db } = fixture;
    const databaseMock = vi.spyOn(database, 'getDatabase').mockReturnValue(db);
    const stop = new AbortController();
    const peers = new Set<WsClient>();
    let worker: Server | undefined;
    let web: RelayServer | undefined;
    let handlers:
      ReturnType<typeof createDEntryAccountWorkbenchHandlers> | undefined;
    let pingSpy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const [
        { AllRiceHttpServer, handleDEntryBrowserHttp },
        { claimDEntryBrowserNavigation, createDEntryNativeGateway },
        { controlAccountWorkbench, probeAccountWorkbench },
      ] = await Promise.all([
        vi.importActual<{
          AllRiceHttpServer: new () => RelayServer;
          handleDEntryBrowserHttp(
            request: IncomingMessage,
            response: ServerResponse,
            work: () => Promise<void>,
            publish: Emit,
          ): Promise<void>;
        }>('../../web/server.mjs'),
        vi.importActual<{
          claimDEntryBrowserNavigation(
            scope: DEntryAccountPublication,
            token: string,
            signal: AbortSignal,
          ): Promise<{ assert(): void; release(): void }>;
          createDEntryNativeGateway(input: {
            port: number;
            connect?: (url: URL, options: object) => WsClient;
            publishAccount: Emit;
          }): RealtimeGateway;
        }>('../../web/server/d-entry-native.mjs'),
        vi.importActual<{
          controlAccountWorkbench(
            request: Request,
            operation: string,
          ): Promise<Response>;
          probeAccountWorkbench(request: Request): Promise<Response>;
        }>('../../web/lib/d-entry/account-workbench-http.ts'),
      ]);

      const policy = createDEntryCutoverGateStore(db);
      const plan = {
        cutoverId: randomUUID(),
        generation: '41',
        fence: randomUUID(),
        plan: 'c'.repeat(64),
      };
      await policy.freeze(plan);
      await policy.openOnce(plan, 'd'.repeat(64), async () => 'd'.repeat(64));
      const {
        org: organizationId,
        user: personId,
        workspace: workspaceId,
      } = await createRunAuthorityFixture(db, { configure: false });
      await db`insert into allrice_settings(scope_type,key,value)
        values ('system', ${dEntryReleasePolicyKey}, ${db.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: [{ organizationId, personId }],
        })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;

      const login = await createSession(personId);
      const otherLogin = await createSession(personId);
      const context = await authenticateSession(login.token, {
        organizationId,
        workspaceId,
      });
      if (!context) throw Error('fixture login');

      const employeeA = await createEmployeeInstance(context, {
        expectedOwnerId: personId,
        workspaceId,
        requestId: randomUUID(),
        profile: { name: 'Nav Employee A' },
      });
      const employeeB = await createEmployeeInstance(context, {
        expectedOwnerId: personId,
        workspaceId,
        requestId: randomUUID(),
        profile: { name: 'Nav Employee B' },
      });
      const threadA = await createChatSession(
        context,
        {
          workspaceId,
          employeeInstanceId: employeeA.id,
          title: 'Nav Thread A',
        },
        { executionGeneration: '4.0' },
      );
      const threadB = await createChatSession(
        context,
        {
          workspaceId,
          employeeInstanceId: employeeB.id,
          title: 'Nav Thread B',
        },
        { executionGeneration: '4.0' },
      );
      const identityA = await requireEmployeePanelsAccess(context, {
        workspaceId,
        employeeInstanceId: employeeA.id,
      });
      const identityB = await requireEmployeePanelsAccess(context, {
        workspaceId,
        employeeInstanceId: employeeB.id,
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
      const rootA = DEntryAccountWorkbenchRootSchema.parse({
        organizationId,
        personId,
        vmId: host.vmId,
        workspaceId,
        employeeInstanceId: employeeA.id,
        threadId: threadA.id,
        nativeWorkspaceId: randomUUID(),
        nativeSessionId: randomUUID(),
      });
      const rootB = DEntryAccountWorkbenchRootSchema.parse({
        organizationId,
        personId,
        vmId: host.vmId,
        workspaceId,
        employeeInstanceId: employeeB.id,
        threadId: threadB.id,
        nativeWorkspaceId: randomUUID(),
        nativeSessionId: randomUUID(),
      });
      await db.begin(async (tx) => {
        await tx`insert into person_virtual_machines
          (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
          values (${personId},${host.vmId},${organizationId},'running','warm',true,
            ${host.instanceId},${host.leaseEpoch},'{}')`;
        await tx`insert into allrice_d_entry_account_hosts
          (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
          values (${personId},${organizationId},${host.vmId},${host.instanceId},${host.leaseEpoch},
            ${host.generation},'running',${jobId},clock_timestamp())`;
        for (const [entryRoot, entryIdentity, empId] of [
          [rootA, identityA, employeeA.id],
          [rootB, identityB, employeeB.id],
        ] as const) {
          const entryPreset = {
            agentPreset: dEntryEmployeeAgentPresetId(
              empId,
              entryIdentity.employeeRevision,
              entryIdentity.employeeVersionId,
            ),
            employeeRevision: entryIdentity.employeeRevision,
            employeeVersionId: entryIdentity.employeeVersionId,
          };
          const entryWithCwd = {
            ...entryRoot,
            cwd: `/work/employees/${empId}`,
          };
          await claimDEntryEmployeeSessionRoot(tx, entryWithCwd, {
            ...entryPreset,
            instructions: 'Nav fixture',
          });
          await pinDEntryEmployeeSession(tx, {
            ...entryWithCwd,
            parentNativeSessionId: null,
            preset: entryPreset,
          });
        }
      });

      const sourceA: DEntryAccountPublicationSource = {
        employeeInstanceId: rootA.employeeInstanceId,
        threadId: rootA.threadId,
        nativeWorkspaceId: rootA.nativeWorkspaceId,
        nativeSessionId: rootA.nativeSessionId,
      };
      const accountA = randomUUID();
      const accountB = randomUUID();
      const directory: DEntryAccountDirectory = {
        revision: 1,
        workspace: {
          organizationId,
          workspaceId,
          viewerId: personId,
          employees: [],
          sessions: [],
        },
        roots: [rootA, rootB],
      };

      let selectCalls = 0;
      const makeDoc = (accountId: string): DEntryAccountDocument => ({
        scope: { accountId, organizationId, workspaceId },
        personId,
        loginSessionId: login.id,
        vmId: host.vmId,
        revoked: stop.signal,
        browserPresence: {
          assertEligible: assertDEntryAccountBrowserRelease,
          track: async (_active, _checking, proof) => {
            await proof;
          },
        },
        assertCurrent: async (_caller, signal) => {
          signal.throwIfAborted();
          captureDEntryAccountPublicationOwner({ host, jobId }, sourceA);
        },
        directory: async () => directory,
        select: async (_ctx, input, _signal, publish) => {
          selectCalls++;
          const targetThreadId =
            input.selection.employeeInstanceId === employeeB.id
              ? threadB.id
              : threadA.id;
          const result = { directory, threadId: targetThreadId };
          await publish?.(result, () => {});
          return result;
        },
        rpc: async () => Response.json({ ok: true }),
        bundle: async () => Buffer.alloc(0),
        mux: async ({ incoming }) => {
          for await (const frame of incoming) expect(frame).toBeDefined();
        },
      });

      const docs = new Map<string, DEntryAccountDocument>([
        [accountA, makeDoc(accountA)],
        [accountB, makeDoc(accountB)],
      ]);
      const primaryOwner = {
        bootstrap: async () => {
          throw Error('unused');
        },
        lookup: (id: string) => docs.get(id),
      };
      const replacementOwner = {
        bootstrap: async () => {
          throw Error('unused');
        },
        lookup: (id: string) => docs.get(id),
      };
      let activeOwner = primaryOwner;

      handlers = createDEntryAccountWorkbenchHandlers(stop.signal, {
        owner: () => activeOwner,
        authenticate: authenticateSession,
        assertOpen: async () => {},
        publishAccount: (proof, token, signal, write) =>
          publishDEntryAccountOutput(proof, token, signal, write, db),
      });
      let onWorkerSelectBodyEnd: (() => void) | undefined;
      const waitForWorkerSelectEntry = () => {
        const entered = deferred<void>();
        onWorkerSelectBodyEnd = () => {
          onWorkerSelectBodyEnd = undefined;
          // Yield two turns so readBody resolves, intent updates requestedSequence,
          // and activate() enters waitForNavigationPublication deterministically.
          setImmediate(() => setImmediate(() => entered.resolve()));
        };
        return entered.promise;
      };
      worker = createServer((req, res) => {
        if (req.url === '/internal/d-entry/account/select') {
          req.once('end', () => onWorkerSelectBodyEnd?.());
        }
        void handlers!.handle(req, res).then((matched) => {
          if (!matched && !res.writableEnded) res.writeHead(404).end();
        });
      });
      worker.on('upgrade', (req, socket, head) => {
        void handlers!.upgrade(req, socket, head);
      });
      const workerOrigin = await listen(worker);
      vi.stubEnv('ALLRICE_WORKER_INTERNAL_URL', workerOrigin);

      web = new AllRiceHttpServer();
      const origin = await listen(web);
      const workerSockets = new Map<string, WsClient>();
      const connectWorker = (url: URL, options: object) => {
        const socket = new WsClient(url, options);
        const accountId = url.searchParams.get('accountId');
        if (accountId) workerSockets.set(accountId, socket);
        return socket;
      };
      let holdNextPublication:
        | {
            reached: ReturnType<typeof deferred<DEntryAccountPublication>>;
            resume: ReturnType<typeof deferred<void>>;
          }
        | undefined;
      let retryAfterRelease: { error?: unknown } | undefined;
      let observedNavScope: DEntryAccountPublication | undefined;
      const realPublish: Emit = async (proof, token, signal, write) => {
        if (proof.navigation) observedNavScope = proof;
        if (proof.navigation && holdNextPublication) {
          const held = holdNextPublication;
          holdNextPublication = undefined;
          held.reached.resolve(proof);
          await held.resume.promise;
        }
        await publishDEntryAccountOutput(
          proof,
          token,
          signal,
          () => {
            write();
            if (proof.navigation && retryAfterRelease) {
              const probe = retryAfterRelease;
              retryAfterRelease = undefined;
              try {
                write();
              } catch (error) {
                probe.error = error;
              }
            }
          },
          db,
        );
      };

      web.dEntryNativeGateway = createDEntryNativeGateway({
        port: Number(new URL(origin).port),
        connect: connectWorker,
        publishAccount: realPublish,
      });
      web.on('upgrade', (_req, socket) => socket.destroy());
      web.on('request', (req, res) => {
        void handleDEntryBrowserHttp(
          req,
          res,
          async () => {
            const url = new URL(req.url!, origin);
            const headers = new Headers();
            for (const [key, value] of Object.entries(req.headers)) {
              if (typeof value === 'string') headers.set(key, value);
            }
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(Buffer.from(chunk));
            const input = new Request(url, {
              method: req.method,
              headers,
              ...(chunks.length && { body: Buffer.concat(chunks) }),
            });
            const result = await workAsyncStorage.run(
              { route: url.pathname },
              () =>
                workUnitAsyncStorage.run(
                  createRequestStoreForAPI(req, url),
                  () =>
                    req.method === 'GET'
                      ? probeAccountWorkbench(input)
                      : controlAccountWorkbench(
                          input,
                          url.pathname.split('/').at(-1)!,
                        ),
                ),
            );
            res.statusCode = result.status;
            result.headers.forEach((value, key) => res.setHeader(key, value));
            if (result.body) await pipeToNodeResponse(result.body, res);
            else res.end();
          },
          realPublish,
        );
      });

      const openNavSocket = async (accountId: string) => {
        const socket = new WsClient(
          origin.replace('http:', 'ws:') +
            '/api/v1/d-entry/account-mux?' +
            new URLSearchParams({
              accountId,
              organizationId,
              workspaceId,
              brandMedia: '1',
            }),
          { headers: { origin, cookie: 'allrice_session=' + login.token } },
        );
        peers.add(socket);
        const [initial] = await once(socket, 'message', {
          signal: AbortSignal.timeout(5_000),
        });
        const frame = JSON.parse(
          initial.toString().slice('allrice-account-v1 '.length),
        );
        return { socket, connectionId: String(frame.brandMediaConnectionId) };
      };

      const navA = await openNavSocket(accountA);
      const navB = await openNavSocket(accountB);

      const postSelect = (
        sequence: number,
        target: 'A' | 'B',
        options: {
          accountId?: string;
          connectionId?: string;
          session?: { id: string; token: string };
        } = {},
      ) => {
        const activeLogin = options.session ?? login;
        return fetch(origin + '/api/v1/d-entry/account/select', {
          method: 'POST',
          headers: {
            origin,
            cookie: 'allrice_session=' + activeLogin.token,
            'content-type': 'application/json',
            'x-allrice-expected-viewer-id': personId,
            'x-allrice-expected-session-id': activeLogin.id,
            'x-allrice-organization-id': organizationId,
            'x-allrice-workspace-id': workspaceId,
          },
          body: JSON.stringify({
            accountId: options.accountId ?? accountA,
            selection: {
              workspaceId,
              employeeInstanceId: target === 'B' ? employeeB.id : employeeA.id,
              threadId: target === 'B' ? threadB.id : threadA.id,
            },
            navigation: {
              connectionId: options.connectionId ?? navA.connectionId,
              sequence,
            },
          }),
        });
      };

      // Quantified real-PG hot switches (A receipt completes -> immediate switch to B):
      // Every switch must emit an active release ping (100% new-path hit rate, 0 fallbacks)
      // and complete well below 750ms.
      let hotSwitchReleaseCount = 0;
      const countPing = WsClient.prototype.ping;
      pingSpy = vi
        .spyOn(WsClient.prototype, 'ping')
        .mockImplementation(function (
          this: WsClient,
          data?: unknown,
          mask?: unknown,
          cb?: unknown,
        ) {
          if (
            typeof data === 'string' &&
            data.startsWith(accountNavigationReleasePrefix)
          )
            hotSwitchReleaseCount++;
          return countPing.call(this, data, mask as boolean, cb as () => void);
        });
      let seq = 1;
      const firstReply = await postSelect(seq++, 'A');
      expect(firstReply.status).toBe(200);
      expect(await firstReply.json()).toMatchObject({ threadId: threadA.id });
      expect(hotSwitchReleaseCount).toBe(1);
      const hotSwitchMs: number[] = [];
      for (let i = 0; i < 6; i++) {
        const target = i % 2 === 0 ? 'B' : 'A';
        const expectedThread = target === 'B' ? threadB.id : threadA.id;
        const releasesBefore = hotSwitchReleaseCount;
        const t0 = performance.now();
        const res = await postSelect(seq++, target);
        const body = await res.json();
        const elapsed = performance.now() - t0;
        expect(res.status).toBe(200);
        expect(body).toMatchObject({ threadId: expectedThread });
        expect(hotSwitchReleaseCount).toBe(releasesBefore + 1);
        expect(elapsed).toBeLessThan(500);
        hotSwitchMs.push(elapsed);
      }
      pingSpy.mockRestore();
      pingSpy = undefined;
      expect(hotSwitchReleaseCount).toBe(7);
      const sorted = [...hotSwitchMs].sort((a, b) => a - b);
      console.info(
        '[navigation-lease-real-pg]',
        JSON.stringify({
          runs: hotSwitchMs.length,
          releases: hotSwitchReleaseCount - 1,
          p50Ms: Number(sorted[Math.ceil(0.5 * sorted.length) - 1]!.toFixed(2)),
          p95Ms: Number(
            sorted[Math.ceil(0.95 * sorted.length) - 1]!.toFixed(2),
          ),
          maxMs: Number(sorted.at(-1)!.toFixed(2)),
        }),
      );

      // Negative #2 (real PG): attempting a second write on the same claim after
      // writeNative returns throws D_ENTRY_NAVIGATION_RETIRED and writes 0 extra bytes.
      const reuseProbe: { error?: unknown } = {};
      retryAfterRelease = reuseProbe;
      const singleWrite = await postSelect(seq++, 'A');
      expect(singleWrite.status).toBe(200);
      expect(await singleWrite.json()).toMatchObject({ threadId: threadA.id });
      expect(reuseProbe.error).toBeInstanceOf(Error);
      expect((reuseProbe.error as Error).message).toBe(
        'D_ENTRY_NAVIGATION_RETIRED',
      );

      // Negative #1 (real PG): if release ping is dropped, next switch waits out the
      // 750ms ceiling from the actual claim grant time (never releases early, never hangs).
      const realPing = WsClient.prototype.ping;
      let dropReleases = true;
      let droppedClaimId: string | undefined;
      let droppedClaimSentAt: number | undefined;
      pingSpy = vi
        .spyOn(WsClient.prototype, 'ping')
        .mockImplementation(function (
          this: WsClient,
          data?: unknown,
          mask?: unknown,
          cb?: unknown,
        ) {
          if (
            dropReleases &&
            typeof data === 'string' &&
            data.startsWith(accountNavigationClaimPrefix)
          ) {
            droppedClaimSentAt = performance.now();
          }
          if (
            dropReleases &&
            typeof data === 'string' &&
            data.startsWith(accountNavigationReleasePrefix)
          ) {
            droppedClaimId = data.slice(accountNavigationReleasePrefix.length);
            return;
          }
          return realPing.call(this, data, mask as boolean, cb as () => void);
        });
      const droppedA = await postSelect(seq++, 'A');
      expect(droppedA.status).toBe(200);
      await droppedA.json();
      expect(droppedClaimId).toBeTypeOf('string');
      expect(droppedClaimSentAt).toBeTypeOf('number');
      dropReleases = false;
      const afterLost = await postSelect(seq++, 'B');
      const totalFromClaimMs = performance.now() - droppedClaimSentAt!;
      expect(afterLost.status).toBe(200);
      expect(await afterLost.json()).toMatchObject({ threadId: threadB.id });
      expect(totalFromClaimMs).toBeGreaterThanOrEqual(730);
      expect(totalFromClaimMs).toBeLessThan(2_500);
      pingSpy.mockRestore();
      pingSpy = undefined;

      // Negative #3 + #4 + #5 (real PG): two in-flight claims on sequence N;
      // releasing only one, forged release, or release from another account's ws
      // must NOT wake N+1; claiming for old N after N+1 starts must be rejected.
      const capturedClaims: string[] = [];
      const capturePing = WsClient.prototype.ping;
      pingSpy = vi
        .spyOn(WsClient.prototype, 'ping')
        .mockImplementation(function (
          this: WsClient,
          data?: unknown,
          mask?: unknown,
          cb?: unknown,
        ) {
          if (
            typeof data === 'string' &&
            data.startsWith(accountNavigationClaimPrefix)
          ) {
            const [claimId] = data
              .slice(accountNavigationClaimPrefix.length)
              .split(' ');
            if (claimId) capturedClaims.push(claimId);
          }
          return capturePing.call(
            this,
            data,
            mask as boolean,
            cb as () => void,
          );
        });
      const heldN = {
        reached: deferred<DEntryAccountPublication>(),
        resume: deferred<void>(),
      };
      holdNextPublication = heldN;
      const seqN = seq++;
      const reqN = postSelect(seqN, 'A');
      const scopeN = await heldN.reached.promise;
      const firstClaimId = capturedClaims[0];
      expect(firstClaimId).toBeTypeOf('string');
      // Second concurrent claim on the exact same active sequence N.
      const secondGuard = await claimDEntryBrowserNavigation(
        scopeN,
        login.token,
        stop.signal,
      );
      pingSpy.mockRestore();
      pingSpy = undefined;
      const callsBeforeNext = selectCalls;
      const reqNextEntered = waitForWorkerSelectEntry();
      const reqNext = postSelect(seq++, 'B');
      await reqNextEntered;

      // Negative #4: claiming old sequence N after N+1 started must fail.
      await expect(
        claimDEntryBrowserNavigation(
          scopeN,
          login.token,
          AbortSignal.timeout(150),
        ),
      ).rejects.toThrow();

      // Negative #3: releasing only secondGuard must keep reqNext waiting.
      secondGuard.release();
      expect(() => secondGuard.assert()).toThrow('D_ENTRY_NAVIGATION_RETIRED');
      // Negative #5: forged claimId on wsA and the exact real firstClaimId sent
      // on wsB (different account's Worker ws) must both be ignored.
      const foreignNavScope = observedNavScope!;
      expect(foreignNavScope.navigation?.sequence).toBe(seqN);
      const wsA = workerSockets.get(accountA)!;
      const wsB = workerSockets.get(accountB)!;
      wsA.ping(accountNavigationReleasePrefix + randomUUID());
      wsB.ping(accountNavigationReleasePrefix + firstClaimId);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(selectCalls).toBe(callsBeforeNext);

      // Releasing the first in-flight write wakes reqNext immediately.
      const unholdAt = performance.now();
      heldN.resume.resolve();
      const [resN, resNext] = await Promise.all([reqN, reqNext]);
      expect(resN.status).toBe(200);
      expect(resNext.status).toBe(200);
      expect(await resNext.json()).toMatchObject({ threadId: threadB.id });
      expect(performance.now() - unholdAt).toBeLessThan(450);

      // Negative #6 (real PG): account/login switch rejected; owner replaced during wait
      // rejected with 0 protected bytes; peer close during wait rejected with 0 bytes.
      const wrongAccount = await postSelect(seq, 'A', {
        accountId: accountB,
        connectionId: navA.connectionId,
      });
      expect(wrongAccount.status).toBe(404);
      const wrongLogin = await postSelect(seq, 'A', { session: otherLogin });
      expect(wrongLogin.status).toBe(404);

      const heldOwner = {
        reached: deferred<DEntryAccountPublication>(),
        resume: deferred<void>(),
      };
      holdNextPublication = heldOwner;
      const reqBeforeOwnerSwap = postSelect(seq++, 'A');
      await heldOwner.reached.promise;
      const callsBeforeOwnerSwap = selectCalls;
      const waitingOwnerEntered = waitForWorkerSelectEntry();
      const waitingOwnerSwap = postSelect(seq++, 'B');
      await waitingOwnerEntered;
      activeOwner = replacementOwner;
      heldOwner.resume.resolve();
      const [resBeforeOwnerSwap, resAfterOwnerSwap] = await Promise.all([
        reqBeforeOwnerSwap,
        waitingOwnerSwap,
      ]);
      expect(resBeforeOwnerSwap.status).toBe(200);
      expect(resAfterOwnerSwap.status).toBe(404);
      expect(await resAfterOwnerSwap.text()).not.toContain(threadB.id);
      expect(selectCalls).toBe(callsBeforeOwnerSwap);

      // Peer close while waiting on an in-flight claim rejects promptly BEFORE the
      // held claim is released, without executing select or leaking threadB bytes.
      activeOwner = primaryOwner;
      const navBSeq1 = await postSelect(1, 'A', {
        accountId: accountB,
        connectionId: navB.connectionId,
      });
      expect(navBSeq1.status).toBe(200);
      const heldPeerClose = {
        reached: deferred<DEntryAccountPublication>(),
        resume: deferred<void>(),
      };
      holdNextPublication = heldPeerClose;
      const reqBeforeClose = postSelect(2, 'A', {
        accountId: accountB,
        connectionId: navB.connectionId,
      });
      await heldPeerClose.reached.promise;
      const callsBeforeClose = selectCalls;
      const waitingPeerEntered = waitForWorkerSelectEntry();
      const waitingPeerClose = postSelect(3, 'B', {
        accountId: accountB,
        connectionId: navB.connectionId,
      });
      await waitingPeerEntered;
      const closeStart = performance.now();
      let resAfterClose: Response;
      try {
        navB.socket.close();
        resAfterClose = await waitingPeerClose;
      } finally {
        heldPeerClose.resume.resolve();
      }
      const closeRejectMs = performance.now() - closeStart;
      await reqBeforeClose;
      expect([403, 404, 503]).toContain(resAfterClose.status);
      expect(closeRejectMs).toBeLessThan(500);
      expect(await resAfterClose.text()).not.toContain(threadB.id);
      expect(selectCalls).toBe(callsBeforeClose);
    } finally {
      pingSpy?.mockRestore();
      stop.abort();
      peers.forEach((peer) => peer.terminate());
      await web?.dEntryNativeGateway?.close();
      await handlers?.close();
      if (web) await closeServer(web);
      if (worker) await closeServer(worker);
      databaseMock.mockRestore();
      vi.unstubAllEnvs();
      await fixture.close();
    }
  },
);
