import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import {
  dEntryEmployeeAgentPresetId,
  type DEntryAccountHostKey,
} from '@allrice/contracts';
import {
  assertDEntryAccountHostReader,
  assertDEntryCutoverOpen,
  authenticateSession,
  claimDEntryEmployeeSessionRoot,
  closeDEntryAuthorityFeeds,
  createChatSession,
  createDEntryAccountHostStore,
  createDEntryCutoverGateStore,
  createEmployeeInstance,
  createSession,
  DataAccessError,
  dEntryReleasePolicyKey,
  pinDEntryEmployeeSession,
  publishDEntryAccountOutput,
  readDEntryAccountDirectory,
  withDEntryAccountReadPublication,
} from '@allrice/database';
import { WebSocket } from 'ws';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import * as database from '../../../packages/database/src/core/client.ts';
import { createRunAuthorityFixture } from '../../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../packages/database/src/runtime.fixture.ts';
import {
  createDEntryAccountWorkbenchHandlers,
  type DEntryAccountDocument,
} from '../src/d-entry/account-workbench-http.js';
import * as releasedProfile from '../src/d-entry/released-profile.js';
import { createAccountHostDocument } from '../src/native-web/account-host/document.js';
import { createAccountHostNative } from '../src/native-web/account-host/native.js';
import type {
  AccountHostInput,
  Entry,
} from '../src/native-web/account-host/state.js';
import { createProductionAccountCarrier } from '../src/native-web/production-account-carrier.js';
import { accountPreviewRequest } from '../src/native-web/account-workspace-preview.js';

type NativeUpload = Awaited<
  ReturnType<ReturnType<typeof createAccountHostDocument>>
>['uploadAttachment'];

