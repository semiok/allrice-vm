import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import LlmRuntime, {
  createUserMessage,
  type UserMessage,
} from '@deepseek-ai/dsh-llm';
import ScheduleService, {
  createEveryScheduleRecord,
  ScheduleId,
  type ScheduleTask,
  type ScheduleCatalogEntry,
} from '@deepseek-ai/dsh-schedule';
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session';
import SkillRegistry from '@deepseek-ai/dsh-skill';
import * as jsonl from '@deepseek-ai/dsh-session-persistence-jsonl';
import SessionStore from '@deepseek-ai/dsh-session-store';
import { joinContextSections } from '@deepseek-ai/dsh-system-prompt';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { z } from 'zod';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import {
  createConnection,
  createServer as createTcpServer,
  type AddressInfo,
  Socket,
} from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import {
  accountBrowserPresenceMs,
  accountBrowserPresencePing,
  brandMediaConversationSelector,
  brandMediaRelease,
  type DEntryEmployeeSessionBinding,
  dEntryEmployeeAgentPresetId,
  type DEntryAccountHostKey,
} from '@allrice/contracts';
import {
  addEmployeeInstanceModule,
  assertDEntryAccountBrowserRelease,
  assertDEntryCutoverAdmission,
  assertDEntryCutoverOpen,
  authenticateSession,
  claimDEntryEmployeeSessionRoot,
  createChatSession,
  createDEntryAccountHostStore,
  createDEntryCutoverGateStore,
  createDEntryTaskQueue,
  createPostgresPersonVmScheduledWakeStore,
  readAccountScheduleWakeRoster,
  readDEntryTeamReturns,
  withDEntryAccountFirstModelDispatch,
  type DEntryTaskClaim,
  createEmployeeInstance,
  finishDEntryA2Write,
  createSession,
  dEntryReleasePolicyKey,
  pinDEntryEmployeeSession,
  requireEmployeePanelsAccess,
  readAccountBrandMediaGrant,
  revokeSession,
  setEmployeeInstanceModuleEnabled,
  withDatabaseShortRead,
} from '@allrice/database';
import {
  PERSON_VM_IDLE_MS,
  type MicrosandboxPersonVm,
  PersonVmError,
  PersonVmHostCapacityUnavailable,
  PersonVmService,
  type PersonVmRuntimePort,
  PostgresPersonVmStore,
} from '@allrice/person-vm';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  createPostgresModelGatewayStore,
  GatewayLlmAdapter,
  type GatewayModelInput,
} from '@allrice/model-gateway';
import { WebSocket } from 'ws';
import { deferred } from '../../../../packages/d-entry-principal/test/host-fixture.js';
import * as database from '../../../../packages/database/src/core/client.ts';
import { changeTeamTaskPlugin } from '../../../../packages/database/src/team-task-plugin.fixture.ts';
import { readTeamTaskPluginGrant } from '../../../../packages/database/src/team-task-plugin.ts';
import {
  prepareAccountTeamReturn,
  readAccountTeamReturnModelText,
  teamReturnInstruction,
} from '../native-web/account-team-return-authority.js';
import * as currentEmployees from '../../../../packages/database/src/capabilities/person-vm-scheduled-wake.ts';
import * as vocationalSkillState from '../../../../packages/database/src/employees/vocational-skill-state.ts';
import {
  createRuntimeFixtureDatabase,
  runFixture,
} from '../../../../packages/database/src/runtime.fixture.ts';
import {
  context as vmContext,
  harness,
  running,
  signal as vmSignal,
} from '../../../../packages/person-vm/src/test-support.ts';
import { AccountAuthorityLeaseBusy } from '../d-entry/account-stream-authority.js';
import {
  createDEntryAccountWorkbenchHandlers,
  type DEntryAccountDocument,
} from '../d-entry/account-workbench-http.js';
import { createStageAAccountWorkbenchOwner } from '../d-entry/account-workbench-owner.js';
import { DEntryNativeHostReplaced } from '../d-entry/native-owner.js';
import { createAccountHostCapabilityHandler } from '../native-web/account-host/capabilities.js';
import * as accountBrandMediaGrants from '../native-web/account-host/brand-media-grant.js';
import { readNativeProfileActivity } from '../native-web/activity.js';
import { createAccountHostSupervisor } from '../native-web/account-host-supervisor.js';
import {
  accountModelReadFailureHeader,
  accountModelResponseError,
} from '../native-web/account-capabilities/model-wire.js';
import { accountTurnProtocolHeader } from '../native-web/account-capabilities/turn-context-wire.js';
import { createAccountHostDocument } from '../native-web/account-host/document.js';
import { createAccountHostInbox } from '../native-web/account-host/inbox.js';
import { createAccountHostLifecycle } from '../native-web/account-host/lifecycle.js';
import { createAccountHostNative } from '../native-web/account-host/native.js';
import { createAccountHostReverseService } from '../native-web/account-host/reverse-envelope.js';
import * as accountModelSelection from '../native-web/account-model-selection.js';
import * as accountSessions from '../native-web/account-host/sessions.js';
import {
  createAccountGuestBrandMedia,
  createAccountGuestTurnReader,
  type NativeHumanOrigin,
} from '../native-web/account-capabilities/guest-control.js';
import { createGuestTurnContext } from '../native-web/account-capabilities/turn-context.js';
import { accountBrandMediaDescriptor } from '../native-web/account-brand-media-descriptor.js';
import {
  installAccountEmployeeToolGuard,
  loadAccountEmployeeToolModules,
} from '../native-web/account-employee-tool-guard.js';
import { loadFixtureToolRuntime } from '../../test/native-tool-call.fixture.js';
import { productionNativeMemoryToolDefinitions } from './production-native-memory.js';
import { readAccountTurnContext } from '../native-web/account-host/turn-context.js';
import type {
  AccountHostInput,
  AccountHostUploads,
  Entry,
} from '../native-web/account-host/state.js';
import {
  AccountWorkbenchHostLost,
  createStageAAccountRuntime,
  type StageAAccountGuestControl,
} from '../native-web/account-runtime.js';
import { createProductionAccountModel } from './model-authorization/account-model.js';
import type { AccountNativeModelGuest } from './model-authorization/contracts.js';
import type { NativeScheduledMessage } from '../native-web/owner.js';
import {
  installNativeMemoryTools,
  readScheduledMessage,
  // @ts-expect-error The sealed native Guest proof reader is JavaScript.
} from '../../dsh/allrice-native-web-owner.mjs';
import {
  createProductionScheduledWake,
  createProductionScheduledWakeSource,
  createProductionRetainedWake,
} from './production-scheduled-wake.js';
import { createProductionAccountIdle } from './production-account-idle.js';
import * as upgradeFence from './production-upgrade-fence.js';
import {
  createAccountCrashRecovery,
  type AccountCrashStopAuthority,
} from './host-lifecycle/account-crash-recovery.js';
import { createProductionPersonVmAuthority } from './production-authority.js';
import { createProductionEgressAuthority } from './model-authorization/egress-authority.js';
import { bindProductionAccountControl } from './production-sources.js';
import {
  createAccountUpgradeActivity,
  stopAccountForUpgrade,
  withAccountUpgradeAuthority,
} from './host-lifecycle/account-upgrade-drain.js';
import {
  createAccountUpgradeMaintenance,
  reclaimStoppedAccountPermits,
} from './host-lifecycle/account-upgrade-maintenance.js';
import {
  createAccountUpgradeReaders,
  sampleAccountUpgrade,
} from './host-lifecycle/account-upgrade-read.js';
import {
  AccountUpgradeVmStore,
  createAccountUpgradeLeaseFence,
  openAccountPhysicalSql,
  reconcileAccountUpgradeReceipts,
  trackAccountUpgradeStop,
  withAccountUpgradeDetachReceipt,
} from './host-lifecycle/account-upgrade-receipt.js';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;

function coldRepeatActivityReads() {
  const sessionId = SessionId(randomUUID());
  const reminder = createUserMessage({
    content: [
      { type: 'text', text: 'You are repeating the exact same tool call.' },
    ],
    source: {
      kind: 'repeat-tool-reminder',
      form: 'notice',
      summary: 'mcp__allrice__lookup × 3',
    },
  });
  return {
    sessions: async () => [
      {
        sessionId,
        agentAvailable: false,
        running: false,
        updatedAt: 1,
        blank: false,
      },
    ],
    jobs: async () => ({ type: 'rows', jobs: [] }),
    projections: vi.fn(async () => ({
      kind: 'sequenced' as const,
      asOfSeq: 1,
      values: { inbox: { 'next-turn': [], 'next-step': [reminder] } },
    })),
    goal: async () => undefined,
  } satisfies Parameters<typeof readNativeProfileActivity>[0];
}

