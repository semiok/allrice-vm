import type { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { createRequire } from 'node:module';
import type { Duplex } from 'node:stream';
import { WebSocket as WsClient } from 'ws';
import {
  brandMediaRelease,
  DEntryAccountWorkbenchRootSchema,
  dEntryEmployeeAgentPresetId,
  type DEntryAccountDirectory,
  type DEntryAccountHostKey,
  type RequestContext,
} from '@allrice/contracts';
import {
  addEmployeeInstanceModule,
  assertDEntryAccountHostReader,
  assertDEntryBrandMediaCutoverAdmission,
  authenticateSession,
  claimDEntryEmployeeSessionRoot,
  createChatSession,
  createDEntryCutoverGateStore,
  createEmployeeInstance,
  createSession,
  dEntryReleasePolicyKey,
  pinDEntryEmployeeSession,
  publishDEntryAccountOutput,
  publishDEntryBrandMediaBootstrap,
  requireEmployeePanelsAccess,
  revokeSession,
  setEmployeeInstanceModuleEnabled,
  type DEntryAccountPublicationSource,
} from '@allrice/database';
import { expect, it, vi } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright-core';
import * as database from '../../../packages/database/src/core/client.ts';
import { createRunAuthorityFixture } from '../../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../packages/database/src/runtime.fixture.ts';
import { deferred } from '../../../packages/model-gateway/src/gateway.fixture.ts';
import {
  captureDEntryAccountPublicationOwner,
  captureDEntryAccountPublicationSource,
  createDEntryAccountWorkbenchHandlers,
  type DEntryAccountDocument,
} from '../src/d-entry/account-workbench-http.js';
type Emit = typeof publishDEntryAccountOutput;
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
  receipts: Receipt[];
  observed: string[];
  atGate?: ReturnType<typeof deferred<void>>;
  resume?: ReturnType<typeof deferred<void>>;
};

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
  { timeout: 80_000 },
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
    let owner: DEntryAccountDocument | undefined;
    let trial: Trial | undefined;
    let browser: Browser | undefined;
    try {
      const [
        { AllRiceHttpServer, handleDEntryBrowserHttp },
        { createDEntryNativeGateway },
        { controlAccountWorkbench, probeAccountWorkbench },
        { PATCH: patchSession },
        { commandEmployeeBrandMedia },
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
          commandEmployeeBrandMedia(
            request: Request,
            route: {
              params: Promise<{ panelEmployeeInstanceId: string }>;
            },
          ): Promise<Response>;
        }>('../../web/lib/d-entry/employee-brand-media-http.ts'),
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
      } = await createRunAuthorityFixture(db, { configure: false });
      await db`insert into allrice_settings(scope_type,key,value)
        values ('system', ${dEntryReleasePolicyKey}, ${db.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: [{ organizationId, personId }],
        })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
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
      const root = {
        organizationId,
        personId,
        vmId: host.vmId,
        workspaceId,
        employeeInstanceId: employee.id,
        threadId: thread.id,
        nativeWorkspaceId: randomUUID(),
        nativeSessionId: randomUUID(),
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
      const { cwd: _cwd, ...rootForView } = root;
      const brandRoot = DEntryAccountWorkbenchRootSchema.parse(rootForView);
      const source: DEntryAccountPublicationSource = {
        employeeInstanceId: root.employeeInstanceId,
        threadId: root.threadId,
        nativeWorkspaceId: root.nativeWorkspaceId,
        nativeSessionId: root.nativeSessionId,
      };
      let scope = { accountId: randomUUID(), organizationId, workspaceId };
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
        return {
          scope,
          personId,
          loginSessionId: login.sessionId!,
          vmId: host.vmId,
          revoked: stop.signal,
          assertCurrent: async (_caller, signal) => {
            signal.throwIfAborted();
            captureDEntryAccountPublicationOwner({ host, jobId }, source);
          },
          async directory() {
            return directory;
          },
          async select() {
            return { directory, threadId: root.threadId };
          },
          async rpc() {
            trial!.receipts.push({ kind: 'native-start' });
            captureDEntryAccountPublicationSource(() => source);
            return new Response(privateBody, {
              headers: { 'content-type': 'application/json' },
            });
          },
          async bundle() {
            return Buffer.alloc(0);
          },
          async brandMediaBootstrap(context, { calendar }, signal, deliver) {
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
            for await (const input of socket.incoming) {
              if (input.type !== 'open') continue;
              const running = trial!;
              running.receipts.push({ kind: 'native-start' });
              const streamId = input.streamId;
              // Exercise the actual Worker/Web claim protocol. The isolated
              // Guest archive holder itself is exercised in host.test.ts.
              const hold = async (signal: AbortSignal) => {
                signal.throwIfAborted();
                return performance.now() + 750;
              };
              await socket.send(
                JSON.stringify({
                  type: 'item',
                  streamId,
                  value: ['fixture-delta', 0],
                }),
                undefined,
                undefined,
                undefined,
                [source],
                hold,
              );
              if (running.sink !== 'native-terminal')
                await socket.send(
                  JSON.stringify({
                    type: 'item',
                    streamId,
                    value: ['fixture-delta', 1],
                  }),
                  undefined,
                  undefined,
                  undefined,
                  [source],
                  hold,
                );
              await socket.send(
                JSON.stringify({
                  type: 'end',
                  streamId,
                }),
                undefined,
                undefined,
                undefined,
                [source],
              );
            }
          },
        };
      }
      const installed = {
        lookup: () => owner,
        prepare: async () => ({ state: 'preparing' as const }),
        async bootstrap(): Promise<never> {
          throw Error('unexpected fixture bootstrap');
        },
      };
      handlers = createDEntryAccountWorkbenchHandlers(stop.signal, {
        owner: () => installed,
        authenticate: authenticateSession,
        assertOpen: async () => {},
        publishAccount: (proof, token, signal, write) => {
          const active = trial!;
          return publishDEntryAccountOutput(
            proof,
            token,
            signal,
            () => {
              write();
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
        void handlers!.upgrade(request, socket, head);
      });
      vi.stubEnv('ALLRICE_WORKER_INTERNAL_URL', await listen(worker));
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
        if (!proof.owner)
          return publishDEntryAccountOutput(proof, token, signal, write, db);
        const active = trial!;
        const attempt = active.attempt++;
        // A mux always receives a directory frame before opening a stream.
        const offset =
          active.sink === 'http-body' || active.sink === 'directory' ? 0 : 1;
        const ordinal = attempt - offset;
        if (
          ordinal ===
            (active.holdAt ?? (active.sink === 'directory' ? 0 : 1)) &&
          active.atGate
        ) {
          active.atGate.resolve();
          await active.resume!.promise;
        }
        await publishDEntryAccountOutput(
          proof,
          token,
          signal,
          () => {
            write();
            if (ordinal >= 0)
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
                          ? probeAccountWorkbench(input)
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
      const change = (change: object) => {
        const target = new URL('/api/v1/sessions/' + thread.id, origin);
        target.search = new URLSearchParams({
          entry: '4.0',
          workspaceId,
          employeeInstanceId: employee.id,
        }).toString();
        return fetch(target, {
          method: 'PATCH',
          headers: {
            cookie: 'allrice_session=' + login.token,
            origin,
            'content-type': 'application/json',
            'x-allrice-account-id': scope.accountId,
            'x-allrice-expected-session-id': context.sessionId!,
            'x-allrice-organization-id': organizationId,
            'x-allrice-workspace-id': workspaceId,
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
      expect(withdrawn.status).toBe(403);
      expect(await withdrawn.text()).toBe('');
      expect(
        heldResponse.receipts.filter(({ kind }) => kind === 'handoff'),
      ).toEqual([]);

      const samples: AuthoritySample[] = [];
      for (const sink of authoritySinks)
        for (const revoked of [false, true]) {
          const login = await createSession(personId);
          const context = await authenticateSession(login.token, {
            organizationId,
            workspaceId,
          });
          if (!context) throw Error('missing trial login');
          scope = { ...scope, accountId: randomUUID() };
          owner = document(context);
          const active = (trial = queueTrial(sink, login, revoked));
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
                          endpoint: 'session/page',
                          envelope: JSON.stringify({
                            type: 'client-request',
                            rpcId: 'receipt-fixture',
                            method: 'session/page',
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
                    new Promise<string[]>((resolve, reject) => {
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
                      peer.onclose = () => {
                        clearTimeout(deadline);
                        resolve(frames);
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
                          if (JSON.parse(frame).type === 'end') peer.close();
                        }
                      };
                    }),
                  { scope, sink },
                )
                .then((frames) => {
                  active.observed.push(...frames);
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
                    endpoint: 'session/page',
                    envelope: JSON.stringify({
                      type: 'client-request',
                      rpcId: 'receipt-fixture',
                      method: 'session/page',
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
                  if (JSON.parse(text).type === 'end') browser.close();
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
            if (sink === 'ws-mux')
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
          if (revoked && sink === 'ws-mux')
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
            const terminal = revoked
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
      // Open the public BrandMedia route against the real Worker and the
      // same isolated PostgreSQL module: revoke the binding before Web E.
      await db`update allrice_chat_sessions set archived_at=null where id=${thread.id}`;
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
      trial = queueTrial('directory', brandLogin, false);
      const browserCookie = 'allrice_session=' + brandLogin.token;
      const navigationSocket = new WsClient(
        origin.replace('http:', 'ws:') +
          '/api/v1/d-entry/account-mux?' +
          new URLSearchParams({ ...scope, brandMedia: '1' }),
        { headers: { origin, cookie: browserCookie } },
      );
      peers.add(navigationSocket);
      const [directoryMessage] = await once(navigationSocket, 'message', {
        signal: AbortSignal.timeout(5_000),
      });
      const directoryFrame = JSON.parse(
        directoryMessage.toString().slice('allrice-account-v1 '.length),
      );
      expect(directoryFrame.type).toBe('directory');
      expect(typeof directoryFrame.brandMediaConnectionId).toBe('string');
      const brandBootstrap = (sequence: number) =>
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
              cookie: browserCookie,
              'content-type': 'application/json',
              'x-allrice-expected-viewer-id': personId,
              'x-allrice-expected-session-id': brandContext.sessionId!,
              'x-allrice-organization-id': organizationId,
              'x-allrice-workspace-id': workspaceId,
            },
            body: JSON.stringify({
              accountId: scope.accountId,
              calendar: { month: '2026-11', timezone: 'UTC' },
              navigation: {
                connectionId: directoryFrame.brandMediaConnectionId,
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
      const heldBrand = (trial = queueTrial('http-body', brandLogin, true));
      heldBrand.holdAt = 0;
      const oldBrand = brandBootstrap(2);
      await Promise.race([
        heldBrand.atGate!.promise,
        oldBrand.then(({ status }) => {
          throw Error('BrandMedia handoff ended early: ' + status);
        }),
      ]);
      await setEmployeeInstanceModuleEnabled(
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
      navigationSocket.close();

      const result = verifyAuthorityAcceptance(samples);
      expect(result).toHaveLength(10);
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
      if (web) await closeServer(web);
      if (worker) await closeServer(worker);
      databaseMock.mockRestore();
      vi.unstubAllEnvs();
      await fixture.close();
    }
  },
);