describe.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'account preview, terminal mux, and command/fork publication over Web -> Worker -> Guest -> PG',
  () => {
    let isolated: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    let useDatabase: MockInstance<typeof database.getDatabase>;
    const selections: { organizationId: string; personId: string }[] = [];

    beforeAll(async () => {
      vi.stubEnv('ALLRICE_DSH_NATIVE_ARTIFACT_ID', 'sha256:' + 'a'.repeat(64));
      isolated = await createRuntimeFixtureDatabase({
        ownSchemaOnly: true,
        ownDatabase: true,
      });
      if (!isolated.databaseUrl) throw Error('Isolated database required');
      vi.stubEnv('DATABASE_URL', isolated.databaseUrl);
      useDatabase = vi
        .spyOn(database, 'getDatabase')
        .mockReturnValue(isolated.db);
      const cutover = createDEntryCutoverGateStore(isolated.db);
      const plan = {
        cutoverId: randomUUID(),
        generation: '41' as const,
        fence: randomUUID(),
        plan: 'a'.repeat(64),
      };
      await cutover.freeze(plan);
      const receipt = 'b'.repeat(64);
      await cutover.openOnce(plan, receipt, async () => receipt);
    }, 120_000);

    afterAll(async () => {
      try {
        await closeDEntryAuthorityFeeds();
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        if (isolated)
          expect(await isolated.close()).toMatchObject({
            isolatedDatabaseRemoved: true,
          });
      }
    }, 30_000);

    async function setupLoopback(
      options: {
        nativeGoalEnabled?: boolean;
        uploadAttachment?: NativeUpload;
      } = {},
    ) {
      const { db } = isolated;
      const fixture = await createRunAuthorityFixture(db, { configure: false });
      const {
        org: organizationId,
        workspace: workspaceId,
        user: personId,
      } = fixture;
      selections.push({ organizationId, personId });
      await db`insert into allrice_settings(scope_type,key,value)
        values ('system',${dEntryReleasePolicyKey},${db.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections,
        })}) on conflict(scope_type,scope_id,key) do update set value=excluded.value`;
      const login = await createSession(personId);
      const authenticated = await authenticateSession(login.token, {
        organizationId,
        workspaceId,
      });
      if (!authenticated) throw Error('Missing login');
      const context = authenticated;

      const employee = await createEmployeeInstance(context, {
        expectedOwnerId: personId,
        workspaceId,
        requestId: randomUUID(),
        profile: { name: 'Primary employee' },
      });
      const colleague = await createEmployeeInstance(context, {
        expectedOwnerId: personId,
        workspaceId,
        requestId: randomUUID(),
        profile: { name: 'Colleague employee' },
      });
      const thread = await createChatSession(
        context,
        {
          workspaceId,
          employeeInstanceId: employee.id,
          title: 'Primary thread',
        },
        { executionGeneration: '4.0' },
      );

      // Seed a second workspace with another employee for cross-workspace denial test.
      const otherWorkspace = randomUUID();
      const otherEmployeeDef = randomUUID();
      const otherVersion = randomUUID();
      await db.begin(async (tx) => {
        await tx`insert into allrice_workspaces(id,organization_id,slug,name)
          values(${otherWorkspace},${organizationId},'other-ws','Other workspace')`;
        await tx`insert into allrice_memberships(id,organization_id,workspace_id,user_id,role)
          values(${randomUUID()},${organizationId},${otherWorkspace},${personId},'member')`;
        await tx`insert into allrice_employees(id,organization_id,workspace_id,employee_key,name)
          select ${otherEmployeeDef},organization_id,${otherWorkspace},employee_key,name
          from allrice_employees where id=${fixture.employee}`;
        await tx`insert into allrice_employee_versions(id,organization_id,workspace_id,employee_id,
            version,name,model,system_prompt,capabilities,config_checksum,manifest,provider_snapshot)
          select ${otherVersion},organization_id,${otherWorkspace},${otherEmployeeDef},
            version,name,model,system_prompt,capabilities,config_checksum,manifest,provider_snapshot
          from allrice_employee_versions where id=${fixture.version}`;
        await tx`insert into allrice_employee_assignments(organization_id,workspace_id,
            employee_id,employee_version_id,user_id,is_default)
          values(${organizationId},${otherWorkspace},${otherEmployeeDef},${otherVersion},${personId},false)`;
      });
      const otherContext = await authenticateSession(login.token, {
        organizationId,
        workspaceId: otherWorkspace,
      });
      if (!otherContext) throw Error('Missing other workspace login');
      const foreignWorkspaceEmployee = await createEmployeeInstance(
        otherContext,
        {
          expectedOwnerId: personId,
          workspaceId: otherWorkspace,
          requestId: randomUUID(),
          profile: { name: 'Other workspace employee' },
        },
      );

      const host: DEntryAccountHostKey = {
        personId,
        organizationId,
        vmId: randomUUID(),
        instanceId: randomUUID(),
        leaseEpoch: 1,
        generation: randomUUID(),
      };
      const jobId = randomUUID();
      const target = {
        personId,
        organizationId,
        workspaceId,
        vmId: host.vmId,
        employeeInstanceId: employee.id,
        threadId: thread.id,
        nativeWorkspaceId: randomUUID(),
        cwd: '/work/employees/' + employee.id,
      };
      const preset = {
        agentPreset: dEntryEmployeeAgentPresetId(
          employee.id,
          employee.revision,
          employee.source.employeeVersionId,
        ),
        employeeRevision: employee.revision,
        employeeVersionId: employee.source.employeeVersionId,
      };
      const root = await db.begin(async (tx) => {
        await tx`insert into person_virtual_machines
          (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
          values (${personId},${host.vmId},${organizationId},'running','warm',true,${host.instanceId},1,'{}')`;
        await tx`insert into allrice_d_entry_account_hosts
          (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
          values (${personId},${organizationId},${host.vmId},${host.instanceId},1,${host.generation},'running',${jobId},clock_timestamp())`;
        await claimDEntryEmployeeSessionRoot(tx, target, {
          ...preset,
          instructions: 'fixture',
        });
        return pinDEntryEmployeeSession(tx, {
          ...target,
          nativeSessionId: randomUUID(),
          parentNativeSessionId: null,
          preset,
        });
      });
      async function seedExtraRoot(
        ownerEmployee: typeof employee,
        title: string,
      ) {
        const extraThread = await createChatSession(
          context,
          {
            workspaceId,
            employeeInstanceId: ownerEmployee.id,
            title,
          },
          { executionGeneration: '4.0' },
        );
        const extraTarget = {
          personId,
          organizationId,
          workspaceId,
          vmId: host.vmId,
          employeeInstanceId: ownerEmployee.id,
          threadId: extraThread.id,
          nativeWorkspaceId: randomUUID(),
          cwd: '/work/employees/' + ownerEmployee.id,
        };
        const extraPreset = {
          agentPreset: dEntryEmployeeAgentPresetId(
            ownerEmployee.id,
            ownerEmployee.revision,
            ownerEmployee.source.employeeVersionId,
          ),
          employeeRevision: ownerEmployee.revision,
          employeeVersionId: ownerEmployee.source.employeeVersionId,
        };
        return db.begin(async (tx) => {
          await claimDEntryEmployeeSessionRoot(tx, extraTarget, {
            ...extraPreset,
            instructions: 'fixture',
          });
          return pinDEntryEmployeeSession(tx, {
            ...extraTarget,
            nativeSessionId: randomUUID(),
            parentNativeSessionId: null,
            preset: extraPreset,
          });
        });
      }

      const stop = new AbortController();
      // Pseudo-random non-repetitive payloads so gzip output stays well above
      // Next.js compression's 16 KiB chunk size (~350 KiB compressed for large.txt,
      // ~180 KiB compressed for the JS bundle).
      let seed = 0x12345678;
      const nextChunk = (len: number) => {
        const chars =
          'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_';
        let out = '';
        for (let i = 0; i < len; i++) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          out += chars[seed >>> 26]!;
        }
        return out;
      };
      const largeTextContent = nextChunk(600_000) + '\nTAIL_MARKER';
      const largeBundleBytes = new TextEncoder().encode(
        `export const payload = "${nextChunk(260_000)}";\n`,
      );
      const files = new Map<string, Buffer>([
        [
          `${employee.id}/nested/page.md`,
          Buffer.from('markdown with relative link'),
        ],
        [
          `${employee.id}/small.txt`,
          Buffer.from('hello from account preview\nline two'),
        ],
        [`${employee.id}/large.txt`, Buffer.from(largeTextContent)],
        [
          `${employee.id}/large.bin`,
          Buffer.from(
            Array.from({ length: 600_000 }, (_, i) => (i * 31 + 7) & 0xff),
          ),
        ],
        [
          `${employee.id}/pixel.bin`,
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff]),
        ],
        [
          `${colleague.id}/shared.txt`,
          Buffer.from('same-workspace colleague file'),
        ],
        [
          `${foreignWorkspaceEmployee.id}/secret.txt`,
          Buffer.from('cross-workspace secret'),
        ],
      ]);

      const txDepth = new AsyncLocalStorage<number>();
      let maxTxNesting = 0;
      const locksDuringGuestRead: number[] = [];
      const locksDuringTerminalStream: number[] = [];
      const guestPreviewReads = vi.fn(
        async (
          _secret: string,
          envelope: string,
          assertExact: (signal: AbortSignal) => Promise<void>,
          signal: AbortSignal,
        ) => {
          locksDuringGuestRead.push(txDepth.getStore() ?? 0);
          await assertExact(signal);
          const parsed = JSON.parse(envelope) as {
            path: string;
            mode: 'stat' | 'text' | 'whole' | 'bytes';
            offset: number;
            length: number;
          };
          const content = files.get(parsed.path);
          if (!content) return null;
          if (parsed.mode === 'stat') {
            return Buffer.from(
              JSON.stringify({
                bytes: content.length,
                version: 'v1-' + parsed.path,
                eof: true,
                lines: 0,
              }) + '\n',
            );
          }
          if (parsed.mode === 'text') {
            const text = content.toString('utf8');
            const lines = text.split('\n');
            const slice = lines.slice(
              parsed.offset - 1,
              parsed.offset - 1 + parsed.length,
            );
            const body = Buffer.from(slice.join('\n'), 'utf8');
            return Buffer.concat([
              Buffer.from(
                JSON.stringify({
                  bytes: content.length,
                  version: 'v1-' + parsed.path,
                  eof: parsed.offset - 1 + slice.length >= lines.length,
                  lines: slice.length,
                }) + '\n',
              ),
              body,
            ]);
          }
          const slice = content.subarray(
            parsed.offset,
            parsed.offset + parsed.length,
          );
          return Buffer.concat([
            Buffer.from(
              JSON.stringify({
                bytes: content.length,
                version: 'v1-' + parsed.path,
                eof: parsed.offset + slice.length >= content.length,
                lines: 0,
              }) + '\n',
            ),
            slice,
          ]);
        },
      );

      // In-memory synthetic Guest terminal controller bound to principal scopes.
      const guestTerminals = new Map<string, { scopeId: string }>();
      const terminalStreams = new Map<
        string,
        { endpoint: string; push: (value: unknown) => void; end: () => void }[]
      >();
      const terminalInputs: unknown[] = [];
      const terminalOwnerClosed = vi.fn();
      const acquirePrincipal = vi.fn(
        (issue: { scopeId: string; terminalOwner?: true }) => {
          const scopeStop = new AbortController();
          const invokePage = vi.fn(
            async (
              call: { endpoint: string; args: Record<string, unknown> },
              signal: AbortSignal,
            ) => {
              signal.throwIfAborted();
              if (call.endpoint === 'commands/list') {
                return {
                  value: [
                    { name: 'file', description: 'Attach file' },
                    { name: 'plan', description: 'Plan mode' },
                    { name: 'compact', description: 'Compact' },
                    { name: 'model', description: 'Model' },
                    { name: 'goal', description: 'Goal' },
                  ],
                  attachments: [],
                };
              }
              if (call.endpoint === 'terminal/create') {
                const req = call.args.request as { id: string };
                guestTerminals.set(req.id, { scopeId: issue.scopeId });
                return {
                  value: {
                    id: req.id,
                    title: 'bash',
                    state: 'running',
                    cols: 80,
                    rows: 24,
                  },
                  attachments: [],
                };
              }
              if (call.endpoint === 'terminal/list') {
                return {
                  value: [...guestTerminals.keys()].map((id) => ({ id })),
                  attachments: [],
                };
              }
              if (call.endpoint === 'terminal/close') {
                const id = String(call.args.id);
                guestTerminals.delete(id);
                for (const s of terminalStreams.get(id) ?? []) s.end();
                terminalStreams.delete(id);
                return { value: null, attachments: [] };
              }
              if (call.endpoint === 'terminal/rename') {
                return {
                  value: { id: call.args.id, title: call.args.title },
                  attachments: [],
                };
              }
              if (call.endpoint === 'terminal/environment') {
                return {
                  value: { platform: 'linux', shell: '/bin/bash' },
                  attachments: [],
                };
              }
              if (call.endpoint === 'terminal/shells') {
                return {
                  value: [{ path: '/bin/bash', name: 'bash' }],
                  attachments: [],
                };
              }
              throw Error('Unexpected invokePage: ' + call.endpoint);
            },
          );
          const streamPage = vi.fn(
            (
              call: {
                scopeId: string;
                endpoint: string;
                args: Record<string, unknown>;
              },
              signal: AbortSignal,
            ) => {
              locksDuringTerminalStream.push(txDepth.getStore() ?? 0);
              const queue: unknown[] = [];
              let ended = false;
              let wake: (() => void) | undefined;
              const notify = () => {
                const next = wake;
                wake = undefined;
                next?.();
              };
              const ctrl = {
                endpoint: call.endpoint,
                push(value: unknown) {
                  queue.push(value);
                  notify();
                },
                end() {
                  ended = true;
                  notify();
                },
              };
              if (call.endpoint === 'remoteAccess/follow') {
                queue.push({
                  type: 'baseline',
                  owner: false,
                  grants: [
                    {
                      resource: { kind: 'session', id: root.nativeSessionId },
                      actions: [
                        'session/follow',
                        'session/events',
                        'session/fork',
                      ],
                    },
                  ],
                });
              } else if (call.endpoint === 'terminal/retain') {
                const id = String(call.args.id);
                const list = terminalStreams.get(id) ?? [];
                list.push(ctrl);
                terminalStreams.set(id, list);
                queue.push({ type: 'retained' });
              } else if (call.endpoint === 'terminal/attach') {
                const id = String(call.args.id);
                const list = terminalStreams.get(id) ?? [];
                list.push(ctrl);
                terminalStreams.set(id, list);
                queue.push({
                  type: 'snapshot',
                  info: { id, title: 'bash', state: 'running' },
                  writable: true,
                  screen: 'READY$ ',
                });
              }
              const combined = AbortSignal.any([signal, scopeStop.signal]);
              combined.addEventListener('abort', notify, { once: true });
              return {
                send(frame: { type: string; value?: unknown }) {
                  locksDuringTerminalStream.push(txDepth.getStore() ?? 0);
                  terminalInputs.push(frame);
                  if (
                    frame.type === 'input' &&
                    frame.value &&
                    typeof frame.value === 'object' &&
                    'sequence' in frame.value
                  ) {
                    const seq = (frame.value as { sequence: number }).sequence;
                    ctrl.push({ type: 'ack', sequence: seq });
                    if ('data' in frame.value) {
                      ctrl.push({
                        type: 'output',
                        sequence: seq,
                        data:
                          'ECHO:' +
                          String((frame.value as { data: string }).data),
                      });
                    }
                  }
                },
                async *[Symbol.asyncIterator]() {
                  while (!combined.aborted) {
                    while (queue.length) {
                      if (combined.aborted) return;
                      yield { scopeId: call.scopeId, value: queue.shift() };
                    }
                    if (ended || combined.aborted) return;
                    await new Promise<void>((resolve) => {
                      wake = resolve;
                    });
                  }
                },
              };
            },
          );
          return {
            async run() {
              return {
                revoked: AbortSignal.any([stop.signal, scopeStop.signal]),
                opened: { followWithdrawals: true },
                invokePage,
                streamPage,
              };
            },
            async close() {
              scopeStop.abort();
              if (issue.terminalOwner) {
                terminalOwnerClosed(issue.scopeId);
                for (const [id, owner] of [...guestTerminals.entries()]) {
                  if (owner.scopeId === issue.scopeId) {
                    guestTerminals.delete(id);
                    for (const s of terminalStreams.get(id) ?? []) s.end();
                    terminalStreams.delete(id);
                  }
                }
              }
            },
          };
        },
      );

      const statements: { side: string; connection: number; query: string }[] =
        [];
      const stage = new AsyncLocalStorage<'worker' | 'web'>();
      function tracePool(side: 'worker' | 'web') {
        const pool = database.createDedicatedDatabase(
          {
            options: {
              ...db.options,
              debug(connection, query) {
                statements.push({ side, connection, query });
              },
            },
          },
          { max: 4, lockTimeoutMs: 500, statementTimeoutMs: 1500 },
        );
        const rawBegin = pool.begin.bind(pool);
        pool.begin = (async (...args: unknown[]) => {
          const next = (txDepth.getStore() ?? 0) + 1;
          if (next > maxTxNesting) maxTxNesting = next;
          return txDepth.run(next, () =>
            (rawBegin as (...a: unknown[]) => Promise<unknown>)(...args),
          );
        }) as typeof pool.begin;
        return pool;
      }
      const pools = {
        worker: tracePool('worker'),
        web: tracePool('web'),
      };
      useDatabase.mockImplementation(() => {
        const side = stage.getStore();
        return side ? pools[side] : db;
      });

      const entry: Entry = {
        host,
        secret: 'a'.repeat(64),
        launch: {} as Entry['launch'],
        web: {} as Entry['web'],
        profiles: new Map(),
        stop: new AbortController(),
        goalAvailable: options.nativeGoalEnabled ?? false,
        job: { binding: host, jobId, wait: vi.fn(), cancelAndWait: vi.fn() },
        owner: {
          revoked: stop.signal,
          acquirePrincipal,
          readImmutableGraphFor: async () => ({}),
          readImmutableBundleFor: async () => largeBundleBytes,
          readAccountPreview: guestPreviewReads,
          readAccountControl: async (_secret: string, bodyJson: string) => {
            const { command, args } = JSON.parse(bodyJson) as {
              command: string;
              args?: Record<string, unknown>;
            };
            if (
              command === 'goal-command-plan' ||
              command === 'goal-command-readonly'
            ) {
              const line = String(args?.line ?? '').trim();
              if (line !== '/goal' && !line.startsWith('/goal '))
                throw new DataAccessError('authorization_denied');
              if (command === 'goal-command-plan')
                return { value: { kind: 'native-result' } };
              return {
                value: {
                  commandId: 'goal-command',
                  result: { kind: 'success' },
                },
              };
            }
            throw new DataAccessError('authorization_denied');
          },
        } as unknown as NonNullable<Entry['owner']>,
      };
      const entries = new Map([[personId, entry]]);
      const input = {
        configuration: {
          nativeGoalEnabled: options.nativeGoalEnabled ?? false,
        },
        store: createDEntryAccountHostStore(pools.worker, undefined, {
          requireCutover: true,
        }),
      } as unknown as AccountHostInput;
      const baseNative = createAccountHostNative(input, entries);
      const native: typeof baseNative = {
        ...baseNative,
        assertExact: async (_entry: Entry, signal: AbortSignal) =>
          signal.throwIfAborted(),
        assertCarrier: async (_entry, _owner, active) => {
          await withDEntryAccountReadPublication(
            database.getDatabase(),
            active,
            (tx, read) =>
              assertDEntryAccountHostReader(tx, host, jobId, read.signal),
          );
        },
        call: async (
          e,
          command,
          args,
          sig,
          o,
          assertCurrentOverride,
          beforeSend,
        ) => {
          const check =
            assertCurrentOverride ??
            ((active: AbortSignal) => native.assertCarrier(e, o, active));
          const raw = await o.readAccountControl(
            e.secret,
            JSON.stringify({ generation: e.host.generation, command, args }),
            check,
            sig,
            beforeSend,
          );
          return (raw as { value: unknown }).value;
        },
      };
      const openDocument = createAccountHostDocument(
        input,
        { entries, uploads: new Map() },
        native,
        {
          taskRuntime: (() => ({})) as unknown as Parameters<
            typeof createAccountHostDocument
          >[3]['taskRuntime'],
        },
        {
          attached: () => ({
            revoked: stop.signal,
            acquirePrincipal,
            readImmutableGraphFor: async () => ({}),
            readImmutableBundleFor: async () => new Uint8Array(),
            sessions: {
              inspect: async (
                nativeSessionId: string,
                nativeWorkspaceId: string,
              ) => ({
                nativeSessionId,
                parentNativeSessionId: null,
                cwd: root.cwd,
                nativeWorkspaceId,
                agentPreset: preset.agentPreset,
                liveAgentPreset: preset.agentPreset,
                started: true,
                subagent: false,
              }),
            },
          }),
        } as unknown as Parameters<typeof createAccountHostDocument>[4],
      );

      const readSeal = vi
        .spyOn(releasedProfile, 'readWorkerEmployeeWebSeal')
        .mockResolvedValue({
          directory: 'preview-terminal-fixture',
          manifestSha256: 'a'.repeat(64),
        } as Awaited<
          ReturnType<typeof releasedProfile.readWorkerEmployeeWebSeal>
        >);
      const holdSeal = vi
        .spyOn(releasedProfile, 'holdReleasedProfile')
        .mockResolvedValue({
          manifestSha256: 'a'.repeat(64),
          graph: {},
          injections: [],
          readReference: async () => ({ data: largeBundleBytes }),
        } as unknown as Awaited<
          ReturnType<typeof releasedProfile.holdReleasedProfile>
        >);

      const loadNext = createRequire(
        new URL('../../web/package.json', import.meta.url),
      );
      loadNext('next/dist/server/node-environment-baseline.js');
      const { workAsyncStorage } = loadNext(
        'next/dist/server/app-render/work-async-storage.external.js',
      ) as { workAsyncStorage: AsyncLocalStorage<{ route: string }> };
      const { workUnitAsyncStorage } = loadNext(
        'next/dist/server/app-render/work-unit-async-storage.external.js',
      ) as { workUnitAsyncStorage: AsyncLocalStorage<object> };
      const { createRequestStoreForAPI } = loadNext(
        'next/dist/server/async-storage/request-store.js',
      ) as {
        createRequestStoreForAPI(request: IncomingMessage, url: URL): object;
      };
      const { pipeToNodeResponse } = loadNext(
        'next/dist/server/pipe-readable.js',
      ) as {
        pipeToNodeResponse(
          body: ReadableStream<Uint8Array>,
          response: ServerResponse,
        ): Promise<void>;
      };
      const compression = loadNext('next/dist/compiled/compression') as () => (
        request: IncomingMessage,
        response: ServerResponse,
        next: () => void,
      ) => void;
      const compressMiddleware = compression();
      const [
        { AllRiceHttpServer, handleDEntryBrowserHttp },
        { createDEntryNativeGateway },
        { controlAccountWorkbench },
      ] = await Promise.all([
        vi.importActual<{
          AllRiceHttpServer: new () => Server & {
            dEntryNativeGateway?: { close(): Promise<void> };
          };
          handleDEntryBrowserHttp(
            request: IncomingMessage,
            response: ServerResponse,
            run: () => Promise<void>,
            publish: typeof publishDEntryAccountOutput,
          ): Promise<void>;
        }>('../../web/server.mjs'),
        vi.importActual<{
          createDEntryNativeGateway(options: {
            port: number;
            probe: () => Promise<Response>;
            publishAccount: typeof publishDEntryAccountOutput;
          }): { close(): Promise<void> };
        }>('../../web/server/d-entry-native.mjs'),
        vi.importActual<{
          controlAccountWorkbench(
            request: Request,
            operation: string,
          ): Promise<Response>;
        }>('../../web/lib/d-entry/account-workbench-http.ts'),
      ]);

      const previousWorkerUrl = process.env.ALLRICE_WORKER_INTERNAL_URL;
      let openedNativeDoc: Awaited<ReturnType<typeof openDocument>> | undefined;
      const openDocumentTracked: typeof openDocument = async (args) => {
        const opened = await openDocument(args);
        if (options.uploadAttachment)
          opened.uploadAttachment = options.uploadAttachment;
        openedNativeDoc = opened;
        return opened;
      };
      const carrier = await createProductionAccountCarrier(openDocumentTracked)(
        {
          context,
          host,
          jobId,
          workspaceId,
          signal: stop.signal,
          initial: root,
        },
      );
      const accountId = randomUUID();
      const document: DEntryAccountDocument = {
        ...carrier,
        scope: { accountId, organizationId, workspaceId },
        personId,
        vmId: host.vmId,
        loginSessionId: context.sessionId!,
        directory: async (login, active) => {
          const dir = {
            revision: 0,
            ...(await readDEntryAccountDirectory(
              login,
              root,
              host.vmId,
              active,
              {
                allowArchivedAnchor: true,
              },
            )),
          };
          carrier.didPublishDirectory?.(dir);
          return dir;
        },
        select: async () => {
          throw Error('Unexpected select');
        },
      };
      let workerWrites = 0;
      let webWrites = 0;
      let beforeBrowserWrite: (() => Promise<void>) | undefined;
      const installed = {
        lookup: (id: string) => (id === accountId ? document : undefined),
        bootstrap: async () => {
          throw Error('Unexpected bootstrap');
        },
      };
      const handlers = createDEntryAccountWorkbenchHandlers(stop.signal, {
        owner: () => installed,
        authenticate: authenticateSession,
        assertOpen: () => assertDEntryCutoverOpen('account'),
        publishAccount: (scope, token, active, write) =>
          publishDEntryAccountOutput(scope, token, active, () => {
            workerWrites++;
            write();
          }),
      });
      const workerServer = createServer((req, res) => {
        void stage.run('worker', () => handlers.handle(req, res));
      });
      workerServer.on('upgrade', (req, socket, head) => {
        void stage.run('worker', () => handlers.upgrade(req, socket, head));
      });
      workerServer.listen(0, '127.0.0.1');
      await once(workerServer, 'listening');
      const workerOrigin =
        'http://127.0.0.1:' + (workerServer.address() as AddressInfo).port;
      process.env.ALLRICE_WORKER_INTERNAL_URL = workerOrigin;

      const webServer = new AllRiceHttpServer();
      // Node only dispatches HTTP Upgrade when at least one listener is attached.
      webServer.on('upgrade', () => {});
      webServer.on('request', (req, res) => {
        const url = new URL(req.url!, 'http://' + req.headers.host);
        const headers = new Headers();
        for (const [key, value] of Object.entries(req.headers))
          if (typeof value === 'string') headers.set(key, value);
        void stage
          .run('web', () =>
            handleDEntryBrowserHttp(
              req,
              res,
              async () => {
                // Run Next.js's real compression middleware inside
                // handleDEntryBrowserHttp, mirroring production next.config.mjs
                // (compress: true).
                await new Promise<void>((resolve) =>
                  compressMiddleware(req, res, resolve),
                );
                const chunks: Buffer[] = [];
                for await (const chunk of req) chunks.push(Buffer.from(chunk));
                const operation = url.pathname.split('/').at(-1)!;
                const result = await workAsyncStorage.run(
                  { route: url.pathname },
                  () =>
                    workUnitAsyncStorage.run(
                      createRequestStoreForAPI(req, url),
                      () =>
                        controlAccountWorkbench(
                          new Request(url, {
                            method: req.method,
                            headers,
                            body: Buffer.concat(chunks),
                          }),
                          operation,
                        ),
                    ),
                );
                res.statusCode = result.status;
                for (const [key, value] of result.headers)
                  res.setHeader(key, value);
                if (result.body) await pipeToNodeResponse(result.body, res);
                else res.end();
              },
              async (scope, token, active, write) => {
                await beforeBrowserWrite?.();
                await publishDEntryAccountOutput(scope, token, active, () => {
                  webWrites++;
                  write();
                });
              },
            ),
          )
          .catch(() => {
            res.destroy();
          });
      });
      webServer.listen(0, '127.0.0.1');
      await once(webServer, 'listening');
      const webPort = (webServer.address() as AddressInfo).port;
      const webOrigin = `http://127.0.0.1:${webPort}`;
      const publishWebMux = (
        scope: Parameters<typeof publishDEntryAccountOutput>[0],
        token: string,
        active: AbortSignal,
        write: () => void,
      ): Promise<undefined> =>
        stage.run('web', async () => {
          await beforeBrowserWrite?.();
          await publishDEntryAccountOutput(scope, token, active, () => {
            webWrites++;
            write();
          });
          return undefined;
        });
      webServer.dEntryNativeGateway = createDEntryNativeGateway({
        port: webPort,
        probe: async () => new Response(null, { status: 204 }),
        publishAccount: publishWebMux,
      });

      const sockets: WebSocket[] = [];
      const rpc = (
        endpoint: string,
        args: Record<string, unknown>,
        overrides: {
          org?: string;
          cookie?: string;
          acceptEncoding?: string;
        } = {},
      ) =>
        fetch(webOrigin + '/api/v1/d-entry/account/rpc', {
          method: 'POST',
          headers: {
            origin: webOrigin,
            cookie: overrides.cookie ?? 'allrice_session=' + login.token,
            'content-type': 'application/json',
            'accept-encoding': overrides.acceptEncoding ?? 'gzip, deflate',
            'x-allrice-organization-id': overrides.org ?? organizationId,
            'x-allrice-workspace-id': workspaceId,
            'x-allrice-expected-viewer-id': personId,
          },
          body: JSON.stringify({
            accountId,
            endpoint,
            envelope: JSON.stringify({
              type: 'client-request',
              rpcId: randomUUID(),
              method: endpoint,
              payload: { args },
            }),
          }),
        });

      const bundle = (
        reference: string,
        revision: string,
        overrides: { acceptEncoding?: string } = {},
      ) =>
        fetch(webOrigin + '/api/v1/d-entry/account/bundle', {
          method: 'POST',
          headers: {
            origin: webOrigin,
            cookie: 'allrice_session=' + login.token,
            'content-type': 'application/json',
            'accept-encoding': overrides.acceptEncoding ?? 'gzip, deflate',
            'x-allrice-organization-id': organizationId,
            'x-allrice-workspace-id': workspaceId,
            'x-allrice-expected-viewer-id': personId,
          },
          body: JSON.stringify({ accountId, reference, revision }),
        });

      const connectMux = (overrides: { org?: string } = {}) => {
        const query = new URLSearchParams({
          accountId,
          organizationId: overrides.org ?? organizationId,
          workspaceId,
        });
        const ws = new WebSocket(
          webOrigin.replace('http:', 'ws:') +
            '/api/v1/d-entry/account-mux?' +
            query,
          {
            headers: {
              origin: webOrigin,
              cookie: 'allrice_session=' + login.token,
            },
          },
        );
        ws.on('error', () => {});
        sockets.push(ws);
        return ws;
      };

      async function close() {
        stop.abort();
        for (const ws of sockets) ws.terminate();
        await webServer.dEntryNativeGateway?.close();
        webServer.closeAllConnections();
        await new Promise<void>((resolve) => webServer.close(() => resolve()));
        await handlers.close();
        workerServer.closeAllConnections();
        await new Promise<void>((resolve) =>
          workerServer.close(() => resolve()),
        );
        await carrier.close();
        readSeal.mockRestore();
        holdSeal.mockRestore();
        if (previousWorkerUrl === undefined)
          delete process.env.ALLRICE_WORKER_INTERNAL_URL;
        else process.env.ALLRICE_WORKER_INTERNAL_URL = previousWorkerUrl;
        useDatabase.mockReturnValue(db);
        await Promise.all([
          pools.worker.end({ timeout: 2 }),
          pools.web.end({ timeout: 2 }),
        ]);
      }

      return {
        db,
        login,
        context,
        organizationId,
        workspaceId,
        personId,
        employee,
        colleague,
        foreignWorkspaceEmployee,
        root,
        largeTextContent,
        largeBundleBytes,
        accountId,
        webOrigin,
        controlAccountWorkbench,
        workAsyncStorage,
        workUnitAsyncStorage,
        createRequestStoreForAPI,
        seedExtraRoot,
        rpc,
        bundle,
        connectMux,
        statements,
        locksDuringGuestRead,
        locksDuringTerminalStream,
        guestPreviewReads,
        guestTerminals,
        terminalStreams,
        terminalInputs,
        terminalOwnerClosed,
        acquirePrincipal,
        getNativeDocument: () => openedNativeDoc!,
        getWorkerWrites: () => workerWrites,
        getWebWrites: () => webWrites,
        getMaxTxNesting: () => maxTxNesting,
        setBeforeBrowserWrite: (fn: (() => Promise<void>) | undefined) => {
          beforeBrowserWrite = fn;
        },
        close,
      };
    }

    it('checks A2 again at browser publication of the native image receipt', async () => {
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
        'base64',
      );
      const receipt = {
        ok: true as const,
        value: {
          receiptId: randomUUID(),
          image: {
            attachmentId: 'sha256:' + 'a'.repeat(64),
            name: 'private.png',
            mediaType: 'image/png' as const,
            bytes: png.length,
            width: 1,
            height: 1,
          },
        },
      };
      const uploadAttachment: NativeUpload = async (
        _context,
        request,
        body,
        signal,
      ) => {
        expect(request.mediaType).toBe('image/png');
        const parts: Buffer[] = [];
        for await (const part of body(signal)) parts.push(Buffer.from(part));
        expect(Buffer.concat(parts)).toEqual(png);
        return receipt;
      };
      const f = await setupLoopback({ uploadAttachment });
      try {
        const query = new URLSearchParams({
          accountId: f.accountId,
          sessionId: f.root.nativeSessionId,
          mediaType: 'image/png',
          name: 'private.png',
        });
        const upload = () =>
          fetch(f.webOrigin + '/api/v1/d-entry/account/attachment?' + query, {
            method: 'POST',
            headers: {
              origin: f.webOrigin,
              cookie: 'allrice_session=' + f.login.token,
              'content-type': 'application/octet-stream',
              'x-allrice-organization-id': f.organizationId,
              'x-allrice-workspace-id': f.workspaceId,
              'x-allrice-expected-viewer-id': f.personId,
            },
            body: png,
          });
        const allowed = await upload();
        expect(allowed.status).toBe(200);
        expect(await allowed.json()).toEqual(receipt);

        const workerWrites = f.getWorkerWrites();
        const browserWrites = f.getWebWrites();
        f.setBeforeBrowserWrite(async () => {
          f.setBeforeBrowserWrite(undefined);
          expect(f.getWorkerWrites()).toBe(workerWrites + 1);
          await f.db`insert into allrice_d_entry_a2_revocation_freezes(
              organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
            values(${f.organizationId},'instance',${f.workspaceId},${f.employee.id},
              1,clock_timestamp()+interval '1 minute')`;
        });
        const frozen = await upload();
        expect(frozen.status).toBe(403);
        expect(f.getWorkerWrites()).toBe(workerWrites + 1);
        expect(f.getWebWrites()).toBe(browserWrites);
        expect((await frozen.arrayBuffer()).byteLength).toBe(0);
      } finally {
        await f.close();
      }
    });

    it('serves authorized workspaceFiles stat/read/readBytes over real Web -> Worker -> Guest -> PG publication and blocks unauthorized or revoked reads', async () => {
      const f = await setupLoopback();
      try {
        // 1. workspaceFiles/stat returns 200 with exact metadata.
        const statRes = await f.rpc('workspaceFiles/stat', {
          workspaceFileScopeId: f.root.nativeSessionId,
          path: 'small.txt',
        });
        expect(statRes.status).toBe(200);
        expect(await statRes.json()).toMatchObject({
          result: {
            ok: true,
            value: {
              absolutePath: `/work/employees/${f.employee.id}/small.txt`,
              bytes: Buffer.byteLength('hello from account preview\nline two'),
              version: `v1-${f.employee.id}/small.txt`,
            },
          },
        });

        // 2. workspaceFiles/read returns 200 and O(1) SQL independent of file size.
        const smallStart = performance.now();
        f.statements.length = 0;
        const smallRead = await f.rpc('workspaceFiles/read', {
          workspaceFileScopeId: f.root.nativeSessionId,
          path: 'small.txt',
          range: { offset: 1, limit: 10 },
        });
        expect(smallRead.status).toBe(200);
        expect(await smallRead.json()).toMatchObject({
          result: {
            ok: true,
            value: {
              text: 'hello from account preview\nline two',
              lines: 2,
              eof: true,
            },
          },
        });
        const smallMs = Math.round(performance.now() - smallStart);
        const smallBreakdown = new Map<string, number>();
        for (const s of f.statements) {
          const key =
            s.side + ':' + s.query.replace(/\s+/g, ' ').trim().slice(0, 60);
          smallBreakdown.set(key, (smallBreakdown.get(key) ?? 0) + 1);
        }
        const smallSqlCount = f.statements.length;
        const smallSelectCount = f.statements.filter((s) =>
          /^\s*(with|select)\b/i.test(s.query),
        ).length;

        const largeStart = performance.now();
        const webWritesBeforeLarge = f.getWebWrites();
        f.statements.length = 0;
        const largeRead = await f.rpc(
          'workspaceFiles/read',
          {
            workspaceFileScopeId: f.root.nativeSessionId,
            path: 'large.txt',
            range: { offset: 1, limit: 10 },
          },
          { acceptEncoding: 'gzip' },
        );
        expect(largeRead.status).toBe(200);
        expect(largeRead.headers.get('cache-control')).toContain(
          'no-transform',
        );
        expect(largeRead.headers.get('content-encoding')).toBeNull();
        expect(await largeRead.json()).toMatchObject({
          result: {
            ok: true,
            value: {
              text: f.largeTextContent,
              lines: 2,
              eof: true,
            },
          },
        });
        const largeMs = Math.round(performance.now() - largeStart);
        const largeWebWrites = f.getWebWrites() - webWritesBeforeLarge;
        const largeSqlCount = f.statements.length;
        const largeSelectCount = f.statements.filter((s) =>
          /^\s*(with|select)\b/i.test(s.query),
        ).length;
        const smallConnections = new Set(
          f.statements.map((s) => `${s.side}:${s.connection}`),
        ).size;

        // Also verify Accept-Encoding: deflate (no gzip) does not get re-chunked by Next compression.
        const webWritesBeforeDeflate = f.getWebWrites();
        const deflateRead = await f.rpc(
          'workspaceFiles/read',
          {
            workspaceFileScopeId: f.root.nativeSessionId,
            path: 'large.txt',
            range: { offset: 1, limit: 10 },
          },
          { acceptEncoding: 'deflate' },
        );
        expect(deflateRead.status).toBe(200);
        expect(deflateRead.headers.get('content-encoding')).toBeNull();
        expect(await deflateRead.json()).toMatchObject({
          result: { ok: true, value: { text: f.largeTextContent } },
        });
        expect(f.getWebWrites() - webWritesBeforeDeflate).toBe(1);

        // Verify operation === 'bundle' (260 KB JS with Accept-Encoding: gzip) publishes in 1 Web tx.
        const webWritesBeforeBundle = f.getWebWrites();
        const bundleRes = await f.bundle('plugins/test.js', 'rev-1', {
          acceptEncoding: 'gzip',
        });
        expect(bundleRes.status).toBe(200);
        expect(bundleRes.headers.get('cache-control')).toContain(
          'no-transform',
        );
        expect(bundleRes.headers.get('content-encoding')).toBeNull();
        expect(await bundleRes.text()).toBe(
          new TextDecoder().decode(f.largeBundleBytes),
        );
        expect(f.getWebWrites() - webWritesBeforeBundle).toBe(1);

        const largeBinStart = performance.now();
        const webWritesBeforeLargeBin = f.getWebWrites();
        f.statements.length = 0;
        const largeBinRes = await f.rpc('workspaceFiles/readBytes', {
          workspaceFileScopeId: f.root.nativeSessionId,
          path: 'large.bin',
          options: {},
        });
        expect(largeBinRes.status).toBe(200);
        expect(largeBinRes.headers.get('content-type')).toMatch(
          /^multipart\/form-data; boundary=/,
        );
        const largeBinForm = await largeBinRes.formData();
        const largeBinMeta = JSON.parse(
          String(largeBinForm.get('metadata')),
        ) as {
          result: { ok: boolean; value: { bytes: number; eof: boolean } };
          attachments: { part: string }[];
        };
        expect(largeBinMeta.result).toMatchObject({
          ok: true,
          value: { bytes: 600_000, eof: true },
        });
        const largeBinBytes = new Uint8Array(
          await (
            largeBinForm.get(largeBinMeta.attachments[0]!.part) as Blob
          ).arrayBuffer(),
        );
        expect(largeBinBytes.byteLength).toBe(600_000);
        expect(largeBinBytes[0]).toBe(7);
        expect(largeBinBytes[599_999]).toBe((599_999 * 31 + 7) & 0xff);
        const largeBinMs = Math.round(performance.now() - largeBinStart);
        const largeBinWebWrites = f.getWebWrites() - webWritesBeforeLargeBin;
        const largeBinSqlCount = f.statements.length;

        console.info(
          'W2_1_PREVIEW_COST',
          JSON.stringify({
            smallBytes: 35,
            smallSqlCount,
            smallSelectCount,
            smallMs,
            smallConnections,
            largeBytes: 600_012,
            largeSqlCount,
            largeSelectCount,
            largeWebWrites,
            largeMs,
            largeBinBytes: 600_000,
            largeBinSqlCount,
            largeBinWebWrites,
            largeBinMs,
            maxTxDuringGuestRead: Math.max(0, ...f.locksDuringGuestRead),
            maxTxNesting: f.getMaxTxNesting(),
            breakdown: [...smallBreakdown.entries()].sort(
              (a, b) => b[1] - a[1],
            ),
          }),
        );
        expect(smallSqlCount).toBeGreaterThan(0);
        expect(smallSqlCount).toBeLessThanOrEqual(85);
        expect(smallConnections).toBeLessThanOrEqual(4);
        // Multi-chunk (>512 KB) text & binary previews must execute strictly 1 Web
        // publishDEntryAccountOutput transaction (zero per-chunk DB amplification).
        expect(largeWebWrites).toBe(1);
        expect(largeBinWebWrites).toBe(1);
        expect(largeSqlCount).toBeLessThanOrEqual(smallSqlCount + 1);
        expect(largeBinSqlCount).toBeLessThanOrEqual(smallSqlCount + 1);
        // Zero FOR UPDATE exclusive locks on read-only file preview path.
        expect(
          f.statements.some((s) => /\bfor\s+update\b/i.test(s.query)),
        ).toBe(false);
        // Zero PG transactions/locks held while Guest reads files.
        expect(f.locksDuringGuestRead.every((count) => count === 0)).toBe(true);

        // 2-pre. Mid-flight A2 revocation freeze on 600 KB gzip JSON read AND 600 KB binary
        // readBytes leaks strictly 0 bytes under Next.js compression middleware.
        const webWritesBeforeLargeJsonFreeze = f.getWebWrites();
        f.setBeforeBrowserWrite(async () => {
          f.setBeforeBrowserWrite(undefined);
          await f.db`insert into allrice_d_entry_a2_revocation_freezes(
              organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
            values(${f.organizationId},'instance',${f.workspaceId},${f.employee.id},
              1,clock_timestamp()+interval '1 minute')`;
        });
        try {
          const midFrozenLargeJson = await f.rpc(
            'workspaceFiles/read',
            {
              workspaceFileScopeId: f.root.nativeSessionId,
              path: 'large.txt',
              range: { offset: 1, limit: 10 },
            },
            { acceptEncoding: 'gzip' },
          );
          expect(midFrozenLargeJson.ok).toBe(false);
          expect(f.getWebWrites() - webWritesBeforeLargeJsonFreeze).toBe(0);
          expect((await midFrozenLargeJson.arrayBuffer()).byteLength).toBe(0);
        } finally {
          await f.db`delete from allrice_d_entry_a2_revocation_freezes where subject_id=${f.employee.id}`;
        }

        const webWritesBeforeLargeFreeze = f.getWebWrites();
        f.setBeforeBrowserWrite(async () => {
          f.setBeforeBrowserWrite(undefined);
          await f.db`insert into allrice_d_entry_a2_revocation_freezes(
              organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
            values(${f.organizationId},'instance',${f.workspaceId},${f.employee.id},
              1,clock_timestamp()+interval '1 minute')`;
        });
        try {
          const midFrozenLargeBin = await f.rpc('workspaceFiles/readBytes', {
            workspaceFileScopeId: f.root.nativeSessionId,
            path: 'large.bin',
            options: {},
          });
          expect(midFrozenLargeBin.ok).toBe(false);
          expect(f.getWebWrites() - webWritesBeforeLargeFreeze).toBe(0);
          expect((await midFrozenLargeBin.arrayBuffer()).byteLength).toBe(0);
        } finally {
          await f.db`delete from allrice_d_entry_a2_revocation_freezes where subject_id=${f.employee.id}`;
        }

        // 2-cap. Bounded buffering enforces 34 MiB cap on regular RPCs (rejecting oversize
        // content-length, oversize chunked streams, and aborted requests) while permitting
        // >34 MiB (up to 52 MiB) for session/attachment downloads.
        let stubMode:
          | 'oversize-header'
          | 'attachment-35m-body'
          | 'attachment-53m-header'
          | 'oversize-chunked'
          | 'hang' = 'oversize-header';
        let chunkedCancelled = false;
        const capStub = createServer((req, res) => {
          req.resume();
          if (stubMode === 'oversize-header') {
            res.writeHead(200, {
              'content-type': 'application/octet-stream',
              'content-length': String(35 * 1024 * 1024),
            });
            res.end();
            return;
          }
          if (stubMode === 'attachment-35m-body') {
            // 35 MiB (> 34 MiB preview cap, < 52 MiB attachment cap):
            // must succeed with HTTP 200 and full 35 MiB intact.
            const payload = Buffer.alloc(35 * 1024 * 1024, 0x61);
            res.writeHead(200, {
              'content-type': 'application/octet-stream',
              'content-length': String(payload.byteLength),
            });
            res.end(payload);
            return;
          }
          if (stubMode === 'attachment-53m-header') {
            res.writeHead(200, {
              'content-type': 'application/octet-stream',
              'content-length': String(53 * 1024 * 1024),
            });
            res.end();
            return;
          }
          if (stubMode === 'oversize-chunked') {
            res.writeHead(200, { 'content-type': 'application/octet-stream' });
            const mega = Buffer.alloc(1024 * 1024, 0x41);
            let sent = 0;
            const pump = () => {
              while (sent < 40 && !res.destroyed) {
                sent++;
                if (!res.write(mega)) {
                  res.once('drain', pump);
                  return;
                }
              }
            };
            res.on('close', () => {
              chunkedCancelled = true;
            });
            pump();
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.write('{"partial":');
        });
        capStub.listen(0, '127.0.0.1');
        await once(capStub, 'listening');
        const capStubOrigin =
          'http://127.0.0.1:' + (capStub.address() as AddressInfo).port;
        const savedWorkerOrigin = process.env.ALLRICE_WORKER_INTERNAL_URL;
        process.env.ALLRICE_WORKER_INTERNAL_URL = capStubOrigin;
        const callCapRpc = async (
          endpoint: string,
          signal?: AbortSignal,
        ): Promise<Response> => {
          const url = new URL(f.webOrigin + '/api/v1/d-entry/account/rpc');
          const reqHeaders = new Headers({
            origin: f.webOrigin,
            cookie: 'allrice_session=' + f.login.token,
            'content-type': 'application/json',
            'x-allrice-organization-id': f.organizationId,
            'x-allrice-workspace-id': f.workspaceId,
            'x-allrice-expected-viewer-id': f.personId,
          });
          const bodyText = JSON.stringify({
            accountId: f.accountId,
            endpoint,
            envelope: JSON.stringify({
              type: 'client-request',
              rpcId: randomUUID(),
              method: endpoint,
              payload: { args: {} },
            }),
          });
          const fakeReq = {
            headers: Object.fromEntries(reqHeaders.entries()),
            url: url.pathname,
            method: 'POST',
          } as unknown as IncomingMessage;
          return f.workAsyncStorage.run({ route: url.pathname }, () =>
            f.workUnitAsyncStorage.run(
              f.createRequestStoreForAPI(fakeReq, url),
              () =>
                f.controlAccountWorkbench(
                  new Request(url, {
                    method: 'POST',
                    headers: reqHeaders,
                    body: bodyText,
                    signal,
                  }),
                  'rpc',
                ),
            ),
          );
        };
        try {
          stubMode = 'oversize-header';
          const tooBigPreview = await callCapRpc('workspaceFiles/readBytes');
          expect(tooBigPreview.status).toBe(503);

          // 35 MiB session/attachment (> 34 MiB preview cap, < 52 MiB attachment cap) succeeds with HTTP 200!
          stubMode = 'attachment-35m-body';
          const att35m = await callCapRpc('session/attachment');
          expect(att35m.status).toBe(200);
          expect((await att35m.arrayBuffer()).byteLength).toBe(
            35 * 1024 * 1024,
          );

          // 53 MiB session/attachment (> 52 MiB attachment cap) is rejected with 503.
          stubMode = 'attachment-53m-header';
          const att53m = await callCapRpc('session/attachment');
          expect(att53m.status).toBe(503);

          // Oversize chunked stream exceeding 34 MiB is cancelled and rejected with 503.
          stubMode = 'oversize-chunked';
          const tooBigChunked = await callCapRpc('workspaceFiles/readBytes');
          expect(tooBigChunked.status).toBe(503);
          await vi.waitFor(() => expect(chunkedCancelled).toBe(true));

          // Client abort mid-read returns 503 cleanly without leaking a bound reply.
          stubMode = 'hang';
          const abortCtrl = new AbortController();
          const abortedPromise = callCapRpc(
            'workspaceFiles/read',
            abortCtrl.signal,
          );
          setTimeout(() => abortCtrl.abort(Error('CLIENT_GONE')), 50);
          const abortedRes = await abortedPromise;
          expect(abortedRes.status).toBe(503);
        } finally {
          process.env.ALLRICE_WORKER_INTERNAL_URL = savedWorkerOrigin;
          capStub.closeAllConnections();
          await new Promise<void>((resolve) => capStub.close(() => resolve()));
        }

        // 2a. Verify concurrent FOR SHARE reader on account_hosts does not block preview.
        let releaseSharedHolder!: () => void;
        const sharedHolderAcquired = new Promise<void>((resolve) => {
          void f.db.begin(async (tx) => {
            await tx`select phase from allrice_d_entry_account_hosts
              where person_id=${f.personId} for share`;
            resolve();
            await new Promise<void>((done) => {
              releaseSharedHolder = done;
            });
          });
        });
        await sharedHolderAcquired;
        try {
          const concurrentRead = await f.rpc('workspaceFiles/read', {
            workspaceFileScopeId: f.root.nativeSessionId,
            path: 'small.txt',
            range: { offset: 1, limit: 10 },
          });
          expect(concurrentRead.status).toBe(200);
        } finally {
          releaseSharedHolder();
        }

        // 2b. Verify O(1) SQL across 0 / 1 / 8 / 50 extra workspace sessions (no directory scan).
        const scaleCounts: Record<number, number> = { 0: smallSqlCount };
        let seededExtra = 0;
        for (const targetExtra of [1, 8, 50]) {
          while (seededExtra < targetExtra) {
            seededExtra++;
            await f.seedExtraRoot(
              seededExtra % 2 === 0 ? f.colleague : f.employee,
              `Scale thread ${seededExtra}`,
            );
          }
          f.statements.length = 0;
          const scaledRead = await f.rpc('workspaceFiles/read', {
            workspaceFileScopeId: f.root.nativeSessionId,
            path: 'small.txt',
            range: { offset: 1, limit: 10 },
          });
          expect(scaledRead.status).toBe(200);
          scaleCounts[targetExtra] = f.statements.length;
        }
        console.info('W2_1_PREVIEW_SCALE_SQL', JSON.stringify(scaleCounts));
        expect(scaleCounts[1]!).toBeLessThanOrEqual(scaleCounts[0]! + 2);
        expect(scaleCounts[8]!).toBeLessThanOrEqual(scaleCounts[0]! + 2);
        expect(scaleCounts[50]!).toBeLessThanOrEqual(scaleCounts[0]! + 2);

        // 3. workspaceFiles/readBytes returns 200 multipart/form-data with exact binary bytes.
        const binRes = await f.rpc('workspaceFiles/readBytes', {
          workspaceFileScopeId: f.root.nativeSessionId,
          path: 'pixel.bin',
          options: {},
        });
        expect(binRes.status).toBe(200);
        expect(binRes.headers.get('content-type')).toMatch(
          /^multipart\/form-data; boundary=/,
        );
        const form = await binRes.formData();
        const meta = JSON.parse(String(form.get('metadata'))) as {
          result: { ok: boolean; value: { bytes: number; eof: boolean } };
          attachments: { part: string }[];
        };
        expect(meta.result).toMatchObject({
          ok: true,
          value: { bytes: 8, eof: true },
        });
        const bytes = Array.from(
          new Uint8Array(
            await (form.get(meta.attachments[0]!.part) as Blob).arrayBuffer(),
          ),
        );
        expect(bytes).toEqual([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff]);

        // 3b. baseFile relative resolution succeeds within the same employee and
        // rejects cross-employee traversal before Guest reads the target.
        const baseOk = await f.rpc('workspaceFiles/readBytes', {
          workspaceFileScopeId: f.root.nativeSessionId,
          path: '../small.txt',
          options: { baseFile: 'nested/page.md' },
        });
        expect(baseOk.status).toBe(200);
        const guestCallsBeforeCrossBase = f.guestPreviewReads.mock.calls.length;
        const baseCrossEmp = await f.rpc('workspaceFiles/readBytes', {
          workspaceFileScopeId: f.root.nativeSessionId,
          path: `../../${f.colleague.id}/shared.txt`,
          options: { baseFile: 'nested/page.md' },
        });
        expect(await baseCrossEmp.json()).toMatchObject({
          result: { ok: false, error: { code: 'gateway/forbidden' } },
        });
        expect(f.guestPreviewReads).toHaveBeenCalledTimes(
          guestCallsBeforeCrossBase,
        );

        // 4. Same-workspace colleague file succeeds, and revoking or A2-freezing colleague
        // (both before Guest read and between Worker read and Web send) leaks 0 bytes.
        const colleaguePath = `/work/employees/${f.colleague.id}/shared.txt`;
        const colleagueOk = await f.rpc('workspaceFiles/read', {
          workspaceFileScopeId: f.root.nativeSessionId,
          path: colleaguePath,
          range: { offset: 1, limit: 10 },
        });
        expect(colleagueOk.status).toBe(200);
        expect(await colleagueOk.json()).toMatchObject({
          result: {
            ok: true,
            value: { text: 'same-workspace colleague file' },
          },
        });

        // 4a. Core authorizePreview enforces recipient.workspaceId === origin.session.workspaceId
        // directly, independent of upper-layer carrier checks.
        await expect(
          f.getNativeDocument().authorizePreview(
            f.context,
            f.root.nativeSessionId,
            accountPreviewRequest('workspaceFiles/read', {
              args: {
                workspaceFileScopeId: f.root.nativeSessionId,
                path: `/work/employees/${f.foreignWorkspaceEmployee.id}/secret.txt`,
                range: { offset: 1, limit: 10 },
              },
            }),
            AbortSignal.timeout(5_000),
          ),
        ).rejects.toMatchObject({ code: 'authorization_denied' });

        // 4b. Pre-read colleague A2 revocation freeze rejects before Guest reads the file.
        const guestCallsBeforeColleagueFreeze =
          f.guestPreviewReads.mock.calls.length;
        await f.db`insert into allrice_d_entry_a2_revocation_freezes(
            organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
          values(${f.organizationId},'instance',${f.workspaceId},${f.colleague.id},
            1,clock_timestamp()+interval '1 minute')`;
        try {
          const preFrozenColleague = await f.rpc('workspaceFiles/read', {
            workspaceFileScopeId: f.root.nativeSessionId,
            path: colleaguePath,
            range: { offset: 1, limit: 10 },
          });
          const preFrozenBody = await preFrozenColleague.text();
          expect(preFrozenBody).not.toContain('same-workspace colleague file');
          expect(JSON.parse(preFrozenBody)).toMatchObject({
            result: { ok: false, error: { code: 'gateway/forbidden' } },
          });
          expect(f.guestPreviewReads).toHaveBeenCalledTimes(
            guestCallsBeforeColleagueFreeze,
          );
        } finally {
          await f.db`delete from allrice_d_entry_a2_revocation_freezes where subject_id=${f.colleague.id}`;
        }

        // 4c. Mid-flight colleague A2 revocation freeze between Worker read and Web send leaks 0 bytes.
        f.setBeforeBrowserWrite(async () => {
          f.setBeforeBrowserWrite(undefined);
          await f.db`insert into allrice_d_entry_a2_revocation_freezes(
              organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
            values(${f.organizationId},'instance',${f.workspaceId},${f.colleague.id},
              1,clock_timestamp()+interval '1 minute')`;
        });
        try {
          const midFrozenColleague = await f.rpc('workspaceFiles/read', {
            workspaceFileScopeId: f.root.nativeSessionId,
            path: colleaguePath,
            range: { offset: 1, limit: 10 },
          });
          expect(midFrozenColleague.ok).toBe(false);
          expect(await midFrozenColleague.text()).not.toContain(
            'same-workspace colleague file',
          );
        } finally {
          await f.db`delete from allrice_d_entry_a2_revocation_freezes where subject_id=${f.colleague.id}`;
        }

        // 4d. Mid-flight root A2 revocation freeze between Worker read and Web send leaks 0 bytes.
        f.setBeforeBrowserWrite(async () => {
          f.setBeforeBrowserWrite(undefined);
          await f.db`insert into allrice_d_entry_a2_revocation_freezes(
              organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
            values(${f.organizationId},'instance',${f.workspaceId},${f.employee.id},
              1,clock_timestamp()+interval '1 minute')`;
        });
        try {
          const midFrozenRoot = await f.rpc('workspaceFiles/read', {
            workspaceFileScopeId: f.root.nativeSessionId,
            path: 'small.txt',
            range: { offset: 1, limit: 10 },
          });
          expect(midFrozenRoot.ok).toBe(false);
          expect(await midFrozenRoot.text()).not.toContain(
            'hello from account preview',
          );
        } finally {
          await f.db`delete from allrice_d_entry_a2_revocation_freezes where subject_id=${f.employee.id}`;
        }

        f.setBeforeBrowserWrite(async () => {
          f.setBeforeBrowserWrite(undefined);
          await f.db`update allrice_employee_instances set archived_at=clock_timestamp() where id=${f.colleague.id}`;
        });
        const colleagueRevoked = await f.rpc('workspaceFiles/read', {
          workspaceFileScopeId: f.root.nativeSessionId,
          path: colleaguePath,
          range: { offset: 1, limit: 10 },
        });
        expect(colleagueRevoked.ok).toBe(false);
        expect(await colleagueRevoked.text()).not.toContain(
          'same-workspace colleague file',
        );

        // 5. Negative cases: cross-tenant, wrong root, path traversal, cross-workspace employee.
        const crossTenant = await f.rpc(
          'workspaceFiles/stat',
          {
            workspaceFileScopeId: f.root.nativeSessionId,
            path: 'small.txt',
          },
          { org: randomUUID() },
        );
        expect(crossTenant.ok).toBe(false);

        const guestCallsBefore = f.guestPreviewReads.mock.calls.length;
        const wrongRoot = await f.rpc('workspaceFiles/read', {
          workspaceFileScopeId: randomUUID(),
          path: 'small.txt',
          range: { offset: 1, limit: 10 },
        });
        expect(await wrongRoot.json()).toMatchObject({
          result: { ok: false, error: { code: 'gateway/forbidden' } },
        });
        const traversal = await f.rpc('workspaceFiles/read', {
          workspaceFileScopeId: f.root.nativeSessionId,
          path: '../etc/passwd',
          range: { offset: 1, limit: 10 },
        });
        expect(await traversal.json()).toMatchObject({
          result: { ok: false, error: { code: 'gateway/forbidden' } },
        });
        expect(f.guestPreviewReads).toHaveBeenCalledTimes(guestCallsBefore);

        const crossWorkspace = await f.rpc('workspaceFiles/read', {
          workspaceFileScopeId: f.root.nativeSessionId,
          path: `/work/employees/${f.foreignWorkspaceEmployee.id}/secret.txt`,
          range: { offset: 1, limit: 10 },
        });
        const crossWorkspaceBody = await crossWorkspace.text();
        expect(crossWorkspaceBody).not.toContain('cross-workspace secret');
        expect(JSON.parse(crossWorkspaceBody)).toMatchObject({
          result: { ok: false, error: { code: 'gateway/forbidden' } },
        });
        expect(f.guestPreviewReads).toHaveBeenCalledTimes(guestCallsBefore);

        const officeCrossWorkspace = await f.rpc('officeKit/render', {
          workspaceFileScopeId: f.root.nativeSessionId,
          path: `/work/employees/${f.foreignWorkspaceEmployee.id}/deck.pptx`,
          priority: 'foreground',
        });
        expect(await officeCrossWorkspace.json()).toMatchObject({
          result: { ok: false, error: { code: 'gateway/forbidden' } },
        });

        // 6. Office preview explicitly reports gateway/invocation-unavailable instead of silent 404.
        const officeGen = await f.rpc('officeKit/generation', {});
        expect(officeGen.status).toBe(200);
        expect(await officeGen.json()).toMatchObject({
          result: {
            ok: false,
            error: { code: 'gateway/invocation-unavailable' },
          },
        });
        const officeRender = await f.rpc('officeKit/render', {
          workspaceFileScopeId: f.root.nativeSessionId,
          path: 'deck.pptx',
          priority: 'foreground',
        });
        expect(officeRender.status).toBe(200);
        expect(await officeRender.json()).toMatchObject({
          result: {
            ok: false,
            error: { code: 'gateway/invocation-unavailable' },
          },
        });

        // 7. Root archival and login expiry between Worker read and Web send leak 0 bytes;
        // officeKit/generation still returns explicit gateway/invocation-unavailable when selection is archived.
        f.setBeforeBrowserWrite(async () => {
          f.setBeforeBrowserWrite(undefined);
          await f.db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${f.root.threadId}`;
        });
        const archivedRoot = await f.rpc('workspaceFiles/read', {
          workspaceFileScopeId: f.root.nativeSessionId,
          path: 'small.txt',
          range: { offset: 1, limit: 10 },
        });
        expect(archivedRoot.ok).toBe(false);
        expect(await archivedRoot.text()).not.toContain(
          'hello from account preview',
        );
        const officeGenArchived = await f.rpc('officeKit/generation', {});
        expect(officeGenArchived.status).toBe(200);
        expect(await officeGenArchived.json()).toMatchObject({
          result: {
            ok: false,
            error: { code: 'gateway/invocation-unavailable' },
          },
        });
        await f.db`update allrice_chat_sessions set archived_at=null where id=${f.root.threadId}`;

        f.setBeforeBrowserWrite(async () => {
          f.setBeforeBrowserWrite(undefined);
          await f.db`update allrice_sessions set expires_at=clock_timestamp() where id=${f.context.sessionId!}`;
        });
        const expiredLogin = await f.rpc('workspaceFiles/read', {
          workspaceFileScopeId: f.root.nativeSessionId,
          path: 'small.txt',
          range: { offset: 1, limit: 10 },
        });
        expect(expiredLogin.status).toBe(401);
        expect(await expiredLogin.text()).not.toContain(
          'hello from account preview',
        );
        expect(f.getWorkerWrites()).toBeGreaterThan(0);
        expect(f.getWebWrites()).toBeGreaterThan(0);
      } finally {
        await f.close();
      }
    }, 60_000);

    it('keeps /goal enabled when native.goal is on while still stripping /plan and /compact', async () => {
      const f = await setupLoopback({ nativeGoalEnabled: true });
      try {
        const listRes = await f.rpc('commands/list', {
          agentId: f.root.nativeSessionId,
        });
        expect(listRes.status).toBe(200);
        expect((await listRes.json()).result).toEqual({
          ok: true,
          value: [
            { name: 'file', description: 'Attach file' },
            { name: 'model', description: 'Model' },
            { name: 'goal', description: 'Goal' },
          ],
        });
        for (const line of ['/plan', '/compact']) {
          const deniedExec = await f.rpc('commands/execute', {
            agentId: f.root.nativeSessionId,
            line,
            submittedAttachments: [],
          });
          expect(await deniedExec.json()).toMatchObject({
            result: { ok: false, error: { code: 'gateway/forbidden' } },
          });
        }
        const allowedGoal = await f.rpc('commands/execute', {
          agentId: f.root.nativeSessionId,
          line: '/goal',
          submittedAttachments: [],
        });
        expect(allowedGoal.status).toBe(200);
        expect(await allowedGoal.json()).toMatchObject({
          result: { ok: true },
        });
      } finally {
        await f.close();
      }
    }, 60_000);

    it('completes terminal create/list/rename/retain/attach/reconnect/burst/close, enforces idle and single-root revocation isolation, and strips unopened commands and fork over production publication Mux', async () => {
      const f = await setupLoopback();
      try {
        // 1. Verify /plan and /compact are absent from commands/list and rejected on commands/execute, and session/fork is denied.
        const cmdListRes = await f.rpc('commands/list', {
          agentId: f.root.nativeSessionId,
        });
        expect(cmdListRes.status).toBe(200);
        const cmdList = await cmdListRes.json();
        expect(cmdList.result).toEqual({
          ok: true,
          value: [
            { name: 'file', description: 'Attach file' },
            { name: 'model', description: 'Model' },
          ],
        });
        for (const line of ['/plan', '/compact']) {
          const execRes = await f.rpc('commands/execute', {
            agentId: f.root.nativeSessionId,
            line,
            submittedAttachments: [],
          });
          expect(await execRes.json()).toMatchObject({
            result: { ok: false },
          });
        }
        const forkRes = await f.rpc('session/fork', {
          request: { sessionId: f.root.nativeSessionId },
        });
        expect(forkRes.status).toBe(404);

        // 2. Create terminal via production HTTP publication RPC + check environment/shells.
        const envRes = await f.rpc('terminal/environment', {
          agentId: f.root.nativeSessionId,
        });
        expect(envRes.status).toBe(200);
        expect(await envRes.json()).toMatchObject({
          result: { ok: true, value: { shell: '/bin/bash' } },
        });
        const shellsRes = await f.rpc('terminal/shells', {
          agentId: f.root.nativeSessionId,
        });
        expect(shellsRes.status).toBe(200);
        expect(await shellsRes.json()).toMatchObject({
          result: { ok: true, value: [{ name: 'bash' }] },
        });
        const created = await f.rpc('terminal/create', {
          agentId: f.root.nativeSessionId,
          request: { id: 'term-loop', cols: 80, rows: 24 },
        });
        expect(created.status).toBe(200);
        expect(await created.json()).toMatchObject({
          result: { ok: true, value: { id: 'term-loop', state: 'running' } },
        });
        // Same login can list and rename the owned terminal; another login is rejected.
        const listed = await f.rpc('terminal/list', {
          sessionId: f.root.nativeSessionId,
        });
        expect(listed.status).toBe(200);
        expect(await listed.json()).toMatchObject({
          result: { ok: true, value: [{ id: 'term-loop' }] },
        });
        const renamed = await f.rpc('terminal/rename', {
          agentId: f.root.nativeSessionId,
          id: 'term-loop',
          title: 'Build shell',
        });
        expect(renamed.status).toBe(200);
        expect(await renamed.json()).toMatchObject({
          result: {
            ok: true,
            value: { id: 'term-loop', title: 'Build shell' },
          },
        });
        const otherLogin = await createSession(f.personId);
        for (const [ep, args] of [
          ['terminal/list', { sessionId: f.root.nativeSessionId }],
          [
            'terminal/rename',
            { agentId: f.root.nativeSessionId, id: 'term-loop', title: 'X' },
          ],
          [
            'terminal/close',
            { agentId: f.root.nativeSessionId, id: 'term-loop' },
          ],
        ] as const) {
          const crossLogin = await f.rpc(ep, args, {
            cookie: 'allrice_session=' + otherLogin.token,
          });
          expect(crossLogin.ok).toBe(false);
        }
        expect(f.guestTerminals.has('term-loop')).toBe(true);

        // 3. Open production WebSocket Mux (real publicationPeer, socket.publication === true).
        const openMuxSession = async () => {
          const ws = f.connectMux();
          const frames: Record<string, unknown>[] = [];
          const rawFrames: string[] = [];
          ws.on('message', (data) => {
            const text = data.toString();
            rawFrames.push(text);
            if (!text.startsWith('allrice-account-v1 ')) {
              frames.push(JSON.parse(text) as Record<string, unknown>);
            }
          });
          await once(ws, 'open');
          await vi.waitFor(() =>
            expect(
              rawFrames.some((frame) =>
                frame.startsWith('allrice-account-v1 '),
              ),
            ).toBe(true),
          );
          return { ws, frames, rawFrames };
        };

        const mux1 = await openMuxSession();

        // 3a. Verify remoteAccess/follow strips session/fork on production Mux.
        mux1.ws.send(
          JSON.stringify({
            type: 'open',
            streamId: 'access-1',
            endpoint: 'remoteAccess/follow',
            payload: { args: {} },
          }),
        );
        await vi.waitFor(() =>
          expect(mux1.frames).toContainEqual({
            type: 'item',
            streamId: 'access-1',
            value: {
              type: 'baseline',
              owner: false,
              grants: [
                {
                  resource: { kind: 'session', id: f.root.nativeSessionId },
                  actions: [
                    'session/follow',
                    'session/events',
                    'schedule/list',
                  ],
                },
              ],
            },
          }),
        );

        // 3b. Negative: cross-tenant Mux upgrade, wrong root, and unknown terminalId rejected cleanly.
        const crossTenantWs = f.connectMux({ org: randomUUID() });
        const crossTenantFrames: string[] = [];
        crossTenantWs.on('message', (data) =>
          crossTenantFrames.push(data.toString()),
        );
        const crossTenantRejected = await new Promise<boolean>((resolve) => {
          crossTenantWs.once('unexpected-response', (_req, res) =>
            resolve(res.statusCode !== 200),
          );
          crossTenantWs.once('close', () => resolve(true));
        });
        expect(crossTenantRejected).toBe(true);
        expect(crossTenantFrames).toEqual([]);

        mux1.ws.send(
          JSON.stringify({
            type: 'open',
            streamId: 'wrong-root',
            endpoint: 'terminal/attach',
            payload: { args: { agentId: randomUUID(), id: 'term-loop' } },
          }),
        );
        mux1.ws.send(
          JSON.stringify({
            type: 'open',
            streamId: 'unknown-term',
            endpoint: 'terminal/retain',
            payload: {
              args: { sessionId: f.root.nativeSessionId, id: 'does-not-exist' },
            },
          }),
        );
        await vi.waitFor(() => {
          expect(mux1.frames).toContainEqual(
            expect.objectContaining({
              type: 'error',
              streamId: 'wrong-root',
              error: expect.objectContaining({ code: 'gateway/forbidden' }),
            }),
          );
          expect(mux1.frames).toContainEqual(
            expect.objectContaining({
              type: 'error',
              streamId: 'unknown-term',
              error: expect.objectContaining({ code: 'terminal/unavailable' }),
            }),
          );
        });

        // 3c. Retain + Attach + Write + Resize on production Mux.
        mux1.ws.send(
          JSON.stringify({
            type: 'open',
            streamId: 'retain-1',
            endpoint: 'terminal/retain',
            payload: {
              args: { sessionId: f.root.nativeSessionId, id: 'term-loop' },
            },
          }),
        );
        mux1.ws.send(
          JSON.stringify({
            type: 'open',
            streamId: 'attach-1',
            endpoint: 'terminal/attach',
            payload: {
              args: { agentId: f.root.nativeSessionId, id: 'term-loop' },
            },
          }),
        );
        await vi.waitFor(() => {
          expect(mux1.frames).toContainEqual({
            type: 'item',
            streamId: 'retain-1',
            value: { type: 'retained' },
          });
          expect(mux1.frames).toContainEqual(
            expect.objectContaining({
              type: 'item',
              streamId: 'attach-1',
              value: expect.objectContaining({
                type: 'snapshot',
                writable: true,
                screen: 'READY$ ',
              }),
            }),
          );
        });
        f.statements.length = 0;
        const termIoStart = performance.now();
        mux1.ws.send(
          JSON.stringify({
            type: 'item',
            streamId: 'attach-1',
            value: { type: 'write', sequence: 1, data: 'pwd\r' },
          }),
        );
        mux1.ws.send(
          JSON.stringify({
            type: 'item',
            streamId: 'attach-1',
            value: { type: 'resize', sequence: 2, cols: 120, rows: 40 },
          }),
        );
        await vi.waitFor(() => {
          expect(mux1.frames).toContainEqual({
            type: 'item',
            streamId: 'attach-1',
            value: { type: 'ack', sequence: 1 },
          });
          expect(mux1.frames).toContainEqual({
            type: 'item',
            streamId: 'attach-1',
            value: { type: 'output', sequence: 1, data: 'ECHO:pwd\r' },
          });
          expect(mux1.frames).toContainEqual({
            type: 'item',
            streamId: 'attach-1',
            value: { type: 'ack', sequence: 2 },
          });
        });
        console.info(
          'W2_1_TERMINAL_IO_COST',
          JSON.stringify({
            ioMs: Math.round(performance.now() - termIoStart),
            sqlCount: f.statements.length,
            maxTxDuringTerminalStream: Math.max(
              0,
              ...f.locksDuringTerminalStream,
            ),
            maxTxNesting: f.getMaxTxNesting(),
          }),
        );
        // Zero PG locks held during Guest PTY stream forwarding, and bounded PG transaction depth.
        expect(f.locksDuringTerminalStream.every((count) => count === 0)).toBe(
          true,
        );
        expect(f.getMaxTxNesting()).toBeLessThanOrEqual(2);

        // 4. Disconnect and reconnect recovery on a fresh WebSocket (same login session),
        // including an early uplink write sent immediately before attach snapshot settles
        // and burst PTY output coalescing via batched publication.
        const mux1Closed = once(mux1.ws, 'close');
        mux1.ws.close();
        await mux1Closed;
        // Terminal remains alive in Guest because it was NOT closed.
        expect(f.guestTerminals.has('term-loop')).toBe(true);

        const mux2 = await openMuxSession();
        mux2.ws.send(
          JSON.stringify({
            type: 'open',
            streamId: 'retain-2',
            endpoint: 'terminal/retain',
            payload: {
              args: { sessionId: f.root.nativeSessionId, id: 'term-loop' },
            },
          }),
        );
        mux2.ws.send(
          JSON.stringify({
            type: 'open',
            streamId: 'attach-2',
            endpoint: 'terminal/attach',
            payload: {
              args: { agentId: f.root.nativeSessionId, id: 'term-loop' },
            },
          }),
        );
        // Send early uplink input immediately after open without waiting for snapshot.
        mux2.ws.send(
          JSON.stringify({
            type: 'item',
            streamId: 'attach-2',
            value: { type: 'write', sequence: 1, data: 'recovered\r' },
          }),
        );
        await vi.waitFor(() => {
          expect(mux2.frames).toContainEqual({
            type: 'item',
            streamId: 'retain-2',
            value: { type: 'retained' },
          });
          expect(mux2.frames).toContainEqual(
            expect.objectContaining({
              type: 'item',
              streamId: 'attach-2',
              value: expect.objectContaining({ type: 'snapshot' }),
            }),
          );
          expect(mux2.frames).toContainEqual({
            type: 'item',
            streamId: 'attach-2',
            value: { type: 'output', sequence: 1, data: 'ECHO:recovered\r' },
          });
        });

        // Idle terminal streams (both retain + attach open) must execute ZERO PG polling queries.
        f.statements.length = 0;
        await new Promise((resolve) => setTimeout(resolve, 2_200));
        const idleSqlCount = f.statements.length;
        console.info(
          'W2_1_TERMINAL_IDLE_SQL',
          JSON.stringify({ idleMs: 2_200, idleSqlCount }),
        );
        expect(idleSqlCount).toBe(0);

        // Burst 10 rapid PTY output chunks and verify exact sequence order with batched publication.
        const workerWritesBeforeBurst = f.getWorkerWrites();
        const webWritesBeforeBurst = f.getWebWrites();
        const attach2Streams = (
          f.terminalStreams.get('term-loop') ?? []
        ).filter((stream) => stream.endpoint === 'terminal/attach');
        const activeAttach = attach2Streams.at(-1)!;
        for (let seq = 2; seq <= 11; seq++) {
          activeAttach.push({
            type: 'output',
            sequence: seq,
            data: `burst-${seq}\n`,
          });
        }
        await vi.waitFor(() =>
          expect(
            mux2.frames.filter(
              (frame) =>
                frame.type === 'item' &&
                frame.streamId === 'attach-2' &&
                (frame.value as { type?: string }).type === 'output',
            ),
          ).toHaveLength(11),
        );
        const burstSeqs = mux2.frames
          .filter(
            (frame) =>
              frame.type === 'item' &&
              frame.streamId === 'attach-2' &&
              (frame.value as { type?: string }).type === 'output',
          )
          .map((frame) => (frame.value as { sequence: number }).sequence);
        expect(burstSeqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
        const burstWorkerWrites = f.getWorkerWrites() - workerWritesBeforeBurst;
        const burstWebWrites = f.getWebWrites() - webWritesBeforeBurst;
        console.info(
          'W2_1_TERMINAL_BURST_BATCH',
          JSON.stringify({
            burstFrames: 10,
            burstWorkerWrites,
            burstWebWrites,
          }),
        );
        expect(burstWorkerWrites).toBeLessThan(10);
        expect(burstWebWrites).toBeLessThan(10);

        // 5. Explicit terminal/close removes terminal and cleans up owner scope.
        const closedRes = await f.rpc('terminal/close', {
          agentId: f.root.nativeSessionId,
          id: 'term-loop',
        });
        expect(closedRes.status).toBe(200);
        expect(await closedRes.json()).toMatchObject({ result: { ok: true } });
        mux2.ws.send(JSON.stringify({ type: 'cancel', streamId: 'attach-2' }));
        mux2.ws.send(JSON.stringify({ type: 'cancel', streamId: 'retain-2' }));
        await vi.waitFor(() =>
          expect(f.terminalOwnerClosed).toHaveBeenCalledTimes(1),
        );

        // Subsequent attach after close yields terminal/unavailable.
        mux2.ws.send(
          JSON.stringify({
            type: 'open',
            streamId: 'attach-after-close',
            endpoint: 'terminal/attach',
            payload: {
              args: { agentId: f.root.nativeSessionId, id: 'term-loop' },
            },
          }),
        );
        await vi.waitFor(() =>
          expect(mux2.frames).toContainEqual(
            expect.objectContaining({
              type: 'error',
              streamId: 'attach-after-close',
              error: expect.objectContaining({ code: 'terminal/unavailable' }),
            }),
          ),
        );

        // 6. Idle terminal revocation (ZERO active attach/retain streams):
        // (a) archiving the root thread in PG immediately closes the terminalOwner scope and reaps the PTY.
        const idleRoot = await f.seedExtraRoot(
          f.employee,
          'Idle terminal root',
        );
        const createdIdle = await f.rpc('terminal/create', {
          agentId: idleRoot.nativeSessionId,
          request: { id: 'term-idle-revoke', cols: 80, rows: 24 },
        });
        expect(createdIdle.status).toBe(200);
        expect(f.guestTerminals.has('term-idle-revoke')).toBe(true);
        await f.db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${idleRoot.threadId}`;
        await vi.waitFor(() => {
          expect(f.guestTerminals.has('term-idle-revoke')).toBe(false);
          expect(f.terminalOwnerClosed).toHaveBeenCalledTimes(2);
        });

        // (b) A2 revocation freeze on an employee with an idle terminal immediately reaps the PTY
        // and blocks terminal RPCs without waiting for Guest polling.
        const a2IdleRoot = await f.seedExtraRoot(
          f.colleague,
          'A2 idle terminal root',
        );
        expect(
          (
            await f.rpc('terminal/create', {
              agentId: a2IdleRoot.nativeSessionId,
              request: { id: 'term-a2-idle', cols: 80, rows: 24 },
            })
          ).status,
        ).toBe(200);
        expect(f.guestTerminals.has('term-a2-idle')).toBe(true);
        await f.db`insert into allrice_d_entry_a2_revocation_freezes(
            organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
          values(${f.organizationId},'instance',${f.workspaceId},${f.colleague.id},
            1,clock_timestamp()+interval '1 minute')`;
        try {
          await vi.waitFor(() => {
            expect(f.guestTerminals.has('term-a2-idle')).toBe(false);
            expect(f.terminalOwnerClosed).toHaveBeenCalledTimes(3);
          });
          const frozenCreate = await f.rpc('terminal/create', {
            agentId: a2IdleRoot.nativeSessionId,
            request: { id: 'term-a2-blocked', cols: 80, rows: 24 },
          });
          expect(await frozenCreate.json()).toMatchObject({
            result: { ok: false, error: { code: 'gateway/forbidden' } },
          });
          expect(f.guestTerminals.has('term-a2-blocked')).toBe(false);
          const frozenList = await f.rpc('terminal/list', {
            sessionId: a2IdleRoot.nativeSessionId,
          });
          expect(await frozenList.json()).toMatchObject({
            result: { ok: false, error: { code: 'gateway/forbidden' } },
          });
        } finally {
          await f.db`delete from allrice_d_entry_a2_revocation_freezes where subject_id=${f.colleague.id}`;
        }

        // 7. Single-root archival isolation on a shared production Mux WS DURING ACTIVE PTY OUTPUT
        // + Web publication window: open sibling streams on f.root AND siblingRoot; archive
        // siblingRoot inside beforeBrowserWrite while PTY output is actively streaming ->
        // 0 leaked bytes, single-stream error delivered, siblingRoot's PTY reaped, AND
        // shared account Mux WS stays OPEN with sibling stream continuing interactive I/O!
        const siblingRoot = await f.seedExtraRoot(
          f.colleague,
          'Sibling terminal root',
        );
        expect(
          (
            await f.rpc('terminal/create', {
              agentId: f.root.nativeSessionId,
              request: { id: 'term-survivor', cols: 80, rows: 24 },
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await f.rpc('terminal/create', {
              agentId: siblingRoot.nativeSessionId,
              request: { id: 'term-revoke', cols: 80, rows: 24 },
            })
          ).status,
        ).toBe(200);
        mux2.ws.send(
          JSON.stringify({
            type: 'open',
            streamId: 'attach-survivor',
            endpoint: 'terminal/attach',
            payload: {
              args: { agentId: f.root.nativeSessionId, id: 'term-survivor' },
            },
          }),
        );
        mux2.ws.send(
          JSON.stringify({
            type: 'open',
            streamId: 'attach-revoke',
            endpoint: 'terminal/attach',
            payload: {
              args: {
                agentId: siblingRoot.nativeSessionId,
                id: 'term-revoke',
              },
            },
          }),
        );
        await vi.waitFor(() => {
          expect(mux2.frames).toContainEqual(
            expect.objectContaining({
              type: 'item',
              streamId: 'attach-survivor',
              value: expect.objectContaining({ type: 'snapshot' }),
            }),
          );
          expect(mux2.frames).toContainEqual(
            expect.objectContaining({
              type: 'item',
              streamId: 'attach-revoke',
              value: expect.objectContaining({ type: 'snapshot' }),
            }),
          );
        });

        f.setBeforeBrowserWrite(async () => {
          f.setBeforeBrowserWrite(undefined);
          await f.db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${siblingRoot.threadId}`;
        });
        for (const stream of (
          f.terminalStreams.get('term-revoke') ?? []
        ).filter((s) => s.endpoint === 'terminal/attach')) {
          stream.push({
            type: 'output',
            sequence: 99,
            data: 'POST_REVOCATION_SECRET',
          });
        }
        await vi.waitFor(() => {
          expect(
            mux2.frames.filter(
              (frame) =>
                frame.type === 'error' && frame.streamId === 'attach-revoke',
            ),
          ).toHaveLength(1);
          expect(f.guestTerminals.has('term-revoke')).toBe(false);
          expect(f.terminalOwnerClosed).toHaveBeenCalledTimes(4);
        });
        // Give any racing Worker NOTIFY error frame time to arrive and confirm
        // Web suppresses duplicates so browser receives strictly 1 error frame.
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(
          mux2.frames.filter(
            (frame) =>
              frame.type === 'error' && frame.streamId === 'attach-revoke',
          ),
        ).toHaveLength(1);
        expect(JSON.stringify(mux2.frames)).not.toContain(
          'POST_REVOCATION_SECRET',
        );
        // The shared account Mux WS remains OPEN and sibling stream continues working!
        expect(mux2.ws.readyState).toBe(WebSocket.OPEN);
        mux2.ws.send(
          JSON.stringify({
            type: 'item',
            streamId: 'attach-survivor',
            value: { type: 'write', sequence: 1, data: 'still-alive\r' },
          }),
        );
        await vi.waitFor(() =>
          expect(mux2.frames).toContainEqual({
            type: 'item',
            streamId: 'attach-survivor',
            value: {
              type: 'output',
              sequence: 1,
              data: 'ECHO:still-alive\r',
            },
          }),
        );

        // 8. Active terminal stream cut off immediately by A2 revocation freeze with 0 leaked bytes.
        await f.db`insert into allrice_d_entry_a2_revocation_freezes(
            organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
          values(${f.organizationId},'instance',${f.workspaceId},${f.employee.id},
            1,clock_timestamp()+interval '1 minute')`;
        try {
          for (const stream of (
            f.terminalStreams.get('term-survivor') ?? []
          ).filter((s) => s.endpoint === 'terminal/attach')) {
            stream.push({
              type: 'output',
              sequence: 2,
              data: 'POST_A2_FREEZE_SECRET',
            });
          }
          await vi.waitFor(() => {
            expect(mux2.frames).toContainEqual(
              expect.objectContaining({
                type: 'error',
                streamId: 'attach-survivor',
              }),
            );
            expect(f.guestTerminals.has('term-survivor')).toBe(false);
            expect(f.terminalOwnerClosed).toHaveBeenCalledTimes(5);
          });
          expect(JSON.stringify(mux2.frames)).not.toContain(
            'POST_A2_FREEZE_SECRET',
          );
          expect(mux2.ws.readyState).toBe(WebSocket.OPEN);
        } finally {
          await f.db`delete from allrice_d_entry_a2_revocation_freezes where subject_id=${f.employee.id}`;
        }

        // 9. Immediate (<100ms after attach) uplink write cutoff on A2 freeze & root archival:
        // zero blind window — shell input must NEVER reach Guest terminalInputs!
        const uplinkA2Root = await f.seedExtraRoot(
          f.colleague,
          'Immediate uplink A2 root',
        );
        expect(
          (
            await f.rpc('terminal/create', {
              agentId: uplinkA2Root.nativeSessionId,
              request: { id: 'term-uplink-a2', cols: 80, rows: 24 },
            })
          ).status,
        ).toBe(200);
        mux2.ws.send(
          JSON.stringify({
            type: 'open',
            streamId: 'attach-uplink-a2',
            endpoint: 'terminal/attach',
            payload: {
              args: {
                agentId: uplinkA2Root.nativeSessionId,
                id: 'term-uplink-a2',
              },
            },
          }),
        );
        await vi.waitFor(() =>
          expect(mux2.frames).toContainEqual(
            expect.objectContaining({
              type: 'item',
              streamId: 'attach-uplink-a2',
              value: expect.objectContaining({ type: 'snapshot' }),
            }),
          ),
        );
        await f.db`insert into allrice_d_entry_a2_revocation_freezes(
            organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
          values(${f.organizationId},'instance',${f.workspaceId},${f.colleague.id},
            1,clock_timestamp()+interval '1 minute')`;
        try {
          // Send immediately (<50ms after attach) without waiting for any 950ms window.
          mux2.ws.send(
            JSON.stringify({
              type: 'item',
              streamId: 'attach-uplink-a2',
              value: {
                type: 'write',
                sequence: 1,
                data: 'FORBIDDEN_A2_UPLINK\r',
              },
            }),
          );
          await vi.waitFor(() =>
            expect(mux2.frames).toContainEqual(
              expect.objectContaining({
                type: 'error',
                streamId: 'attach-uplink-a2',
              }),
            ),
          );
          expect(
            f.terminalInputs.some((entry) =>
              JSON.stringify(entry).includes('FORBIDDEN_A2_UPLINK'),
            ),
          ).toBe(false);
        } finally {
          await f.db`delete from allrice_d_entry_a2_revocation_freezes where subject_id=${f.colleague.id}`;
        }

        const uplinkArchiveRoot = await f.seedExtraRoot(
          f.colleague,
          'Immediate uplink archive root',
        );
        expect(
          (
            await f.rpc('terminal/create', {
              agentId: uplinkArchiveRoot.nativeSessionId,
              request: { id: 'term-uplink-archive', cols: 80, rows: 24 },
            })
          ).status,
        ).toBe(200);
        mux2.ws.send(
          JSON.stringify({
            type: 'open',
            streamId: 'attach-uplink-archive',
            endpoint: 'terminal/attach',
            payload: {
              args: {
                agentId: uplinkArchiveRoot.nativeSessionId,
                id: 'term-uplink-archive',
              },
            },
          }),
        );
        await vi.waitFor(() =>
          expect(mux2.frames).toContainEqual(
            expect.objectContaining({
              type: 'item',
              streamId: 'attach-uplink-archive',
              value: expect.objectContaining({ type: 'snapshot' }),
            }),
          ),
        );
        await f.db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${uplinkArchiveRoot.threadId}`;
        mux2.ws.send(
          JSON.stringify({
            type: 'item',
            streamId: 'attach-uplink-archive',
            value: {
              type: 'write',
              sequence: 1,
              data: 'FORBIDDEN_ARCHIVE_UPLINK\r',
            },
          }),
        );
        await vi.waitFor(() =>
          expect(mux2.frames).toContainEqual(
            expect.objectContaining({
              type: 'error',
              streamId: 'attach-uplink-archive',
            }),
          ),
        );
        expect(
          f.terminalInputs.some((entry) =>
            JSON.stringify(entry).includes('FORBIDDEN_ARCHIVE_UPLINK'),
          ),
        ).toBe(false);
      } finally {
        await f.close();
      }
    }, 60_000);
  },
);