suite('production account idle ownership', () => {
  // Provisioning and the serial SQL barriers share this test budget. Each
  // request still has its own deadline.
  it('reuses warmed ordinary VM and Guest proofs while keeping physical reads dedicated', ({
    signal,
    onTestFinished,
  }) => {
    const running = checkWarmedProofs(signal);
    onTestFinished(async () => {
      // A Vitest timeout can reject before the test body joins its fixture.
      if (signal.aborted) await running;
    }, 30_000);
    return running;
  }, 120_000);

  // Use an isolated Guest model provider, but keep the SQL-backed account,
  // queue and current Host turn protocol for every measurement.
  async function checkBrandNonInterference(
    db: ReturnType<typeof database.getDatabase>,
    entry: Entry,
    binding: DEntryEmployeeSessionBinding,
    issuerEmployeeId: string,
    caller: NonNullable<Awaited<ReturnType<typeof authenticateSession>>>,
    verifyHost: Parameters<typeof readAccountTurnContext>[5],
    signal: AbortSignal,
  ) {
    type Path = 'chat' | 'memory' | 'team' | 'schedule';
    type Capture = {
      model: GatewayModelInput[];
      references: unknown[];
      sql: string[];
      rpc: unknown[];
      scheduleReceipt?: { messageId: string; scheduledAt: string };
    };
    function comparableModel({ model, scheduleReceipt }: Capture) {
      return model.map((request) => ({
        ...request,
        messages: request.messages.map((message) => {
          if (message.role === 'system')
            return { ...message, id: 'request-system-message' };
          if (!scheduleReceipt || message.id !== scheduleReceipt.messageId)
            return message;
          return {
            ...message,
            id: 'schedule-message',
            content: message.content.map((block) =>
              block.type === 'text'
                ? {
                    ...block,
                    text: block.text.replaceAll(
                      scheduleReceipt.scheduledAt,
                      'schedule-occurrence-time',
                    ),
                  }
                : block,
            ),
          };
        }),
      }));
    }
    const issuerThread = await createChatSession(
      caller,
      {
        workspaceId: binding.workspaceId,
        employeeInstanceId: issuerEmployeeId,
        title: '差分验证团队任务',
      },
      { executionGeneration: '4.0' },
    );
    const issuerIdentity = await requireEmployeePanelsAccess(
      caller,
      {
        workspaceId: binding.workspaceId,
        employeeInstanceId: issuerEmployeeId,
      },
      db,
    );
    const issuer: DEntryEmployeeSessionBinding = {
      ...binding,
      employeeInstanceId: issuerEmployeeId,
      threadId: issuerThread.id,
      nativeWorkspaceId: randomUUID(),
      nativeSessionId: randomUUID(),
      cwd: '/work/employees/' + issuerEmployeeId,
      preset: {
        agentPreset: dEntryEmployeeAgentPresetId(
          issuerEmployeeId,
          issuerIdentity.employeeRevision,
          issuerIdentity.employeeVersionId,
        ),
        employeeRevision: issuerIdentity.employeeRevision,
        employeeVersionId: issuerIdentity.employeeVersionId,
      },
    };
    await db.begin(async (tx) => {
      await claimDEntryEmployeeSessionRoot(tx, issuer, {
        ...issuer.preset,
        instructions: '差分验证委派员工',
      });
      await pinDEntryEmployeeSession(tx, issuer);
    });
    await changeTeamTaskPlugin(
      caller,
      issuerIdentity,
      { operation: 'install', revision: 0, employeeIds: [issuerEmployeeId] },
      signal,
      db,
    );
    const granted = await db.begin((tx) => readTeamTaskPluginGrant(tx, issuer));
    if (!granted) throw Error('Missing current Team grant');
    const teamGrant = granted;
    let recording: Capture | undefined;
    const traced = database.createDedicatedDatabase({
      options: {
        ...db.options,
        debug(_connection, sql) {
          recording?.sql.push(sql);
        },
      },
    });
    const replace = vi.spyOn(database, 'getDatabase').mockReturnValue(traced);
    let serving: Promise<void> | undefined;
    const modelWrites = new Map<string, (write: () => void) => Promise<void>>();
    const failures: unknown[] = [];
    const server = createServer((request, response) => {
      serving = (async () => {
        const buffers: Buffer[] = [];
        for await (const chunk of request) buffers.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(buffers).toString('utf8'));
        if (request.url === '/v1/account-control') {
          recording?.rpc.push(body);
          let projection;
          if (body.command === 'read-brand-media-grant') {
            expect(body.args.id).toBe(binding.nativeSessionId);
            projection = await traced.begin(async (tx) => {
              await verifyHost(signal, tx);
              return accountBrandMediaGrants.readGuestBrandMediaGrant(
                tx,
                binding,
                { ordinaryRoot: true },
              );
            });
          } else {
            if (
              body.command !== 'read-turn-prep' &&
              body.command !== 'read-turn-dispatch'
            )
              throw Error('Unexpected capability RPC: ' + body.command);
            projection = await readAccountTurnContext(
              entry,
              binding,
              body,
              'u5-c-differential',
              signal,
              verifyHost,
            );
          }
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify(projection));
          return;
        }
        expect(request.url).toBe('/v1/stream');
        recording?.model.push(body);
        const reference = String(
          request.headers['x-allrice-model-call-reference'],
        );
        const publish = modelWrites.get(reference);
        if (!publish || !modelWrites.delete(reference))
          throw Error('Missing one-use A5 reference');
        await publish(() => {
          response.writeHead(200, { 'content-type': 'application/x-ndjson' });
          response.end(
            JSON.stringify({ type: 'finish', reason: { kind: 'stop' } }) + '\n',
          );
        });
      })().catch((failure: unknown) => {
        failures.push(failure);
        response.destroy();
      });
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const origin =
        'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      const config = {
        host: entry.host,
        egressCapability: 'f'.repeat(43),
        secret: entry.secret,
        reverseOrigin: origin,
      };
      const guest = createAccountGuestTurnReader(config, z);
      const route = { provider: 'fixture', model: 'model' };
      const paths: Path[] = ['chat', 'memory', 'team', 'schedule'];
      const reminder = createEveryScheduleRecord(
        ScheduleId('u5-c-differential-reminder'),
        '定时任务到期，请整理今天的交付。',
        60,
        Date.now(),
        '今日交付',
      );
      const payloads = new Map(
        paths.map((path) => [
          path,
          createUserMessage({
            source: { kind: 'user' },
            content: [
              {
                type: 'text',
                text: {
                  chat: '这周有什么值得优先做的？',
                  memory: '记住我每周一整理上周的会议记录。',
                  team: '受理同事委派的整理任务，请汇总当日结果。',
                  schedule: reminder.prompt,
                }[path],
              },
            ],
          }),
        ]),
      );
      // Reuse one identity and source payload. The queue gives every run its
      // own request, claim and acceptance while we compare their wire shape.
      const tasks = createDEntryTaskQueue(
        traced,
        createDEntryAccountHostStore(traced, undefined, {
          requireCutover: true,
        }),
        { requireCutover: true },
      );
      await tasks.configureAccount(entry.host.personId, 2);

      function commandFor(root: DEntryEmployeeSessionBinding, text: string) {
        const requestId = randomUUID();
        return {
          requestId,
          input: {
            request: {
              sessionId: root.nativeSessionId,
              requestId,
              mode: 'queue',
              content: [{ type: 'text', text }],
            },
          },
        };
      }

      async function accept(id: string, messageId: string) {
        const held = await tasks.reserve(entry.host);
        if (!held || held.id !== id)
          throw Error('Missing current A4 reservation');
        const armed = await tasks.arm(entry.host, held, 'dispatch');
        if (!armed?.attempt) throw Error('Missing A4 dispatch occurrence');
        const receipt = { receiptId: messageId, messageId, cursor: 1 };
        expect(await tasks.accepted(entry.host, armed, receipt)).toBe(true);
        return { armed, receipt };
      }

      async function startTask(path: Path, notice: UserMessage) {
        const content = notice.content[0];
        if (content?.type !== 'text') throw Error('Missing DSH prompt text');
        const command = commandFor(binding, content.text);
        if (path === 'team') {
          const lead = await tasks.enqueuePrompt(
            caller,
            issuer,
            commandFor(issuer, '请委派同事整理今日交付。'),
            signal,
          );
          const leading = await accept(lead.id, randomUUID());
          await traced`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
            values (${lead.id},${entry.host.organizationId},${issuer.workspaceId},${issuer.personId},'running','{}')`;
          await traced`insert into allrice_d_entry_business_run_origins (run_id,origin)
            values (${lead.id},${traced.json({
              employee: {
                session: issuer,
                rootNativeSessionId: issuer.nativeSessionId,
              },
              source: { kind: 'human', loginSessionId: caller.sessionId! },
            })})`;
          return {
            task: await tasks.enqueueDelegation(
              entry.host,
              binding,
              {
                ...command,
                input: {
                  ...command.input,
                  teamReturnAuthorization: {
                    grantEpoch: teamGrant,
                    preferenceRevision: 1,
                  },
                  delegation: {
                    runId: lead.id,
                    nativeSessionId: issuer.nativeSessionId,
                    callId: randomUUID(),
                  },
                },
              },
              signal,
            ),
            leading,
          };
        }
        return {
          task: await tasks.enqueuePrompt(caller, binding, command, signal),
        };
      }

      const toolDefinitions = productionNativeMemoryToolDefinitions();
      const toolModules = await loadAccountEmployeeToolModules(
        import.meta.filename,
      );

      async function measure(
        path: Path,
        registered: boolean,
        brandInput?: UserMessage,
      ) {
        const native = new Context();
        const local = await mkdtemp(join(tmpdir(), 'allrice-u5-c-delta-'));
        const sample: Capture = { model: [], references: [], sql: [], rpc: [] };
        let notice = brandInput ?? payloads.get(path)!;
        const markAccepted = deferred();
        const adapterId = randomBytes(32).toString('hex');
        let opening:
          { attemptId: string; turn: number; cursor: number } | undefined;
        let taskClaim: DEntryTaskClaim | undefined;
        let scheduledProof: NativeScheduledMessage[] | undefined;
        function brandOrigin(id: string, phase: 'assembly'): AbortSignal | null;
        function brandOrigin(
          id: string,
          phase: 'dispatch' | 'material-dispatch',
        ): ReturnType<NativeHumanOrigin>;
        function brandOrigin(
          id: string,
          phase: 'assembly' | 'dispatch' | 'material-dispatch',
        ): AbortSignal | ReturnType<NativeHumanOrigin> {
          if (!brandInput || id !== binding.nativeSessionId || !taskClaim)
            return null;
          if (phase === 'assembly') return signal;
          return {
            signal,
            rootSessionId: id,
            requestId: taskClaim.requestId,
            messageId: notice.id,
            cursor: 1,
          };
        }
        try {
          await native.plugin(AgentRegistry).await();
          await native
            .plugin(jsonl, { root: local, compression: 'none' })
            .await();
          await native.plugin(SessionStore).await();
          await loadFixtureToolRuntime(native);
          if (brandInput) await native.plugin(SkillRegistry).await();
          await native.plugin(LlmRuntime).await();
          await native.plugin(AgentLoop, {}).await();
          const turn = createGuestTurnContext({
            lifetime: signal,
            eligible: () => path === 'chat' || path === 'memory',
            assertBinding(agent, root) {
              expect(agent.session.id).toBe(root.nativeSessionId);
              expect(root).toEqual(binding);
            },
            readPrep: (id, signal, model, picker) =>
              guest.readPrep(id, signal, false, model, picker),
            readDispatch: guest.readDispatch,
            async readLegacyBinding() {
              throw Error('Unexpected legacy Guest prep');
            },
            async readClaimBinding() {
              throw Error('Unexpected managed Guest claim');
            },
          });
          if (registered)
            await createAccountGuestBrandMedia(
              native,
              { ...config, brandMedia: accountBrandMediaDescriptor },
              signal,
              () => brandOrigin,
              z,
              (context) => {
                const prep = turn.prepFor(context);
                if (prep && !('status' in prep))
                  return prep.brandMediaGrant ?? undefined;
              },
            );
          const tool = toolModules.tools.get('@deepseek-ai/dsh-tool-todo');
          if (!tool) throw Error('Missing installed DSH Todo plugin');
          await native.plugin(tool, { allowParallelInProgress: true }).await();
          const todo = native.tools.get('todo_write');
          if (!todo) throw Error('Missing native Todo declaration');
          const definitions = new Map<string, ToolDefinition>([
            [todo.name, todo],
          ]);
          const prepare = installAccountEmployeeToolGuard(native, {
            admitted: () => definitions,
            delegationDepthOf: () => 0,
            readToolTurn: () =>
              path === 'schedule'
                ? 'schedule'
                : path === 'team'
                  ? 'other'
                  : 'human',
            readCurrent: async () => ({ binding, revoked: signal }),
            joinContextSections,
            current: new AsyncLocalStorage(),
            lifetime: signal,
          });
          native.on(
            'system-prompt/assemble',
            (_assembly, scope, next) =>
              turn.withPrep(scope, next, signal, false),
            { global: true, prepend: true },
          );
          if (path === 'memory') {
            const memory: readonly ToolDefinition[] = installNativeMemoryTools(
              native,
              toolDefinitions,
            );
            for (const tool of memory) definitions.set(tool.name, tool);
          }
          native.on(
            'agent/assistant-stream',
            ({ agent, frame }) => {
              if (
                frame.type === 'start' &&
                agent.id === binding.nativeSessionId
              ) {
                opening = {
                  attemptId: frame.attemptId,
                  turn: frame.turn,
                  cursor: agent.session.seq - 1,
                };
              }
            },
            { global: true },
          );
          const nativeModel: AccountNativeModelGuest = {
            nativeInstanceId: randomUUID(),
            modelAdapterId: adapterId,
            revoked: signal,
            async readNativeAttemptFor(
              _context,
              address,
              checking,
              _purpose,
              current,
            ) {
              await current?.(checking);
              sample.rpc.push({
                request: 'observe native model attempt',
                address,
              });
              const session = native.sessions.get(
                SessionId(binding.nativeSessionId),
              );
              if (!opening || !session) return null;
              if (
                !session
                  .snapshotEvents()
                  .some(
                    (event) =>
                      event.type === 'user/message' &&
                      event.data.id === notice.id,
                  )
              )
                return null;
              const prompt = taskClaim?.attempt && {
                sessionId: binding.nativeSessionId,
                messageId: notice.id,
                requestId: taskClaim.requestId,
                scopeId: taskClaim.attempt.attemptId,
                turn: opening.turn,
              };
              if (!prompt && !scheduledProof) return null;
              return {
                id: opening.attemptId,
                turn: opening.turn,
                kind: 'assistant',
                cursor: SessionSeq(opening.cursor),
                sourceTurn: opening.turn,
                rootSessionId: binding.nativeSessionId,
                recipient: recipientForCurrentAttempt!,
                delegated: false,
                inheritedPromptIndexes: [],
                prompts: prompt ? [prompt] : [],
                promptIds: prompt ? [prompt.requestId] : [],
                scheduled: scheduledProof,
                observation: null,
              };
            },
            async withNativeModelFirstWrite(address, expected, active, write) {
              const observed = await nativeModel.readNativeAttemptFor(
                caller,
                address,
                active,
              );
              expect(observed).toEqual(expected);
              await write(active);
            },
            scheduleWriteGuard(id, ids, lifetime = signal) {
              expect(id).toBe(binding.nativeSessionId);
              expect([...ids]).toEqual([reminder.id]);
              let current = true;
              const unwatch = native.on('schedule/changed', () => {
                current = false;
              });
              lifetime.addEventListener('abort', unwatch, { once: true });
              return () => current && !lifetime.aborted;
            },
            async readScheduleCatalog(verify, checking) {
              await verify(checking);
              sample.rpc.push({ request: 'read native schedule catalog' });
              return native.schedule.catalog();
            },
            async readScheduleDelivery() {
              return undefined;
            },
            async readScheduleDeliveries() {
              return new Map();
            },
            async readManagedModelImageFor() {
              throw Error('No image was selected in this differential');
            },
          };
          let recipientForCurrentAttempt: string | undefined;
          const authorizeModel = createProductionAccountModel({
            runJournalOwners: () => [],
            async currentModel(_vm, active, tx) {
              if (tx) await verifyHost(active, tx);
              else await traced.begin((locked) => verifyHost(active, locked));
              return {
                key: entry.host,
                guest: nativeModel,
                sessions: {
                  async inspect(id) {
                    sample.rpc.push({ request: 'inspect native session', id });
                    const current = native.agents.get(SessionId(id));
                    if (!current) throw Error('Missing current native Session');
                    return {
                      nativeSessionId: current.id,
                      parentNativeSessionId: null,
                      nativeWorkspaceId: binding.nativeWorkspaceId,
                      cwd: binding.cwd,
                      agentPreset: binding.preset.agentPreset,
                      liveAgentPreset: binding.preset.agentPreset,
                      started: true,
                      subagent: false,
                    };
                  },
                  async create() {
                    throw Error('The fixture root already exists');
                  },
                  async ensurePreset() {},
                  async selectBlankPreset() {
                    throw Error('The fixture root has adopted input');
                  },
                },
                async readAcceptedMessage(id, messageId) {
                  sample.rpc.push({
                    request: 'read native inbox acceptance',
                    id,
                    messageId:
                      messageId === notice.id ? 'current-message' : messageId,
                  });
                  const first = native.sessions
                    .get(SessionId(id))
                    ?.snapshotEvents()
                    .find(
                      (event) =>
                        event.type === 'agent/inbox/spliced' &&
                        event.data.inserted.some(({ id }) => id === messageId),
                    );
                  return first ? { messageId, cursor: first.seq } : null;
                },
              };
            },
          });
          native.llm.registerAdapter(
            ['fixture'],
            new GatewayLlmAdapter(origin + '/v1/stream', 'e'.repeat(43), {
              ...route,
              modelInfo: {
                provider: route.provider,
                id: route.model,
                name: 'Fixture',
              },
              async prepareTeamModelRequest(request) {
                if (path === 'schedule') await markAccepted.promise;
                return prepare!(request, undefined, undefined, {
                  signal,
                  ...(path === 'chat' || path === 'memory'
                    ? { personalMemoryInput: notice.id }
                    : {}),
                  ...(path === 'schedule' && { automationInputId: notice.id }),
                });
              },
              async resolveCallReference(selection, checking) {
                sample.references.push(selection);
                recipientForCurrentAttempt =
                  randomBytes(32).toString('base64url');
                const authorized = await authorizeModel(
                  entry.host,
                  {
                    sessionId: selection.sessionId,
                    adapterId,
                    recipient: recipientForCurrentAttempt,
                    ...(selection.brandMediaGrant && {
                      brandMediaGrant: selection.brandMediaGrant,
                    }),
                  },
                  'assistant',
                  checking,
                );
                expect(authorized.scheduledOnly).toBe(path === 'schedule');
                expect(authorized.toolDelegation).toBe(path === 'team');
                expect(authorized.requiresCompleteModelRequest).toBe(
                  brandInput !== undefined,
                );
                const reference = randomBytes(32).toString('base64url');
                modelWrites.set(reference, async (write) => {
                  const publish = async () => {
                    await traced.begin((tx) =>
                      withDEntryAccountFirstModelDispatch(
                        authorized.scheduledOnly
                          ? undefined
                          : authorized.context,
                        binding,
                        checking,
                        async (assertLogin) => {
                          assertLogin?.();
                          write();
                        },
                        tx,
                        (_locked, writer, principal) =>
                          authorized.lockAdmission(writer, tx, principal),
                      ),
                    );
                  };
                  const writeCurrent = () =>
                    authorized.withTeamFirstWrite?.(checking, publish) ??
                    publish();
                  if (authorized.withPreparedScheduleWrite)
                    await authorized.withPreparedScheduleWrite(
                      checking,
                      writeCurrent,
                    );
                  else await writeCurrent();
                });
                return reference;
              },
            }),
          );
          const { agent } = await native.agents.create({
            sessionId: SessionId(binding.nativeSessionId),
            agentOptions: route,
          });

          if (path === 'schedule') {
            const timers = new Map<string, ScheduleTask>([
              [
                reminder.id,
                {
                  record: createEveryScheduleRecord(
                    reminder.id,
                    reminder.prompt,
                    60,
                    Date.now() - 59_500,
                    reminder.title,
                  ),
                  target: { kind: 'session', sessionId: agent.id },
                  status: 'active',
                  involvedSessionIds: [agent.id],
                  deliveryHistory: {
                    records: [],
                    earlierRecordsUnavailable: false,
                    earlierRecordsPruned: false,
                  },
                },
              ],
            ]);
            native.provide('storageDomain', {
              open: async () => ({
                table: () => ({
                  entries: () => timers.entries(),
                  get: (id: string) => timers.get(id),
                  put: async (id: string, task: ScheduleTask) => {
                    timers.set(id, structuredClone(task));
                  },
                }),
                close: async () => {},
              }),
            } as unknown as Context['storageDomain']);
            native.on('schedule/resolve-agent', async (id) => {
              if (id !== agent.id) throw Error('Unexpected reminder target');
              return agent;
            });
            await native.plugin(ScheduleService, {}).await();
          }

          recording = sample;
          if (path === 'schedule') {
            await expect
              .poll(
                async () => {
                  const [row] = await native.schedule.catalog();
                  sample.scheduleReceipt = row?.lastDelivery;
                  return sample.scheduleReceipt ?? null;
                },
                { timeout: 5_000 },
              )
              .not.toBeNull();
            const inbox = agent.session
              .snapshotEvents()
              .flatMap((event) =>
                event.type === 'agent/inbox/spliced' ? event.data.inserted : [],
              );
            const delivered = inbox.find(
              (message) => message.id === sample.scheduleReceipt!.messageId,
            );
            if (!delivered || String(delivered.source.kind) !== 'schedule')
              throw Error('Missing native schedule inbox message');
            notice = delivered;
            const proof = readScheduledMessage(delivered);
            if (!proof) throw Error('Missing native schedule proof');
            scheduledProof = [proof];
            await guest.readDispatch(binding.nativeSessionId, signal, false);
            markAccepted.resolve();
            await agent.whenIdle();
            const [adopted] = await tasks.readActiveAttempts(entry.host);
            if (!adopted || adopted.requestId !== delivered.id)
              throw Error('A5 did not adopt the native schedule delivery');
            const cursor = agent.session
              .snapshotEvents()
              .find(
                (event) =>
                  event.type === 'agent/inbox/spliced' &&
                  event.data.inserted.some(({ id }) => id === delivered.id),
              )?.seq;
            if (cursor === undefined)
              throw Error('Missing adopted schedule cursor');
            expect(
              await tasks.terminal(
                entry.host,
                adopted,
                'succeeded',
                proof.digest,
                {
                  receiptId: proof.digest,
                  messageId: delivered.id,
                  cursor,
                },
              ),
            ).toBe(true);
          }
          const started =
            path === 'schedule' ? undefined : await startTask(path, notice);
          const task = started?.task;
          const leading = started?.leading;
          if (task) {
            const accepted = await accept(task.id, notice.id);
            taskClaim = accepted.armed;
            if (path === 'team')
              await guest.readDispatch(binding.nativeSessionId, signal, false);
            agent.send(notice, 'next-turn', true);
            await agent.whenIdle();
            expect(
              await tasks.terminal(
                entry.host,
                accepted.armed,
                'succeeded',
                accepted.receipt.receiptId,
                accepted.receipt,
              ),
            ).toBe(true);
          }
          await serving;
          if (leading && !task) throw Error('Missing Team member task');
          if (leading && task) {
            await traced`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
              values (${task.id},${entry.host.organizationId},${binding.workspaceId},${binding.personId},'succeeded','{}')`;
            await traced`update allrice_runs set state='succeeded' where id=${leading.armed.id}`;
            expect(
              await tasks.terminal(
                entry.host,
                leading.armed,
                'succeeded',
                leading.receipt.receiptId,
                leading.receipt,
              ),
            ).toBe(true);
            const [delivery] = await readDEntryTeamReturns(
              traced,
              entry.host,
              leading.armed.id,
            );
            if (!delivery) throw Error('Missing original Team return');
            const returned = await tasks.enqueueTeamReturn(
              entry.host,
              delivery,
              teamReturnInstruction +
                '\n' +
                JSON.stringify({
                  originatingRunId: leading.armed.id,
                  reports: [
                    {
                      delegationId: task.id,
                      employee: '委派同事',
                      status: 'succeeded',
                      task: '整理今日交付',
                      result: '已核对今日交付',
                    },
                  ],
                }),
              teamGrant,
              [task.id],
              async () => true,
              signal,
            );
            const reserved = await tasks.reserve(entry.host);
            if (!reserved || reserved.id !== returned.id)
              throw Error('Missing Team return reservation');
            const armed = await tasks.arm(entry.host, reserved, 'dispatch');
            if (!armed?.attempt) throw Error('Missing Team return dispatch');
            const prepared = await prepareAccountTeamReturn(
              (work) =>
                traced.begin((tx) => work(signal, tx)) as ReturnType<
                  typeof work
                >,
              entry.host,
              issuer,
              armed,
              async () => ({ enabled: true, revision: 1 }),
            );
            if (!prepared) throw Error('Missing sealed Team report');
            await traced.begin((tx) => prepared.assertBeforeOffer(tx, signal));
            expect(
              readAccountTeamReturnModelText({
                ...armed,
                input: {
                  ...armed.input,
                  teamReturnDisclosedMemberIds: prepared.history.memberIds,
                },
              }),
            ).toContain('已核对今日交付');
            const messageId = randomUUID();
            const receipt = { receiptId: messageId, messageId, cursor: 1 };
            expect(await tasks.accepted(entry.host, armed, receipt)).toBe(true);
            expect(
              await tasks.terminal(
                entry.host,
                armed,
                'succeeded',
                messageId,
                receipt,
              ),
            ).toBe(true);
          }
          if (failures.length) throw failures[0];
          expect(agent.session.snapshotEvents().at(-1)).toMatchObject({
            type: 'turn/end',
            data: { reason: { kind: 'completed' } },
          });
          expect(sample.model).toHaveLength(1);
          expect(sample.references).toHaveLength(1);
          expect(sample.rpc.length).toBeGreaterThan(1);
          expect(sample.sql.length).toBeGreaterThan(0);
          const brandSql = expect.stringMatching(
            /allrice_(?:employee_module_bindings|brand_media_)/u,
          );
          if (brandInput) expect(sample.sql).toContainEqual(brandSql);
          else expect(sample.sql).not.toContainEqual(brandSql);
          if (path === 'memory') {
            const output = JSON.stringify(sample.model);
            expect(output).toContain(toolDefinitions[1]!.description);
          }
          return sample;
        } finally {
          markAccepted.resolve();
          recording = undefined;
          await native.fiber.dispose();
          await rm(local, { recursive: true, force: true });
        }
      }

      const identity = {
        organizationId: binding.organizationId,
        personId: binding.personId,
        workspaceId: binding.workspaceId,
        employeeInstanceId: binding.employeeInstanceId,
        employeeRevision: binding.preset.employeeRevision,
        employeeVersionId: binding.preset.employeeVersionId,
        threadId: binding.threadId,
      };
      const target = {
        workspaceId: binding.workspaceId,
        instanceId: binding.employeeInstanceId,
        release: brandMediaRelease,
      };
      const readGrant = () =>
        db.begin((sql) => readAccountBrandMediaGrant(sql, binding));
      const baseline = new Map<Path, Capture>();
      const compare = async (mode: string, registered: boolean) => {
        for (const path of paths) {
          const observed = await measure(path, registered);
          const previous = baseline.get(path);
          if (previous) {
            expect(
              comparableModel(observed),
              `outbound Prompt and tool definitions: ${mode}/${path}`,
            ).toEqual(comparableModel(previous));
            expect(
              observed.sql.toSorted(),
              `SQL fingerprints and count: ${mode}/${path}`,
            ).toEqual(previous.sql.toSorted());
            expect(
              observed.references,
              `model reference selection: ${mode}/${path}`,
            ).toEqual(previous.references);
            expect(observed.rpc, `business RPC: ${mode}/${path}`).toEqual(
              previous.rpc,
            );
          } else baseline.set(path, observed);
          console.info('[U5-C] native differential', {
            mode,
            path,
            modelRequests: observed.model.length,
            modelFingerprint: createHash('sha256')
              .update(JSON.stringify(comparableModel(observed)))
              .digest('hex'),
            toolCount: observed.model[0]?.tools?.length ?? 0,
            sqlCount: observed.sql.length,
            sqlFingerprint: createHash('sha256')
              .update(JSON.stringify(observed.sql.toSorted()))
              .digest('hex'),
            businessRpcs: observed.rpc.length,
          });
        }
      };

      expect(await readGrant()).toBeNull();
      await compare('closed', false);
      const installed = await addEmployeeInstanceModule(
        caller,
        {
          ...target,
          requestId: randomUUID(),
        },
        db,
        { identity, signal },
      );
      const enabled = (revision: number, allowed: boolean) =>
        setEmployeeInstanceModuleEnabled(
          caller,
          {
            ...target,
            requestId: randomUUID(),
            expectedRevision: revision,
            enabled: allowed,
          },
          { identity, signal },
          db,
        );
      const revoked = await enabled(installed.binding.revision, false);
      expect(await readGrant()).toBeNull();
      await compare('revoked', true);
      try {
        await enabled(revoked.binding.revision, true);
        expect(await readGrant()).toMatch(/^sha256:[a-f0-9]{64}$/u);
        await compare('enabled', true);
        const selected = await measure(
          'memory',
          true,
          createUserMessage({
            source: { kind: 'user' },
            content: [
              {
                type: 'text',
                text: `${brandMediaConversationSelector}\n请读取当前品牌选题。`,
              },
            ],
          }),
        );
        expect(selected.model[0]?.tools?.map(({ name }) => name)).toEqual(
          expect.arrayContaining([
            accountBrandMediaDescriptor.readTool.name,
            'mcp__allrice__memory_read',
            'mcp__allrice__memory_remember',
          ]),
        );
        expect(selected.references).toEqual([
          expect.objectContaining({ brandMediaGrant: await readGrant() }),
        ]);
      } finally {
        await db`delete from allrice_employee_module_bindings where instance_id=${binding.employeeInstanceId}
          and module_id=${brandMediaRelease.moduleId}`;
      }
    } finally {
      replace.mockRestore();
      server.closeAllConnections();
      if (server.listening)
        await new Promise<void>((done, reject) =>
          server.close((error) => (error ? reject(error) : done())),
        );
      await traced.end();
    }
  }

  async function checkWarmedProofs(testSignal: AbortSignal) {
    const fixture = await createRuntimeFixtureDatabase({
      ownDatabase: true,
      ownSchemaOnly: true,
      signal: testSignal,
    });
    const { db } = fixture;
    const endpoint = new URL(fixture.databaseUrl!);
    let opened = 0;
    let closed = 0;
    const clients = new Set<Socket>();
    const backendClients = new Map<number, Socket>();
    const proxy = createTcpServer((client) => {
      clients.add(client);
      opened++;
      const upstream = createConnection(
        Number(endpoint.port || 5432),
        endpoint.hostname,
      );
      let backendPid: number | undefined;
      let startupFrames: Buffer = Buffer.alloc(0);
      const identifyBackend = (chunk: Buffer) => {
        startupFrames = Buffer.concat([startupFrames, chunk]);
        while (startupFrames.length >= 5) {
          const length = startupFrames.readUInt32BE(1) + 1;
          if (length < 5 || startupFrames.length < length) return;
          // BackendKeyData identifies the exact socket even through a
          // forwarded PostgreSQL port. Retain only the backend PID.
          if (startupFrames[0] === 0x4b && length >= 9) {
            backendPid = startupFrames.readInt32BE(5);
            backendClients.set(backendPid, client);
            startupFrames = Buffer.alloc(0);
            upstream.off('data', identifyBackend);
            return;
          }
          startupFrames = startupFrames.subarray(length);
        }
      };
      upstream.on('data', identifyBackend);
      const disconnect = () => {
        client.destroy();
        upstream.destroy();
      };
      client.on('error', disconnect);
      upstream.on('error', disconnect);
      client.once('close', () => {
        clients.delete(client);
        closed++;
        upstream.destroy();
      });
      upstream.once('close', () => {
        if (backendPid !== undefined) backendClients.delete(backendPid);
        client.destroy();
      });
      client.pipe(upstream).pipe(client);
    });
    try {
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      const url = new URL(endpoint);
      url.hostname = '127.0.0.1';
      url.port = String((proxy.address() as AddressInfo).port);
      vi.stubEnv('DATABASE_URL', url.href);
      vi.stubEnv('ALLRICE_DSH_NATIVE_ARTIFACT_ID', 'sha256:' + 'a'.repeat(64));
      const trusted = database.getDatabase();
      const { context: principal, task } = await runFixture(db);
      const workspaceId = task.scope.workspaceId;
      const login = await createSession(principal.actor.id);
      const context = await authenticateSession(login.token, {
        organizationId: principal.organizationId,
        workspaceId,
      });
      if (!context) throw Error('Missing fixture login');
      await db`insert into allrice_settings(scope_type,key,value)
        values ('system',${dEntryReleasePolicyKey},${db.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: [
            {
              organizationId: context.organizationId,
              personId: context.actor.id,
            },
          ],
        })})`;
      const employee = await createEmployeeInstance(context, {
        workspaceId,
        expectedOwnerId: context.actor.id,
        requestId: randomUUID(),
        profile: { name: 'Workbench read fixture' },
      });
      const issuerEmployee = await createEmployeeInstance(context, {
        workspaceId,
        expectedOwnerId: context.actor.id,
        requestId: randomUUID(),
        profile: { name: '差分验证委派员工' },
      });
      const employeeInstanceId = employee.id;
      const thread = await createChatSession(
        context,
        {
          workspaceId,
          employeeInstanceId,
          title: 'Workbench read fixture',
        },
        { executionGeneration: '4.0' },
      );
      const vmStore = new AccountUpgradeVmStore(() =>
        openAccountPhysicalSql(trusted),
      );
      const h = harness(vmStore);
      h.advance(Date.now() - h.now().getTime());
      const { binding } = await running(
        h,
        vmContext(context.organizationId, context.actor.id),
      );
      const cutover = createDEntryCutoverGateStore(db);
      const plan = {
        cutoverId: randomUUID(),
        generation: '41',
        fence: randomUUID(),
        plan: 'a'.repeat(64),
      };
      const activation = 'b'.repeat(64);
      await cutover.freeze(plan);
      await cutover.openOnce(plan, activation, async () => activation);
      const accounts = createDEntryAccountHostStore(trusted, undefined, {
        requireCutover: true,
      });
      const { record } = await accounts.reserve(binding);
      const host = record.key;
      const jobId = randomUUID();
      await accounts.registerJob(host, jobId);
      await accounts.publishReady(host);
      const selection = {
        workspaceId,
        employeeInstanceId,
        threadId: thread.id,
      };
      const root = {
        ...selection,
        organizationId: host.organizationId,
        personId: host.personId,
        vmId: host.vmId,
        nativeWorkspaceId: randomUUID(),
        nativeSessionId: randomUUID(),
      };
      const version = employee.source.employeeVersionId;
      const preset = dEntryEmployeeAgentPresetId(
        employeeInstanceId,
        employee.revision,
        version,
      );
      await db.begin(async (tx) => {
        await tx`insert into allrice_d_entry_employee_presets
          (id,organization_id,workspace_id,person_id,employee_instance_id,
            employee_revision,employee_version_id,instructions)
          values (${preset},${host.organizationId},${workspaceId},${host.personId},
            ${employeeInstanceId},${employee.revision},${version},'fixture')`;
        await tx`insert into allrice_d_entry_employee_root_claims
          (thread_id,operation_id,vm_id,native_workspace_id,preset_id)
          values (${thread.id},${randomUUID()},${host.vmId},${root.nativeWorkspaceId},${preset})`;
        await tx`insert into allrice_d_entry_employee_sessions
          (vm_id,native_session_id,organization_id,workspace_id,person_id,
            employee_instance_id,thread_id,native_workspace_id,cwd,preset_id)
          values (${host.vmId},${root.nativeSessionId},${host.organizationId},
            ${workspaceId},${host.personId},${employeeInstanceId},${thread.id},
            ${root.nativeWorkspaceId},${'/work/employees/' + employeeInstanceId},${preset})`;
      });

      const readers = createAccountUpgradeReaders(trusted, vmStore, accounts);
      const stop = new AbortController();
      const ownerRevoked = new AbortController();
      const ownerJobExited = new AbortController();
      const signal = AbortSignal.any([stop.signal, testSignal]);
      const unexpected = async () => {
        throw Error('Unexpected Guest operation');
      };
      const job = {
        binding: host,
        jobId,
        wait: unexpected,
        cancelAndWait: unexpected,
      };
      const owner = {
        revoked: ownerRevoked.signal,
        jobExited: ownerJobExited.signal,
        async readAccountControl(_secret, body, assertCurrent, active) {
          const envelope = JSON.parse(body);
          expect(envelope).toMatchObject({
            generation: host.generation,
          });
          if (envelope.command === 'ant-busy') {
            expect(envelope.args).toEqual({});
            await assertCurrent(active);
            await assertCurrent(active);
            return {
              value: { busy: false, revision: 1, metadataPending: true },
            };
          }
          expect([
            'read-title',
            'read-inbox',
            'recover-delegation-inbox',
          ]).toContain(envelope.command);
          await assertCurrent(active);
          await assertCurrent(active);
          return { value: 'Current title' };
        },
        async readNativeActivity(assertCurrent, active) {
          await assertCurrent(active);
          await assertCurrent(active);
          return { complete: true, work: new Set(['subagent'] as const) };
        },
      } satisfies Pick<
        NonNullable<Entry['owner']>,
        'revoked' | 'jobExited' | 'readAccountControl' | 'readNativeActivity'
      > as unknown as NonNullable<Entry['owner']>;
      const entry: Entry = {
        host,
        stop,
        secret: 'a'.repeat(64),
        launch: {} as Entry['launch'],
        web: {} as Entry['web'],
        profiles: new Map(),
        job,
        owner,
      };
      const entries = new Map([[host.personId, entry]]);
      const uploads: AccountHostUploads = new Map();
      const input: AccountHostInput = {
        native: { openAccountWebGuest: unexpected },
        vmStore: readers.vm,
        store: readers.account,
        lifetime: signal,
        readEgress: unexpected,
        configuration: {
          publicOrigin: 'http://localhost',
          cliPath: '/test/dsh',
          startupTimeoutMs: 1_000,
          cleanupTimeoutMs: 1_000,
          terminalEnabled: false,
          nativeMemoryEnabled: false,
        },
        prepareGuestModelAdapter: unexpected,
      };
      const native = createAccountHostNative(input, entries);
      const inbox = createAccountHostInbox(input, entries, native);
      const guest = inbox.guestControl(entry, job, owner);
      entry.guest = guest;
      const taskRuntime = vi.fn(inbox.taskRuntime);
      const { control, currentModel } = createAccountHostLifecycle(
        input,
        entries,
        uploads,
        native,
        { ...inbox, taskRuntime },
      );
      const openDocument = createAccountHostDocument(
        input,
        { entries, uploads },
        native,
        // This read fixture does not dispatch tasks or start a PG LISTEN feed.
        {
          taskRuntime: () =>
            ({ prompt: unexpected }) as unknown as ReturnType<
              typeof inbox.taskRuntime
            >,
        },
        control,
      );
      const assembly = createStageAAccountRuntime({
        native: {
          attestAccountGuest: unexpected,
          launchPreparedAccountGuest: unexpected,
          inspectAccountGuestJob: unexpected,
        },
        vmStore,
        disk: { inspect: unexpected },
        resolveLaunchProfile: () => {
          throw Error('Unexpected launch profile');
        },
        memoryGuestPlan: unexpected,
        control,
        lifetime: signal,
        accountStore: readers.account,
        requireCutover: true,
      });

      const current = createProductionPersonVmAuthority(signal);
      const workbench = createStageAAccountWorkbenchOwner({
        lifetime: signal,
        runtime: {
          ...assembly,
          service: new PersonVmService({
            ...h.options,
            authority: current.authority,
          }),
          openWorkbenchRoot: async () => root,
        },
        async openCarrier(args) {
          const document = await openDocument(args);
          return {
            host,
            jobId,
            revoked: ownerRevoked.signal,
            profile: {
              manifestSha256: 'a'.repeat(64),
              graph: {
                rev: 'fixture',
                release: { version: '0.2.1-rc.2' },
                entries: [],
                batches: [],
              },
              injections: [],
            },
            assertCurrent: document.assertCurrent,
            task: document.task,
            bundle: unexpected,
            mux: unexpected,
            rpc: unexpected,
            async close() {},
          };
        },
      });
      try {
        const boot = await workbench.bootstrap(context, selection, signal);
        const document = await workbench.lookup(boot.accountId);
        if (!document) throw Error('Missing workbench document');
        // This proof remains attached during the serial SQL cancellation
        // probes, just as it would with an open workbench socket.
        document.setConnected?.(true);
        const nativeDocument = await openDocument({
          host,
          jobId,
          context,
          workspaceId,
          signal,
        });
        const checkDocument = (active: AbortSignal) =>
          document.assertCurrent(context, active);
        const checkControl = (active: AbortSignal) =>
          assembly.runningControl(host, active, { host, jobId });
        const checkDefaultProof = (active: AbortSignal) =>
          native.call(
            entry,
            'read-title',
            { id: root.nativeSessionId },
            active,
            owner,
          );
        const readOrdinaryVm = (active: AbortSignal) =>
          vmStore.read(host.personId, active);
        await checkDocument(signal);
        expect(await checkControl(signal)).toBe(guest);
        expect(await assembly.runningControl(host, signal)).toBe(guest);

        const samples = 20;
        const warmed = opened;
        for (let i = 0; i < samples; i++) {
          await openDocument({ host, jobId, context, workspaceId, signal });
          await checkDocument(signal);
        }
        const documentNewTcp = opened - warmed;
        const beforeControl = opened;
        for (let i = 0; i < samples; i++)
          expect(await checkControl(signal)).toBe(guest);
        const controlNewTcp = opened - beforeControl;
        const beforeDefaultProof = opened;
        for (let i = 0; i < samples; i++)
          expect(await checkDefaultProof(signal)).toBe('Current title');
        const defaultProofNewTcp = opened - beforeDefaultProof;
        const beforeOrdinaryVm = opened;
        for (let i = 0; i < samples; i++) {
          expect(await readOrdinaryVm(signal)).toMatchObject(binding);
          expect(await vmStore.read(host.personId)).toMatchObject(binding);
          expect(await assembly.runningControl(host, signal)).toBe(guest);
        }
        const ordinaryVmNewTcp = opened - beforeOrdinaryVm;
        expect({
          documentNewTcp,
          controlNewTcp,
          defaultProofNewTcp,
          ordinaryVmNewTcp,
        }).toEqual({
          documentNewTcp: 0,
          controlNewTcp: 0,
          defaultProofNewTcp: 0,
          ordinaryVmNewTcp: 0,
        });

        // One snapshot supplies the VM and the Host phase for this observation.
        entry.model = {
          key: host,
          guest: owner,
          sessions: guest.sessions,
        } as unknown as NonNullable<Entry['model']>;
        entry.tasks = { revoked: signal } as NonNullable<Entry['tasks']>;
        const originalHostRead = readers.account.read;
        const vmReads = vi.spyOn(readers.vm, 'read');
        const hostReads = vi.spyOn(readers.account, 'read');
        try {
          const beforeModelProof = opened;
          await expect(currentModel(host, signal)).resolves.toMatchObject({
            key: host,
            guest: owner,
          });
          expect(opened - beforeModelProof).toBe(0);
          expect(vmReads).toHaveBeenCalledOnce();
          expect(hostReads).toHaveBeenCalledOnce();
          expect(taskRuntime).toHaveBeenCalledOnce();

          const observed = deferred();
          const resume = deferred();
          hostReads.mockImplementationOnce(async (...args) => {
            const row = await originalHostRead(...args);
            observed.resolve();
            await resume.promise;
            return row;
          });
          const checking = currentModel(host, signal).catch(
            (error: unknown) => error,
          );
          try {
            await Promise.race([
              observed.promise,
              checking.then((cause) => {
                throw Error(
                  'Model proof settled before its first Host observation',
                  { cause },
                );
              }),
            ]);
            await vmStore.withLease(
              host.personId,
              { now: () => new Date(), ttlMs: 5_000 },
              async () => {
                resume.resolve();
                await expect(checking).resolves.toMatchObject({
                  key: host,
                  guest: owner,
                });
                await expect(currentModel(host, signal)).rejects.toBeInstanceOf(
                  AccountAuthorityLeaseBusy,
                );
                expect(taskRuntime).toHaveBeenCalledTimes(2);
              },
            );
          } finally {
            resume.resolve();
            await checking;
          }
        } finally {
          vmReads.mockRestore();
          hostReads.mockRestore();
          entry.model = undefined;
          entry.tasks = undefined;
        }

        const reverse = createAccountHostReverseService(
          entries,
          native,
          createAccountHostCapabilityHandler(
            input,
            { entries, uploads },
            native,
            unexpected,
          ),
        );
        const egress = createProductionEgressAuthority({
          startup: {
            catalog() {
              throw Error('Unexpected employee catalog access');
            },
          },
          modelAuthority: { assertCall: unexpected },
          modelRoute: () => false,
          accountHost: true,
          lifetime: signal,
        });
        const service = bindProductionAccountControl(reverse, current, egress);
        const guestRead = async (
          command:
            | 'read-session'
            | 'read-model'
            | 'read-turn-prep'
            | 'read-turn-dispatch'
            | 'read-brand-media-grant',
          active: AbortSignal,
          beforeDispatch?: () => Promise<unknown>,
          status = 200,
          model = false,
          vocational: boolean | 'projection' = false,
          peers?: readonly string[],
        ): Promise<unknown> => {
          const request = new IncomingMessage(new Socket());
          request.headers = { 'x-allrice-account-control': entry.secret };
          request.push(
            JSON.stringify({
              command,
              generation: host.generation,
              args: {
                id: root.nativeSessionId,
                ...(command === 'read-turn-prep' && {
                  brandMedia: true,
                  model,
                }),
                ...(command === 'read-turn-dispatch' && { model }),
                ...(command === 'read-session' && vocational && { vocational }),
                ...(command === 'read-session' && peers && { peers }),
              },
            }),
          );
          request.push(null);
          const reply = new ServerResponse(request);
          const body = vi.spyOn(reply, 'end');
          const headers = vi.spyOn(reply, 'writeHead');
          try {
            const authorization = await service.resolve!(request, host, active);
            try {
              await current.authority.authorize(
                authorization.context,
                'read',
                active,
              );
              await egress.authority.allow(
                authorization.context,
                host,
                service.id,
                active,
              );
              await beforeDispatch?.();
              await authorization.dispatch(reply, active);
            } finally {
              await authorization.close?.();
            }
            expect(reply.statusCode).toBe(status);
            expect(body).toHaveBeenCalledOnce();
            if (command === 'read-session' && status === 200)
              expect(headers).toHaveBeenCalledWith(
                200,
                expect.objectContaining({
                  [accountTurnProtocolHeader]: '1',
                }),
              );
            if (status === 503 && model) {
              const responseHeaders = headers.mock.calls[0]?.[1] as HeadersInit;
              expect(responseHeaders).toMatchObject({
                [accountModelReadFailureHeader]: 'timeout',
              });
              throw accountModelResponseError(
                new Response(null, { status, headers: responseHeaders }),
              );
            }
            return status === 200
              ? JSON.parse(String(body.mock.calls[0]?.[0]))
              : status;
          } finally {
            body.mockRestore();
            headers.mockRestore();
            request.socket.destroy();
          }
        };
        const readSession = async (active: AbortSignal) => {
          expect(await guestRead('read-session', active)).toMatchObject({
            binding: root,
            peerEmployeeIds: [],
          });
        };
        await readSession(signal);
        const beforeSession = opened;
        for (let i = 0; i < 5; i++) await readSession(signal);
        expect(opened - beforeSession).toBe(0);

        const readModel = (active: AbortSignal) =>
          guestRead('read-model', active);
        await expect(readModel(signal)).resolves.toBeNull();
        const beforeModel = opened;
        for (let i = 0; i < 5; i++)
          await expect(readModel(signal)).resolves.toBeNull();
        expect(opened - beforeModel).toBe(0);
        const offlineBrand = vi.spyOn(
          accountBrandMediaGrants,
          'readGuestBrandMediaGrant',
        );
        try {
          await expect(
            guestRead('read-turn-prep', signal),
          ).resolves.toMatchObject({
            sessionBinding: { binding: root, vocational: [] },
            brandMediaGrant: null,
            modelRoute: null,
          });
          expect(offlineBrand).not.toHaveBeenCalled();
        } finally {
          offlineBrand.mockRestore();
        }
        await expect(
          guestRead('read-turn-dispatch', signal),
        ).resolves.toMatchObject({
          sessionBinding: { binding: root },
          modelRoute: null,
        });
        const saturated = vi.spyOn(accountSessions, 'currentOrigin');
        saturated.mockRejectedValueOnce(
          Object.assign(Error('DATABASE_SHORT_READ_POOL_BUSY'), {
            code: '53300',
          }),
        );
        try {
          await expect(
            guestRead('read-turn-prep', signal),
          ).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
        } finally {
          saturated.mockRestore();
        }
        try {
          await expect(
            guestRead(
              'read-turn-dispatch',
              signal,
              () => db`
              update allrice_chat_sessions set archived_at=now() where id=${thread.id}`,
            ),
          ).rejects.toMatchObject({ code: 'DENIED' });
        } finally {
          await db`update allrice_chat_sessions set archived_at=null where id=${thread.id}`;
        }

        const setJob = (id: string) =>
          db`update allrice_d_entry_account_hosts set job_id=${id}
            where person_id=${host.personId} and generation=${host.generation}`;
        try {
          await expect(
            guestRead('read-turn-dispatch', signal, () => setJob(randomUUID())),
          ).rejects.toMatchObject({ code: 'DENIED' });
        } finally {
          await setJob(jobId);
        }

        try {
          await expect(
            guestRead(
              'read-model',
              signal,
              () => db`
              update allrice_chat_sessions set archived_at=now() where id=${thread.id}`,
            ),
          ).rejects.toMatchObject({ code: 'authorization_denied' });
        } finally {
          await db`update allrice_chat_sessions set archived_at=null where id=${thread.id}`;
        }

        const underReadLock = async (
          check: (
            blocked: () => Promise<readonly { pid: number; started: string }[]>,
            release: () => void,
          ) => Promise<void>,
          relation = 'person_virtual_machines',
          row?: { key: string; value: string },
        ) => {
          const locked = deferred<number>();
          const release = deferred();
          const blocker = db.begin(async (tx) => {
            if (row)
              await tx`select 1 from ${tx(relation)}
                where ${tx(row.key)}=${row.value} for update`;
            else await tx`lock table ${tx(relation)} in access exclusive mode`;
            const [backend] = await tx<
              { pid: number }[]
            >`select pg_backend_pid() as pid`;
            locked.resolve(backend!.pid);
            await release.promise;
          });
          void blocker.catch(locked.reject);
          try {
            const blockerPid = await locked.promise;
            await check(
              () => db<{ pid: number; started: string }[]>`
                select pid, backend_start::text as started from pg_stat_activity
                where ${blockerPid}::int=any(pg_blocking_pids(pid))`,
              () => release.resolve(),
            );
          } finally {
            release.resolve();
            await blocker;
          }
        };
        const blockedBackend = (
          blocked: () => Promise<readonly { pid: number; started: string }[]>,
          label: string,
        ) =>
          vi.waitFor(
            async () => {
              const waiting = await blocked();
              expect(waiting, label).toHaveLength(1);
              const backend = waiting[0]!;
              const socket = backendClients.get(backend.pid);
              expect(socket, label).toBeDefined();
              return { ...backend, socket: socket! };
            },
            { interval: 10 },
          );

        const expectJoined = (
          backend: Awaited<ReturnType<typeof blockedBackend>>,
        ) =>
          vi.waitFor(async () => {
            expect(backend.socket.closed).toBe(true);
            expect(
              await db`select pid from pg_stat_activity
              where pid=${backend.pid} and backend_start::text=${backend.started}`,
            ).toHaveLength(0);
          });
        await underReadLock(
          async (blocked, release) => {
            const reading = guestRead('read-turn-dispatch', signal);
            void reading.catch(() => {});
            try {
              await blockedBackend(blocked, 'employee publication row');
              release();
              await expect(reading).resolves.toMatchObject({
                sessionBinding: { binding: root },
              });
            } finally {
              release();
              await reading.catch(() => {});
            }
          },
          'allrice_employee_instances',
          { key: 'id', value: root.employeeInstanceId },
        );
        await underReadLock(
          async (blocked, release) => {
            const reading = guestRead(
              'read-turn-dispatch',
              AbortSignal.timeout(4_000),
            );
            const settled = vi.fn();
            void reading.then(settled, settled);
            try {
              await blockedBackend(blocked, 'binding publication');
              // The first short transaction times out before this row is
              // released. A binding-only read must continue waiting.
              await delay(750);
              expect(settled).not.toHaveBeenCalled();
              release();
              await expect(reading).resolves.toMatchObject({
                sessionBinding: { binding: root },
              });
            } finally {
              release();
              await reading.catch(() => {});
            }
          },
          'allrice_employee_instances',
          { key: 'id', value: root.employeeInstanceId },
        );
        // The host writer in a Goal command can hold this row until the
        // Guest's legacy session read has completed.
        await underReadLock(
          async () => {
            await expect(
              guestRead('read-session', AbortSignal.timeout(1_000)),
            ).resolves.toMatchObject({ binding: root });
          },
          'allrice_d_entry_account_hosts',
          { key: 'person_id', value: host.personId },
        );
        await underReadLock(
          async (blocked, release) => {
            const reading = guestRead('read-turn-dispatch', signal);
            void reading.catch(() => {});
            try {
              await blockedBackend(blocked, 'Host row before turn publication');
              await db`update allrice_chat_sessions set archived_at=now() where id=${thread.id}`;
              release();
              await expect(reading).rejects.toMatchObject({ code: 'DENIED' });
            } finally {
              release();
              await reading.catch(() => {});
              await db`update allrice_chat_sessions set archived_at=null where id=${thread.id}`;
            }
          },
          'allrice_d_entry_account_hosts',
          { key: 'person_id', value: host.personId },
        );
        await underReadLock(
          async (blocked, release) => {
            const reading = guestRead('read-turn-dispatch', signal);
            void reading.catch(() => {});
            const changing = deferred<number>();
            let changingJob: Promise<unknown> | undefined;
            try {
              const publication = await blockedBackend(
                blocked,
                'A2 row during turn publication',
              );
              changingJob = db.begin(async (tx) => {
                const [row] = await tx<
                  { pid: number }[]
                >`select pg_backend_pid() as pid`;
                changing.resolve(row!.pid);
                await tx`update allrice_d_entry_account_hosts set job_id=${randomUUID()}
                where person_id=${host.personId}`;
              });
              void changingJob.catch(changing.reject);
              const writer = await changing.promise;
              await vi.waitFor(
                async () => {
                  const [row] = await db<
                    { blockers: number[] }[]
                  >`select pg_blocking_pids(${writer}::int) as blockers`;
                  expect(row?.blockers).toContain(publication.pid);
                },
                { interval: 10, timeout: 300 },
              );
              release();
              await expect(reading).resolves.toMatchObject({
                sessionBinding: { binding: root },
              });
            } finally {
              release();
              await reading.catch(() => {});
              await changingJob?.catch(() => {});
              await setJob(jobId);
            }
          },
          'allrice_chat_sessions',
          { key: 'id', value: thread.id },
        );
        for (const relation of [
          'person_virtual_machines',
          'allrice_chat_sessions',
          'allrice_d_entry_a2_revocation_freezes',
        ]) {
          const caller = new AbortController();
          const cancelled = Error('Guest session read cancelled during SQL');
          await underReadLock(async (blocked) => {
            if (relation !== 'person_virtual_machines') {
              await expect(
                guestRead('read-turn-dispatch', AbortSignal.timeout(1_000)),
              ).resolves.toEqual({ status: 'binding_pending' });
              expect(await blocked()).toHaveLength(0);
            }
            if (relation === 'allrice_chat_sessions') {
              try {
                await expect(
                  guestRead('read-turn-dispatch', signal, () =>
                    setJob(randomUUID()),
                  ),
                ).rejects.toMatchObject({ code: 'DENIED' });
              } finally {
                await setJob(jobId);
              }
            }
            const pendingSession = readSession(caller.signal).catch(
              (error: unknown) => error,
            );
            try {
              const backend = await blockedBackend(blocked, relation);
              caller.abort(cancelled);
              await expect(pendingSession).resolves.toBe(cancelled);
              await expectJoined(backend);
            } finally {
              caller.abort();
              await pendingSession;
            }
          }, relation);
        }

        const turnOrigin = await accountSessions.currentOrigin(
          entry,
          root.nativeSessionId,
          signal,
        );
        if (!turnOrigin)
          throw Error('Missing bound root for cancellation checks');
        await checkBrandNonInterference(
          trusted,
          entry,
          turnOrigin.binding,
          issuerEmployee.id,
          context,
          (active, transaction) =>
            native.assertExact(entry, active, true, jobId, {
              shortRead: true,
              transaction,
            }),
          signal,
        );
        const previousAdapter = entry.adapter;
        entry.adapter = {
          origin: 'http://127.0.0.1',
          capability: 'fixture',
          provider: 'openai-codex',
          model: 'gpt-6.2-sol',
          modelInfo: {
            provider: 'openai-codex',
            id: 'gpt-6.2-sol',
            name: 'gpt-6.2-sol',
          },
          accountModelSelection: { connectionId: randomUUID() },
          vocationalTools: [
            {
              ref: 'skill.author',
              name: 'fixture_author',
              version: '1',
              description: 'Fixture author',
              parameters: {},
            },
          ],
        };
        try {
          // Verify the reverse-control port against the actual current A4 row.
          async function seedTurn(
            source: Record<string, Record<string, never>>,
          ) {
            const id = randomUUID();
            await db.begin(async (tx) => {
              await tx`insert into allrice_d_entry_task_quotas (person_id) values (${host.personId})
                on conflict (person_id) do nothing`;
              await tx`insert into allrice_d_entry_task_queue
                (id,position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,
                 thread_id,vm_id,native_session_id,source,request_id,login_session_id,input,state,
                 claim_id,claim_instance_id,claim_epoch,claim_generation,
                 native_attempt_id,native_operation,native_instance_id,native_epoch,native_generation)
                values (${id},1000,1000,${host.personId},${host.organizationId},${workspaceId},${employeeInstanceId},
                  ${thread.id},${host.vmId},${root.nativeSessionId},'prompt',${id},${login.id},${tx.json(source)},'dispatching',
                  ${id},${host.instanceId},${host.leaseEpoch},${host.generation},
                  ${id},'dispatch',${host.instanceId},${host.leaseEpoch},${host.generation})`;
            });
            return () =>
              db`delete from allrice_d_entry_task_queue where id=${id}`;
          }
          for (const pageAction of [false, true]) {
            const removeTurn = await seedTurn(
              pageAction ? { brandMediaAi: {} } : {},
            );
            const brand = vi.spyOn(
              accountBrandMediaGrants,
              'readGuestBrandMediaGrant',
            );
            const catalog = vi
              .spyOn(accountSessions, 'prepareAccountGuestVocationalRead')
              .mockResolvedValueOnce(async () => ({
                read: async () => Buffer.alloc(0),
                managedNames: new Set<string>(),
                skills: [],
              }));
            try {
              await expect(
                guestRead('read-turn-prep', AbortSignal.timeout(3_000)),
              ).resolves.toMatchObject({
                sessionBinding: { binding: root, vocational: [] },
                brandMediaGrant: pageAction
                  ? { aiRoot: true, grant: null }
                  : null,
              });
              expect(brand).toHaveBeenCalledTimes(pageAction ? 1 : 0);
              expect(catalog).toHaveBeenCalledTimes(pageAction ? 0 : 1);
            } finally {
              brand.mockRestore();
              catalog.mockRestore();
              await removeTurn();
            }
          }
          const catalog = deferred();
          const catalogRead = vi
            .spyOn(accountSessions, 'prepareAccountGuestVocationalRead')
            .mockImplementationOnce(async (_adapter, active) => {
              await catalog.promise;
              active.throwIfAborted();
              throw Error('Expected the optional catalog deadline');
            });
          try {
            const prep = await guestRead(
              'read-turn-prep',
              AbortSignal.timeout(3_000),
              undefined,
              200,
              true,
            );
            expect(prep).toMatchObject({
              sessionBinding: { binding: root },
              modelRoute: null,
            });
            expect(prep).not.toHaveProperty('sessionBinding.vocational');
            expect(catalogRead).toHaveBeenCalledOnce();
            expect(catalogRead.mock.calls[0]?.[1].aborted).toBe(true);
          } finally {
            catalog.resolve();
            catalogRead.mockRestore();
          }
          const skippedBrand = vi.spyOn(
            accountBrandMediaGrants,
            'readGuestBrandMediaGrant',
          );
          const skippedCatalog = vi.spyOn(
            accountSessions,
            'prepareAccountGuestVocationalRead',
          );
          try {
            const prep = await guestRead(
              'read-turn-prep',
              AbortSignal.timeout(3_000),
              () => delay(1_300),
              200,
              true,
            );
            expect(prep).toMatchObject({
              sessionBinding: { binding: root },
              modelRoute: null,
            });
            expect(prep).not.toHaveProperty('sessionBinding.vocational');
            expect(skippedBrand).not.toHaveBeenCalled();
            expect(skippedCatalog).not.toHaveBeenCalled();
          } finally {
            skippedCatalog.mockRestore();
            skippedBrand.mockRestore();
          }
          for (const [relation, holdMs] of [
            ['allrice_employee_versions', 750],
            ['allrice_d_entry_employee_presets', 1_150],
          ] as const) {
            await underReadLock(async (blocked, release) => {
              const reading = guestRead(
                'read-brand-media-grant',
                AbortSignal.timeout(3_000),
              );
              const settled = vi.fn();
              void reading.then(settled, settled);
              try {
                await blockedBackend(
                  blocked,
                  'BrandMedia disclosure on ' + relation,
                );
                await delay(holdMs);
                expect(settled).not.toHaveBeenCalled();
                release();
                await expect(reading).resolves.toEqual({ grant: null });
              } finally {
                release();
                await reading.catch(() => {});
              }
            }, relation);
          }
          const slowDisclosure = vi.fn<
            Awaited<
              ReturnType<
                typeof vocationalSkillState.prepareActiveOfficialSkillRead
              >
            >
          >(async (_context, _instanceId, _active, tx) => {
            if (!tx) throw Error('Missing vocational disclosure transaction');
            await tx`select pg_sleep(3.2)`;
            return {
              read: async () => Buffer.alloc(0),
              managedNames: new Set<string>(),
              skills: [],
            };
          });
          const standaloneCatalog = vi
            .spyOn(vocationalSkillState, 'prepareActiveOfficialSkillRead')
            .mockResolvedValueOnce(slowDisclosure);
          try {
            await expect(
              guestRead(
                'read-session',
                AbortSignal.timeout(5_500),
                undefined,
                200,
                false,
                true,
              ),
            ).resolves.toMatchObject({ binding: root, vocational: [] });
            expect(slowDisclosure).toHaveBeenCalledOnce();
          } finally {
            standaloneCatalog.mockRestore();
          }
          const peer = randomUUID();
          let peerReads = 0;
          const readEmployee = currentEmployees.readCurrentPersonVmWakeEmployee;
          const peers = vi
            .spyOn(currentEmployees, 'readCurrentPersonVmWakeEmployee')
            .mockImplementation(async (...args) => {
              if (args[2] === peer) {
                peerReads++;
                await args[0]`select pg_sleep(4.2)`;
              }
              return readEmployee(...args);
            });
          try {
            await expect(
              guestRead(
                'read-session',
                AbortSignal.timeout(7_000),
                undefined,
                200,
                false,
                false,
                [peer],
              ),
            ).resolves.toMatchObject({ binding: root, peerEmployeeIds: [] });
            expect(peerReads).toBe(1);
          } finally {
            peers.mockRestore();
          }
          for (const command of ['read-turn-dispatch', 'read-model'] as const) {
            const admitted = deferred();
            const dispatch = deferred();
            const preselection = vi.spyOn(
              accountModelSelection,
              command === 'read-model'
                ? 'readAccountModelForGuest'
                : 'readAccountModelChoiceForGuest',
            );
            const selecting = guestRead(
              command,
              AbortSignal.timeout(3_000),
              async () => {
                admitted.resolve();
                await dispatch.promise;
              },
              200,
              true,
            );
            void selecting.catch(admitted.reject);
            try {
              await admitted.promise;
              await underReadLock(async (blocked, release) => {
                dispatch.resolve();
                await blockedBackend(
                  blocked,
                  command + ' Host proof before selecting a model',
                );
                await delay(750);
                expect(preselection).not.toHaveBeenCalled();
                release();
                const route = await selecting;
                if (command === 'read-model') expect(route).toBeNull();
                else
                  expect(route).toMatchObject({
                    sessionBinding: { binding: root },
                    modelRoute: null,
                  });
                expect(preselection).toHaveBeenCalledOnce();
              }, 'allrice_d_entry_account_hosts');
            } finally {
              dispatch.resolve();
              await selecting.catch(() => {});
              preselection.mockRestore();
            }
          }
          const readBinding = accountSessions.readAccountGuestSession;
          const boundSocket = deferred();
          const loseSocket = deferred();
          let disconnectedBinding:
            Awaited<ReturnType<typeof blockedBackend>> | undefined;
          const bindingAttempt = vi
            .spyOn(accountSessions, 'readAccountGuestSession')
            .mockImplementationOnce(async (request, tx) => {
              if (!tx)
                throw Error('Expected the turn binding short transaction');
              const [backend] = await tx<{ pid: number; started: string }[]>`
                select pid, backend_start::text as started from pg_stat_activity
                where pid=pg_backend_pid()`;
              const socket = backend && backendClients.get(backend.pid);
              if (!backend || !socket)
                throw Error('Missing the turn binding socket');
              disconnectedBinding = { ...backend, socket };
              boundSocket.resolve();
              await loseSocket.promise;
              socket.destroy();
              return readBinding(request, tx);
            });
          const selectAfterRetry = vi.spyOn(
            accountModelSelection,
            'readAccountModelChoiceForGuest',
          );
          const recoveringBinding = guestRead(
            'read-turn-dispatch',
            AbortSignal.timeout(3_000),
            undefined,
            200,
            true,
          );
          void recoveringBinding.catch(boundSocket.reject);
          try {
            await boundSocket.promise;
            await underReadLock(async (blocked, release) => {
              loseSocket.resolve();
              await blockedBackend(
                blocked,
                'Host proof after binding disconnected',
              );
              await delay(750);
              expect(selectAfterRetry).not.toHaveBeenCalled();
              release();
              await expect(recoveringBinding).resolves.toMatchObject({
                sessionBinding: { binding: root },
                modelRoute: null,
              });
            }, 'allrice_d_entry_account_hosts');
            expect(bindingAttempt).toHaveBeenCalledTimes(2);
            expect(selectAfterRetry).toHaveBeenCalledOnce();
            if (!disconnectedBinding)
              throw Error('Binding did not use PostgreSQL');
            await expectJoined(disconnectedBinding);
          } finally {
            loseSocket.resolve();
            await recoveringBinding.catch(() => {});
            bindingAttempt.mockRestore();
            selectAfterRetry.mockRestore();
          }
          const shortRead = trusted.shortRead!;
          const choose = accountModelSelection.readAccountModelChoiceForGuest;
          const denyRetry = vi
            .spyOn(accountModelSelection, 'readAccountModelChoiceForGuest')
            .mockImplementationOnce(
              async (binding, adapter, caller, verify) => {
                const losingRollback = vi.fn();
                const reader = vi
                  .spyOn(trusted, 'shortRead')
                  .mockImplementation(async (active, read, options) => {
                    try {
                      return await shortRead(active, read, options);
                    } catch (error) {
                      expect(error).toMatchObject({
                        code: 'authorization_denied',
                      });
                      losingRollback();
                      await db`update allrice_chat_sessions set archived_at=null where id=${thread.id}`;
                      throw Object.assign(
                        Error('Connection closed during rollback'),
                        {
                          code: 'CONNECTION_CLOSED',
                        },
                      );
                    }
                  })
                  .mockRejectedValueOnce(
                    Object.assign(Error('Model lock timed out'), {
                      code: '55P03',
                    }),
                  );
                const recheck = vi.fn<typeof verify>(async (active, tx) => {
                  if (recheck.mock.calls.length === 1)
                    await db`update allrice_chat_sessions set archived_at=now() where id=${thread.id}`;
                  await verify(active, tx);
                });
                try {
                  return await choose(binding, adapter, caller, recheck);
                } finally {
                  reader.mockRestore();
                  expect(recheck).toHaveBeenCalledOnce();
                  expect(losingRollback).toHaveBeenCalledOnce();
                }
              },
            );
          try {
            await expect(
              guestRead(
                'read-turn-dispatch',
                AbortSignal.timeout(3_000),
                undefined,
                200,
                true,
              ),
            ).rejects.toMatchObject({ code: 'DENIED' });
            expect(denyRetry).toHaveBeenCalledOnce();
          } finally {
            denyRetry.mockRestore();
            await db`update allrice_chat_sessions set archived_at=null where id=${thread.id}`;
          }
          const denySelection = vi
            .spyOn(accountModelSelection, 'readAccountModelChoiceForGuest')
            .mockImplementationOnce(async (...args) => {
              await db`update allrice_chat_sessions set archived_at=now() where id=${thread.id}`;
              const losingRollback = vi
                .spyOn(trusted, 'shortRead')
                .mockImplementationOnce(async (active, read, options) => {
                  await expect(
                    shortRead(active, read, options),
                  ).rejects.toMatchObject({ code: 'authorization_denied' });
                  await db`update allrice_chat_sessions set archived_at=null where id=${thread.id}`;
                  throw Object.assign(
                    Error('Connection closed during rollback'),
                    { code: 'CONNECTION_CLOSED' },
                  );
                });
              try {
                return await choose(...args);
              } finally {
                expect(losingRollback).toHaveBeenCalledOnce();
                losingRollback.mockRestore();
              }
            });
          try {
            await expect(
              guestRead(
                'read-turn-dispatch',
                AbortSignal.timeout(3_000),
                undefined,
                200,
                true,
              ),
            ).rejects.toMatchObject({ code: 'DENIED' });
            expect(denySelection).toHaveBeenCalledOnce();
          } finally {
            denySelection.mockRestore();
            await db`update allrice_chat_sessions set archived_at=null where id=${thread.id}`;
          }
          const selectingRevoked = vi
            .spyOn(accountModelSelection, 'readAccountModelChoiceForGuest')
            .mockImplementationOnce(async (...args) => {
              const route = await choose(...args);
              await db`update allrice_chat_sessions set archived_at=now() where id=${thread.id}`;
              return route;
            });
          const finishRevoked = vi
            .spyOn(trusted, 'shortRead')
            .mockImplementation(async (active, read, options) => {
              if (!options?.publication)
                return shortRead(active, read, options);
              try {
                return await shortRead(active, read, options);
              } catch (error) {
                expect(error).toMatchObject({ code: 'authorization_denied' });
                // The authority really failed in PostgreSQL. Model a deadline
                // beating that error back through the driver's rollback.
                await db`update allrice_chat_sessions set archived_at=null where id=${thread.id}`;
                throw new DOMException(
                  'Rollback crossed deadline',
                  'TimeoutError',
                );
              }
            });
          try {
            await expect(
              guestRead(
                'read-turn-dispatch',
                AbortSignal.timeout(3_000),
                undefined,
                200,
                true,
              ),
            ).rejects.toMatchObject({ code: 'DENIED' });
            expect(selectingRevoked).toHaveBeenCalledOnce();
            expect(
              finishRevoked.mock.calls.filter(
                ([, , options]) => options?.publication,
              ),
            ).toHaveLength(1);
          } finally {
            finishRevoked.mockRestore();
            selectingRevoked.mockRestore();
            await db`update allrice_chat_sessions set archived_at=null where id=${thread.id}`;
          }
          for (const command of [
            'read-model',
            'read-turn-prep',
            'read-turn-dispatch',
          ] as const) {
            await underReadLock(
              async (blocked, release) => {
                const select = vi.spyOn(
                  accountModelSelection,
                  command === 'read-model'
                    ? 'readAccountModelForGuest'
                    : 'readAccountModelChoiceForGuest',
                );
                const reading = guestRead(
                  command,
                  AbortSignal.timeout(3_000),
                  undefined,
                  200,
                  true,
                );
                const settled = vi.fn();
                void reading.then(settled, settled);
                try {
                  await blockedBackend(blocked, command + ' model publication');
                  await delay(750);
                  expect(settled).not.toHaveBeenCalled();
                  release();
                  const receipt = await reading;
                  if (command === 'read-model') expect(receipt).toBeNull();
                  else
                    expect(receipt).toMatchObject({
                      sessionBinding: { binding: root },
                      modelRoute: null,
                    });
                  expect(select).toHaveBeenCalledOnce();
                } finally {
                  release();
                  await reading.catch(() => {});
                  select.mockRestore();
                }
              },
              'allrice_d_entry_account_hosts',
              { key: 'person_id', value: host.personId },
            );
          }
          await underReadLock(
            async (hostBlocked, releaseHost) => {
              await underReadLock(
                async (employeeBlocked, releaseEmployee) => {
                  const select = vi.spyOn(
                    accountModelSelection,
                    'readAccountModelChoiceForGuest',
                  );
                  const reading = guestRead(
                    'read-turn-dispatch',
                    AbortSignal.timeout(3_000),
                    undefined,
                    200,
                    true,
                  );
                  void reading.catch(() => {});
                  try {
                    const publisher = await blockedBackend(
                      hostBlocked,
                      'first turn publication lock',
                    );
                    await delay(350);
                    releaseHost();
                    const waiting = await blockedBackend(
                      employeeBlocked,
                      'second turn publication lock',
                    );
                    expect(waiting.pid).toBe(publisher.pid);
                    await expectJoined(publisher);
                    releaseEmployee();
                    await expect(reading).resolves.toMatchObject({
                      sessionBinding: { binding: root },
                      modelRoute: null,
                    });
                    expect(select).toHaveBeenCalledOnce();
                  } finally {
                    releaseHost();
                    releaseEmployee();
                    await reading.catch(() => {});
                    select.mockRestore();
                  }
                },
                'allrice_employee_instances',
                { key: 'id', value: root.employeeInstanceId },
              );
            },
            'allrice_d_entry_account_hosts',
            { key: 'person_id', value: host.personId },
          );
          await underReadLock(async (blocked) => {
            // A retained Guest without model selection ignores the current
            // Host adapter's new capability, even when its table is locked.
            await expect(
              guestRead('read-turn-dispatch', signal),
            ).resolves.toMatchObject({ modelRoute: null });
            const reading = guestRead(
              'read-turn-dispatch',
              AbortSignal.timeout(3_800),
              undefined,
              503,
              true,
            );
            void reading.catch(() => {});
            await blockedBackend(
              blocked,
              'turn model route waiting on its own SQL lock',
            );
            // The model deadline answers while the relation remains locked.
            await expect(reading).rejects.toThrow('暂时无法确认当前模型');
          }, 'allrice_d_entry_account_model_selections');
          await underReadLock(async (blocked, release) => {
            const reading = guestRead(
              'read-turn-dispatch',
              AbortSignal.timeout(4_000),
              undefined,
              200,
              true,
            );
            void reading.catch(() => {});
            try {
              await blockedBackend(
                blocked,
                'turn model route waiting before the Host job changes',
              );
              await setJob(randomUUID());
              await expect(reading).rejects.toMatchObject({ code: 'DENIED' });
            } finally {
              release();
              await reading.catch(() => {});
              await setJob(jobId);
            }
          }, 'allrice_d_entry_account_model_selections');
          await db`insert into allrice_d_entry_a2_revocation_freezes
              (organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
              values (${root.organizationId},'instance',${root.workspaceId},
                ${root.employeeInstanceId},1,clock_timestamp()+interval '1 minute')`;
          try {
            await underReadLock(async () => {
              // Pending must return even while the model table is locked.
              await expect(
                guestRead(
                  'read-turn-dispatch',
                  AbortSignal.timeout(1_000),
                  undefined,
                  200,
                  true,
                ),
              ).resolves.toEqual({ status: 'binding_pending' });
              await expect(
                guestRead(
                  'read-turn-prep',
                  AbortSignal.timeout(1_000),
                  undefined,
                  200,
                  true,
                ),
              ).resolves.toEqual({ status: 'binding_pending' });
              await expect(
                guestRead('read-session', signal, undefined, 503),
              ).resolves.toBe(503);
              await underReadLock(
                async (blocked, release) => {
                  const reading = guestRead(
                    'read-turn-dispatch',
                    AbortSignal.timeout(3_000),
                    undefined,
                    200,
                    true,
                  );
                  const settled = vi.fn();
                  void reading.then(settled, settled);
                  try {
                    await blockedBackend(blocked, 'pending publication');
                    await delay(750);
                    expect(settled).not.toHaveBeenCalled();
                    release();
                    await expect(reading).resolves.toEqual({
                      status: 'binding_pending',
                    });
                  } finally {
                    release();
                    await reading.catch(() => {});
                  }
                },
                'allrice_d_entry_account_hosts',
                { key: 'person_id', value: host.personId },
              );
            }, 'allrice_d_entry_account_model_selections');
            // A retained Guest can choose a route during a write drain.
            await expect(
              guestRead('read-model', AbortSignal.timeout(1_500)),
            ).resolves.toBeNull();
            await db`update allrice_chat_sessions set archived_at=now() where id=${thread.id}`;
            try {
              await expect(
                guestRead('read-model', signal),
              ).rejects.toMatchObject({
                code: 'authorization_denied',
              });
            } finally {
              await db`update allrice_chat_sessions set archived_at=null where id=${thread.id}`;
            }
          } finally {
            await db`delete from allrice_d_entry_a2_revocation_freezes
                where organization_id=${root.organizationId} and scope_kind='instance'
                and workspace_id=${root.workspaceId} and subject_id=${root.employeeInstanceId}`;
          }
          await underReadLock(async (blocked, release) => {
            const reading = guestRead(
              'read-turn-dispatch',
              AbortSignal.timeout(4_000),
              undefined,
              200,
              true,
            );
            void reading.catch(() => {});
            try {
              await blockedBackend(
                blocked,
                'model retry waits on its SQL lock',
              );
              await db`update allrice_chat_sessions set archived_at=now() where id=${thread.id}`;
              await expect(reading).rejects.toMatchObject({ code: 'DENIED' });
            } finally {
              release();
              await reading.catch(() => {});
              await db`update allrice_chat_sessions set archived_at=null where id=${thread.id}`;
            }
          }, 'allrice_d_entry_account_model_selections');
          await underReadLock(async (blocked, release) => {
            const reading = guestRead('read-model', AbortSignal.timeout(3_000));
            void reading.catch(() => {});
            try {
              await blockedBackend(blocked, 'legacy model: first SQL wait');
              await vi.waitFor(
                async () => expect(await blocked()).toHaveLength(0),
                { interval: 10 },
              );
              release();
              await expect(reading).resolves.toBeNull();
            } finally {
              release();
              await reading.catch(() => {});
            }
          }, 'allrice_d_entry_account_model_selections');
          await underReadLock(async (blocked, release) => {
            const reading = guestRead(
              'read-turn-dispatch',
              AbortSignal.timeout(4_000),
              undefined,
              200,
              true,
            );
            void reading.catch(() => {});
            try {
              const first = await blockedBackend(
                blocked,
                'model selection before A2 revoke',
              );
              await db`update allrice_chat_sessions set archived_at=now() where id=${thread.id}`;
              expect(await blocked()).toContainEqual({
                pid: first.pid,
                started: first.started,
              });
              // The first model statement succeeds after the lock is freed.
              // No model retry is needed to discover the changed A2 root.
              release();
              await expect(reading).rejects.toMatchObject({ code: 'DENIED' });
            } finally {
              release();
              await reading.catch(() => {});
              await db`update allrice_chat_sessions set archived_at=null where id=${thread.id}`;
            }
          }, 'allrice_d_entry_account_model_selections');
          for (const [command, relation] of [
            ['read-turn-prep', 'allrice_d_entry_account_model_selections'],
            ['read-turn-dispatch', 'allrice_d_entry_account_model_selections'],
            ['read-model', 'allrice_d_entry_account_model_selections'],
            ['read-session', 'allrice_d_entry_a2_revocation_freezes'],
            ['read-session', 'allrice_personal_skill_bindings'],
            ['read-turn-prep', 'allrice_employee_module_bindings'],
            ['read-turn-prep', 'allrice_personal_skill_bindings'],
          ] as const) {
            // Aborted transactions may quarantine their slots after the
            // backend exits. Observe a reusable slot before blocking SQL again.
            await withDatabaseShortRead(signal, (tx) => tx`select 1`);
            const removeBrandTurn =
              relation === 'allrice_employee_module_bindings'
                ? await seedTurn({ brandMediaAi: {} })
                : undefined;
            try {
              await underReadLock(async (blocked) => {
                const caller = new AbortController();
                const cancelled = Error('Guest canceled domain projection');
                // Gate only the activated domain projection, after A2.
                const reading =
                  relation === 'allrice_employee_module_bindings'
                    ? readAccountTurnContext(
                        entry,
                        turnOrigin.binding,
                        {
                          command: 'read-turn-prep',
                          generation: host.generation,
                          args: {
                            id: root.nativeSessionId,
                            brandMedia: true,
                            model: false,
                          },
                        },
                        'brand-media-cancellation',
                        caller.signal,
                        (active, transaction) =>
                          native.assertExact(entry, active, true, jobId, {
                            shortRead: true,
                            transaction,
                          }),
                      )
                    : guestRead(
                        command,
                        caller.signal,
                        undefined,
                        200,
                        relation === 'allrice_d_entry_account_model_selections',
                        command === 'read-session' &&
                          relation === 'allrice_personal_skill_bindings' &&
                          'projection',
                      );
                const pending = reading.catch((error: unknown) => error);
                try {
                  const backend = await Promise.race([
                    blockedBackend(blocked, `${command}: ${relation}`),
                    pending.then((error) => {
                      throw Error(
                        `${command} ended before blocking on ${relation}`,
                        { cause: error },
                      );
                    }),
                  ]);
                  caller.abort(cancelled);
                  await expect(pending).resolves.toBe(cancelled);
                  // The lock stays held until the exact projection backend exits.
                  await expectJoined(backend);
                } finally {
                  caller.abort();
                  await pending;
                }
              }, relation);
            } finally {
              await removeBrandTurn?.();
            }
          }
        } finally {
          entry.adapter = previousAdapter;
        }

        await checkDefaultProof(signal);
        const readTakeover = (active: AbortSignal) =>
          assembly.runtime.activity!(host, active);
        for (const [label, table, check] of [
          [
            'default proof under a physical owner',
            'person_virtual_machines',
            (active: AbortSignal) =>
              PostgresPersonVmStore.withDedicatedReads(() =>
                checkDefaultProof(active),
              ),
          ],
          [
            'delegation recovery',
            'allrice_d_entry_account_hosts',
            (active: AbortSignal) =>
              native.call(
                entry,
                'recover-delegation-inbox',
                { id: root.nativeSessionId },
                active,
                owner,
              ),
          ],
          [
            'retained Guest opening',
            'allrice_d_entry_account_hosts',
            (active: AbortSignal) => native.assertOpening(entry, active),
          ],
          [
            'recovery inbox fallback',
            'allrice_d_entry_account_hosts',
            (active: AbortSignal) =>
              PostgresPersonVmStore.withDedicatedReads(() =>
                native.call(
                  entry,
                  'read-inbox',
                  { id: root.nativeSessionId },
                  active,
                  owner,
                ),
              ),
          ],
          ['takeover VM', 'person_virtual_machines', readTakeover],
          ['takeover Host', 'allrice_d_entry_account_hosts', readTakeover],
        ] as const) {
          await underReadLock(async (blocked) => {
            const caller = new AbortController();
            const reason = Error('Dedicated observation cancelled');
            // Takeover checks cutover on the shared short-read pool before
            // opening the dedicated physical connection. Warm that separate
            // preflight after the projection cancellation cases above.
            if (check === readTakeover)
              await assertDEntryCutoverOpen('account', signal);
            const beforeDedicatedProof = opened;
            const pending = check(caller.signal).catch(
              (error: unknown) => error,
            );
            try {
              const backend = await blockedBackend(blocked, label);
              expect(opened - beforeDedicatedProof, label).toBe(1);
              caller.abort(reason);
              await expect(pending).resolves.toBe(reason);
              await expectJoined(backend);
              console.info('Dedicated Guest proof cancelled before unlock:', {
                label,
                table,
                newTcp: opened - beforeDedicatedProof,
              });
            } finally {
              caller.abort();
              await pending;
            }
          }, table);
        }

        await underReadLock(async (_blocked, release) => {
          const read = readers.vm.read;
          let timeouts = 0;
          const observed = vi
            .spyOn(readers.vm, 'read')
            .mockImplementation(async (...args) => {
              try {
                return await read(...args);
              } catch (error) {
                if (
                  error instanceof Error &&
                  'code' in error &&
                  error.code === '55P03'
                ) {
                  timeouts++;
                  release();
                }
                throw error;
              }
            });
          try {
            await expect(
              readModel(AbortSignal.timeout(3_000)),
            ).resolves.toBeNull();
            expect(timeouts).toBe(1);
          } finally {
            observed.mockRestore();
          }
        });

        await underReadLock(async (blocked, release) => {
          const pending = readModel(AbortSignal.timeout(3_000));
          void pending.catch(() => {});
          try {
            await blockedBackend(
              blocked,
              'legacy selection under the session lock',
            );
            // Observe the first lock wait end before releasing the table.
            await vi.waitFor(
              async () => expect(await blocked()).toHaveLength(0),
              {
                interval: 10,
              },
            );
            release();
            await expect(pending).resolves.toBeNull();
          } finally {
            release();
            await pending.catch(() => {});
          }
        }, 'allrice_chat_sessions');

        await underReadLock(async (blocked) => {
          const retiredGuest = new AbortController();
          entry.guest = { ...guest, revoked: retiredGuest.signal };
          const pending = control.get(host, jobId, signal, { shortRead: true });
          void pending.catch(() => {});
          try {
            const backend = await blockedBackend(
              blocked,
              'retired Guest proof',
            );
            retiredGuest.abort(Error('Guest owner retired'));
            await expect(pending).resolves.toBeNull();
            await expectJoined(backend);
          } finally {
            retiredGuest.abort();
            entry.guest = guest;
            await pending;
          }
        });

        // Startup takeover uses runtime.activity while holding a physical lease.
        // Its reads and the frozen sample still own their sockets.
        const beforeDedicated = opened;
        const beforeClose = closed;
        await expect(readTakeover(signal)).resolves.toMatchObject({
          binding,
          activeSubtasks: 1,
          activeJobs: 1,
        });
        const activityNewTcp = opened - beforeDedicated;
        // Lookup and control attachment each use one dedicated read. Both
        // authenticated Guest samples verify their binding before and after I/O.
        expect(activityNewTcp).toBe(6);
        await PostgresPersonVmStore.withProofReadSignal(
          host.personId,
          signal,
          () =>
            sampleAccountUpgrade(signal, async () => {
              await expect(
                readers.vm.read(host.personId, AbortSignal.abort()),
              ).resolves.toMatchObject(binding);
            }),
        );
        const frozenNewTcp = opened - beforeDedicated - activityNewTcp;
        expect(frozenNewTcp).toBe(1);
        await vi.waitFor(() => expect(closed - beforeClose).toBe(7));
        const beforeLease = opened;
        const beforeLeaseClose = closed;
        await vmStore.withLease(
          host.personId,
          { now: () => new Date(), ttlMs: 5_000 },
          async (lease) => {
            expect(lease.row).toMatchObject(binding);
            expect(opened - beforeLease).toBe(1);
            expect(
              await vmStore.read(host.personId, lease.signal),
            ).toMatchObject({
              ...binding,
              leaseOwner: lease.ownerToken,
            });
            expect(opened - beforeLease).toBe(2);
            await vi.waitFor(() => expect(closed - beforeLeaseClose).toBe(1));
            // The nested read joined and the original lease still owns its backend.
            await lease.guard();
          },
        );
        const leaseNewTcp = opened - beforeLease;
        expect(leaseNewTcp).toBe(2);
        await vi.waitFor(() => expect(closed - beforeLeaseClose).toBe(2));
        console.info('Account workbench PostgreSQL TCP', {
          samples,
          documentNewTcp,
          controlNewTcp,
          defaultProofNewTcp,
          ordinaryVmNewTcp,
          activityNewTcp,
          frozenNewTcp,
          leaseNewTcp,
        });

        const observedControl = vi.spyOn(control, 'get');
        const observedAttached = vi.spyOn(control, 'attached');
        const observedHostReads = vi.spyOn(readers.account, 'read');
        const observedVmReads = vi.spyOn(vmStore, 'read');
        try {
          await expect(
            assembly.runningControl(host, signal, undefined, true),
          ).resolves.toBe(guest);
          expect(observedControl).not.toHaveBeenCalled();
          expect(observedAttached).toHaveBeenCalledExactlyOnceWith(host, jobId);
          const tx = observedHostReads.mock.calls[0]?.[1];
          expect(typeof tx).toBe('function');
          expect(observedHostReads).toHaveBeenCalledExactlyOnceWith(
            host.personId,
            tx,
          );
          expect(observedVmReads).toHaveBeenCalledExactlyOnceWith(
            host.personId,
            expect.any(AbortSignal),
            tx,
          );
        } finally {
          observedVmReads.mockRestore();
          observedHostReads.mockRestore();
          observedAttached.mockRestore();
          observedControl.mockRestore();
        }

        await db`update allrice_d_entry_account_hosts
          set job_id=${randomUUID()} where person_id=${host.personId}`;
        await expect(
          nativeDocument.assertCurrent(context, signal),
        ).rejects.toMatchObject({
          code: 'RUNTIME_NOT_READY',
        });
        await expect(checkControl(signal)).rejects.toBeInstanceOf(
          DEntryNativeHostReplaced,
        );
        await expect(checkDefaultProof(signal)).rejects.toMatchObject({
          code: 'RUNTIME_NOT_READY',
        });
        await expect(readSession(signal)).rejects.toMatchObject({
          code: 'DENIED',
        });
        await db`update allrice_d_entry_account_hosts
          set job_id=${jobId} where person_id=${host.personId}`;
        await db`update person_virtual_machines
          set lease_epoch=lease_epoch+1 where person_id=${host.personId}`;
        await expect(checkDefaultProof(signal)).rejects.toMatchObject({
          code: 'LEASE_LOST',
        });
        await expect(
          nativeDocument.assertCurrent(context, signal),
        ).rejects.toMatchObject({
          code: 'LEASE_LOST',
        });
        await expect(checkControl(signal)).rejects.toBeInstanceOf(
          AccountWorkbenchHostLost,
        );
        await db`update person_virtual_machines
          set lease_epoch=${host.leaseEpoch} where person_id=${host.personId}`;

        const vmTable = 'person_virtual_machines';
        const hostTable = 'allrice_d_entry_account_hosts';
        for (const [table, label, check] of [
          [vmTable, 'document VM', checkDocument],
          [vmTable, 'runtime VM', checkControl],
          [vmTable, 'ordinary VM', readOrdinaryVm],
          [vmTable, 'default Guest proof VM', checkDefaultProof],
          [hostTable, 'default Guest proof Host', checkDefaultProof],
          [
            hostTable,
            'carrier Host',
            (active: AbortSignal) =>
              nativeDocument.assertCurrent(context, active),
          ],
          [hostTable, 'document Host', checkDocument],
          [
            hostTable,
            'Guest get Host',
            (active: AbortSignal) =>
              control.get(host, jobId, active, { shortRead: true }),
          ],
        ] as const) {
          // After a cancelled backend, establish a healthy reader before
          // holding the next lock. A queued checkout is not a SQL lock wait.
          await check(signal);
          const locked = deferred<number>();
          const release = deferred();
          const blocker = db.begin(async (tx) => {
            await tx`lock table ${tx(table)} in access exclusive mode`;
            const [backend] = await tx<
              { pid: number }[]
            >`select pg_backend_pid() as pid`;
            locked.resolve(backend!.pid);
            await release.promise;
          });
          void blocker.catch(locked.reject);
          const caller = new AbortController();
          const cancelled = Error('workbench read cancelled');
          let finished: Promise<void> | undefined;
          try {
            const blockerPid = await locked.promise;
            const waiting = () => db<{ pid: number }[]>`
              select pid from pg_stat_activity
              where ${blockerPid}::int=any(pg_blocking_pids(pid))`;
            let settled = false;
            let rejection: unknown;
            const result = check(caller.signal);
            finished = result.then(
              () => {
                settled = true;
              },
              (error: unknown) => {
                rejection = error;
                settled = true;
              },
            );
            const reader = await vi.waitFor(
              async () => {
                if (settled)
                  throw Error(label + ' settled before the SQL lock wait', {
                    cause: rejection,
                  });
                const waiters = await waiting();
                expect(waiters, label).toHaveLength(1);
                const { pid } = waiters[0]!;
                const client = backendClients.get(pid);
                expect(client, label + ' reader socket').toBeDefined();
                return { pid, client: client! };
              },
              { interval: 10 },
            );
            caller.abort(cancelled);
            await vi.waitFor(() => expect(settled).toBe(true));
            await expect(result).rejects.toBe(cancelled);
            await vi.waitFor(() => {
              expect(clients.has(reader.client)).toBe(false);
              expect(backendClients.has(reader.pid)).toBe(false);
            });
            await vi.waitFor(async () =>
              expect(await waiting()).toHaveLength(0),
            );
            console.info(
              'Workbench SQL reader cancelled before unlock:',
              label,
            );
          } finally {
            caller.abort(cancelled);
            release.resolve();
            await Promise.all([blocker, finished]);
          }
        }
        expect(await checkControl(signal)).toBe(guest);
        await revokeSession(login.token);
        await expect(checkDocument(vmSignal())).rejects.toMatchObject({
          code: 'AUTHORIZATION_DENIED',
        });

        // Hold the joined physical read while the attached Guest retires.
        const getChecked = deferred();
        const returnRow = deferred();
        const read = vmStore.read.bind(vmStore);
        const reads = vi
          .spyOn(vmStore, 'read')
          .mockImplementationOnce(async (personId, active, tx) => {
            const row = await read(personId, active, tx);
            getChecked.resolve();
            await returnRow.promise;
            return row;
          });
        const revoked = Error('account owner revoked');
        const checked = checkControl(vmSignal()).catch(
          (error: unknown) => error,
        );
        try {
          await Promise.race([
            getChecked.promise,
            checked.then(() => {
              throw Error('Guest check ended before revocation');
            }),
          ]);
          ownerJobExited.abort(revoked);
          ownerRevoked.abort(revoked);
          returnRow.resolve();
          await expect(checked).resolves.toMatchObject({
            code: 'RUNTIME_NOT_READY',
          });
          await expect(
            nativeDocument.assertCurrent(context, vmSignal()),
          ).rejects.toBe(revoked);
        } finally {
          returnRow.resolve();
          await checked;
          reads.mockRestore();
        }

        const nextOwner = new AbortController();
        entry.guest = { ...guest, revoked: nextOwner.signal };
        const attachment = vi
          .spyOn(control, 'attached')
          .mockReturnValueOnce(null);
        const get = control.get;
        const calls = vi
          .spyOn(control, 'get')
          .mockImplementationOnce(async (...args) => {
            const port = await get(...args);
            expect(port).toBe(entry.guest);
            // Let exactControl accept the Guest before runningControl resumes.
            queueMicrotask(() =>
              queueMicrotask(() => nextOwner.abort(revoked)),
            );
            return port;
          });
        try {
          await expect(checkControl(vmSignal())).rejects.toMatchObject({
            code: 'RUNTIME_NOT_READY',
          });
          expect(nextOwner.signal.aborted).toBe(true);
        } finally {
          attachment.mockRestore();
          calls.mockRestore();
        }
      } finally {
        ownerRevoked.abort();
        stop.abort();
        await Promise.all([
          workbench.close(),
          current.close(),
          assembly.close(),
        ]);
      }
    } finally {
      try {
        await database.closeDatabase();
      } finally {
        vi.unstubAllEnvs();
        const joined = once(proxy, 'close');
        proxy.close();
        for (const client of clients) client.destroy();
        await joined;
        expect(await fixture.close()).toMatchObject({
          schemaRemoved: true,
          isolatedDatabaseRemoved: true,
          databaseClosed: true,
          adminClosed: true,
        });
      }
    }
  }

  it.each([undefined, 300_000, 600_000])(
    'fences idle stop (%s ms)',
    checkIdle,
    30_000,
  );

  async function checkIdle(configured: number | undefined) {
    const idleMs = configured ?? PERSON_VM_IDLE_MS;
    const physicalDeadlineFirst = configured === 600_000;
    // The cutover advisory lock is shared by every schema of a database.
    const fixture = await createRuntimeFixtureDatabase({
      ownSchemaOnly: true,
      ownDatabase: true,
    });
    const { db } = fixture;
    const mockedDb = vi.spyOn(database, 'getDatabase').mockReturnValue(db);
    const signal = new AbortController().signal;
    const browsers = [new AbortController(), new AbortController()];
    const finishHeartbeat = deferred();
    const finishUnknownHeartbeat = deferred();
    const finishExpiredHeartbeat = deferred();
    let closeBrowser: (() => Promise<void>) | undefined;
    const real = Date.now();
    let ms = 0;
    const now = () => new Date(real + ms);
    const host: DEntryAccountHostKey = {
      organizationId: randomUUID(),
      personId: randomUUID(),
      vmId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: 1,
      generation: randomUUID(),
    };
    const jobId = randomUUID();
    const egressReceipt = {
      binding: host,
      bindingId: randomUUID(),
      gatewayPorts: [18205],
    };
    try {
      const cutover = createDEntryCutoverGateStore(db);
      const plan = {
        cutoverId: randomUUID(),
        generation: '41',
        fence: randomUUID(),
        plan: 'a'.repeat(64),
      };
      const activation = 'b'.repeat(64);
      await cutover.freeze(plan);
      await cutover.openOnce(plan, activation, async () => activation);
      await db`insert into person_virtual_machines
        (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
        values (${host.personId},${host.vmId},${host.organizationId},'running','warm',true,${host.instanceId},1,${db.json(egressReceipt)})`;
      await db`insert into allrice_d_entry_account_hosts
        (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
        values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},1,${host.generation},'running',${jobId},${now()})`;
      const store = new PostgresPersonVmStore(() =>
        database.createDedicatedDatabase(db),
      );
      const account = createDEntryAccountHostStore(db, now, {
        requireCutover: true,
        idleMs: configured,
      });
      const readPhysical = vi.fn((personId: string) => store.read(personId));
      const control = { host, jobId } as StageAAccountGuestControl;
      const get = vi.fn(async () => control);
      const unexpected = async () => {
        throw Error('unexpected provider operation');
      };
      const foreground = createStageAAccountRuntime({
        native: {} as Parameters<
          typeof createStageAAccountRuntime
        >[0]['native'],
        vmStore: { read: readPhysical },
        disk: { inspect: unexpected },
        resolveLaunchProfile: () => {
          throw Error('unexpected launch profile');
        },
        memoryGuestPlan: unexpected,
        control: {
          command: unexpected,
          get,
          retireAfterPhysicalStop: unexpected,
        },
        lifetime: signal,
        accountStore: account,
      });
      const expected = { host, jobId };
      let preStop: Awaited<ReturnType<typeof store.read>>;
      const nativeReads = coldRepeatActivityReads();
      const native = {
        readIdleSample: vi.fn(
          async (
            _key: DEntryAccountHostKey,
            active: AbortSignal,
            frozen?: { owner: string; stopId?: string },
          ) => {
            if (frozen) {
              expect(await store.read(host.personId)).toMatchObject({
                leaseOwner: frozen.owner,
              });
              await expect(
                account.withWriter(host, async () => {}),
              ).rejects.toThrow('D_ENTRY_ACCOUNT_HOST_FENCE');
              if (frozen.stopId && preStop) {
                expect(preStop.leaseOwner).toBeNull();
                // The physical read preceded beginIdleStop. The exact Host
                // read below sees the now-committed, reversible stopping row.
                readPhysical.mockResolvedValueOnce(preStop);
                preStop = null;
                await expect(
                  foreground.runningControl(host, signal, expected),
                ).rejects.toBeInstanceOf(AccountAuthorityLeaseBusy);
                expect(get).not.toHaveBeenCalled();
              }
            }
            const activity = await readNativeProfileActivity(
              nativeReads,
              active,
            );
            return {
              busy: activity.work.size > 0,
              quiet: activity.complete && (!frozen?.stopId || allowDispatch),
              revision,
            };
          },
        ),
        idleSampleCurrent: (_key: DEntryAccountHostKey, observed: number) =>
          observed === revision,
      };
      let allowDispatch = false;
      let failBeforeFinalSample = false;
      let revision = 0;
      const stopped = vi.fn(async () => {});
      const detach = vi.fn(async () => {});
      const revoke = vi.fn(async () => {});
      const observed = vi.fn(async () => {});
      const vm = new PersonVmService({
        store,
        authority: { authorize: unexpected },
        disk: {
          async inspect() {
            return { state: 'ready', disk: { vmId: host.vmId, tier: 'warm' } };
          },
          async attach() {
            return '/test/attached';
          },
          detach,
          create: unexpected,
          move: unexpected,
          delete: unexpected,
        },
        native: {
          async prepare() {},
          bootstrap: unexpected,
          create: unexpected,
          status: unexpected,
          start: unexpected,
          stop: unexpected,
          ping: unexpected,
          async stopIdle(exact, active, assertCurrent, dispatch) {
            expect(exact).toMatchObject({
              personId: host.personId,
              vmId: host.vmId,
              instanceId: host.instanceId,
              leaseEpoch: host.leaseEpoch,
            });
            const physical = await store.read(host.personId);
            expect(await account.read(host.personId)).toMatchObject({
              phase: 'stopping',
              stopDispatched: true,
              stopFreezeOwner: physical?.leaseOwner,
            });
            if (failBeforeFinalSample) {
              failBeforeFinalSample = false;
              throw Error('fixture could not read the native instance');
            }
            await assertCurrent();
            await dispatch!(active, stopped);
          },
        },
        egress: { prepare: unexpected, assertActive: unexpected, revoke },
        observeOwnedStop: observed,
        leaseTtlMs: 30_000,
        activityMaxAgeMs: 600_000,
        cleanupTimeoutMs: physicalDeadlineFirst ? 2_500 : 15_000,
        now,
      });
      const idle = createProductionAccountIdle({
        native,
        store,
        account,
        service: () => vm,
        enabled: () => true,
        idleMs,
        sampleIntervalMs: idleMs / 2,
        leaseTtlMs: 30_000,
        now,
        monotonic: () => ms,
      });
      const supervisor = createAccountHostSupervisor({
        store: account,
        lifetime: signal,
        process: {
          async launch() {
            throw Error('unexpected launch');
          },
          async observe() {
            return { kind: 'ready', host, jobId };
          },
          async recover() {
            return null;
          },
          withIdleFence: idle.withIdleFence,
        },
      });
      const observe = (elapsed: number) => {
        ms = (elapsed * idleMs) / PERSON_VM_IDLE_MS;
        return supervisor.reconcile(host, signal);
      };
      await observe(0);
      await observe(600_000);
      await observe(1_199_000);
      expect(stopped).not.toHaveBeenCalled();
      expect(nativeReads.projections).toHaveBeenCalledTimes(3);
      // The unchanged cold inbox must let this window reach its final check.
      preStop = await store.read(host.personId);
      expect(preStop).not.toBeNull();
      await observe(1_200_000);
      expect(preStop).toBeNull();
      expect(stopped).not.toHaveBeenCalled();
      expect(revoke).not.toHaveBeenCalled();
      expect(detach).not.toHaveBeenCalled();
      expect(await account.read(host.personId)).toMatchObject({
        phase: 'running',
      });
      expect((await store.read(host.personId))?.leaseOwner).toBeNull();
      await expect(
        foreground.runningControl(host, signal, expected),
      ).resolves.toBe(control);
      await expect(
        foreground.runningControl(host, signal, { host, jobId: 'another-job' }),
      ).rejects.toBeInstanceOf(DEntryNativeHostReplaced);
      await foreground.close();

      allowDispatch = true;
      await observe(1_201_000);
      revision++;
      await observe(1_801_000);
      await observe(2_400_000);
      expect(stopped).not.toHaveBeenCalled();
      // The real clock begins a fresh window when native evidence changes.
      await observe(2_999_000);
      expect(stopped).not.toHaveBeenCalled();
      // A hold can begin and end between samples without changing native
      // projections or the account writer. Its physical timestamp still
      // establishes a new idle window.
      await db`update person_virtual_machines set last_activity_at=${now()}
        where person_id=${host.personId}`;
      await observe(3_001_000);
      await observe(3_601_000);
      await observe(4_200_000);
      expect(stopped).not.toHaveBeenCalled();
      const unresolved = randomUUID();
      await db`insert into allrice_d_entry_a2_write_operations
        (operation_id,organization_id,workspace_id,person_id,employee_instance_id,employee_id,
          vm_id,instance_id,lease_epoch,generation,job_id,native_session_id)
        values (${unresolved},${host.organizationId},${randomUUID()},${host.personId},${randomUUID()},${randomUUID()},
          ${host.vmId},${host.instanceId},${host.leaseEpoch},${randomUUID()},'old-job','old-session')`;
      await observe(4_201_000);
      expect(stopped).not.toHaveBeenCalled();
      await db`update allrice_d_entry_a2_write_operations
        set finished_at=clock_timestamp(),completion_kind='guest-joined'
        where operation_id=${unresolved}`;
      const at = (elapsed: number) => {
        ms = elapsed;
        return supervisor.reconcile(host, signal);
      };
      const beforePage = ms + 1;
      await at(beforePage);
      await at(beforePage + idleMs / 2);
      const connected = ms + 1;
      const heartbeat = 25_000;
      const lastProof = connected + idleMs + heartbeat * 2;
      const idleReads = native.readIdleSample.mock.calls.length;
      for (let time = connected; time <= lastProof; time += heartbeat) {
        ms = time;
        idle.observeBrowserPresence(host, browsers[0]!.signal);
        if (time === connected) {
          idle.observeBrowserPresence(host, browsers[1]!.signal);
          browsers[1]!.abort();
        }
        await at(time);
      }
      expect(native.readIdleSample).toHaveBeenCalledTimes(idleReads);
      expect(stopped).not.toHaveBeenCalled();

      browsers[0]!.abort();
      const withoutPage = ms + 1;
      await at(withoutPage);
      await at(withoutPage + idleMs / 2);
      // The real Worker mux receives a Pong just as the idle verifier owns
      // the physical lease. Its login and rollout read must finish first.
      const workspaceId = randomUUID();
      await db`insert into allrice_organizations(id,slug,name)
        values (${host.organizationId},${'idle-' + host.organizationId},'Idle test')`;
      await db`insert into allrice_workspaces(id,organization_id,slug,name)
        values (${workspaceId},${host.organizationId},'idle','Idle test')`;
      await db`insert into allrice_users(id,email,display_name,password_hash)
        values (${host.personId},${host.personId + '@example.test'},'Idle test','not-login')`;
      await db`insert into allrice_memberships(organization_id,workspace_id,user_id,role)
        values (${host.organizationId},${workspaceId},${host.personId},'member')`;
      const login = await createSession(host.personId);
      const policy = {
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections: [
          { organizationId: host.organizationId, personId: host.personId },
        ],
      };
      await db`insert into allrice_settings(scope_type,key,value)
        values ('system',${dEntryReleasePolicyKey},${db.json(policy)})`;
      const readingUnknown = vi.fn();
      const readingHeartbeat = vi.fn();
      const browserInput = {
        host,
        signal,
        idle,
        workspaceId,
        token: login.token,
        async assertCurrent() {
          if ((await store.read(host.personId))?.leaseOwner)
            throw new AccountAuthorityLeaseBusy();
        },
        unexpected,
      };
      if (configured === undefined) {
        const browser = await openBrowser({
          ...browserInput,
          assertEligible: assertDEntryAccountBrowserRelease,
        });
        try {
          for (const [index, relation] of [
            'allrice_settings',
            'allrice_sessions',
          ].entries()) {
            const locked = deferred();
            const unlock = deferred();
            const holder = db.begin(async (tx) => {
              await tx`lock table ${tx(relation)} in access exclusive mode`;
              locked.resolve();
              await unlock.promise;
            });
            const blocked = () =>
              db`select pid from pg_locks where relation=${relation}::regclass
                and mode='AccessShareLock' and not granted`;
            try {
              await locked.promise;
              browser.peer.ping(accountBrowserPresencePing);
              await vi.waitFor(() =>
                expect(browser.track).toHaveBeenCalledTimes(index + 1),
              );
              const rejected = expect(
                browser.track.mock.calls[index]![2],
              ).rejects.toThrow();
              await vi.waitFor(async () =>
                expect(await blocked()).toHaveLength(1),
              );
              await rejected;
              await vi.waitFor(
                async () => expect(await blocked()).toHaveLength(0),
                { timeout: 6_000 },
              );
            } finally {
              unlock.resolve();
              await holder;
            }
          }
        } finally {
          await browser.close();
        }
      }
      const uncertain = await openBrowser({
        ...browserInput,
        async assertEligible(context, active) {
          readingUnknown();
          if (readingUnknown.mock.calls.length === 1) {
            await finishUnknownHeartbeat.promise;
            throw Error('fixture release policy briefly unavailable');
          }
          if (
            configured === undefined &&
            readingUnknown.mock.calls.length === 2
          ) {
            await finishExpiredHeartbeat.promise;
            return;
          }
          await assertDEntryAccountBrowserRelease(context, active);
        },
      });
      closeBrowser = uncertain.close;
      const socket = await openBrowser({
        ...browserInput,
        async assertEligible(context, active) {
          readingHeartbeat();
          await finishHeartbeat.promise;
          await assertDEntryAccountBrowserRelease(context, active);
        },
      });
      closeBrowser = async () => {
        await Promise.all([uncertain.close(), socket.close()]);
      };
      const beforeStop = native.readIdleSample.getMockImplementation()!;
      native.readIdleSample.mockImplementation(async (key, active, frozen) => {
        if (frozen?.stopId) {
          native.readIdleSample.mockImplementation(beforeStop);
          uncertain.peer.ping(accountBrowserPresencePing);
          await vi.waitFor(() => expect(readingUnknown).toHaveBeenCalledOnce());
        }
        return beforeStop(key, active, frozen);
      });
      const originalActivity = (await account.read(host.personId))
        ?.lastActivityAt;
      const stopping = at(withoutPage + idleMs);
      await vi.waitFor(() => expect(readingUnknown).toHaveBeenCalledOnce());
      expect((await store.read(host.personId))?.leaseOwner).toBeTruthy();
      expect(
        await Promise.race([
          stopping.then(() => 'settled'),
          delay(100, 'checking'),
        ]),
      ).toBe('checking');
      const crossesDeadline = configured !== undefined;
      if (crossesDeadline) await delay(physicalDeadlineFirst ? 500 : 3_000);
      socket.peer.ping(accountBrowserPresencePing);
      await vi.waitFor(() => expect(socket.track).toHaveBeenCalledOnce());
      finishUnknownHeartbeat.resolve();
      await vi.waitFor(() => expect(readingHeartbeat).toHaveBeenCalledOnce());
      expect(
        await Promise.race([
          stopping.then(() => 'settled'),
          delay(100, 'checking'),
        ]),
      ).toBe('checking');
      const membership = (role: 'member' | 'viewer') =>
        db`update allrice_memberships set role=${role}
          where organization_id=${host.organizationId} and workspace_id=${workspaceId}
          and user_id=${host.personId}`;
      async function withdraw(peer: WebSocket, expectedCode = 4403) {
        const closed = once(peer, 'close', {
          signal: AbortSignal.timeout(5_000),
        });
        peer.ping(accountBrowserPresencePing);
        expect((await closed)[0]).toBe(expectedCode);
      }
      if (crossesDeadline) {
        // B is still within its own proof budget when the shared wait ends.
        // Yield and keep the previous idle window, then reject B as a viewer.
        await expect(stopping).resolves.toEqual({ kind: 'ready', host });
        expect(stopped).not.toHaveBeenCalled();
        expect(await account.read(host.personId)).toMatchObject({
          phase: 'running',
          lastActivityAt: originalActivity,
        });
        expect(socket.peer.readyState).toBe(WebSocket.OPEN);
        await membership('viewer');
        const closed = once(socket.peer, 'close', {
          signal: AbortSignal.timeout(5_000),
        });
        finishHeartbeat.resolve();
        expect((await closed)[0]).toBe(4403);
      } else {
        finishHeartbeat.resolve();
        await stopping;
        expect(stopped).not.toHaveBeenCalled();
        expect(socket.peer.readyState).toBe(WebSocket.OPEN);
        await membership('viewer');
        await withdraw(socket.peer);
      }
      await membership('member');
      if (!crossesDeadline) {
        // A hung read must release the slot before its underlying I/O settles.
        // The same socket can then prove presence with a fresh Pong.
        uncertain.peer.ping(accountBrowserPresencePing);
        await vi.waitFor(() =>
          expect(uncertain.track).toHaveBeenCalledTimes(2),
        );
        await expect(
          Promise.race([
            uncertain.track.mock.results[1]!.value.then(() => 'expired'),
            delay(7_000, 'still checking', { ref: false }),
          ]),
        ).resolves.toBe('expired');
        const reads = native.readIdleSample.mock.calls.length;
        await at(ms + 1);
        expect(native.readIdleSample).toHaveBeenCalledTimes(reads + 1);
        uncertain.peer.ping(accountBrowserPresencePing);
        await vi.waitFor(() =>
          expect(uncertain.track).toHaveBeenCalledTimes(3),
        );
        await uncertain.track.mock.calls[2]![2];
        await uncertain.track.mock.results[2]!.value;
        await at(ms + 1);
        expect(native.readIdleSample).toHaveBeenCalledTimes(reads + 1);
        const expired = expect(
          uncertain.track.mock.calls[1]![2],
        ).rejects.toMatchObject({ name: 'TimeoutError' });
        finishExpiredHeartbeat.resolve();
        await expired;
      }
      if (crossesDeadline) {
        await db`update allrice_settings
          set value=${db.json({ ...policy, revision: randomUUID(), selections: [] })}
          where scope_type='system' and key=${dEntryReleasePolicyKey}`;
        await withdraw(uncertain.peer);
      } else {
        await revokeSession(login.token);
        await withdraw(uncertain.peer, 4401);
      }
      await closeBrowser();
      closeBrowser = undefined;

      let eligibleAt = ms + 1;
      if (!crossesDeadline) {
        // Losing pongs without closing the TCP peer also expires its evidence.
        const abandoned = new AbortController();
        browsers.push(abandoned);
        idle.observeBrowserPresence(host, abandoned.signal);
        await at(ms + accountBrowserPresenceMs - 1);
        expect(stopped).not.toHaveBeenCalled();
        const expired = ms + 1;
        await at(expired);
        await at(expired + idleMs / 2);
        // A proof for another Host generation cannot keep this VM alive.
        const stale = new AbortController();
        browsers.push(stale);
        idle.observeBrowserPresence(
          { ...host, generation: randomUUID() },
          stale.signal,
        );
        expect(abandoned.signal.aborted).toBe(false);
        eligibleAt = expired + idleMs;
      }
      const lastActivityAt = (await account.read(host.personId))
        ?.lastActivityAt;
      failBeforeFinalSample = true;
      await expect(at(eligibleAt)).resolves.toEqual({ kind: 'ready', host });
      expect(failBeforeFinalSample).toBe(false);
      expect(stopped).not.toHaveBeenCalled();
      expect(await account.read(host.personId)).toMatchObject({
        phase: 'running',
        lastActivityAt,
      });
      await expect(at(eligibleAt + 1)).resolves.toEqual({
        kind: 'wake-required',
      });
      expect(stopped).toHaveBeenCalledOnce();
      expect(revoke).toHaveBeenCalledOnce();
      expect(detach).toHaveBeenCalledOnce();
      expect(observed).toHaveBeenCalledOnce();
      expect(stopped).toHaveBeenCalledBefore(revoke);
      expect(revoke).toHaveBeenCalledBefore(detach);
      expect(detach).toHaveBeenCalledBefore(observed);
      expect(await account.read(host.personId)).toMatchObject({
        phase: 'stopped',
        stopReason: 'idle',
      });
      const [receipt] = await db`select stop_id,stop_receipt
        from allrice_d_entry_account_hosts where person_id=${host.personId}`;
      expect(receipt).toMatchObject({ stop_id: expect.any(String) });
      expect(receipt?.stop_receipt).toBe(receipt?.stop_id);
      expect((await store.read(host.personId))?.leaseOwner).toBeNull();
      expect(idle.stopping()).toBe(false);
    } finally {
      finishHeartbeat.resolve();
      finishUnknownHeartbeat.resolve();
      finishExpiredHeartbeat.resolve();
      await closeBrowser?.();
      for (const browser of browsers) browser.abort();
      mockedDb.mockRestore();
      await fixture.close();
    }
  }
});

async function openBrowser(input: {
  host: DEntryAccountHostKey;
  signal: AbortSignal;
  idle: ReturnType<typeof createProductionAccountIdle>;
  workspaceId: string;
  token: string;
  assertCurrent: DEntryAccountDocument['assertCurrent'];
  assertEligible: NonNullable<
    DEntryAccountDocument['browserPresence']
  >['assertEligible'];
  unexpected: () => Promise<never>;
  waitForDirectory?(): Promise<void>;
  waitForHandshake?: false;
  beforeScopedAuthentication?: () => Promise<void>;
  onConnected?: (connected: boolean) => void;
}) {
  const { host } = input;
  const scope = {
    accountId: randomUUID(),
    organizationId: host.organizationId,
    workspaceId: input.workspaceId,
  };
  const login = await authenticateSession(input.token, scope);
  if (!login) throw Error('Missing browser fixture admission');
  const track = vi.fn<
    NonNullable<DEntryAccountDocument['browserPresence']>['track']
  >((connection, checking, proof) =>
    input.idle.trackBrowserPresence(host, connection, checking, proof),
  );
  const document: DEntryAccountDocument = {
    scope,
    personId: host.personId,
    loginSessionId: login.sessionId,
    vmId: host.vmId,
    revoked: input.signal,
    ...(input.onConnected && { setConnected: input.onConnected }),
    assertCurrent: input.assertCurrent,
    browserPresence: {
      assertEligible: input.assertEligible,
      track,
    },
    async directory() {
      await input.waitForDirectory?.();
      return {
        revision: 1,
        workspace: {
          organizationId: scope.organizationId,
          workspaceId: scope.workspaceId,
          viewerId: host.personId,
          employees: [],
          sessions: [],
        },
        roots: [],
      };
    },
    async mux({ incoming }) {
      const message = await incoming[Symbol.asyncIterator]().next();
      expect(message.done).toBe(true);
    },
    bundle: input.unexpected,
    rpc: input.unexpected,
    select: input.unexpected,
  };
  const owner = {
    lookup: (id: string) =>
      id === scope.accountId
        ? input.idle.bindBrowserCarrier(document)
        : undefined,
    bootstrap: input.unexpected,
  };
  const worker = createDEntryAccountWorkbenchHandlers(input.signal, {
    owner: () => owner,
    async authenticate(...args) {
      if (args[1]?.workspaceId) await input.beforeScopedAuthentication?.();
      return authenticateSession(...args);
    },
    assertOpen: () => assertDEntryCutoverOpen('account'),
  });
  const server = createServer();
  server.on('upgrade', (request, socket, head) => {
    void worker.upgrade(request, socket, head);
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const { port } = server.address() as AddressInfo;
  const peers = new Set<WebSocket>();
  function connect() {
    const peer = new WebSocket(
      'ws://127.0.0.1:' +
        port +
        '/internal/d-entry/account/mux?' +
        new URLSearchParams(scope),
      { headers: { authorization: 'Bearer ' + input.token } },
    );
    peers.add(peer);
    peer.once('close', () => peers.delete(peer));
    return peer;
  }
  const peer = connect();
  const close = async () => {
    for (const peer of peers) peer.terminate();
    await worker.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  try {
    if (input.waitForHandshake !== false)
      await once(peer, input.waitForDirectory ? 'open' : 'message', {
        signal: AbortSignal.timeout(5_000),
      });
    return { peer, connect, close, track };
  } catch (error) {
    await close();
    throw error;
  }
}

suite('Account Host maintenance drain with PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;

  beforeAll(async () => {
    fixture = await createRuntimeFixtureDatabase({
      ownDatabase: true,
      ownSchemaOnly: true,
    });
    vi.spyOn(database, 'getDatabase').mockReturnValue(fixture.db);
    const gate = fixture.db.json({
      state: 'new-open',
      cutoverId: randomUUID(),
      generation: '41',
      fence: randomUUID(),
      plan: 'a'.repeat(64),
      activation: 'b'.repeat(64),
    });
    // This suite begins after cutover. The database owns its release lock.
    await fixture.db`insert into allrice_settings (scope_type,key,value)
      values ('system','d_entry_account_cutover',${gate})`;
  }, 120_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await fixture?.close();
  }, 30_000);

  async function setup(options?: {
    confirmHost?: false;
    predecessor?: true;
    gatewayPort?: number;
    scheduledHandoff?: true;
    verifyDetached?: Parameters<typeof createAccountUpgradeLeaseFence>[1];
  }) {
    const { db } = fixture;
    const principal = await runFixture(db);
    const tenant = {
      org: principal.context.organizationId,
      user: principal.context.actor.id,
      workspace: principal.task.scope.workspaceId,
    };
    const openSql = () => openAccountPhysicalSql(db);
    const store = new AccountUpgradeVmStore(
      openSql,
      options?.verifyDetached &&
        createAccountUpgradeLeaseFence(db, options.verifyDetached),
    );
    const h = harness(store);
    if (options?.gatewayPort) h.setPorts([options.gatewayPort]);
    h.advance(Date.now() - h.now().getTime());
    const { binding } = await running(h, vmContext(tenant.org, tenant.user));
    const account = createDEntryAccountHostStore(db, undefined, {
      requireCutover: true,
    });
    const { record } = await account.reserve(binding);
    const host = record.key;
    const jobId = randomUUID();
    await account.registerJob(host, jobId);
    await account.publishReady(host);
    const readers = createAccountUpgradeReaders(db, store, account);

    let scheduleEnabled = false;
    let catalog: ScheduleCatalogEntry[] = [];
    let joinUnconfirmed = false;
    let revision = 0;
    const native = {
      readIdleSample: vi.fn(
        async (
          _host: DEntryAccountHostKey,
          _signal: AbortSignal,
          frozen?: { owner: string },
          handoff?: true,
        ): Promise<{
          quiet: boolean;
          revision: number;
          busy?: boolean;
          catalog?: ScheduleCatalogEntry[];
        }> => {
          expect(_host).toEqual(host);
          expect(frozen?.owner).toBeTruthy();
          expect((await store.read(host.personId))?.leaseOwner).toBe(
            frozen?.owner,
          );
          return {
            quiet: handoff || !scheduleEnabled,
            revision,
            ...(handoff && { catalog }),
          };
        },
      ),
      idleSampleCurrent: (_host: DEntryAccountHostKey, sampled: number) =>
        sampled === revision,
    };
    const idle = createProductionAccountIdle({
      native,
      store,
      account,
      service: () => h.service,
      enabled: () => false,
      idleMs: 1_200_000,
      sampleIntervalMs: 60_000,
      leaseTtlMs: 30_000,
    });
    let oldJobExited = true;
    let predecessorFenced = false;
    const inspectAccountGuestJob = vi.fn<
      MicrosandboxPersonVm['inspectAccountGuestJob']
    >(async (scope, id, mount) => {
      expect(predecessorFenced).toBe(true);
      expect(scope.binding).toEqual(binding);
      expect(id).toBe(jobId);
      expect(mount).toBe('/synthetic/' + binding.vmId);
      await scope.assertCurrent();
      return {
        job: {
          pid: 4242,
          runtimeBootId: 'old-runtime',
          state: oldJobExited ? 'exited' : 'running',
          exitCode: oldJobExited ? 0 : null,
          timedOut: false,
        },
        joined: oldJobExited ? { exitCode: 0, timedOut: false } : null,
      };
    });
    const disk = options?.predecessor
      ? {
          ...h.disk,
          async verifyAttachedMount({ vmId }: { vmId: string }) {
            expect(predecessorFenced).toBe(true);
            return h.mounts.has(vmId) ? '/synthetic/' + vmId : null;
          },
        }
      : h.disk;
    // Preserve late fixture hooks on the actual physical detach.
    if (disk !== h.disk) disk.detach = (...args) => h.disk.detach(...args);
    const upgradeActivity = createAccountUpgradeActivity({
      vmStore: readers.vm,
      accountStore: readers.account,
      native,
      scheduledHandoff: options?.scheduledHandoff,
      ...(options?.predecessor && { predecessor: { inspectAccountGuestJob } }),
    });
    const vm = new PersonVmService({
      ...h.options,
      disk: withAccountUpgradeDetachReceipt(disk, () => db),
      ...(options?.predecessor && {
        ownsEgressReceipt: () => false,
        async withPreviousGatewayFenced(exact, _ports, signal, work) {
          expect(exact).toEqual(binding);
          signal.throwIfAborted();
          expect(predecessorFenced).toBe(false);
          predecessorFenced = true;
          try {
            return await work();
          } finally {
            predecessorFenced = false;
          }
        },
      }),
      native: {
        ...h.native,
        async readAttachedStatus(binding, _mount, signal, options) {
          expect(predecessorFenced).toBe(true);
          expect(options?.requireUnambiguousName).toBe(true);
          return h.native.status(binding, signal);
        },
        async stopIdle(binding, signal, assertCurrent, dispatch) {
          if (!joinUnconfirmed)
            return h.native.stopIdle!(binding, signal, assertCurrent, dispatch);
          await assertCurrent();
          await dispatch!(signal, async () => {
            h.log.push('native:stop');
            throw new PersonVmError('ACTIVITY_UNKNOWN');
          });
        },
      },
      upgradeActivity,
      ...(options?.confirmHost !== false && { observeOwnedStop: confirmStop }),
    });
    async function confirmStop() {
      const proof = await account.readPhysicalStop(host);
      expect(proof).toMatchObject({ kind: 'vm-stopped', host });
      expect(await account.confirmStopped(proof!)).toBe(true);
    }
    const admission = vm.createAdmissionHost({ openSql });
    async function drain(options?: {
      recoverPermits?: true;
      authorize?: () => Promise<void>;
      beforeDispatch?: () => void | Promise<void>;
      prepareWake?: Parameters<typeof stopAccountForUpgrade>[0]['prepareWake'];
      signal?: AbortSignal;
      withDispatchAuthority?: Parameters<
        typeof stopAccountForUpgrade
      >[0]['withDispatchAuthority'];
      recoverDetachedVm?: Parameters<
        typeof stopAccountForUpgrade
      >[0]['recoverDetachedVm'];
    }) {
      const reopen = vm.fenceWorkerStartup();
      try {
        return await stopAccountForUpgrade({
          vm,
          binding,
          signal: options?.signal ?? vmSignal(),
          withBrowserFence: idle.withUpgradeBrowserFence,
          ...(options?.recoverPermits && { admission }),
          authorize: options?.authorize ?? (async () => {}),
          prepareWake: options?.prepareWake,
          ...(options?.recoverDetachedVm && {
            recoverDetachedVm: options.recoverDetachedVm,
          }),
          withDispatchAuthority:
            options?.withDispatchAuthority ?? ((signal, work) => work(signal)),
          async assertNoCommittedWake() {
            await options?.beforeDispatch?.();
          },
        });
      } finally {
        reopen();
      }
    }
    return {
      db,
      h,
      account,
      context: principal.context,
      task: principal.task,
      worker: principal.worker,
      host,
      jobId,
      binding,
      confirmStop,
      tenant,
      idle,
      store,
      vm,
      admission,
      drain,
      native,
      inspectAccountGuestJob,
      upgradeActivity,
      setCatalog(rows: ScheduleCatalogEntry[]) {
        catalog = rows;
        scheduleEnabled = rows.some(({ status }) => status === 'active');
        revision++;
      },
      holdOldGuest: () => {
        oldJobExited = false;
      },
      schedule: () => {
        scheduleEnabled = true;
      },
      disableSchedule: () => {
        scheduleEnabled = false;
      },
      changeRevision: () => {
        revision++;
      },
      loseJoin: () => {
        joinUnconfirmed = true;
      },
    };
  }

  it.each([
    'scheduled',
    'foreground',
    'revoked employee',
    'reauthorized employee',
    'revoked foreground',
    'revoked foreground retry',
    'denied stop retry',
  ] as const)(
    'drains an Account Host with recurring and once wakes and claims the stopped epoch once (%s)',
    async (scenario) => {
      const f = await setup({ scheduledHandoff: true });
      const workspaceId = f.tenant.workspace;
      const login = await createSession(f.binding.personId);
      const context = await authenticateSession(login.token, {
        organizationId: f.binding.organizationId,
        workspaceId,
      });
      if (!context) throw Error('Missing fixture login');
      const caller = context;
      await f.db`update person_virtual_machines set verified_web_slot_capacity=2
      where person_id=${f.binding.personId}`;
      async function scheduleRoot() {
        const employee = await createEmployeeInstance(caller, {
          workspaceId,
          expectedOwnerId: f.binding.personId,
          requestId: randomUUID(),
          profile: { name: 'Schedule handoff' },
        });
        const thread = await createChatSession(
          caller,
          {
            workspaceId,
            employeeInstanceId: employee.id,
            title: 'Schedule handoff',
          },
          { executionGeneration: '4.0' },
        );
        const sessionId = SessionId(randomUUID());
        const workspace = randomUUID();
        const preset = dEntryEmployeeAgentPresetId(
          employee.id,
          employee.revision,
          employee.source.employeeVersionId,
        );
        await f.db.begin(async (tx) => {
          await tx`insert into allrice_d_entry_employee_presets
          (id,organization_id,workspace_id,person_id,employee_instance_id,employee_revision,employee_version_id,instructions)
          values (${preset},${f.binding.organizationId},${workspaceId},${f.binding.personId},
            ${employee.id},${employee.revision},${employee.source.employeeVersionId},'fixture')`;
          await tx`insert into allrice_d_entry_employee_root_claims
          (thread_id,operation_id,vm_id,native_workspace_id,preset_id)
          values (${thread.id},${randomUUID()},${f.binding.vmId},${workspace},${preset})`;
          await tx`insert into allrice_d_entry_employee_sessions
          (vm_id,native_session_id,organization_id,workspace_id,person_id,employee_instance_id,thread_id,native_workspace_id,cwd,preset_id)
          values (${f.binding.vmId},${sessionId},${f.binding.organizationId},${workspaceId},${f.binding.personId},
            ${employee.id},${thread.id},${workspace},${'/work/employees/' + employee.id},${preset})`;
        });
        return { employee, sessionId };
      }
      const once = await scheduleRoot();
      const foreground = scenario.includes('foreground');
      const revoked =
        scenario.startsWith('revoked') || scenario === 'reauthorized employee';
      let failBeforeDispatch = scenario === 'revoked foreground retry';
      const recurring = revoked ? await scheduleRoot() : once;
      const sessionId = once.sessionId;
      const upcoming = Date.now() + 20 * 60_000;
      const first = {
        id: ScheduleId('once'),
        kind: 'at',
        status: 'active',
        scheduledAt: new Date(upcoming).toISOString(),
        target: { kind: 'session', sessionId },
        involvedSessionIds: [sessionId],
        prompt: 'fixture once',
        title: 'once',
      } satisfies ScheduleCatalogEntry;
      const repeat = {
        ...createEveryScheduleRecord(
          ScheduleId('recurring'),
          'fixture recurring',
          15 * 60,
          upcoming,
          'recurring',
        ),
        status: 'active',
        target: { kind: 'session', sessionId: recurring.sessionId },
        involvedSessionIds: [recurring.sessionId],
      } satisfies ScheduleCatalogEntry;
      f.setCatalog([first, repeat]);
      const lifetime = new AbortController();
      const scheduleStore = createPostgresPersonVmScheduledWakeStore(
        f.db,
        'account',
      );
      const successorReady = vi.fn<
        NonNullable<PersonVmRuntimePort['assertScheduledReady']>
      >(async (_binding, _signal, expected) => {
        expect(expected?.map(({ id }) => id).sort()).toEqual(
          revoked ? ['recurring'] : ['once', 'recurring'],
        );
      });
      const successorOpened = vi.fn<
        NonNullable<PersonVmRuntimePort['afterAccountPhysicalStart']>
      >(async (binding) => {
        const { record } = await f.account.reserve(binding);
        await f.account.registerJob(record.key, randomUUID());
        await f.account.publishReady(record.key);
      });
      const successor = new PersonVmService({
        ...f.h.options,
        store: f.store,
        retainedWake: createProductionRetainedWake(scheduleStore),
        nativeWeb: {
          prepare: async () =>
            f.db.begin(async (tx) => {
              const current = await readAccountScheduleWakeRoster(
                tx,
                f.binding,
                [recurring.sessionId],
              );
              if (!foreground || !current)
                throw Error('requires scheduled authority');
              return current.roster;
            }),
        },
        native: {
          ...f.h.native,
          observesStartDispatch: true,
          async startWithWebEndpoints(
            receipt,
            active,
            _egress,
            onDispatch,
            authorize,
          ) {
            if (!authorize) throw Error('Missing native dispatch authority');
            await authorize(active, async (locked) => {
              onDispatch?.();
              await f.h.native.start(receipt.binding, locked);
            });
          },
          async prepareWebEndpoints(binding, roster) {
            if (failBeforeDispatch) {
              failBeforeDispatch = false;
              throw new PersonVmError('RUNTIME_NOT_READY');
            }
            const port = { hostPort: 32840, guestPort: 32841 };
            return {
              binding,
              rosterDigest: roster.digest,
              slots: [port],
              endpoints: roster.entries.map((entry) => ({ ...entry, ...port })),
            };
          },
          async assertWebEndpoints() {},
        },
        runtime: {
          ...f.h.runtime,
          async retireAfterNativeStop() {},
          afterAccountPhysicalStart: successorOpened,
          assertScheduledReady: successorReady,
        },
      });
      const source = createProductionScheduledWakeSource(
        successor,
        2,
        f.db,
        'account',
      );
      let admit = false;
      const wake = createProductionScheduledWake({
        startup: { activityCatalogs: () => [] },
        database: f.db,
        account: f.upgradeActivity,
        source,
        lifetime: lifetime.signal,
        admissionOpen: () => admit,
      });
      try {
        await wake.pause(vmSignal());
        const prepareWake = (
          request: Parameters<typeof wake.prepareAccountUpgradeStop>[0],
          signal: AbortSignal,
        ) =>
          wake.prepareAccountUpgradeStop(
            request,
            signal,
            async (tx, active) => {
              await assertDEntryCutoverAdmission(tx, 'account', active);
            },
          );
        if (scenario === 'denied stop retry') {
          const lock = deferred();
          const ready = deferred();
          let holder: Promise<unknown> | undefined;
          try {
            await expect(
              f.drain({
                async prepareWake(request, signal) {
                  const plan = await prepareWake(request, signal);
                  holder = f.db.begin(async (tx) => {
                    await tx`select id from allrice_employee_instances where id=${once.employee.id} for update`;
                    ready.resolve();
                    await lock.promise;
                  });
                  await ready.promise;
                  return plan;
                },
              }),
            ).rejects.toBeDefined();
            expect(await f.store.read(f.binding.personId)).toMatchObject({
              phase: 'running',
            });
          } finally {
            lock.resolve();
            await holder;
          }
          expect(
            await scheduleStore.readUpgradeHandoff(vmSignal()),
          ).toMatchObject({ count: 0 });
        }
        await f.drain({ prepareWake });
        expect(await f.account.read(f.binding.personId)).toMatchObject({
          phase: 'stopped',
        });
        const [plan] = foreground
          ? await f.db`select plan_id from person_vm_scheduled_wakes
            where person_id=${f.binding.personId} and state='waiting' order by updated_at desc limit 1`
          : await f.db`update person_vm_scheduled_wakes
            set wake_at=clock_timestamp()-interval '30 minutes' where plan_id=(
              select plan_id from person_vm_scheduled_wakes where person_id=${f.binding.personId}
                and state='waiting' order by updated_at desc limit 1
            ) returning plan_id`;
        if (revoked) {
          await f.db`update allrice_employee_instances set archived_at=clock_timestamp(),updated_at=clock_timestamp()
          where id=${once.employee.id}`;
          if (scenario === 'reauthorized employee')
            await f.db`update allrice_employee_instances set archived_at=null,updated_at=clock_timestamp()
            where id=${once.employee.id}`;
          expect(
            await f.db`select state from person_vm_scheduled_wakes where plan_id=${plan!.plan_id}`,
          ).toEqual([{ state: 'blocked' }]);
        }
        expect(plan?.plan_id).toBeDefined();
        const proof = await scheduleStore.readUpgradeHandoff(
          vmSignal(),
          125_000,
        );
        expect(proof.count).toBe(1);
        if (scenario === 'scheduled') {
          const claim = await scheduleStore.claim(30_000);
          expect(claim?.planId).toBe(plan!.plan_id);
          const dispatch = vi.fn(async () => {});
          await f.db.begin(async (tx) => {
            await tx`select pg_advisory_xact_lock(hashtextextended('d_entry_rollout_policy',0))`;
            await expect(
              scheduleStore.withClaimAuthority(claim!, vmSignal(), dispatch),
            ).rejects.toMatchObject({
              code: '55P03',
              message: 'D entry release policy is being published',
            });
            await tx`select plan_id from person_vm_scheduled_wakes where plan_id=${claim!.planId} for update nowait`;
          });
          expect(dispatch).not.toHaveBeenCalled();
          await expect(scheduleStore.releaseUnusedClaim(claim!)).resolves.toBe(
            true,
          );
        }
        const restarted = createProductionScheduledWake({
          startup: { activityCatalogs: () => [] },
          database: f.db,
          account: f.upgradeActivity,
          source,
          lifetime: lifetime.signal,
          admissionOpen: () => admit,
        });
        restarted.start();
        await vi.waitFor(() => expect(restarted.readyForRecovery()).toBe(true));
        expect(await scheduleStore.readUpgradeHandoff(vmSignal())).toEqual(
          proof,
        );
        expect(successorOpened).not.toHaveBeenCalled();
        admit = true;
        if (failBeforeDispatch) {
          await expect(
            successor.start(context, vmSignal()),
          ).rejects.toMatchObject({
            code: 'RUNTIME_NOT_READY',
          });
          expect(successorOpened).not.toHaveBeenCalled();
          expect(
            await f.db`select state,attempts from person_vm_scheduled_wakes
          where plan_id=${plan!.plan_id}`,
          ).toEqual([{ state: 'waiting', attempts: 0 }]);
        }
        if (foreground) {
          await expect(
            successor.start(context, vmSignal()),
          ).resolves.toMatchObject({ phase: 'running' });
        }
        await vi.waitFor(
          () => expect(successorReady).toHaveBeenCalledOnce(),
          9000,
        );
        await vi.waitFor(async () =>
          expect(
            await scheduleStore.readUpgradeHandoff(vmSignal()),
          ).toMatchObject({ count: 0 }),
        );
        expect(await f.store.read(f.binding.personId)).toMatchObject({
          phase: 'running',
          leaseEpoch:
            f.binding.leaseEpoch +
            (scenario === 'revoked foreground retry' ? 2 : 1),
        });
        expect(
          await f.db`select state,attempts from person_vm_scheduled_wakes
        where plan_id=${plan!.plan_id}`,
        ).toEqual([{ state: 'ready', attempts: 1 }]);
        expect(await scheduleStore.claim(300_000)).toBeNull();
        expect(successorOpened).toHaveBeenCalledOnce();
        await restarted.close();
      } finally {
        lifetime.abort();
        await wake.close();
        await f.db`delete from person_vm_scheduled_wakes where person_id=${f.binding.personId}`;
      }
    },
    25_000,
  );

  async function predecessorGatewayPermit(
    f: Awaited<ReturnType<typeof setup>>,
  ) {
    const permitId = randomUUID();
    const owner = randomUUID();
    const { personId, organizationId, vmId, instanceId, leaseEpoch } =
      f.binding;
    await f.db`insert into person_vm_admission_permits
      (permit_id,owner_ref,person_id,organization_id,vm_id,instance_id,lease_epoch,
        participant,operation_id,disposition)
      values (${permitId},${owner},${personId},${organizationId},${vmId},
        ${instanceId},${leaseEpoch},'gateway',${randomUUID()},'active')`;
    return { permitId, owner };
  }

  it.each(['job joined', 'VM stopped'] as const)(
    'recovers an exact orphan Gateway permit with %s evidence and commits its original owner audit',
    async (evidence) => {
      const f = await setup({ predecessor: true });
      const permit = await predecessorGatewayPermit(f);
      if (evidence === 'VM stopped') {
        f.h.states.set(f.binding.vmId, 'stopped');
      } else {
        f.inspectAccountGuestJob.mockRejectedValueOnce(
          Error('Guest control closed 1006'),
        );
        await expect(f.drain({ recoverPermits: true })).rejects.toMatchObject({
          code: 'ACTIVITY_UNKNOWN',
        });
        expect(await f.account.readPhysicalStop(f.host)).toBeNull();
        expect(
          await f.db`select 1 from person_vm_admission_permits
          where permit_id=${permit.permitId}`,
        ).toHaveLength(1);
        expect(f.h.log).not.toContain('native:stop');
      }
      await f.drain({ recoverPermits: true });
      expect(
        await f.db`select 1 from person_vm_admission_permits
        where permit_id=${permit.permitId}`,
      ).toHaveLength(0);
      expect(await f.account.readPhysicalStop(f.host)).toMatchObject({
        kind: 'vm-stopped',
        host: f.host,
      });
      expect(
        await f.db`select reason, metadata from allrice_audit_events
        where resource_id=${f.binding.vmId} and action='person_vm.admission.reclaim-predecessor'`,
      ).toEqual([
        {
          reason: evidence === 'job joined' ? 'job-joined' : 'vm-stopped',
          metadata: expect.objectContaining({
            host: f.host,
            permits: [
              expect.objectContaining({
                ...permit,
                participant: 'gateway',
                disposition: 'active',
              }),
            ],
            ...(evidence === 'job joined' && { receiptId: f.jobId }),
          }),
        },
      ]);
    },
  );

  it('keeps the exact predecessor permit while a closed_at provider receipt is still unjoined', async () => {
    const f = await setup({ predecessor: true });
    const permit = await predecessorGatewayPermit(f);
    const call = randomUUID(),
      attempt = randomUUID(),
      modelOwner = randomUUID();
    await f.db`insert into allrice_model_gateway_calls
      (id,native_key,person_id,organization_id,binding,request_digest)
      values (${call},${call},${f.binding.personId},${f.binding.organizationId},
        ${f.db.json({ vm: f.binding })},${call})`;
    await f.db`insert into allrice_model_gateway_attempts
      (id,call_id,person_id,owner_id,kind,protocol,receipt,closed_at)
      values (${attempt},${call},${f.binding.personId},${modelOwner},'model','opaque',
        '{"outcome":"unknown"}',clock_timestamp())`;
    await f.db`insert into allrice_model_gateway_slots(person_id,slot,owner_id,attempt_id)
      values (${f.binding.personId},1,${modelOwner},${attempt})`;
    await expect(f.drain({ recoverPermits: true })).rejects.toMatchObject({
      code: 'ACTIVITY_UNKNOWN',
    });
    expect(f.h.log).not.toContain('native:stop');
    expect(
      await f.db`select permit_id from person_vm_admission_permits
      where person_id=${f.binding.personId}`,
    ).toEqual([{ permit_id: permit.permitId }]);
    expect(
      await f.db`select receipt,recovery_evidence_ref from allrice_model_gateway_attempts
      where id=${attempt}`,
    ).toEqual([
      { receipt: { outcome: 'unknown' }, recovery_evidence_ref: null },
    ]);
    expect(
      await f.db`select attempt_id from allrice_model_gateway_slots
      where owner_id=${modelOwner}`,
    ).toEqual([{ attempt_id: attempt }]);
  });

  it('retains current Gateway custody while an older epoch still owns an unfinished A2 write', async () => {
    const f = await setup({ predecessor: true });
    const permit = await predecessorGatewayPermit(f);
    const operationId = randomUUID(),
      employee = randomUUID();
    const { host, tenant, db } = f;
    await db`insert into allrice_d_entry_a2_write_operations
      (operation_id,organization_id,workspace_id,person_id,employee_instance_id,employee_id,
       vm_id,instance_id,lease_epoch,generation,job_id,native_session_id)
      values (${operationId},${host.organizationId},${tenant.workspace},${host.personId},
        ${employee},${employee},${host.vmId},${randomUUID()},${host.leaseEpoch - 1},
        ${randomUUID()},${randomUUID()},${randomUUID()})`;
    await expect(f.drain({ recoverPermits: true })).rejects.toMatchObject({
      code: 'ACTIVITY_UNKNOWN',
    });
    expect(
      await db`select permit_id from person_vm_admission_permits
      where person_id=${host.personId}`,
    ).toEqual([{ permit_id: permit.permitId }]);
    expect(
      await db`select finished_at from allrice_d_entry_a2_write_operations
      where operation_id=${operationId}`,
    ).toEqual([{ finished_at: null }]);
    expect(
      await db`select 1 from allrice_audit_events where resource_id=${host.vmId}
      and action='person_vm.admission.reclaim-predecessor'`,
    ).toHaveLength(0);
    expect(f.h.log).not.toContain('native:stop');
  });

  it('blocks reclaim while an unseen provider intent holds the actual Gateway registration lock', async () => {
    const f = await setup({ predecessor: true });
    const permit = await predecessorGatewayPermit(f);
    const callId = randomUUID(),
      attemptId = randomUUID();
    await f.db`insert into allrice_model_gateway_calls
      (id,native_key,person_id,organization_id,binding,request_digest)
      values (${callId},${callId},${f.host.personId},${f.host.organizationId},
        ${f.db.json({ vm: f.binding, provider: 'deepseek' })},${callId})`;
    const inserted = deferred(),
      commit = deferred();
    const registration = f.db.begin(async (tx) => {
      const store = createPostgresModelGatewayStore(f.db, undefined, tx);
      expect(
        await store.tryStartAttempt({
          id: attemptId,
          callId,
          personId: f.host.personId,
          ownerId: randomUUID(),
          kind: 'model',
          protocol: 'opaque',
        }),
      ).toBe(true);
      inserted.resolve();
      await commit.promise;
    });
    try {
      await Promise.race([inserted.promise, registration]);
      expect(
        await f.db`select 1 from allrice_model_gateway_attempts where id=${attemptId}`,
      ).toHaveLength(0);
      await expect(f.drain({ recoverPermits: true })).rejects.toMatchObject({
        code: 'ACTIVITY_UNKNOWN',
      });
      expect(
        await f.db`select permit_id from person_vm_admission_permits
        where person_id=${f.host.personId}`,
      ).toEqual([{ permit_id: permit.permitId }]);
      expect(
        await f.db`select 1 from allrice_audit_events where resource_id=${f.host.vmId}
        and action='person_vm.admission.reclaim-predecessor'`,
      ).toHaveLength(0);
      expect(f.h.log).not.toContain('native:stop');
    } finally {
      commit.resolve();
      await registration;
    }
    expect(
      await f.db`select attempt_id from allrice_model_gateway_slots
      where person_id=${f.host.personId}`,
    ).toEqual([{ attempt_id: attemptId }]);
    await expect(f.drain({ recoverPermits: true })).rejects.toMatchObject({
      code: 'ACTIVITY_UNKNOWN',
    });
  });

  it('keeps a Gateway permit from another epoch even with exact current Guest join', async () => {
    const f = await setup({ predecessor: true });
    const permit = await predecessorGatewayPermit(f);
    await f.db`update person_vm_admission_permits set lease_epoch=lease_epoch-1
      where permit_id=${permit.permitId}`;
    await expect(f.drain({ recoverPermits: true })).rejects.toMatchObject({
      code: 'VM_ACTIVE',
    });
    expect(
      await f.db`select 1 from person_vm_admission_permits
      where permit_id=${permit.permitId}`,
    ).toHaveLength(1);
    expect(f.h.log).not.toContain('native:stop');
    expect(await f.account.readPhysicalStop(f.host)).toBeNull();
  });

  it('maintenance needs a real stop receipt before it reclaims a terminal VM permit', async () => {
    const f = await setup({ predecessor: true });
    const [user] =
      await f.db`select email from allrice_users where id=${f.host.personId}`;
    const login = await createSession(f.host.personId);
    const context = { ...f.context, sessionId: login.id };
    vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', user!.email);
    try {
      const ports = (await f.store.read(f.binding.personId))!.gatewayPorts;
      const withPredecessorFence = vi.fn<
        Parameters<
          typeof createAccountUpgradeMaintenance
        >[0]['withPredecessorFence']
      >(async (binding, fencedPorts, signal, work) => {
        expect(binding).toMatchObject(f.binding);
        expect(fencedPorts).toEqual(ports);
        signal.throwIfAborted();
        return work();
      });
      const recoverPredecessor = vi.fn(async () => {
        throw new PersonVmError('ACTIVITY_UNKNOWN');
      });
      const maintain = createAccountUpgradeMaintenance({
        database: f.db,
        vm: f.store,
        admission: f.admission,
        withPredecessorFence,
        recoverPredecessor,
      });
      const publish = vi.fn();
      const target = {
        bootId: randomUUID(),
        personId: f.host.personId,
        vmId: f.host.vmId,
        generation: f.host.generation,
        operation: 'handoff-confirmed-inactive' as const,
      };
      await f.drain({ recoverPermits: true });
      const permit = await predecessorGatewayPermit(f);
      const [savedStop] =
        await f.db`delete from person_vm_audit where vm_id=${f.host.vmId}
        and action='stop' and result='succeeded' returning request_id`;
      // The durable phase and empty egress alone do not certify reclamation.
      await expect(
        maintain(context, target, vmSignal(), publish),
      ).rejects.toMatchObject({
        code: 'ACTIVITY_UNKNOWN',
      });
      expect(publish).not.toHaveBeenCalled();
      expect(recoverPredecessor).not.toHaveBeenCalled();
      expect(
        await f.db`select 1 from person_vm_admission_permits
        where permit_id=${permit.permitId}`,
      ).toHaveLength(1);
      await f.db`insert into person_vm_audit
        (vm_id,person_id,organization_id,lease_epoch,action,result,request_id)
        values (${f.host.vmId},${f.host.personId},${f.host.organizationId},
          ${f.host.leaseEpoch},'stop','succeeded',${savedStop!.request_id})`;
      const signal = vmSignal();
      const recovery: NonNullable<
        Parameters<typeof reconcileAccountUpgradeReceipts>[2]
      > = {
        withFence: withPredecessorFence,
        reclaim: (tx, proof) =>
          reclaimStoppedAccountPermits(
            f.db,
            f.admission,
            tx,
            context,
            proof,
            signal,
          ),
      };
      const recoverNormally = f.admission.recoverFencedPredecessorPermits.bind(
        f.admission,
      );
      const loseAuthority = vi
        .spyOn(f.admission, 'recoverFencedPredecessorPermits')
        .mockImplementationOnce(async (...args) => {
          // Expire the fixture login after the initial authority fence. Its
          // clock fact changes inside this transaction, so denial rolls it back.
          await args[2]`update allrice_sessions
            set created_at=clock_timestamp()-interval '2 seconds',
              expires_at=clock_timestamp()-interval '1 second'
            where id=${login.id}`;
          return recoverNormally(...args);
        });
      await expect(
        reconcileAccountUpgradeReceipts(f.db, signal, recovery),
      ).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      expect(loseAuthority).toHaveBeenCalledOnce();
      expect(
        await f.db`select 1 from person_vm_admission_permits
        where permit_id=${permit.permitId}`,
      ).toHaveLength(1);
      expect(
        await f.db`select 1 from allrice_audit_events where resource_id=${f.host.vmId}
        and action='person_vm.admission.reclaim-predecessor'`,
      ).toHaveLength(0);
      loseAuthority.mockRestore();
      await reconcileAccountUpgradeReceipts(f.db, signal, recovery);
      expect(
        await f.db`select 1 from person_vm_admission_permits
        where permit_id=${permit.permitId}`,
      ).toHaveLength(0);
      await maintain(context, target, vmSignal(), publish);
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          host: expect.objectContaining({ phase: 'stopped' }),
          blockers: expect.objectContaining({ permits: false }),
        }),
      );
      expect(
        await f.db`select metadata->>'receiptId' as receipt from allrice_audit_events
        where resource_id=${f.host.vmId} and action='person_vm.admission.reclaim-predecessor'`,
      ).toEqual([{ receipt: savedStop!.request_id }]);
    } finally {
      await revokeSession(login.token);
    }
  });

  describe('crash before physical stop with a detached retained image', () => {
    afterEach(() =>
      vi.mocked(upgradeFence.assertNoPreviousWorker).mockRestore(),
    );

    const authorizeCrash: AccountCrashStopAuthority = async (signal, tx) => {
      await assertDEntryCutoverAdmission(tx, 'account', signal);
    };

    async function crashed() {
      const listener = createTcpServer();
      const ready = once(listener, 'listening');
      listener.listen(0, '127.0.0.1');
      await ready;
      const { port } = listener.address() as AddressInfo;
      await new Promise<void>((resolve, reject) =>
        listener.close((error) => (error ? reject(error) : resolve())),
      );
      const f = await setup({ predecessor: true, gatewayPort: port });
      f.h.mounts.delete(f.binding.vmId);
      f.h.states.set(f.binding.vmId, 'stopped');
      f.h.active.clear();
      f.h.log.length = 0;
      const ps = vi
        .spyOn(upgradeFence, 'assertNoPreviousWorker')
        .mockResolvedValue(undefined);
      const disk = {
        inspectMount: vi.fn(f.h.disk.inspectMount!),
        verifyDeletionDetached: vi.fn(async ({ vmId }: { vmId: string }) => {
          expect(f.h.mounts.has(vmId)).toBe(false);
          return '/synthetic/' + vmId;
        }),
      };
      const recover = createAccountCrashRecovery({
        store: f.store,
        disk,
        diskRoot: '/synthetic',
        nativeBinary: '/synthetic/msb',
        listenAddress: '127.0.0.1',
        hasLocalOwner: () => false,
      });
      const recoverForDrain: NonNullable<
        Parameters<typeof stopAccountForUpgrade>[0]['recoverDetachedVm']
      > = (requestId, signal, authorize) =>
        recover(
          f.binding,
          requestId,
          signal,
          async (active, tx, deferAudit) => {
            await authorizeCrash(active, tx, deferAudit);
            await authorize(active, tx, deferAudit);
          },
        );
      return { ...f, disk, ps, recover, recoverForDrain };
    }

    it('reclaims the exact Gateway permit before detached crash publication in one transaction', async () => {
      const f = await crashed();
      const permit = await predecessorGatewayPermit(f);
      await f.drain({
        recoverDetachedVm: f.recoverForDrain,
        recoverPermits: true,
      });
      expect(
        await f.db`select 1 from person_vm_admission_permits
        where permit_id=${permit.permitId}`,
      ).toHaveLength(0);
      expect(await f.store.read(f.binding.personId)).toMatchObject({
        phase: 'stopped',
        leaseOwner: null,
        egressReceipt: null,
      });
      expect(
        await f.db`select reason, metadata from allrice_audit_events
        where resource_id=${f.host.vmId} and action='person_vm.admission.reclaim-predecessor'`,
      ).toEqual([
        {
          reason: 'detached',
          metadata: expect.objectContaining({
            host: f.host,
            permits: [expect.objectContaining(permit)],
          }),
        },
      ]);
    });

    async function recordPriorHostJoin(f: Awaited<ReturnType<typeof crashed>>) {
      const receiptId = randomUUID();
      await expect(
        f.account.confirmStopped({
          kind: 'job-joined',
          host: f.host,
          jobId: f.jobId,
          receiptId,
        }),
      ).resolves.toBe(true);
      expect(await f.store.read(f.host.personId)).toMatchObject({
        phase: 'running',
      });
      return receiptId;
    }

    async function assertCrashStop(
      f: Awaited<ReturnType<typeof crashed>>,
      priorReceipt?: string,
    ) {
      expect(await f.store.read(f.host.personId)).toMatchObject({
        ...f.binding,
        phase: 'stopped',
        leaseOwner: null,
        egressReceipt: null,
        diskRetained: true,
        stoppedAt: expect.any(String),
      });
      const stopped = await f.account.read(f.host.personId);
      expect(stopped).toMatchObject({
        key: f.host,
        phase: 'stopped',
        stopReason: 'crash',
      });
      const [receipt] =
        await f.db`select stop_receipt from allrice_d_entry_account_hosts where person_id=${f.host.personId}`;
      const audits =
        await f.db`select request_id, action, result from person_vm_audit
        where vm_id=${f.host.vmId} and action in ('stop','stop.crash-detached') order by id`;
      const crashRequest = audits[0]?.request_id;
      expect(crashRequest).toEqual(expect.any(String));
      expect(receipt?.stop_receipt).toEqual(priorReceipt ?? crashRequest);
      if (priorReceipt) expect(crashRequest).not.toBe(priorReceipt);
      expect(audits).toEqual(
        ['stop', 'stop.crash-detached'].map((action) => ({
          request_id: crashRequest,
          action,
          result: 'succeeded',
        })),
      );
      expect(f.h.log).toEqual([]);
      expect(f.disk.verifyDeletionDetached).toHaveBeenCalledOnce();
      expect(f.ps).toHaveBeenCalledWith('/synthetic', expect.any(AbortSignal), {
        vmId: f.host.vmId,
        nativeBinary: '/synthetic/msb',
      });
    }

    it.each([false, true])(
      'records an audited crash and cold starts on a fresh epoch (prior Host join: %s)',
      async (priorJoin) => {
        const f = await crashed();
        const priorReceipt = priorJoin
          ? await recordPriorHostJoin(f)
          : undefined;
        await expect(
          f.recover(f.binding, randomUUID(), vmSignal(), authorizeCrash),
        ).resolves.toBe(true);
        await assertCrashStop(f, priorReceipt);
        const expectedEpoch = f.binding.leaseEpoch + 1;
        await expect(
          f.vm.start(f.context, vmSignal(), {
            vmId: f.binding.vmId,
            instanceId: null,
            leaseEpoch: expectedEpoch,
            assertAuthority: async () => {},
          }),
        ).resolves.toMatchObject({ phase: 'running' });
        const binding = await f.vm.resolve(f.context, vmSignal());
        expect(binding).toMatchObject({
          vmId: f.host.vmId,
          leaseEpoch: expectedEpoch,
        });
        expect(binding.instanceId).not.toEqual(f.host.instanceId);
        expect(f.h.log).toContain('native:start');
        expect(f.h.log).not.toContain('native:create');
        const { kind, record } = await f.account.reserve(binding);
        expect(kind).toBe('launch');
        expect(record.key.generation).not.toBe(f.host.generation);
        await f.account.registerJob(record.key, randomUUID());
        await f.account.publishReady(record.key);
        expect(await f.account.read(f.host.personId)).toMatchObject({
          key: record.key,
          phase: 'running',
        });
      },
    );

    it.each([false, true])(
      'drains without attaching or dispatching a native stop (prior Host join: %s)',
      async (priorJoin) => {
        const f = await crashed();
        const priorReceipt = priorJoin
          ? await recordPriorHostJoin(f)
          : undefined;
        await f.drain({ recoverDetachedVm: f.recoverForDrain });
        await assertCrashStop(f, priorReceipt);
        await expect(
          f.store.listUpgradeCandidates(vmSignal()),
        ).resolves.not.toContainEqual(
          expect.objectContaining({ vmId: f.host.vmId }),
        );
      },
    );

    it.each([
      ['mounted', false],
      ['unknown', false],
      ['live VM', false],
      ['old Worker', false],
      ['lease owner', false],
      ['A2 write', false],
      ['active task', false],
      ['tool operation', false],
      ['A2 write', true],
      ['active task', true],
      ['tool operation', true],
    ] as const)(
      'refuses to stop the predecessor VM with %s (prior Host join: %s)',
      async (blocker, priorJoin) => {
        const f = await crashed();
        const { db, host } = f;
        let priorReceipt: string | undefined;
        const check = () =>
          f.recover(f.binding, randomUUID(), vmSignal(), authorizeCrash);
        if (blocker === 'mounted') {
          f.h.mounts.add(host.vmId);
          f.h.states.set(host.vmId, 'running');
          f.holdOldGuest();
          await expect(check()).resolves.toBe(false);
          await expect(
            f.drain({ recoverDetachedVm: f.recoverForDrain }),
          ).rejects.toMatchObject({ code: 'ACTIVITY_UNKNOWN' });
        } else {
          let code = 'ACTIVITY_UNKNOWN';
          if (blocker === 'unknown')
            f.disk.inspectMount.mockResolvedValue({ state: 'unknown' });
          if (blocker === 'live VM')
            f.ps.mockRejectedValue(new PersonVmError('ACTIVITY_UNKNOWN'));
          if (blocker === 'old Worker') {
            code = 'LEASE_CONFLICT';
            f.ps.mockRejectedValue(new PersonVmError('LEASE_CONFLICT'));
          }
          if (blocker === 'lease owner') {
            code = 'LEASE_LOST';
            await db`update person_virtual_machines set lease_owner=${randomUUID()},
              lease_expires_at=clock_timestamp()+interval '5 minutes' where person_id=${host.personId}`;
          }
          if (blocker === 'A2 write') {
            const employee = randomUUID();
            const instanceId = priorJoin ? randomUUID() : host.instanceId;
            const epoch = priorJoin ? host.leaseEpoch - 1 : host.leaseEpoch;
            await db`insert into allrice_d_entry_a2_write_operations
              (operation_id,organization_id,workspace_id,person_id,employee_instance_id,employee_id,
                vm_id,instance_id,lease_epoch,generation,job_id,native_session_id)
              values (${randomUUID()},${host.organizationId},${f.tenant.workspace},${host.personId},${employee},${employee},
              ${host.vmId},${instanceId},${epoch},${host.generation},${f.jobId},${randomUUID()})`;
          }
          if (blocker === 'active task') {
            await db`insert into allrice_d_entry_task_quotas (person_id) values (${host.personId})`;
            await db`insert into allrice_d_entry_task_queue
              (position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,thread_id,
                vm_id,native_session_id,source,request_id,login_session_id,input,state,claim_id,claim_instance_id,
                claim_epoch,claim_generation,native_attempt_id,native_operation,native_instance_id,native_epoch,native_generation)
              values (1,1,${host.personId},${host.organizationId},${f.tenant.workspace},${randomUUID()},${randomUUID()},
                ${host.vmId},${randomUUID()},'prompt',${randomUUID()},${randomUUID()},'{}','dispatching',${randomUUID()},
                ${host.instanceId},${host.leaseEpoch},${host.generation},${randomUUID()},'dispatch',${host.instanceId},
                ${host.leaseEpoch},${host.generation})`;
          }
          if (blocker === 'tool operation') {
            const claim = randomUUID();
            const operationId = randomUUID();
            await db`update allrice_runs set execution_spec='{"generation":"4.0"}' where id=${f.task.runId}`;
            await db`insert into allrice_d_entry_business_run_origins (run_id,origin)
              values (${f.task.runId},${db.json({ employee: { session: host } })})`;
            await db`insert into allrice_run_events (id,organization_id,workspace_id,run_id,sequence,event_type,payload)
              values (${claim},${host.organizationId},${f.tenant.workspace},${f.task.runId},0,'harness.native',
                ${db.json({ source: 'dsh-native-tool-operation-v1', kind: 'claim', callKey: 'sha256:' + 'a'.repeat(64), operationId })})`;
            await db`insert into allrice_task_resource_waits
              (id,run_id,organization_id,workspace_id,worker_id,call_id,a5_call_id,operation_id,state,reason)
              values (${randomUUID()},${f.task.runId},${host.organizationId},${f.tenant.workspace},
                ${f.worker.workerId},${claim},${claim},${operationId},'executing','none')`;
          }
          if (priorJoin) priorReceipt = await recordPriorHostJoin(f);
          await expect(check()).rejects.toMatchObject({ code });
        }
        expect(await f.store.read(host.personId)).toMatchObject({
          phase: 'running',
          egressReceipt: expect.any(Object),
        });
        expect(await f.account.read(host.personId)).toMatchObject({
          key: host,
          phase: priorJoin ? 'stopped' : 'running',
          stopReason: priorJoin ? 'crash' : null,
        });
        expect(
          await db`select stop_receipt from allrice_d_entry_account_hosts where person_id=${host.personId}`,
        ).toEqual([{ stop_receipt: priorReceipt ?? null }]);
        expect(
          await db`select id from person_vm_audit where vm_id=${host.vmId} and action='stop.crash-detached'`,
        ).toEqual([]);
        expect(f.h.log).toEqual([]);
      },
    );

    it('refuses a concurrent account writer at the VM row fence and releases its lifecycle mutex', async () => {
      const f = await crashed();
      const writerLocked = deferred<void>();
      const release = deferred<void>();
      const writer = f.account.withWriter(f.host, async () => {
        writerLocked.resolve();
        await release.promise;
      });
      void writer.catch(() => {});
      const recover = () =>
        f.recover(f.binding, randomUUID(), vmSignal(), authorizeCrash);
      try {
        await Promise.race([writerLocked.promise, writer]);
        await expect(recover()).rejects.toMatchObject({
          code: 'ACTIVITY_UNKNOWN',
        });
        expect(await f.account.read(f.host.personId)).toMatchObject({
          phase: 'running',
        });
      } finally {
        release.resolve();
        await writer;
      }
      await expect(recover()).resolves.toBe(true);
    });
  });

  it('declines enabled schedules and a changed proof, then retains the disk without an idle window', async () => {
    const f = await setup();
    f.schedule();
    await expect(f.drain()).rejects.toMatchObject({ code: 'ACTIVITY_UNKNOWN' });
    f.disableSchedule();
    await expect(
      f.drain({ beforeDispatch: f.changeRevision }),
    ).rejects.toMatchObject({ code: 'ACTIVITY_UNKNOWN' });
    expect(f.h.states.get(f.host.vmId)).toBe('running');
    expect(f.h.mounts.has(f.host.vmId)).toBe(true);
    expect(f.h.log).not.toContain('native:stop');

    await f.drain();
    expect(f.h.states.get(f.host.vmId)).toBe('stopped');
    expect(f.h.mounts.has(f.host.vmId)).toBe(false);
    expect(f.h.disks.has(f.host.vmId)).toBe(true);
    expect(await f.store.read(f.host.personId)).toMatchObject({
      ...f.binding,
      phase: 'stopped',
      leaseOwner: null,
      diskRetained: true,
      egressReceipt: null,
    });
    expect(await f.account.read(f.host.personId)).toMatchObject({
      phase: 'stopped',
    });
    expect(await f.account.readPhysicalStop(f.host)).toMatchObject({
      kind: 'vm-stopped',
      host: f.host,
    });
    const audits = await f.db`select action,request_id from person_vm_audit
      where person_id=${f.host.personId} and vm_id=${f.host.vmId}
        and lease_epoch=${f.host.leaseEpoch} and result='succeeded'
        and action in ('stop.idle-dispatch','stop') order by id`;
    expect(audits.map(({ action }) => action)).toEqual([
      'stop.idle-dispatch',
      'stop',
    ]);
    expect(audits[1]!.request_id).toBe(audits[0]!.request_id);
    const read = f.store.read.bind(f.store);
    const recovery = vi
      .spyOn(f.store, 'read')
      .mockImplementationOnce((personId, signal, tx) => {
        expect(PostgresPersonVmStore.usesDedicatedReads()).toBe(true);
        return read(personId, signal, tx);
      });
    try {
      await expect(
        f.vm.recoverJoinedIdleStop(f.binding, vmSignal()),
      ).resolves.toBe(true);
      expect(recovery).toHaveBeenCalledOnce();
      expect(f.h.log.filter((step) => step === 'native:stop')).toHaveLength(1);
    } finally {
      recovery.mockRestore();
    }
  });

  it('allows upgrade drain with current browser presence and a pending heartbeat proof', async () => {
    const f = await setup();
    const page = new AbortController();
    const heartbeat = deferred();
    f.idle.observeBrowserPresence(f.host, page.signal);
    const pending = f.idle.trackBrowserPresence(
      f.host,
      page.signal,
      page.signal,
      heartbeat.promise,
    );
    try {
      await f.drain();
      expect(f.h.states.get(f.host.vmId)).toBe('stopped');
      expect((await f.store.read(f.host.personId))?.leaseOwner).toBeNull();
    } finally {
      page.abort();
      heartbeat.resolve();
      await pending;
    }
  });

  it('gracefully closes an idle HTTP 101 browser before native stop and rejects a new connection during dispatch', async () => {
    const f = await setup();
    const login = await createSession(f.host.personId);
    const ready = deferred();
    const browser = await openBrowser({
      host: f.host,
      signal: vmSignal(),
      idle: f.idle,
      workspaceId: f.tenant.workspace,
      token: login.token,
      async assertCurrent() {},
      async assertEligible() {},
      async unexpected() {
        throw Error('Unexpected browser operation');
      },
      waitForDirectory: () => ready.promise,
    });
    const limit = { signal: AbortSignal.timeout(5000) };
    const closed = once(browser.peer, 'close', limit);
    void closed.catch(() => {});
    const stop = f.h.native.stop.bind(f.h.native);
    vi.spyOn(f.h.native, 'stop').mockImplementationOnce(async (...args) => {
      expect((await closed)[0]).toBe(1012);
      expect(f.h.states.get(f.host.vmId)).toBe('running');
      const retry = browser.connect();
      const [failure] = await once(retry, 'error', limit);
      expect(failure).toMatchObject({
        message: 'Unexpected server response: 503',
      });
      await expect(
        f.account.withWriter(f.host, async () => {}),
      ).rejects.toThrow('D_ENTRY_ACCOUNT_HOST_FENCE');
      await stop(...args);
    });
    try {
      await expect(
        f.drain({ beforeDispatch: f.changeRevision }),
      ).rejects.toMatchObject({ code: 'ACTIVITY_UNKNOWN' });
      expect(browser.peer.readyState).toBe(WebSocket.OPEN);
      await f.drain();
      expect(f.h.native.stop).toHaveBeenCalledOnce();
      expect(browser.track).not.toHaveBeenCalled();
      expect(f.h.states.get(f.host.vmId)).toBe('stopped');
      expect(await f.store.read(f.host.personId)).toMatchObject({
        phase: 'stopped',
        leaseOwner: null,
      });
    } finally {
      ready.resolve();
      await browser.close();
      await revokeSession(login.token);
    }
  });

  it('cancels a handshake already checking authority even when that check returns after drain', async () => {
    const f = await setup();
    const login = await createSession(f.host.personId);
    const checking = deferred();
    const admit = deferred();
    const browser = await openBrowser({
      host: f.host,
      signal: vmSignal(),
      idle: f.idle,
      workspaceId: f.tenant.workspace,
      token: login.token,
      async assertCurrent() {
        checking.resolve();
        await admit.promise;
      },
      async assertEligible() {},
      async unexpected() {
        throw Error('Unexpected browser operation');
      },
      waitForHandshake: false,
    });
    const refused = once(browser.peer, 'error', {
      signal: AbortSignal.timeout(5000),
    });
    void refused.catch(() => {});
    try {
      await checking.promise;
      expect(browser.peer.readyState).toBe(WebSocket.CONNECTING);
      await f.drain();
      admit.resolve();
      expect((await refused)[0]).toMatchObject({
        message: 'Unexpected server response: 503',
      });
      expect(f.h.states.get(f.host.vmId)).toBe('stopped');
    } finally {
      admit.resolve();
      await browser.close();
      await revokeSession(login.token);
    }
  });

  it('protects a second handshake after the first peer on that document disconnects', async () => {
    const f = await setup();
    const login = await createSession(f.host.personId);
    const firstAuth = deferred();
    const finishAuth = deferred();
    const secondCheck = deferred();
    const finishCheck = deferred();
    const directory = deferred();
    const disconnected = deferred();
    let authReads = 0;
    let authorityChecks = 0;
    const limit = { signal: AbortSignal.timeout(5000) };
    const browser = await openBrowser({
      host: f.host,
      signal: vmSignal(),
      idle: f.idle,
      workspaceId: f.tenant.workspace,
      token: login.token,
      async beforeScopedAuthentication() {
        if (++authReads !== 1) return;
        firstAuth.resolve();
        await finishAuth.promise;
      },
      async assertCurrent() {
        if (++authorityChecks !== 2) return;
        secondCheck.resolve();
        await finishCheck.promise;
      },
      onConnected(connected) {
        if (!connected) disconnected.resolve();
      },
      async assertEligible() {},
      async unexpected() {
        throw Error('Unexpected browser operation');
      },
      waitForDirectory: () => directory.promise,
      waitForHandshake: false,
    });
    const delayed = once(browser.peer, 'error', limit);
    void delayed.catch(() => {});
    const waitFor = (reached: Promise<void>) =>
      Promise.race([
        reached,
        delayed.then(() => {
          throw Error('The delayed socket failed before the fence');
        }),
      ]);
    try {
      await waitFor(firstAuth.promise);
      const first = browser.connect();
      await once(first, 'open', limit);
      finishAuth.resolve();
      await waitFor(secondCheck.promise);
      const closed = once(first, 'close', limit);
      first.close();
      await closed;
      directory.resolve();
      await waitFor(disconnected.promise);
      await f.drain();
      finishCheck.resolve();
      expect((await delayed)[0]).toMatchObject({
        message: 'Unexpected server response: 503',
      });
      expect(f.h.states.get(f.host.vmId)).toBe('stopped');
    } finally {
      finishAuth.resolve();
      finishCheck.resolve();
      directory.resolve();
      await browser.close();
      await revokeSession(login.token);
    }
  });

  it('rejects new browser admission before HTTP 101 while workspace authentication is still pending', async () => {
    const f = await setup();
    const login = await createSession(f.host.personId);
    const checking = deferred();
    const finish = deferred();
    let connected = false;
    const browser = await openBrowser({
      host: f.host,
      signal: vmSignal(),
      idle: f.idle,
      workspaceId: f.tenant.workspace,
      token: login.token,
      async beforeScopedAuthentication() {
        checking.resolve();
        await finish.promise;
      },
      onConnected(value) {
        connected ||= value;
      },
      async assertCurrent() {},
      async assertEligible() {},
      async unexpected() {
        throw Error('Unexpected browser operation');
      },
      waitForHandshake: false,
    });
    const declined = once(browser.peer, 'error', {
      signal: AbortSignal.timeout(5000),
    });
    void declined.catch(() => {});
    try {
      await Promise.race([
        checking.promise,
        declined.then(() => {
          throw Error('Browser was declined before the maintenance fence');
        }),
      ]);
      await f.drain({
        async beforeDispatch() {
          finish.resolve();
          const [error] = await declined;
          expect(error).toMatchObject({
            message: 'Unexpected server response: 503',
          });
          expect(connected).toBe(false);
        },
      });
      expect(f.h.states.get(f.host.vmId)).toBe('stopped');
    } finally {
      finish.resolve();
      await browser.close();
      await revokeSession(login.token);
    }
  });

  it('drains after both native samples confirm a cold inbox with a historical repeat notice', async () => {
    const f = await setup();
    const nativeReads = coldRepeatActivityReads();
    f.native.readIdleSample.mockImplementation(async (host, active, frozen) => {
      expect(host).toEqual(f.host);
      expect(frozen?.owner).toBeTruthy();
      expect((await f.store.read(host.personId))?.leaseOwner).toBe(
        frozen?.owner,
      );
      const activity = await readNativeProfileActivity(nativeReads, active);
      return {
        quiet: activity.complete,
        busy: activity.work.size > 0,
        revision: 0,
      };
    });

    await f.drain();
    expect(f.native.readIdleSample).toHaveBeenCalledTimes(2);
    expect(nativeReads.projections).toHaveBeenCalledTimes(2);
    expect(f.h.log.filter((step) => step === 'native:stop')).toHaveLength(1);
    expect(f.h.states.get(f.host.vmId)).toBe('stopped');
    expect(f.h.mounts.has(f.host.vmId)).toBe(false);
    expect(await f.store.read(f.host.personId)).toMatchObject({
      phase: 'stopped',
      diskRetained: true,
      leaseOwner: null,
    });
  });

  it('stops and retains the VM after an orphan MCP dispatch ages out', async () => {
    const f = await setup();
    const { db, host, tenant } = f;
    const id = randomUUID(),
      employee = randomUUID(),
      session = randomUUID();
    await db.begin(async (tx) => {
      await tx`insert into allrice_user_mcp_connections
        (organization_id,workspace_id,person_id,app_key,provider,status,connection_generation,
         credential_revision,external_account_label,oauth_app_id,oauth_app_revision,composio_connected_account_id)
        values (${host.organizationId},${tenant.workspace},${host.personId},'gmail',
          'composio','active',1,1,'fixture mailbox','fixture-gmail-config',0,'ca_fixture_account')`;
      await tx`insert into allrice_user_mcp_operation_receipts
        (id,organization_id,workspace_id,person_id,app_key,employee_instance_id,native_session_id,
         task_id,tool,connection_generation,arguments_digest,outcome)
        values (${id},${host.organizationId},${tenant.workspace},${host.personId},'gmail',
          ${employee},${session},${randomUUID()},'send_email',1,${'a'.repeat(64)},'dispatching')`;
      await tx`insert into allrice_d_entry_a2_write_operations
        (operation_id,organization_id,workspace_id,person_id,employee_instance_id,employee_id,
         vm_id,instance_id,lease_epoch,generation,job_id,native_session_id)
        values (${id},${host.organizationId},${tenant.workspace},${host.personId},${employee},${employee},
          ${host.vmId},${host.instanceId},${host.leaseEpoch},${host.generation},${f.jobId},${session})`;
    });

    await expect(f.drain()).rejects.toMatchObject({ code: 'VM_ACTIVE' });
    expect(f.h.log).not.toContain('native:stop');
    await db`update allrice_user_mcp_operation_receipts
      set created_at=statement_timestamp()-interval '61 seconds' where id=${id}`;
    expect(
      await db`select finished_at from allrice_d_entry_a2_write_operations where operation_id=${id}`,
    ).toEqual([{ finished_at: null }]);

    await f.drain();
    expect(f.h.log.filter((step) => step === 'native:stop')).toHaveLength(1);
    await expect(f.store.read(host.personId)).resolves.toMatchObject({
      phase: 'stopped',
      diskRetained: true,
      leaseOwner: null,
    });
    expect(
      await db`select completion_kind from allrice_d_entry_a2_write_operations where operation_id=${id}`,
    ).toEqual([{ completion_kind: 'vm-stopped' }]);
  });

  it('refuses a once schedule which delivers between native activity and the inactive catalog row', async () => {
    const f = await setup();
    f.native.readIdleSample
      .mockResolvedValueOnce({ quiet: true, revision: 0 })
      .mockResolvedValueOnce({ quiet: false, revision: 0 });
    await expect(f.drain()).rejects.toMatchObject({ code: 'ACTIVITY_UNKNOWN' });
    expect(f.native.readIdleSample).toHaveBeenCalledTimes(2);
    expect(f.h.log).not.toContain('native:stop');
    expect(f.h.mounts.has(f.host.vmId)).toBe(true);
  });

  it.each([1, 2])(
    'blocks known native work at idle sample %s without stopping the VM',
    async (sample) => {
      const f = await setup();
      if (sample === 2)
        f.native.readIdleSample.mockResolvedValueOnce({
          quiet: true,
          revision: 0,
        });
      f.native.readIdleSample.mockResolvedValueOnce({
        busy: true,
        quiet: false,
        revision: 1,
      });
      await expect(f.drain()).rejects.toMatchObject({
        code: 'VM_ACTIVE',
        phase: 'CURRENT_ACTIVE',
      });
      expect(f.native.readIdleSample).toHaveBeenCalledTimes(sample);
      expect(f.h.log).not.toContain('native:stop');
      expect(f.h.mounts.has(f.host.vmId)).toBe(true);
      expect(f.h.states.get(f.host.vmId)).toBe('running');
    },
  );

  it.each(['joined', 'detach ack lost', 'still running'] as const)(
    'uses production predecessor observation without a local Account Host owner: %s',
    async (lane) => {
      const f = await setup({ predecessor: true });
      if (lane === 'still running') {
        f.holdOldGuest();
        await expect(f.drain()).rejects.toMatchObject({
          code: 'ACTIVITY_UNKNOWN',
          phase: 'PREDECESSOR_ACTIVITY_UNCONFIRMED',
        });
        expect(f.h.states.get(f.host.vmId)).toBe('running');
        expect(f.h.mounts.has(f.host.vmId)).toBe(true);
        expect(f.h.log).not.toContain('native:stop');
      } else {
        if (lane === 'detach ack lost') {
          const detach = f.h.disk.detach.bind(f.h.disk);
          const lost = vi
            .spyOn(f.h.disk, 'detach')
            .mockImplementationOnce(async (...args) => {
              await detach(...args);
              throw Error('fixture lost physical detach acknowledgement');
            });
          try {
            await expect(f.drain()).rejects.toMatchObject({
              code: 'CLEANUP_INCOMPLETE',
            });
            expect(f.h.mounts.has(f.host.vmId)).toBe(false);
            expect(
              (await f.store.read(f.host.personId))?.egressReceipt,
            ).toBeTruthy();
          } finally {
            lost.mockRestore();
          }
        }
        await f.drain();
        expect(f.h.states.get(f.host.vmId)).toBe('stopped');
        expect(f.h.mounts.has(f.host.vmId)).toBe(false);
        expect((await f.account.read(f.host.personId))?.phase).toBe('stopped');
        expect(f.h.log.filter((step) => step === 'native:stop')).toHaveLength(
          1,
        );
        const [dispatch, detach, completed] =
          await f.db`select action, request_id from person_vm_audit
          where vm_id=${f.host.vmId} and result='succeeded'
            and action in ('stop.idle-dispatch', 'stop.account-upgrade-detach', 'stop') order by id`;
        expect(dispatch?.action).toBe('stop.idle-dispatch');
        expect(detach?.action).toBe('stop.account-upgrade-detach');
        expect(completed).toMatchObject({
          action: 'stop',
          request_id: dispatch!.request_id,
        });
      }
      expect(f.inspectAccountGuestJob).toHaveBeenCalledTimes(
        lane === 'still running' ? 1 : 2,
      );
      expect(f.native.readIdleSample).not.toHaveBeenCalled();
      expect(f.h.log.filter((step) => step === 'egress:prepare')).toHaveLength(
        1,
      );
    },
  );

  it('releases cutover and login locks after dispatch while the exact native stop is still joining', async () => {
    const f = await setup();
    const [user] = await f.db<
      { email: string }[]
    >`select email from allrice_users where id=${f.tenant.user}`;
    const login = await createSession(f.tenant.user);
    const context = { ...f.context, sessionId: login.id };
    vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', user!.email);
    const entered = deferred();
    const finish = deferred();
    const physicalStop = f.h.native.stop.bind(f.h.native);
    const stop = vi
      .spyOn(f.h.native, 'stop')
      .mockImplementation(async (...args) => {
        entered.resolve();
        await finish.promise;
        return physicalStop(...args);
      });
    const stopping = f.drain({
      withDispatchAuthority: (active, work, tx) =>
        withAccountUpgradeAuthority(f.db, context, active, work, tx),
    });
    void stopping.catch(() => {});
    try {
      await Promise.race([entered.promise, stopping]);
      const owner = (await f.store.read(f.host.personId))?.leaseOwner;
      expect(owner).toBeTruthy();
      // The same physical session must be idle while it retains the VM
      // advisory lease. The cutover and admin locks are both acquirable.
      await expect
        .poll(
          () =>
            f.db.begin(async (tx) => {
              await tx`set local lock_timeout='300ms'`;
              const [cutover] =
                await tx`select pg_try_advisory_xact_lock(${0x41524943}::int, ${0x04010001}::int) as locked`;
              if (!cutover?.locked) return false;
              await tx`update allrice_sessions set revoked_at=clock_timestamp() where id=${login.id}`;
              return true;
            }),
          { timeout: 2_000 },
        )
        .toBe(true);
      const sessions = await f.db`with vm as (
        select hashtextextended(${'person-vm:' + f.host.personId.toLowerCase()},0) as key
      ) select activity.state, activity.xact_start as transaction
        from pg_stat_activity activity join pg_locks locks using (pid) cross join vm
        where locks.locktype='advisory' and locks.granted and locks.objsubid=1
          and locks.classid::bigint=((vm.key >> 32) & 4294967295)
          and locks.objid::bigint=(vm.key & 4294967295)`;
      expect(sessions).toEqual([{ state: 'idle', transaction: null }]);
      expect((await f.store.read(f.host.personId))?.leaseOwner).toBe(owner);
      expect(f.h.states.get(f.host.vmId)).toBe('running');
      expect(stop).toHaveBeenCalledOnce();
      finish.resolve();
      await stopping;
      expect(stop).toHaveBeenCalledOnce();
      expect(f.h.states.get(f.host.vmId)).toBe('stopped');
    } finally {
      finish.resolve();
      await Promise.allSettled([stopping]);
      stop.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('declines native dispatch when the real admin login expires during the physical authority check', async () => {
    const f = await setup();
    const [user] = await f.db<
      { email: string }[]
    >`select email from allrice_users where id=${f.tenant.user}`;
    const login = await createSession(f.tenant.user);
    const context = { ...f.context, sessionId: login.id };
    vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', user!.email);
    try {
      let dispatching = false;
      await expect(
        f.drain({
          async beforeDispatch() {
            await f.db`update allrice_sessions set expires_at=clock_timestamp()+interval '500 milliseconds' where id=${login.id}`;
            dispatching = true;
          },
          async authorize() {
            if (dispatching) await delay(650);
          },
          withDispatchAuthority: (active, work, tx) =>
            withAccountUpgradeAuthority(f.db, context, active, work, tx),
        }),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      expect(dispatching).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(f.native.readIdleSample).toHaveBeenCalledTimes(2);
    expect(f.h.log).not.toContain('native:stop');
    expect(f.h.mounts.has(f.host.vmId)).toBe(true);
  });

  it('joins a cancelled Host proof and releases physical admission while the SQL blocker still holds its lock', async () => {
    const f = await setup();
    const locked = deferred<number>();
    const release = deferred();
    const blocker = f.db.begin(async (tx) => {
      const [process] = await tx<
        { pid: number }[]
      >`select pg_backend_pid() as pid`;
      await tx`lock table allrice_d_entry_account_hosts in access exclusive mode`;
      locked.resolve(process!.pid);
      await release.promise;
    });
    void blocker.catch(locked.reject);
    const cancellation = new AbortController();
    const blockedBy = await locked.promise;
    const waiting = () => f.db`select pid from pg_stat_activity
      where wait_event_type='Lock' and ${blockedBy}::int=any(pg_blocking_pids(pid))`;
    const attempt = f.drain({ signal: cancellation.signal });
    void attempt.catch(() => {});
    try {
      await vi.waitFor(async () => expect(await waiting()).toHaveLength(1), {
        timeout: 1000,
        interval: 15,
      });
      cancellation.abort();
      await expect(attempt).rejects.toBeDefined();
      expect(await waiting()).toHaveLength(0);
      expect((await f.store.read(f.host.personId))?.leaseOwner).toBeNull();
      expect(f.native.readIdleSample).not.toHaveBeenCalled();
      expect(f.h.log).not.toContain('native:stop');
    } finally {
      cancellation.abort();
      release.resolve();
      await blocker;
      await attempt.catch(() => {});
    }
  });

  it('declines a locked cutover settings read before taking the physical lease', async () => {
    const f = await setup();
    const claim = vi.spyOn(f.store, 'withLease');
    const held = deferred();
    const release = deferred();
    const lock = f.db.begin(async (tx) => {
      await tx`lock table allrice_settings in access exclusive mode`;
      held.resolve();
      await release.promise;
    });
    void lock.catch(held.reject);
    try {
      await held.promise;
      await expect(f.drain()).rejects.toMatchObject({ code: '55P03' });
      expect(claim).not.toHaveBeenCalled();
      expect((await f.store.read(f.host.personId))?.leaseOwner).toBeNull();
      expect(f.h.log).not.toContain('native:stop');
    } finally {
      claim.mockRestore();
      release.resolve();
      await lock;
    }
    await expect(f.drain()).resolves.toBeUndefined();
  });

  it('declines a blocked physical claim without dispatching or leaving an owner token', async () => {
    const f = await setup();
    const read = f.store.read.bind(f.store);
    const snapshot = vi
      .spyOn(f.store, 'read')
      .mockImplementationOnce((personId, signal, tx) => {
        expect(PostgresPersonVmStore.usesDedicatedReads()).toBe(true);
        expect(signal).toBeInstanceOf(AbortSignal);
        return read(personId, signal, tx);
      });
    const locked = deferred();
    const release = deferred();
    const lock = f.db.begin(async (tx) => {
      await tx`select vm_id from person_virtual_machines where person_id=${f.host.personId} for update`;
      locked.resolve();
      await release.promise;
    });
    void lock.catch(locked.reject);
    try {
      await locked.promise;
      await expect(f.drain()).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      expect(snapshot).toHaveBeenCalledOnce();
      expect(f.h.log).not.toContain('native:stop');
      expect((await f.store.read(f.host.personId))?.leaseOwner).toBeNull();
    } finally {
      snapshot.mockRestore();
      release.resolve();
      await lock;
    }
    await expect(f.drain()).resolves.toBeUndefined();
  });

  it('joins the blocked SQL backend before reclaiming the settled local owner', async () => {
    const f = await setup();
    const locked = deferred();
    const release = deferred();
    let lock: Promise<unknown> | undefined;
    try {
      await expect(
        f.drain({
          async authorize() {
            if (lock || !(await f.store.read(f.host.personId))?.leaseOwner)
              return;
            lock = f.db.begin(async (tx) => {
              await tx`select vm_id from person_virtual_machines where person_id=${f.host.personId} for share`;
              locked.resolve();
              await release.promise;
            });
            void lock.catch(locked.reject);
            await locked.promise;
          },
        }),
      ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      expect(lock).toBeDefined();
      expect(f.h.log).not.toContain('native:stop');
      expect((await f.store.read(f.host.personId))?.leaseOwner).toBeTruthy();
      const [proof] = await f.db`select pg_try_advisory_xact_lock(
        hashtextextended(${'person-vm:' + f.host.personId},0)
      ) as joined`;
      expect(proof?.joined).toBe(true);
    } finally {
      release.resolve();
      await lock;
    }
    await expect(f.drain()).resolves.toBeUndefined();
    expect(await f.store.read(f.host.personId)).toMatchObject({
      phase: 'stopped',
      leaseOwner: null,
      diskRetained: true,
    });
  });

  it('retains an exact detach receipt when physical completion cannot commit the VM row', async () => {
    const verifyDetached =
      vi.fn<Parameters<typeof createAccountUpgradeLeaseFence>[1]>();
    const f = await setup({ verifyDetached });
    verifyDetached.mockImplementation(async () =>
      f.h.mounts.has(f.host.vmId) ? 'attached' : 'absent',
    );
    const held = deferred();
    const release = deferred();
    let lock: Promise<unknown> | undefined;
    const original = f.h.disk.detach.bind(f.h.disk);
    const detach = vi
      .spyOn(f.h.disk, 'detach')
      .mockImplementationOnce(async (...args) => {
        await original(...args);
        lock = f.db.begin(async (tx) => {
          await tx`select vm_id from person_virtual_machines where person_id=${f.host.personId} for share`;
          held.resolve();
          await release.promise;
        });
        void lock.catch(held.reject);
        await held.promise;
      });
    try {
      await expect(f.drain()).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      expect(lock).toBeDefined();
      const retained = await f.store.read(f.host.personId);
      expect(retained?.diskRetained).toBe(true);
      expect(f.h.mounts.has(f.host.vmId)).toBe(false);
      expect(
        await f.db`select request_id from person_vm_audit
          where vm_id=${f.host.vmId} and action='stop.account-upgrade-detach'
          and result='succeeded' order by id desc limit 1`,
      ).toEqual([{ request_id: retained?.leaseOwner }]);
      await expect(f.account.readPhysicalStop(f.host)).resolves.toBeNull();
    } finally {
      release.resolve();
      await lock;
      detach.mockRestore();
    }
    await expect(f.drain()).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
    expect(verifyDetached).not.toHaveBeenCalled();
    f.h.advance(f.h.options.leaseTtlMs + 1);
    const beforeRetry = await f.store.read(f.host.personId);
    verifyDetached.mockResolvedValueOnce('unknown');
    await expect(f.drain()).rejects.toMatchObject({ code: 'ACTIVITY_UNKNOWN' });
    expect((await f.store.read(f.host.personId))?.leaseOwner).toBe(
      beforeRetry?.leaseOwner,
    );
    const attach = f.h.disk.attach.bind(f.h.disk);
    const failReadback = vi
      .spyOn(f.h.disk, 'attach')
      .mockImplementationOnce(async (...args) => {
        await attach(...args);
        throw new PersonVmError('PROVIDER_FAILED');
      });
    try {
      await expect(f.drain()).rejects.toMatchObject({
        code: 'PROVIDER_FAILED',
      });
      expect(f.h.mounts.has(f.host.vmId)).toBe(true);
    } finally {
      failReadback.mockRestore();
    }
    f.h.advance(f.h.options.leaseTtlMs + 1);
    const recoverDetachedVm = vi.fn(async () => false);
    await expect(f.drain({ recoverDetachedVm })).resolves.toBeUndefined();
    expect(recoverDetachedVm).not.toHaveBeenCalled();
    expect(f.h.log.filter((step) => step === 'native:stop')).toHaveLength(1);
    expect(await f.store.read(f.host.personId)).toMatchObject({
      phase: 'stopped',
      leaseOwner: null,
      diskRetained: true,
    });
  });

  it('keeps pending A3 confirmation visible when a platform writer holds the physical lease', async () => {
    const f = await setup({ confirmHost: false });
    await f.drain();
    const held = deferred();
    const release = deferred();
    const owner = f.store.withLease(
      f.host.personId,
      { now: f.h.now, ttlMs: 30_000 },
      async () => {
        held.resolve();
        await release.promise;
      },
    );
    void owner.catch(held.reject);
    try {
      await held.promise;
      await expect(
        reconcileAccountUpgradeReceipts(f.db, vmSignal()),
      ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      expect((await f.account.read(f.host.personId))?.phase).toBe('running');
    } finally {
      release.resolve();
      await owner;
    }
    await reconcileAccountUpgradeReceipts(f.db, vmSignal());
    expect((await f.account.read(f.host.personId))?.phase).toBe('stopped');
  });

  it('retries a locked A3 confirmation and confirms other hosts using their exact stop receipts', async () => {
    const left = await setup({ confirmHost: false });
    const right = await setup({ confirmHost: false });
    const [f, advanced] =
      left.host.personId < right.host.personId ? [left, right] : [right, left];
    await f.drain();
    await advanced.drain();
    await advanced.db`update person_virtual_machines
      set instance_id=${randomUUID()}, lease_epoch=lease_epoch+1
      where person_id=${advanced.host.personId}`;
    expect(await f.store.read(f.host.personId)).toMatchObject({
      phase: 'stopped',
      leaseOwner: null,
      diskRetained: true,
    });
    const locked = deferred();
    const release = deferred();
    const lock = f.db.begin(async (tx) => {
      await tx`select generation from allrice_d_entry_account_hosts where person_id=${f.host.personId} for update`;
      locked.resolve();
      await release.promise;
    });
    void lock.catch(locked.reject);
    const retry = () => reconcileAccountUpgradeReceipts(f.db, vmSignal());
    try {
      await locked.promise;
      await expect(retry()).rejects.toMatchObject({ code: '55P03' });
      expect(await f.account.read(f.host.personId)).toMatchObject({
        phase: 'running',
      });
      expect((await f.store.read(f.host.personId))?.leaseOwner).toBeNull();
      expect(await advanced.account.read(advanced.host.personId)).toMatchObject(
        {
          phase: 'stopped',
          key: advanced.host,
        },
      );
    } finally {
      release.resolve();
      await lock;
    }
    const operations = f.h.log.length;
    const advancedOperations = advanced.h.log.length;
    await retry();
    await retry();
    expect(f.h.log).toHaveLength(operations);
    expect(advanced.h.log).toHaveLength(advancedOperations);
    expect(await f.account.read(f.host.personId)).toMatchObject({
      phase: 'stopped',
    });
  });

  it('keeps the browser connected for live A2 and A4 and accepts exact join evidence while mutation admission is frozen', async ({
    onTestFinished,
  }) => {
    const f = await setup();
    const { db, host, tenant } = f;
    const login = await createSession(host.personId);
    const readDirectory = deferred();
    const sawLease = deferred();
    onTestFinished(async () => {
      await revokeSession(login.token);
    });
    const browser = await openBrowser({
      host,
      signal: vmSignal(),
      idle: f.idle,
      workspaceId: tenant.workspace,
      token: login.token,
      async assertCurrent() {},
      async assertEligible() {},
      async unexpected() {
        throw Error('Unexpected browser operation');
      },
      async waitForDirectory() {
        await readDirectory.promise;
        if ((await f.store.read(host.personId))?.leaseOwner) {
          sawLease.resolve();
          throw new AccountAuthorityLeaseBusy();
        }
      },
    });
    onTestFinished(async () => {
      readDirectory.resolve();
      await browser.close();
    });
    const published = once(browser.peer, 'message', {
      signal: AbortSignal.timeout(5000),
    });
    void published.catch(() => {});
    const op = randomUUID();
    const session = randomUUID();
    const employee = randomUUID();
    await db`insert into allrice_d_entry_a2_write_operations
      (operation_id,organization_id,workspace_id,person_id,employee_instance_id,employee_id,
        vm_id,instance_id,lease_epoch,generation,job_id,native_session_id)
      values (${op},${host.organizationId},${tenant.workspace},${host.personId},${employee},${employee},
        ${host.vmId},${host.instanceId},${host.leaseEpoch},${host.generation},${f.jobId},${session})`;
    await expect(
      f.drain({
        async authorize() {
          if (!(await f.store.read(host.personId))?.leaseOwner) return;
          readDirectory.resolve();
          await sawLease.promise;
        },
      }),
    ).rejects.toMatchObject({ code: 'VM_ACTIVE' });
    expect((await published)[0].toString()).toContain(
      'allrice-account-v1 {"type":"directory"',
    );
    expect(browser.peer.readyState).toBe(WebSocket.OPEN);
    expect(f.h.log).not.toContain('native:stop');

    await db`insert into allrice_d_entry_task_quotas (person_id) values (${host.personId})`;
    await db`insert into allrice_d_entry_task_queue
      (position,dispatch_position,person_id,organization_id,workspace_id,employee_instance_id,thread_id,
        vm_id,native_session_id,source,request_id,login_session_id,input,state,claim_id,claim_instance_id,
        claim_epoch,claim_generation,native_attempt_id,native_operation,native_instance_id,native_epoch,native_generation)
      values (1,1,${host.personId},${host.organizationId},${tenant.workspace},${employee},${randomUUID()},
        ${host.vmId},${session},'prompt',${randomUUID()},${randomUUID()},'{}','dispatching',${randomUUID()},
        ${host.instanceId},${host.leaseEpoch},${host.generation},${randomUUID()},'dispatch',${host.instanceId},
        ${host.leaseEpoch},${host.generation})`;
    const queue = createDEntryTaskQueue(db, f.account);
    const [ticket] = await queue.readActiveAttempts(host);
    let joined = false;
    await expect(
      f.drain({
        async authorize() {
          if (joined || !(await f.store.read(host.personId))?.leaseOwner)
            return;
          await expect(
            f.account.withWriter(host, async () => {}),
          ).rejects.toThrow('D_ENTRY_ACCOUNT_HOST_FENCE');
          await f.account.withEvidenceWriter(host, (tx) =>
            finishDEntryA2Write(tx, host, f.jobId, session, op),
          );
          expect(
            await queue.noteNoAcceptance(
              host,
              ticket!,
              { retryable: false, receiptId: 'joined-without-intake' },
              vmSignal(),
            ),
          ).toBe(true);
          joined = true;
        },
      }),
    ).rejects.toMatchObject({ code: 'VM_ACTIVE' });
    expect(joined).toBe(true);
    expect(
      await db`select completion_kind from allrice_d_entry_a2_write_operations where operation_id=${op}`,
    ).toEqual([{ completion_kind: 'guest-joined' }]);
    expect(
      await db`select state,no_acceptance_receipt from allrice_d_entry_task_queue where id=${ticket!.id}`,
    ).toEqual([
      { state: 'dispatching', no_acceptance_receipt: 'joined-without-intake' },
    ]);
    await db`update allrice_d_entry_task_queue
      set state='running', native_receipt_id='running-receipt', native_message_id='message',
          native_cursor=0, no_acceptance_receipt=null, no_acceptance_retryable=null
      where id=${ticket!.id}`;
    await expect(f.drain()).rejects.toMatchObject({ code: 'VM_ACTIVE' });
    await db`update allrice_d_entry_task_queue set state='uncertain'
      where id=${ticket!.id}`;
    await expect(f.drain()).rejects.toMatchObject({ code: 'ACTIVITY_UNKNOWN' });
    await db`update allrice_d_entry_task_queue
      set state='queued', claim_id=null, claim_instance_id=null, claim_epoch=null,
          claim_generation=null, native_attempt_id=null, native_operation=null,
          native_instance_id=null, native_epoch=null, native_generation=null,
          native_receipt_id=null, native_message_id=null, native_cursor=null
      where id=${ticket!.id}`;
    expect(browser.peer.readyState).toBe(WebSocket.OPEN);
    expect(f.h.log).not.toContain('native:stop');
    await f.drain();
    expect(f.h.log).toContain('native:stop');
    expect(f.h.mounts.has(host.vmId)).toBe(false);
    expect((await f.store.read(host.personId))?.phase).toBe('stopped');
    expect(
      await db`select state,position,claim_id,native_attempt_id
        from allrice_d_entry_task_queue where id=${ticket!.id}`,
    ).toEqual([
      {
        state: 'queued',
        position: '1',
        claim_id: null,
        native_attempt_id: null,
      },
    ]);
  });

  it('keeps the retained disk attached when the native stop cannot prove join', async () => {
    const f = await setup();
    f.loseJoin();
    await expect(f.drain()).rejects.toMatchObject({
      code: 'CLEANUP_INCOMPLETE',
    });
    expect(f.h.log).not.toContain('disk:detach');
    expect(f.h.mounts.has(f.host.vmId)).toBe(true);
    expect(await f.store.read(f.host.personId)).toMatchObject({
      diskRetained: true,
      phase: 'failed',
    });
    expect(await f.account.readPhysicalStop(f.host)).toBeNull();
  });

  it('refuses another maintenance or idle stop when native join is unknown and failed state did not commit', async () => {
    const f = await setup();
    f.loseJoin();
    await f.db`alter table person_virtual_machines add constraint v1_decline_failed_save
      check (phase <> 'failed') not valid`;
    try {
      await expect(f.drain()).rejects.toBeDefined();
      expect(await f.store.read(f.host.personId)).toMatchObject({
        phase: 'running',
        leaseOwner: null,
        diskRetained: true,
      });
    } finally {
      await f.db`alter table person_virtual_machines drop constraint v1_decline_failed_save`;
    }
    expect(f.h.log.filter((step) => step === 'native:stop')).toHaveLength(1);
    await expect(f.drain()).rejects.toMatchObject({
      code: 'CLEANUP_INCOMPLETE',
    });
    let clock = 0;
    const automatic = createProductionAccountIdle({
      store: f.store,
      account: f.account,
      native: {
        async readIdleSample() {
          return { quiet: true, revision: 0 };
        },
        idleSampleCurrent: () => true,
      },
      service: () => f.vm,
      enabled: () => true,
      idleMs: 1000,
      sampleIntervalMs: 1000,
      leaseTtlMs: 30_000,
      monotonic: () => clock,
    });
    const withLease = vi.spyOn(f.store, 'withLease');
    try {
      async function sample() {
        return automatic.withIdleFence(f.host, vmSignal(), async (fence) => {
          if (!fence) return 'declined';
          return fence.stop(randomUUID(), vmSignal());
        });
      }
      await expect(sample()).resolves.toBe('declined');
      clock += 1000;
      await expect(sample()).resolves.toBe('declined');
      expect(withLease).toHaveBeenCalledTimes(1);
    } finally {
      withLease.mockRestore();
    }
    expect(f.h.log.filter((step) => step === 'native:stop')).toHaveLength(1);
    expect(f.h.log).not.toContain('disk:detach');
    expect(f.h.mounts.has(f.host.vmId)).toBe(true);
  });

  it.each([
    'local',
    'successor',
    'released',
    'cancelled',
    'cancelled-local',
    'handoff-sql-loss',
  ] as const)(
    'recovers two interrupted terminal saves through %s ownership',
    async (lane) => {
      const verifyDetached =
        vi.fn<Parameters<typeof createAccountUpgradeLeaseFence>[1]>();
      const f = await setup({ verifyDetached });
      verifyDetached.mockImplementation(async () => {
        expect(f.h.mounts.has(f.host.vmId)).toBe(false);
        return 'absent';
      });
      await f.db`create function v1_drop_terminal_connection() returns trigger language plpgsql as $$
      begin
        perform pg_terminate_backend(pg_backend_pid());
        return new;
      end;
    $$`;
      await f.db`create trigger v1_drop_terminal_connection before update on person_virtual_machines
      for each row when (old.phase in ('running','failed') and new.phase='stopped') execute function v1_drop_terminal_connection()`;
      const newWorker = () =>
        new PersonVmService({
          ...f.h.options,
          store: new AccountUpgradeVmStore(
            () => openAccountPhysicalSql(f.db),
            createAccountUpgradeLeaseFence(f.db, verifyDetached),
          ),
          disk: withAccountUpgradeDetachReceipt(f.h.disk, () => f.db),
          observeOwnedStop: f.confirmStop,
        });
      async function assertInterrupted() {
        const orphan = await f.store.read(f.host.personId);
        expect(orphan).toMatchObject({
          phase: lane === 'released' ? 'failed' : 'running',
          diskRetained: true,
        });
        expect(orphan?.leaseOwner).toBeTruthy();
        expect(f.h.mounts.has(f.host.vmId)).toBe(false);
        expect(f.h.disks.has(f.host.vmId)).toBe(true);
        expect(await f.account.readPhysicalStop(f.host)).toBeNull();
        expect(
          await f.db`select request_id from person_vm_audit where vm_id=${f.host.vmId}
        and action='stop.account-upgrade-detach' order by id desc limit 1`,
        ).toEqual([{ request_id: orphan!.leaseOwner }]);
        return orphan!.leaseOwner!;
      }
      const expire = (owner: string) => f.db`update person_virtual_machines
      set lease_owner=${owner},lease_expires_at=now()-interval '1 minute' where person_id=${f.host.personId}`;
      let events = 0;
      try {
        if (lane === 'released') {
          const detach = vi
            .spyOn(f.h.disk, 'detach')
            .mockRejectedValueOnce(new PersonVmError('CLEANUP_INCOMPLETE'));
          try {
            await expect(f.drain()).rejects.toMatchObject({
              code: 'CLEANUP_INCOMPLETE',
            });
          } finally {
            detach.mockRestore();
          }
          expect(await f.store.read(f.host.personId)).toMatchObject({
            phase: 'failed',
            leaseOwner: null,
          });
          expect(f.h.mounts.has(f.host.vmId)).toBe(true);
          events = f.h.log.length;
          await expect(
            trackAccountUpgradeStop(f.binding, undefined, () =>
              f.vm.recoverJoinedIdleStop(f.binding, vmSignal()),
            ),
          ).rejects.toBeDefined();
          await expire(await assertInterrupted());
        } else {
          await expect(f.drain()).rejects.toBeDefined();
          const first = await assertInterrupted();
          // A different store must reject a token unrelated to the joined detach.
          const successor = newWorker();
          const recover = () =>
            successor.recoverJoinedIdleStop(f.binding, vmSignal());
          await expire(randomUUID());
          await expect(recover()).rejects.toMatchObject({
            code: 'LEASE_CONFLICT',
          });
          expect(verifyDetached).not.toHaveBeenCalled();
          await expire(first);
          events = f.h.log.length;
          const retry =
            lane === 'local' || lane === 'cancelled-local' ? f.vm : successor;
          if (lane === 'cancelled' || lane === 'cancelled-local') {
            const controller = new AbortController();
            const reopen = retry.fenceWorkerStartup();
            try {
              await expect(
                stopAccountForUpgrade({
                  vm: retry,
                  binding: f.binding,
                  signal: controller.signal,
                  withBrowserFence: f.idle.withUpgradeBrowserFence,
                  async authorize() {
                    expect(
                      (await f.store.read(f.host.personId))?.leaseOwner,
                    ).not.toBe(first);
                    controller.abort(new PersonVmError('AUTHORIZATION_DENIED'));
                    controller.signal.throwIfAborted();
                  },
                  withDispatchAuthority: (signal, work) => work(signal),
                  async assertNoCommittedWake() {},
                }),
              ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
            } finally {
              reopen();
            }
            expect(f.h.log).toHaveLength(events);
          } else if (lane === 'handoff-sql-loss') {
            const replay = () =>
              trackAccountUpgradeStop(f.binding, undefined, () =>
                retry.recoverJoinedIdleStop(f.binding, vmSignal()),
              );
            verifyDetached.mockImplementationOnce(async () => {
              const [backend] = await f.db<{ pid: number }[]>`with key as (
                select hashtextextended(${'person-vm:' + f.host.personId},0) as id
              ) select pid from pg_locks cross join key
                where locktype='advisory' and objsubid=1 and granted and mode='ExclusiveLock'
                  and database=(select oid from pg_database where datname=current_database())
                  and classid::bigint=((key.id >> 32) & 4294967295)
                  and objid::bigint=(key.id & 4294967295)`;
              if (!backend)
                throw new Error('Recovery advisory lock is missing');
              const [closed] = await f.db`select
                pg_terminate_backend(${backend.pid}, 1000) as joined`;
              expect(closed?.joined).toBe(true);
              return 'absent';
            });
            await expect(replay()).rejects.toBeDefined();
            expect(await assertInterrupted()).toBe(first);
            expect(f.h.log).toHaveLength(events);
            const held = deferred();
            const release = deferred();
            const lock = f.db.begin(async (tx) => {
              await tx`select vm_id from person_virtual_machines
                where person_id=${f.host.personId} for share`;
              held.resolve();
              await release.promise;
            });
            void lock.catch(held.reject);
            try {
              await held.promise;
              await expect(replay()).rejects.toMatchObject({
                code: 'LEASE_CONFLICT',
              });
              expect(await assertInterrupted()).toBe(first);
            } finally {
              release.resolve();
              await lock;
            }
            await f.db`create trigger v1_drop_detach_handoff before insert on person_vm_audit
              for each row when (new.action='stop.account-upgrade-detach')
              execute function v1_drop_terminal_connection()`;
            try {
              await expect(replay()).rejects.toBeDefined();
              expect(await assertInterrupted()).toBe(first);
              expect(f.h.log).toHaveLength(events);
            } finally {
              await f.db`drop trigger v1_drop_detach_handoff on person_vm_audit`;
            }
          } else {
            await expect(
              retry.recoverJoinedIdleStop(f.binding, vmSignal()),
            ).rejects.toBeDefined();
          }
          const second = await assertInterrupted();
          if (lane !== 'handoff-sql-loss') expect(second).not.toBe(first);
          await expire(second);
        }
      } finally {
        await f.db`drop trigger v1_drop_terminal_connection on person_virtual_machines`;
        await f.db`drop function v1_drop_terminal_connection()`;
      }
      await expect(
        newWorker().recoverJoinedIdleStop(f.binding, vmSignal()),
      ).resolves.toBe(true);
      const expectedFences = {
        local: 1,
        successor: 2,
        released: 1,
        cancelled: 2,
        'cancelled-local': 2,
        'handoff-sql-loss': 4,
      };
      expect(verifyDetached).toHaveBeenCalledTimes(expectedFences[lane]);
      expect(verifyDetached).toHaveBeenLastCalledWith(
        { vmId: f.host.vmId, tier: 'warm' },
        expect.any(AbortSignal),
      );
      expect(f.h.log.slice(events)).not.toContain('native:stop');
      expect(f.h.mounts.has(f.host.vmId)).toBe(false);
      expect(await f.account.readPhysicalStop(f.host)).toMatchObject({
        kind: 'vm-stopped',
        host: f.host,
      });
    },
  );

  it('enforces AccountUpgradeVmStore 8 GiB capacity accounting and serializes hasUnreleasedExpandedCapacity behind the peak-capacity lock', async () => {
    const isolated = await createRuntimeFixtureDatabase({
      ownDatabase: true,
      ownSchemaOnly: true,
    });
    const { db } = isolated;
    try {
      const researchOrg = randomUUID();
      const ordinaryOrg = randomUUID();
      const researchUser = randomUUID();
      const ordinaryUser = randomUUID();
      const openSql = () => openAccountPhysicalSql(db);
      const budgetMiB = 13100; // 8 GiB (8704) + ordinary (4608) = 13312 > 13100.
      const accountStore = new AccountUpgradeVmStore(openSql, undefined, {
        budgetMiB,
        memoryMiB: (orgId) => (orgId === researchOrg ? 8192 : 4096),
      });
      const h = harness(accountStore);
      const vm = new PersonVmService({
        ...h.options,
        nativeCapacityAccounting: true,
      });
      const researchCtx = vmContext(researchOrg, researchUser);
      const ordinaryCtx = vmContext(ordinaryOrg, ordinaryUser);
      await vm.create(researchCtx, vmSignal());
      await vm.create(ordinaryCtx, vmSignal());

      // Hold the exclusive peak-capacity advisory lock in a competing transaction
      // while verifying hasUnreleasedExpandedCapacity() waits for the shared lock
      // and never observes a stale false before commit.
      const locked = deferred();
      const commit = deferred();
      const writer = db.begin(async (tx) => {
        await tx`select pg_advisory_xact_lock(hashtextextended('person-vm:host-peak-capacity',0))`;
        locked.resolve();
        await commit.promise;
      });
      void writer.catch(locked.reject);
      let checkSettled = false;
      let checkPromise!: Promise<boolean>;
      try {
        await locked.promise;
        checkPromise = accountStore
          .hasUnreleasedExpandedCapacity(vmSignal())
          .finally(() => {
            checkSettled = true;
          });
        await delay(60);
        expect(checkSettled).toBe(false);
      } finally {
        commit.resolve();
        await writer;
      }
      expect(await checkPromise).toBe(false);

      // Reserve 8 GiB through AccountUpgradeVmStore -> ordinary VM is denied.
      const active = await vm.start(researchCtx, vmSignal());
      expect(active).toMatchObject({ ready: true });
      expect(await accountStore.hasUnreleasedExpandedCapacity(vmSignal())).toBe(
        true,
      );
      await expect(vm.start(ordinaryCtx, vmSignal())).rejects.toBeInstanceOf(
        PersonVmHostCapacityUnavailable,
      );
      h.states.set(active.vmId, 'stopped');
      await vm.stop(researchCtx, vmSignal());
      expect(await accountStore.hasUnreleasedExpandedCapacity(vmSignal())).toBe(
        false,
      );
      await expect(vm.start(ordinaryCtx, vmSignal())).resolves.toMatchObject({
        ready: true,
      });
    } finally {
      await isolated.close();
    }
  }, 60_000);
});
