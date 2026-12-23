import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import {
  DEntryDelegationToolName,
  MATERIALS_SCIENCE_PACK_ID,
  MATERIALS_SCIENCE_PACK_RELEASE_DIGEST,
  MATERIALS_SCIENCE_PACK_VERSION,
  dEntryEmployeeAgentPresetId,
  employeeSkillAuthorTool,
  vocationalManagedTools,
  type DEntryAccountHostKey,
  type DEntryEmployeeSessionBinding,
} from '@allrice/contracts';
import {
  authenticateSession,
  claimDEntryEmployeeSessionRoot,
  closeDEntryAuthorityFeeds,
  createChatSession,
  createDEntryAccountHostStore,
  createDEntryCutoverGateStore,
  createDEntryTaskQueue,
  createEmployeeInstance,
  createSession,
  dEntryReleasePolicyKey,
  dEntryTeamReturnRequestId,
  DEntryA2WriteFrozenError,
  isDEntryNativeRunJournalCurrent,
  listDEntryNativeRunCandidates,
  manageOfficialVocationalSkill,
  publishDEntryNativeRunTerminal,
  readDEntryTeamReturns,
  readPlatformModelSettings,
  readOfficialSkillSources,
  saveDEntryAccountModelSelection,
  withDEntryAccountFirstModelDispatch,
  withDEntryAccountModelPoolDispatch,
  pinDEntryEmployeeSession,
  requireEmployeePanelsAccess,
  type DEntryTaskClaim,
} from '@allrice/database';
import {
  changeSubagentPlugin,
  readSubagentPlugin,
  readSubagentPluginGrant,
} from '@allrice/database/subagent-plugin';
import { readTeamTaskPluginGrant } from '@allrice/database/team-task-plugin';
import {
  createEgressGateway,
  type GuestEgressAccess,
} from '@allrice/egress-gateway';
import { changeTeamTaskPlugin } from '../../../../packages/database/src/team-task-plugin.fixture.ts';
import {
  installPrincipalSkillProvider,
  PrincipalSkillClient,
} from '../../../../packages/d-entry-principal/src/skill-provider.js';
import type { DEntryEmployeeSessionNativePort } from '@allrice/d-entry-principal/policy';
import {
  accountRootModelRoutingProof,
  createDshGatewayProvider,
  GatewayLlmAdapter,
  createModelGateway,
  createOwnedModelTransport,
  createPostgresModelGatewayStore,
  selectScopedModel,
  type GatewayModelInput,
  type GatewayProvider,
  type ModelCallBinding,
} from '@allrice/model-gateway';
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import { Context } from '@deepseek-ai/cordis';
import * as jsonl from '@deepseek-ai/dsh-session-persistence-jsonl';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import LocalFileSystem from '@deepseek-ai/dsh-fs-local';
import WorkingDirectory from '@deepseek-ai/dsh-working-directory';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import * as NativeTools from '@deepseek-ai/dsh-tool-registry-native';
import SkillRegistry from '@deepseek-ai/dsh-skill';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import LlmRuntime, {
  createUserMessage,
  ReasoningEffortId,
  resolveRetryPolicy,
  ToolCallId,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm';
import SessionStore, {
  appendPluginRecord,
} from '@deepseek-ai/dsh-session-store';
import { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session';
import { expect, it, vi } from 'vitest';
import * as database from '../../../../packages/database/src/core/client.ts';
import { createRunAuthorityFixture } from '../../../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import * as buildIdentity from '../../../../packages/database/src/service-build-identity.ts';
import {
  closeServer,
  FixtureAdmission,
  deferred,
  listen,
} from '../../../../packages/model-gateway/src/gateway.fixture.ts';
import { createProductionPersonVmAuthority } from '../person-vm/production-authority.js';
import { createProductionEgressAuthority } from '../person-vm/production-egress-authority.js';
import type { ProductionAccountModelOwner } from '../person-vm/production-account-model.js';
import { createProductionNativeModelExecution } from '../person-vm/production-native-model-execution.js';
import { vocationalTools } from '../person-vm/production-vocational-tools.js';
import { dEntryNativeRunJournalSelection } from '../person-vm/retained-native-run-reader.js';
import type { NativeInboxLookup } from './account-guest-control.js';
import { resolveAccountModelRoute } from './account-model-selection.js';
import { withAccountPromptScope } from './account-prompt-scope.js';
import { nativeInboxFacts } from './account-capabilities/native-proof.js';
import { skillHistoryRecord } from './account-capabilities/skill-history.js';
import { createAccountDelegationToolFence } from './account-capabilities/team-lease.js';
import {
  installAccountEmployeeTools,
  loadAccountEmployeeToolModules,
} from './account-employee-tool-guard.js';
import {
  lockAccountTeamHistory,
  prepareAccountTeamReturn,
  teamReturnInstruction,
} from './account-team-return-authority.js';
import { createAccountTaskObserver } from './account-task-observer.js';
import { setupNativeWebFixture } from './owner.native.fixture.js';
import { waitForPromptFact } from './prompt-observation.js';
import {
  AccountGuestReadSessionRequestSchema,
  readAccountGuestSession,
  readAccountGuestSubagentGrant,
  readAccountGuestTeamGrant,
  readCurrentAccountGuestSessionOrigin,
} from './production-account-control.js';

it.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'completes concurrent native subagents after a lost Team read and after plugin changes on the same account Host',
  { timeout: 120_000 },
  async () => {
    const signal = AbortSignal.timeout(110_000);
    const isolated = await createRuntimeFixtureDatabase({
      ownSchemaOnly: true,
    });
    const { db } = isolated;
    const [namespace] = await db<{ schema: string }[]>`
      select current_schema() schema`;
    if (!namespace) throw Error('Missing fixture schema');
    const url = new URL(process.env.ALLRICE_TEST_DATABASE_URL!);
    url.searchParams.set('options', '-csearch_path=' + namespace.schema);
    vi.stubEnv('DATABASE_URL', url.toString());
    vi.stubEnv('ALLRICE_STORAGE_ROOT', isolated.storageRoot);
    vi.spyOn(database, 'getDatabase').mockReturnValue(db);
    const build = {
      sourceSha: 'a'.repeat(40),
      sourceTree: 'b'.repeat(40),
      manifestDigest: 'sha256:' + 'c'.repeat(64),
      webBuildId: 'native-subagent-fixture',
    };
    vi.spyOn(buildIdentity, 'readServiceBuildIdentity').mockResolvedValue({
      ...build,
      schemaVersion: 1,
      environment: 'dev',
      repository: 'semiok/allrice-vm',
      repositoryId: 1469490636,
      service: 'worker',
      mode: 'production',
      artifactDigest: 'sha256:' + 'd'.repeat(64),
      runtimeGraphDigest: 'sha256:' + 'e'.repeat(64),
      bootId: randomUUID(),
      pid: 1,
      startedAt: new Date().toISOString(),
      nodeVersion: 'v22.23.2',
      protocols: {
        identity: 1,
        ordinaryConsumer: 1,
        releaseAdmission: 'disabled',
      },
    });
    const roots: string[] = [];
    const cleanup: (() => Promise<void>)[] = [];
    const error = deferred<never>();
    // A Host request may report a failure while the test is awaiting the native inbox.
    void error.promise.catch(() => undefined);
    try {
      const cutover = createDEntryCutoverGateStore(db);
      const plan = {
        cutoverId: randomUUID(),
        generation: '41' as const,
        fence: randomUUID(),
        plan: 'a'.repeat(64),
      };
      const receipt = 'b'.repeat(64);
      await cutover.freeze(plan);
      await cutover.openOnce(plan, receipt, async () => receipt);
      const { user, org, workspace } = await createRunAuthorityFixture(db, {
        configure: false,
      });
      await db`insert into allrice_settings(scope_type,key,value)
        values ('system', ${dEntryReleasePolicyKey}, ${db.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: [{ organizationId: org, personId: user }],
        })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
      const login = await createSession(user);
      const context = await authenticateSession(login.token, {
        organizationId: org,
        workspaceId: workspace,
      });
      if (!context?.sessionId) throw Error('Missing fixture login');
      const employee = await createEmployeeInstance(context, {
        expectedOwnerId: user,
        workspaceId: workspace,
        requestId: randomUUID(),
        profile: { name: 'Native subagent employee' },
      });
      // The legacy fixture still exercises mixed Team and Subagent authority.
      const colleague = await createEmployeeInstance(context, {
        expectedOwnerId: user,
        workspaceId: workspace,
        requestId: randomUUID(),
        profile: { name: 'Colleague for Team grant recovery' },
      });
      const thread = await createChatSession(
        context,
        {
          workspaceId: workspace,
          employeeInstanceId: employee.id,
          title: 'Native subagent test',
        },
        { executionGeneration: '4.0' },
      );
      const identity = await requireEmployeePanelsAccess(context, {
        workspaceId: workspace,
        employeeInstanceId: employee.id,
        threadId: thread.id,
      });
      const { skills } = await readOfficialSkillSources(
        signal,
        vocationalManagedTools,
      );
      const market = skills.find(({ name }) => name === 'market-data');
      if (!market) throw Error('Missing official market-data fixture Skill');
      let skillRevision = 0;
      const changeMarket = async (
        operation: 'install' | 'enable' | 'disable',
      ) => {
        const updated = await manageOfficialVocationalSkill(
          context,
          {
            source: 'official',
            workspaceId: workspace,
            installationId: market.id,
            requestId: randomUUID(),
            expectedRevision: skillRevision,
            operation,
            ...(operation !== 'install' && { instanceId: employee.id }),
          },
          async (current, tx) => {
            await requireEmployeePanelsAccess(
              current,
              {
                workspaceId: workspace,
                employeeInstanceId: employee.id,
                threadId: thread.id,
              },
              tx,
              { activeThread: true },
            );
          },
          vocationalManagedTools,
        );
        skillRevision = updated.revision;
      };
      await changeMarket('install');
      await changeMarket('enable');
      const marketNames = vocationalTools
        .filter(({ ref }) => market.requiredToolRefs.includes(ref))
        .map(({ name }) => name);
      expect(marketNames).toHaveLength(2);
      const capability = randomBytes(32).toString('base64url');
      const controlSecret = '3'.repeat(64);
      const host: DEntryAccountHostKey = {
        personId: user,
        organizationId: org,
        vmId: randomUUID(),
        instanceId: randomUUID(),
        leaseEpoch: 1,
        generation: randomUUID(),
      };
      const provider = 'openai-codex' as const;
      const model = 'gpt-6.2-sol';
      const selected = { provider, model, reasoningEffort: 'high' as const };
      const fallback = { provider, model: 'gpt-6.1-sol' };
      const { connectionId } = (await readPlatformModelSettings(db))
        .configuration;
      const option = {
        connectionId,
        reasoningEffort: selected.reasoningEffort,
      };
      await db`update allrice_model_connections set status='ready' where id=${connectionId}`;
      const modelInfo = (id: string) => ({
        provider,
        id,
        name: id,
        defaultMaxTokens: 512,
        context: { contextWindow: 110_000 },
        reasoning: {
          efforts: ['low', 'high', 'xhigh'].map((id) => ({
            id: ReasoningEffortId(id),
            name: id,
          })),
          defaultEffort: ReasoningEffortId('low'),
        },
      });
      const billed = createServer((request, response) => {
        request.resume();
        request.once('end', () => {
          const frame = {
            choices: [{ index: 0, finish_reason: 'stop', delta: {} }],
            usage: {
              prompt_tokens: 19,
              completion_tokens: 3,
              total_tokens: 22,
              prompt_tokens_details: { cached_tokens: 0 },
            },
          };
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.end(
            'data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n',
          );
        });
      });
      const upstream = (await listen(billed)) + '/model';
      cleanup.push(() => closeServer(billed));
      const transport = createOwnedModelTransport('native-subagent-fixture');
      cleanup.push(() => transport.close());
      const assignments = Array.from({ length: 8 }, (_, index) => ({
        label: `第 ${index + 1} 路报数`,
        number: 10 + index,
      }));
      const expectedSum = assignments.reduce(
        (sum, { number }) => sum + number,
        0,
      );
      const expectedReply = '合计：' + expectedSum;
      const industrySkill = 'mat-ase-structures';
      const childSkillRequests = new Map<string, ToolCallId>();
      const childSkillCalls = new Set<string>();
      const children = new Map<string, DEntryEmployeeSessionBinding>();
      const registrationGrants: string[] = [];
      const allChildrenCalling = deferred();
      const result = deferred<number>();
      const calls = new Map<string, ModelCallBinding>();
      const childCalls: ModelCallBinding[] = [];
      const compactions: ModelCallBinding[] = [];
      let peakChildSlots = 0;
      const rootTools: string[][] = [];
      const rootCursors: number[] = [];
      let armed: DEntryTaskClaim | undefined;
      let accepting: Promise<void> | undefined;
      let startChildren = false;
      let dispatchedChildren = false;
      let denyAssistantReference = false;
      const denyModelSelection = new AsyncLocalStorage<boolean>();
      const modelDenials = new Map<
        boolean,
        Promise<{ status: number; reason: string | null }>
      >();
      let modelDenialEgress!: GuestEgressAccess;
      const blockedCompaction = { armed: false, started: deferred() };
      let summary = '';
      const reinstallation = {
        active: false,
        name: 'retained-fixture-child',
        rootCalls: 0,
        childCalls: 0,
        listId: '',
        childListId: ToolCallId(randomUUID()),
        childRelayed: deferred(),
        finishChild: deferred(),
        result: deferred<number>(),
        childId: '',
      };
      let skillBatch:
        | {
            missing: boolean;
            rootCalls: number;
            childCalls: number;
            callIds: ToolCallId[];
          }
        | undefined;
      const restoredReply = '热重装最终答案：4';
      const waitingForChild = '已收到热重装子级中继。';
      const storedLabel = '受技能来源保护的子级标签 ' + randomUUID();
      const invalidScope = 'invalid-catalog-scope';
      let checkCatalog:
        | { callId: string; started: boolean; allowed: boolean; invalid?: true }
        | undefined;
      const ordinaryReply = '普通对话已完成。';
      const compactedSummary = '保留批号 A52 和观察值 37。';
      let parallelListId: string | undefined;
      let droppedTeamReads = 0;
      let dropTeamRecheck = false;
      function toolCall(
        name: string,
        args: object,
        id: string = randomUUID(),
      ): StreamChunk {
        return {
          type: 'tool-call-delta',
          index: 0,
          id: ToolCallId(id),
          name,
          argumentsDelta: JSON.stringify(args),
        };
      }
      // Keep the deterministic model responses while exercising the real
      // Host provider's request preparation ahead of the billed fixture.
      function withNativePreparation(
        upstream: GatewayProvider,
      ): GatewayProvider {
        return {
          ...upstream,
          stream(call, input, active, onError, references, onEffort) {
            const prepared = createDshGatewayProvider(
              {
                async prepareCall(config) {
                  return {
                    config,
                    adapterDefaults: {},
                    retryPolicy: resolveRetryPolicy(
                      { mode: 'normal', maxRetries: 0 },
                      'native fixture',
                    ),
                    stream: (request) => upstream.stream(call, request, active),
                  };
                },
              },
              {
                provider,
                model,
                transport: 'sse',
                classify: upstream.classify,
              },
              undefined,
              undefined,
              undefined,
              undefined,
              async () => modelInfo(model),
            );
            return prepared.stream(
              call,
              input,
              active,
              onError,
              references,
              onEffort,
            );
          },
        };
      }
      const gatewayStore = createPostgresModelGatewayStore(db);
      const server = createServer((request, response) => {
        const lifetime = new AbortController();
        response.once('close', () => lifetime.abort());
        const active = AbortSignal.any([lifetime.signal, signal]);
        void (async () => {
          if (
            request.url === '/v1/reference' ||
            request.url === '/v1/reference/compaction'
          ) {
            if (!armed) throw Error('Missing armed A4 task');
            const task = armed;
            accepting ??= (async () => {
              const accepted = await readInbox(
                task.requestId,
                task.attempt!.attemptId,
                signal,
              );
              if (!accepted) throw Error('Missing rc.2 acceptance receipt');
              if (
                !(await queue.accepted(host, task, {
                  receiptId: accepted.messageId,
                  ...accepted,
                }))
              )
                throw Error('A4 did not accept the native receipt');
              rootCursors.push(accepted.cursor);
            })();
            await accepting;
            if (denyAssistantReference && request.url === '/v1/reference') {
              response.writeHead(403).end();
              return;
            }
            const resolve = attached.references?.find(
              ({ path }) => path === request.url,
            )?.resolve;
            if (!resolve) throw Error('Missing production reference route');
            let input = request;
            if (
              startChildren &&
              modelDenials.size < 2 &&
              request.url === '/v1/reference'
            ) {
              const chunks: Buffer[] = [];
              for await (const chunk of request)
                chunks.push(Buffer.from(chunk));
              const body = Buffer.concat(chunks).toString('utf8');
              const selection = JSON.parse(body) as {
                sessionId: string;
                subagentGrantEpoch?: string;
              };
              const child = selection.sessionId !== id;
              if (!modelDenials.has(child)) {
                expect(selection.subagentGrantEpoch).toEqual(
                  expect.any(String),
                );
                const probe = (async () => {
                  const denied = await fetch(
                    modelDenialEgress.origin + '/v1/reference',
                    {
                      method: 'POST',
                      headers: {
                        authorization: 'Bearer ' + modelDenialEgress.capability,
                        'content-type': 'application/json',
                      },
                      body,
                      signal: active,
                    },
                  );
                  await denied.arrayBuffer();
                  return {
                    status: denied.status,
                    reason: denied.headers.get('x-allrice-model-denial'),
                  };
                })();
                modelDenials.set(child, probe);
                await probe;
              }
              input = Object.assign(Readable.from(chunks), {
                headers: request.headers,
                method: request.method,
                url: request.url,
              }) as IncomingMessage;
            }
            const resolved = await resolve(input, binding, active);
            await resolved.dispatch(response, active);
            // Lose both Team recheck replies after the reference is issued.
            // The child turns and native list result have already succeeded.
            if (parallelListId && droppedTeamReads === 0)
              dropTeamRecheck = true;
            return;
          }
          const json = (value: unknown, status = 200) =>
            response
              .writeHead(status, { 'content-type': 'application/json' })
              .end(JSON.stringify(value));
          if (request.url === '/v1/reference/session-title')
            return json(null, 403);
          if (request.url === '/v1/stream') {
            const reference = String(
              request.headers['x-allrice-model-call-reference'],
            );
            const call = calls.get(reference);
            calls.delete(reference);
            if (!call) throw Error('Missing one-use model reference');
            // The parent stays active while all eight real per-person
            // stream slots admit its children. It has no slot at this gate.
            if (
              startChildren &&
              dispatchedChildren &&
              call.native.attemptKind === 'assistant' &&
              !call.native.parentSessionId
            )
              await waitForPromptFact(allChildrenCalling.promise, active);
            attached.redeem!(call, active);
            await gateway.handle(request, response, call, active);
            return;
          }
          const buffers: Buffer[] = [];
          for await (const chunk of request) buffers.push(Buffer.from(chunk));
          const body = JSON.parse(Buffer.concat(buffers).toString('utf8'));
          if (request.url === '/v1/account-control') {
            expect(request.headers.authorization).toBe('Bearer ' + capability);
            expect(request.headers['x-allrice-account-control']).toBe(
              controlSecret,
            );
            expect(body.generation).toBe(host.generation);
            if (body.command === 'register-child') {
              const { parent, id, subagentGrantEpoch } = body.args;
              expect(parent).toBe(root.nativeSessionId);
              const fact = await sessions.inspect(
                id,
                root.nativeWorkspaceId,
                active,
              );
              expect(fact).toMatchObject({
                nativeSessionId: id,
                parentNativeSessionId: parent,
                subagent: true,
              });
              const child = await hostStore.withWriter(host, async ({ tx }) => {
                expect(subagentGrantEpoch).toEqual(expect.any(String));
                expect(await readSubagentPluginGrant(tx, root, true)).toBe(
                  subagentGrantEpoch,
                );
                return pinDEntryEmployeeSession(tx, {
                  ...root,
                  nativeSessionId: id,
                  parentNativeSessionId: parent,
                });
              });
              children.set(id, child);
              registrationGrants.push(subagentGrantEpoch);
              return json(child);
            }
            const origin = await readCurrentAccountGuestSessionOrigin(
              host,
              body.args.id,
            );
            if (!origin) return json(null, 403);
            if (body.command === 'read-model') {
              expect(origin.binding.nativeSessionId).toBe(root.nativeSessionId);
              const route = await resolveAccountModelRoute(
                root,
                option,
                fallback,
              );
              return json(route?.selected ?? null);
            }
            if (body.command === 'read-subagent-grant')
              return json(await readAccountGuestSubagentGrant(origin.binding));
            if (body.command === 'read-session')
              return json(
                await readAccountGuestSession({
                  request:
                    AccountGuestReadSessionRequestSchema.parse(body).args,
                  session: origin.binding,
                  adapter: { vocationalTools },
                  requestId: randomUUID(),
                  signal: active,
                }),
              );
            if (body.command === 'read-ant-collab-grant') {
              if (dropTeamRecheck && body.args.forExecution) {
                if (++droppedTeamReads === 2) dropTeamRecheck = false;
                return json(null, 502);
              }
              return json(
                await readAccountGuestTeamGrant(
                  origin.binding,
                  body.args.forExecution,
                ),
              );
            }
            throw Error('Unexpected native control command ' + body.command);
          }
          throw Error('Unexpected fixture request');
        })().catch((cause: unknown) => {
          error.reject(cause);
          if (response.headersSent) response.destroy();
          else response.writeHead(403).end();
        });
      });
      const origin = await listen(server);
      cleanup.push(() => closeServer(server));
      const dsh = createRequire(
        new URL(
          '../../../../packages/dsh-web-composition/package.json',
          import.meta.url,
        ),
      ).resolve('@deepseek-ai/dsh/package.json');
      const adapter = {
        origin,
        ...fallback,
        capability,
        modelInfo: modelInfo(fallback.model),
        vocationalTools,
        accountModelSelection: option,
        scoped: {
          rules: [],
          models: [{ provider, model, modelInfo: modelInfo(model) }],
        },
      };
      const fixture = await setupNativeWebFixture(
        join(dirname(dsh), 'lib/bin.js'),
        roots,
        cleanup,
        undefined,
        {
          accountHost: true,
          accountHostKey: host,
          accountVocationalControl: true,
          accountSubagentControl: true,
          accountControlSecret: controlSecret,
          identity,
          loginSessionId: context.sessionId,
          startupTimeoutMs: 20_000,
        },
        adapter,
      );
      const opened = await fixture.owner.createRootFor(context, {}, signal);
      if (!opened.ok || !fixture.accountHost)
        throw Error('Missing native root or account Host');
      const id = opened.value.sessionId;
      expect(fixture.owner.rootModelRouting).toBe(
        accountRootModelRoutingProof(adapter, true),
      );
      expect(fixture.owner.rootModelRouting).not.toBe(
        accountRootModelRoutingProof(
          {
            ...adapter,
            scoped: {
              ...adapter.scoped,
              rules: [{ ...fallback, sessionId: id }],
            },
          },
          true,
        ),
      );
      expect(fixture.accountHost).toEqual(host);
      const { binding } = fixture.scope;
      const preset = {
        employeeRevision: identity.employeeRevision,
        employeeVersionId: identity.employeeVersionId,
        agentPreset: dEntryEmployeeAgentPresetId(
          employee.id,
          identity.employeeRevision,
          identity.employeeVersionId,
        ),
      };
      const hostStore = createDEntryAccountHostStore(db);
      const queue = createDEntryTaskQueue(db, hostStore);
      const nativeWorkspaceId = await readControl(
        'fixture-root-workspace',
        {},
        signal,
      );
      if (typeof nativeWorkspaceId !== 'string')
        throw Error('Missing native workspace');
      const root = await db.begin(async (tx) => {
        await tx`insert into person_virtual_machines
          (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
          values (${user},${binding.vmId},${org},'running','warm',true,${binding.instanceId},${binding.leaseEpoch},'{}')`;
        await tx`insert into allrice_d_entry_account_hosts
          (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
          values (${user},${org},${host.vmId},${host.instanceId},${host.leaseEpoch},
            ${host.generation},'running',${fixture.owner.nativeInstanceId},clock_timestamp())`;
        const address = {
          vmId: binding.vmId,
          personId: user,
          organizationId: org,
          workspaceId: workspace,
          employeeInstanceId: employee.id,
          threadId: thread.id,
          nativeWorkspaceId,
          cwd: '/work/employees/' + employee.id,
        };
        await claimDEntryEmployeeSessionRoot(tx, address, {
          ...preset,
          instructions: 'Native subagent fixture',
        });
        return pinDEntryEmployeeSession(tx, {
          ...address,
          nativeSessionId: id,
          parentNativeSessionId: null,
          preset,
        });
      });
      const unsaved = await resolveAccountModelRoute(
        root,
        option,
        selected,
        false,
        db,
      );
      expect(unsaved).toEqual({
        selected,
        connectionId,
        pickerRevision: null,
      });
      const modelSelection = await saveDEntryAccountModelSelection(
        context,
        host,
        root,
        connectionId,
        selected,
        signal,
      );
      async function readControl(
        command: string,
        args: object,
        active: AbortSignal,
      ) {
        const reply = await fixture.owner.readAccountControl(
          controlSecret,
          JSON.stringify({ generation: host.generation, command, args }),
          (checking) => fixture.current(context!, binding, checking),
          active,
        );
        if (!reply || typeof reply !== 'object' || !('value' in reply))
          throw Error('Missing native control result for ' + command);
        return reply.value;
      }
      function readInboxFor(
        id: string,
        wanted: NativeInboxLookup,
        active: AbortSignal,
      ) {
        return readControl('read-inbox', { id, ...wanted }, active) as Promise<{
          messageId: string;
          cursor: number;
          terminal: 'succeeded' | 'failed' | null;
        } | null>;
      }
      function readInbox(
        requestId: string,
        scopeId: string,
        active: AbortSignal,
      ) {
        return readInboxFor(
          id,
          { requestId, scopeId, source: 'prompt' },
          active,
        );
      }
      const observeTask = createAccountTaskObserver({
        host,
        readInbox: readInboxFor,
        readCheckpoint: async () => null,
        readTeam: async () => ({ busy: false, revision: 0 }),
        readActivity: (root, active, purpose) =>
          fixture.owner.readNativeActivity(
            (checking) => fixture.current(context!, binding, checking),
            active,
            root,
            purpose,
          ),
      });
      const workspaceCwd = await realpath(dirname(fixture.launch.auth.dshHome));
      const sessions: DEntryEmployeeSessionNativePort = {
        async inspect(nativeSessionId, workspaceId, active) {
          const fact = (await readControl(
            'inspect-session',
            { id: nativeSessionId, workspaceId },
            active,
          )) as Awaited<ReturnType<DEntryEmployeeSessionNativePort['inspect']>>;
          if (
            !fact ||
            fact.cwd !== workspaceCwd ||
            fact.agentPreset !== 'standard' ||
            fact.nativeWorkspaceId !== workspaceId
          )
            throw Error('Native session left the test workspace or preset');
          return {
            ...fact,
            cwd: root.cwd,
            agentPreset: preset.agentPreset,
            liveAgentPreset:
              fact.liveAgentPreset === 'standard'
                ? preset.agentPreset
                : fact.liveAgentPreset,
          };
        },
        async ensurePreset() {
          throw Error('Fixture root already pinned');
        },
        async create() {
          throw Error('Fixture root already created');
        },
        async selectBlankPreset() {
          throw Error('Fixture root already selected');
        },
      };
      const life = fixture.lifetime.signal;
      const modelExecution = createProductionNativeModelExecution(
        undefined,
        undefined,
        {
          workerId: randomUUID(),
          storageRoot: isolated.storageRoot,
        },
      );
      const account: ProductionAccountModelOwner = {
        runJournalOwners: () => [],
        async currentModel() {
          return {
            key: host,
            guest: fixture.owner,
            sessions,
            async readAcceptedMessage() {
              return null;
            },
            async readAcceptedPrompt(prompt, active) {
              if (prompt.sessionId !== id)
                throw Error('Expected the root inbox');
              return readInbox(prompt.requestId, prompt.scopeId, active);
            },
          };
        },
      };
      const gateway = createModelGateway({
        ownerId: randomUUID(),
        authority: {
          ...modelExecution.authority,
          async withAccountModelDispatch(
            call,
            active,
            _transport,
            effort,
            send,
            transaction,
          ) {
            expect(call.accountModelSelection).toEqual({
              ...option,
              pickerRevision: modelSelection.revision,
            });
            if (call.native.attemptKind === 'assistant')
              expect(effort).toBe(selected.reasoningEffort);
            return withDEntryAccountModelPoolDispatch(
              root,
              { ...call.accountModelSelection!, model },
              active,
              (tx) =>
                withDEntryAccountFirstModelDispatch(
                  call.context,
                  root,
                  active,
                  (assertLoginCurrent) =>
                    send(tx as unknown as typeof db, assertLoginCurrent),
                  tx,
                  (locked) =>
                    modelExecution.authority.lockAccountExecution!(
                      call,
                      active,
                      locked,
                    ),
                ),
              transaction,
            );
          },
        },
        admission: new FixtureAdmission().injection,
        store: gatewayStore,
        provider: withNativePreparation({
          classify(input) {
            return String(input instanceof Request ? input.url : input) ===
              upstream
              ? { kind: 'model', protocol: 'openai-chat-completions' }
              : null;
          },
          fetchOwned: transport.fetchOwned,
          async *stream(call, input: GatewayModelInput, active) {
            expect(call).toMatchObject({
              provider,
              model,
              employeeInstanceId: employee.id,
            });
            const maintenance = call.native.attemptKind === 'compaction';
            expect(input.reasoningEffort).toBe(selected.reasoningEffort);
            const wire = await fetch(upstream, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                model: call.model,
                reasoning_effort: input.reasoningEffort,
              }),
              signal: active,
            }).catch((cause: unknown) => {
              error.reject(cause);
              throw cause;
            });
            if (!wire.ok) throw Error('Unexpected isolated provider status');
            const schemas = (input.tools ?? []).map(
              ({ name }: { name: string }) => name,
            );
            const messages = JSON.stringify(input.messages);
            let chunks: StreamChunk[];
            if (maintenance) {
              expect(input.purpose).toBe('compaction');
              compactions.push(call);
              chunks = [
                {
                  type: 'text-delta',
                  index: 0,
                  text: compactedSummary,
                },
              ];
            } else if (call.native.parentSessionId) {
              expect(schemas).not.toContain('subagent');
              expect(schemas).not.toContain(DEntryDelegationToolName);
              expect(schemas).not.toContain(employeeSkillAuthorTool);
              expect(call.native.parentSessionId).toBe(root.nativeSessionId);
              expect(children.has(call.native.sessionId)).toBe(true);
              childCalls.push(call);
              if (skillBatch) {
                const { missing, callIds } = skillBatch;
                expect(call.native.sessionId).toBe(reinstallation.childId);
                expect(schemas).toContain('skill');
                expect(messages).toContain(market.name);
                if (++skillBatch.childCalls === 1) {
                  chunks = callIds.map((id, index) => ({
                    type: 'tool-call-delta',
                    index,
                    id,
                    name: 'skill',
                    argumentsDelta: JSON.stringify({
                      name: missing
                        ? index > 0
                          ? 'missing-fixture-skill'
                          : industrySkill
                        : market.name,
                    }),
                  }));
                } else {
                  expect(skillBatch.childCalls).toBe(2);
                  if (missing)
                    for (const toolCallId of callIds.slice(1))
                      expect(input.messages).toContainEqual(
                        expect.objectContaining({
                          role: 'tool',
                          toolCallId,
                          isError: true,
                          content: [
                            expect.objectContaining({
                              text: expect.stringContaining(
                                'skill "missing-fixture-skill" is unknown or no longer available',
                              ),
                            }),
                          ],
                        }),
                      );
                  chunks = [
                    {
                      type: 'text-delta',
                      index: 0,
                      text: '市场技能核对完成。',
                    },
                  ];
                }
              } else if (reinstallation.active) {
                const phase = reinstallation;
                phase.childId = call.native.sessionId;
                expect(
                  vocationalTools.some(({ name }) => schemas.includes(name)),
                ).toBe(false);
                if (++phase.childCalls === 1) {
                  expect(schemas).toContain('send_message');
                  chunks = [
                    toolCall('send_message', {
                      agent: 'lead',
                      message: '热重装子级中继：4',
                    }),
                  ];
                } else if (phase.childCalls === 2) {
                  try {
                    expect(messages).toContain('热重装子级中继：4');
                  } catch (cause) {
                    error.reject(cause);
                    throw cause;
                  }
                  phase.childRelayed.resolve();
                  await waitForPromptFact(
                    phase.finishChild.promise,
                    AbortSignal.any([active, AbortSignal.timeout(15_000)]),
                  );
                  // The RC.4 settlement omits a repeat answer when a relay
                  // was the last tool action. Follow the progress relay with
                  // a real catalog check before returning the final result.
                  chunks = [toolCall('list_agents', {}, phase.childListId)];
                } else {
                  try {
                    expect(phase.childCalls).toBe(3);
                    const journal = await readControl(
                      'fixture-subagent-turn',
                      {
                        id: phase.childId,
                        inspect: true,
                      },
                      active,
                    );
                    expect(journal).toContainEqual(
                      expect.objectContaining({
                        type: 'tool/result',
                        callId: phase.childListId,
                        isError: false,
                      }),
                    );
                    // The result is durable, but its earlier catalog authority
                    // ended with the parent prompt's scope.
                    expect(input.messages).not.toContainEqual(
                      expect.objectContaining({
                        role: 'tool',
                        toolCallId: phase.childListId,
                      }),
                    );
                    expect(messages).toContain('计算 2+2。');
                  } catch (cause) {
                    error.reject(cause);
                    throw cause;
                  }
                  chunks = [
                    { type: 'text-delta', index: 0, text: '热重装子级完成：4' },
                  ];
                }
              } else {
                try {
                  expect(schemas).toContain('skill');
                  const sources = input.messages.flatMap((message) =>
                    'source' in message ? [message.source] : [],
                  );
                  expect(sources).toEqual(
                    expect.arrayContaining([
                      expect.objectContaining({
                        kind: 'skill-catalog',
                        entries: expect.arrayContaining([
                          expect.objectContaining({ name: market.name }),
                          expect.objectContaining({ name: industrySkill }),
                        ]),
                      }),
                    ]),
                  );
                  const assignment = assignments.find(({ label }) =>
                    messages.includes(label),
                  );
                  if (!assignment) throw Error('Missing native subagent input');
                  const skillCall = childSkillRequests.get(
                    call.native.sessionId,
                  );
                  if (!skillCall) {
                    // RC.4 treats the initial task as an Agent relay. Only a
                    // human message can invoke a skill via a slash gesture.
                    expect(sources).toContainEqual(
                      expect.objectContaining({
                        kind: 'agent-message',
                        senderSessionId: root.nativeSessionId,
                      }),
                    );
                    expect(sources).not.toContainEqual(
                      expect.objectContaining({
                        kind: 'skill-invocation',
                      }),
                    );
                    const callId = ToolCallId(randomUUID());
                    childSkillRequests.set(call.native.sessionId, callId);
                    chunks = [
                      toolCall('skill', { name: industrySkill }, callId),
                    ];
                  } else {
                    expect(input.messages).toContainEqual(
                      expect.objectContaining({
                        role: 'tool',
                        toolCallId: skillCall,
                        isError: false,
                        content: expect.arrayContaining([
                          expect.objectContaining({
                            type: 'text',
                            text: expect.stringContaining(
                              'AllRice instruction-only Skill',
                            ),
                          }),
                        ]),
                      }),
                    );
                    childSkillCalls.add(call.native.sessionId);
                    if (childSkillCalls.size === assignments.length)
                      allChildrenCalling.resolve();
                    await waitForPromptFact(
                      allChildrenCalling.promise,
                      AbortSignal.any([active, AbortSignal.timeout(12_000)]),
                    );
                    const [slots] = await db<{ count: number }[]>`
                    select count(*)::int count from allrice_model_gateway_slots slot
                    join allrice_model_gateway_attempts a on a.id=slot.attempt_id
                    join allrice_model_gateway_calls c on c.id=a.call_id
                    where c.person_id=${user} and c.binding->'native'->>'parentSessionId'=${root.nativeSessionId}`;
                    peakChildSlots = Math.max(
                      peakChildSlots,
                      slots?.count ?? 0,
                    );
                    chunks = [
                      {
                        type: 'text-delta',
                        index: 0,
                        text: '报数结果：' + assignment.number,
                      },
                    ];
                  }
                } catch (cause) {
                  error.reject(cause);
                  throw cause;
                }
              }
            } else {
              rootTools.push(schemas);
              if (checkCatalog) {
                if (!checkCatalog.started) {
                  checkCatalog.started = true;
                  chunks = [
                    toolCall(
                      'list_agents',
                      checkCatalog.invalid ? { scope: invalidScope } : {},
                      checkCatalog.callId,
                    ),
                  ];
                } else {
                  const catalog = input.messages.find(
                    (message) =>
                      message.role === 'tool' &&
                      message.toolCallId === checkCatalog?.callId,
                  );
                  try {
                    expect(catalog).toMatchObject({
                      role: 'tool',
                      isError: checkCatalog.invalid === true,
                    });
                    const content = JSON.stringify(catalog?.content);
                    if (checkCatalog.invalid) {
                      expect(content).toContain('INVALID_ARGS');
                      expect(content).toContain('list_agents 不接受参数');
                      expect(content).not.toContain(invalidScope);
                    } else {
                      expect(content).toContain(reinstallation.name);
                      expect(content.includes(storedLabel), content).toBe(
                        checkCatalog.allowed,
                      );
                    }
                  } catch (cause) {
                    error.reject(cause);
                    throw cause;
                  }
                  chunks = [
                    { type: 'text-delta', index: 0, text: ordinaryReply },
                  ];
                }
              } else if (skillBatch) {
                const { missing, callIds } = skillBatch;
                if (++skillBatch.rootCalls === 1) {
                  chunks = [
                    toolCall('send_message', {
                      agent: reinstallation.name,
                      message: '请继续核对市场技能。',
                    }),
                  ];
                } else {
                  await expect
                    .poll(
                      () =>
                        readControl(
                          'fixture-subagent-turn',
                          {
                            id: reinstallation.childId,
                            toolCallId: callIds[0],
                            skillResults: true,
                          },
                          active,
                        ),
                      { timeout: 8_000 },
                    )
                    .toMatchObject({
                      reason: { kind: 'completed' },
                      skillResults: callIds.map((callId, index) =>
                        expect.objectContaining({
                          callId,
                          isError: index > 0,
                          ...(!missing &&
                            index > 0 && {
                              code: 'SKILL_ALREADY_LOADED',
                            }),
                        }),
                      ),
                    })
                    .catch((cause: unknown) => {
                      error.reject(cause);
                      throw cause;
                    });
                  chunks = [
                    { type: 'text-delta', index: 0, text: ordinaryReply },
                  ];
                }
              } else if (reinstallation.active) {
                const phase = reinstallation;
                switch (++phase.rootCalls) {
                  case 1:
                    expect(messages).toContain(market.name);
                    expect(schemas).toEqual(
                      expect.arrayContaining([
                        'subagent',
                        'send_message',
                        'interrupt_agent',
                        'list_agents',
                        ...marketNames,
                      ]),
                    );
                    chunks = [
                      toolCall('subagent', {
                        name: phase.name,
                        description: storedLabel,
                        prompt:
                          '计算 2+2。先用 send_message 告知主会话，再给出最终结果。',
                      }),
                    ];
                    break;
                  case 2:
                    expect(schemas).toContain('list_agents');
                    await waitForPromptFact(
                      phase.childRelayed.promise,
                      AbortSignal.any([active, AbortSignal.timeout(15_000)]),
                    );
                    phase.listId = randomUUID();
                    chunks = [toolCall('list_agents', {}, phase.listId)];
                    break;
                  case 3:
                    expect(input.messages).toEqual(
                      expect.arrayContaining([
                        expect.objectContaining({
                          role: 'tool',
                          toolCallId: phase.listId,
                          isError: false,
                        }),
                      ]),
                    );
                    expect(messages).toContain('热重装子级中继：4');
                    expect(
                      vocationalTools.some(({ name }) =>
                        schemas.includes(name),
                      ),
                    ).toBe(false);
                    chunks = [
                      { type: 'text-delta', index: 0, text: waitingForChild },
                    ];
                    break;
                  default:
                    try {
                      expect(phase.rootCalls).toBe(4);
                      const settlement = input.messages.findLast(
                        (entry) =>
                          entry.source?.kind === 'subagent-settled' &&
                          entry.source.senderSessionId === phase.childId,
                      );
                      if (
                        settlement?.source?.kind === 'subagent-settled' &&
                        settlement.source.stopReason !== 'completed'
                      ) {
                        const journal = await readControl(
                          'fixture-subagent-turn',
                          {
                            id: phase.childId,
                            inspect: true,
                          },
                          active,
                        );
                        throw Error(
                          `Child completed with ${settlement.source.stopReason}: ${JSON.stringify(journal)}`,
                        );
                      }
                      expect(messages).toContain('热重装子级完成：4');
                      expect(messages).not.toContain('热重装子级中继：4');
                      expect(messages).not.toContain(market.name);
                      expect(
                        vocationalTools.some(({ name }) =>
                          schemas.includes(name),
                        ),
                      ).toBe(false);
                    } catch (cause) {
                      error.reject(cause);
                      throw cause;
                    }
                    chunks = [
                      { type: 'text-delta', index: 0, text: restoredReply },
                    ];
                    phase.result.resolve(4);
                }
              } else if (!startChildren) {
                if (compactions.length)
                  expect(messages).toContain(compactedSummary);
                chunks = [
                  { type: 'text-delta', index: 0, text: ordinaryReply },
                ];
              } else if (!dispatchedChildren) {
                expect(schemas).toContain('subagent');
                dispatchedChildren = true;
                chunks = assignments.map(({ label, number }, index) => ({
                  type: 'tool-call-delta',
                  index,
                  id: ToolCallId(randomUUID()),
                  name: 'subagent',
                  argumentsDelta: JSON.stringify({
                    description: label,
                    prompt:
                      '/' + industrySkill + ' ' + label + '，只回答 ' + number,
                  }),
                }));
              } else {
                const numbers = assignments
                  .map(({ number }) => number)
                  .filter((number) => messages.includes('报数结果：' + number));
                const allSettled = numbers.length === assignments.length;
                if (!allSettled && !parallelListId) {
                  await waitForPromptFact(allChildrenCalling.promise, active);
                  await vi.waitFor(
                    async () => {
                      const pending = (await readControl(
                        'fixture-subagent-queue',
                        { id },
                        active,
                      )) as { kind: string }[];
                      expect(
                        pending.filter(
                          ({ kind }) => kind === 'subagent-settled',
                        ).length + numbers.length,
                      ).toBeGreaterThanOrEqual(assignments.length);
                    },
                    { timeout: 8000 },
                  );
                  // Keep the human turn running until all native settlement
                  // notices are available to its following model step.
                  chunks = [toolCall('list_agents', {})];
                } else if (allSettled && !parallelListId) {
                  parallelListId = randomUUID();
                  chunks = [toolCall('list_agents', {}, parallelListId)];
                } else {
                  if (allSettled) {
                    expect(schemas).toEqual(
                      expect.arrayContaining([
                        'list_agents',
                        DEntryDelegationToolName,
                      ]),
                    );
                    expect(input.messages).toEqual(
                      expect.arrayContaining([
                        expect.objectContaining({
                          role: 'tool',
                          toolCallId: parallelListId,
                          isError: false,
                        }),
                      ]),
                    );
                  }
                  const sum = numbers.reduce(
                    (total, number) => total + number,
                    0,
                  );
                  summary = allSettled ? '合计：' + sum : '等待报数。';
                  chunks = [{ type: 'text-delta', index: 0, text: summary }];
                  if (allSettled) result.resolve(sum);
                }
              }
            }
            await wire.text();
            if (maintenance && blockedCompaction.armed) {
              blockedCompaction.started.resolve();
              await waitForPromptFact(new Promise<never>(() => {}), active);
            }
            yield* chunks;
            yield {
              type: 'usage',
              usage: { inputTokens: 19, outputTokens: 3 },
            };
            yield {
              type: 'finish',
              reason: { kind: 'name' in chunks[0]! ? 'tool-calls' : 'stop' },
            };
          },
        }),
      });
      cleanup.push(() => gateway.close());
      type Attach = typeof modelExecution.attach;
      const current = createProductionPersonVmAuthority(life);
      const egressAuthority = createProductionEgressAuthority({
        startup: {
          catalog() {
            throw Error('Expected an account model route');
          },
        },
        modelAuthority: modelExecution.authority,
        modelRoute: selected,
        accountHost: true,
        lifetime: life,
      });
      const attached = await modelExecution.attach(
        {
          account,
          current,
          lifetime: life,
          providers: { applicationBuild: build },
          nativeExecutionBuild: build,
          issueReference: gateway.issueReference!.bind(gateway),
          reserveNativeModelCall: gatewayStore.reserveNativeCall,
        } as unknown as Parameters<Attach>[0],
        {
          route: { ...fallback, transport: 'sse', classify: () => null },
          scoped: {
            accountModelSelection: option,
            allowsAccountSelection: (_vm, native) =>
              !denyModelSelection.getStore() &&
              (native.parentSessionId === null ||
                native.accountSubagent === true),
            accountModelPin: () => undefined,
            applies: () => false,
            select: (_vm, native) => selectScopedModel([], native, fallback),
            offersOpenAiSolHigh: () => false,
            guestCatalog: async () => undefined,
            assertCurrent: async () => life,
            async observeCurrent(_call, signal, observe) {
              await observe(signal, async () => {});
              return life;
            },
          },
          async readModelMetadata() {
            throw Error('No external provider');
          },
          async confirmTransportStopped() {
            throw Error('No external provider');
          },
          routeRevoked: life,
          async assertRouteCurrent() {
            return life;
          },
          bindReference: (call, active) =>
            egressAuthority.bindModelCall(call, active, 'model-reference'),
          async issueCall(call) {
            const reference = randomBytes(32).toString('base64url');
            calls.set(reference, call);
            return reference;
          },
        },
      );
      cleanup.push(() => attached.close());
      const referenceService = attached.references?.find(
        ({ path }) => path === '/v1/reference',
      );
      if (!referenceService?.resolve)
        throw Error('Missing model reference service');
      const resolve = referenceService.resolve;
      const referenceEgress = createEgressGateway({
        authority: egressAuthority.authority,
        vm: {
          async assertAdmissionBinding(context, expected, active) {
            expect(expected).toEqual(binding);
            await current.authority.authorize(context, 'read', active);
          },
        },
        admission: new FixtureAdmission(),
        transport: {
          async read() {
            throw Error('Unexpected egress upstream');
          },
        },
        revokeModel: async () => {},
        policy: { routes: [] },
        provisioner: {
          endpoint: async () => ({
            host: '127.0.0.1',
            port: 0,
            guestOrigin: 'http://127.0.0.1:0',
          }),
          async install(_binding, _mount, access) {
            modelDenialEgress = access;
          },
          remove: async () => {},
        },
        services: [
          {
            ...referenceService,
            resolve: (...args) =>
              denyModelSelection.run(true, () => resolve(...args)),
          },
        ],
        lifetime: life,
      });
      const referenceEgressReceipt = await referenceEgress.prepare(
        binding,
        { mount: '/synthetic', gatewayPorts: [] },
        signal,
      );
      cleanup.push(() =>
        referenceEgress.revoke(
          referenceEgressReceipt,
          'stop',
          AbortSignal.timeout(4_000),
        ),
      );
      async function prompt(
        text: string,
        expected?: {
          value: number;
          completion: Promise<number>;
          persisted?: { reply: string; toolCallId(): string | undefined };
          idle?: { reply: string; releaseChild(): void };
        },
        terminalReason: 'completed' | 'error' | 'aborted' = 'completed',
      ) {
        const rootRequests = rootTools.length;
        const requestId = randomUUID();
        const input = {
          request: {
            sessionId: id,
            requestId,
            mode: 'queue' as const,
            content: [{ type: 'text' as const, text }],
          },
        };
        await queue.enqueuePrompt(context!, root, { requestId, input }, signal);
        const reserved = await queue.reserve(host);
        if (!reserved) throw Error('Missing A4 reservation');
        const task = await queue.arm(host, reserved, 'dispatch');
        if (!task?.attempt) throw Error('Missing A4 dispatch');
        armed = task;
        accepting = undefined;
        const issue = {
          scopeId: task.attempt.attemptId,
          access: 'execute' as const,
          identity,
          root: {
            nativeSessionId: SessionId(id),
            rootOriginDigest: 'native-root-fixture',
            rootBindingRef: 'native-root-fixture',
          },
        };
        const dispatch = new AbortController();
        const ack = await withAccountPromptScope(
          fixture.owner,
          issue,
          context!,
          requestId,
          { vocational: true, memory: false, allowPreStepCompaction: true },
          AbortSignal.any([signal, dispatch.signal]),
          async (scope, observer) => {
            await scope.invoke(
              {
                endpoint: 'session/prompt',
                scopeId: issue.scopeId,
                args: TYPERT_REMOTE.methods['session/prompt']
                  .input({ strict: true })
                  .create()
                  .parse(input),
              },
              signal,
            );
            const messageId = await observer.readInsertedMessageId(signal);
            if (!messageId) throw Error('Missing native input message');
            if (terminalReason === 'aborted') {
              await waitForPromptFact(
                Promise.race([
                  blockedCompaction.started.promise,
                  error.promise,
                ]),
                AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
              );
              const events = (await readControl(
                'fixture-subagent-turn',
                { id, inspect: true },
                signal,
              )) as { type: string; seq: number }[];
              const turn = events.findLast(
                ({ type }) => type === 'turn/start' || type === 'turn/end',
              );
              if (turn?.type !== 'turn/start')
                throw Error('Missing open native turn');
              const pageScopeId = randomUUID();
              const page = fixture.owner.acquirePrincipal(
                { ...issue, scopeId: pageScopeId, access: 'page' },
                signal,
                context!,
              );
              try {
                const control = await page.run(signal);
                const stopped = await control.invokePage(
                  {
                    kind: 'page',
                    scopeId: pageScopeId,
                    endpoint: 'session/cancel',
                    args: {
                      request: { sessionId: id },
                      allriceOccurrence: messageId,
                      allriceTurnStart: turn.seq,
                    },
                  },
                  signal,
                );
                expect(stopped.value).toEqual({ accepted: true });
              } finally {
                await page.close();
              }
            }
            return {
              kind: 'accepted' as const,
              settled: observer.settled,
              messageId,
            };
          },
        );
        dispatch.abort();
        if (ack.kind !== 'accepted')
          throw Error('Native inbox denied the prompt');
        const settling = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
        try {
          await expect(
            Promise.race([
              waitForPromptFact(ack.settled, settling),
              error.promise,
            ]),
          ).resolves.toBe('ended');
        } catch (cause) {
          const reading = AbortSignal.any([signal, AbortSignal.timeout(4_000)]);
          const journal = (id: string) =>
            readControl(
              'fixture-subagent-turn',
              { id, inspect: true },
              reading,
            );
          throw Error(
            JSON.stringify({
              rootRequests: rootTools.slice(rootRequests),
              childCalls: childCalls.length,
              firstCalls: childSkillCalls.size,
              registeredChildren: children.size,
              droppedTeamReads,
              journal: await Promise.allSettled([
                journal(id),
                ...[...children.keys()].map(journal),
              ]),
              diagnostics: fixture.nativeDiagnostics(),
            }),
            { cause },
          );
        }
        const readTurn = () => {
          const toolCallId = expected?.persisted?.toolCallId();
          if (expected?.persisted && !toolCallId) return null;
          return readControl(
            'fixture-subagent-turn',
            { id, messageId: ack.messageId, toolCallId },
            signal,
          );
        };
        if (expected?.idle) {
          await expect.poll(readTurn, { timeout: 8000 }).toMatchObject({
            reason: { kind: 'completed' },
            reply: expected.idle.reply,
          });
          expect(
            await fixture.owner.readNativeRootWakeFor(context!, id, signal),
          ).toEqual({ kind: 'clear' });
          expected.idle.releaseChild();
        }
        if (expected)
          await expect(
            waitForPromptFact(
              Promise.race([expected.completion, error.promise]),
              AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
            ).catch(async (cause: unknown) => {
              throw Error(
                JSON.stringify({
                  turn: await readTurn(),
                  droppedTeamReads,
                  children: children.size,
                  childModelCalls: childCalls.length,
                  firstCalls: childSkillCalls.size,
                  peakChildSlots,
                  rootModelCalls: rootTools.length,
                  summary,
                  diagnostics: fixture.nativeDiagnostics(),
                }),
                { cause },
              );
            }),
            `Root model calls: ${rootTools.length}, registered children: ${children.size}, child model calls: ${childCalls.length}`,
          ).resolves.toBe(expected.value);
        if (terminalReason !== 'aborted' && (!expected || expected.persisted)) {
          try {
            await Promise.race([
              expect.poll(readTurn, { timeout: 8_000 }).toMatchObject({
                reason: { kind: terminalReason },
                reply:
                  terminalReason === 'completed'
                    ? (expected?.persisted?.reply ?? ordinaryReply)
                    : null,
              }),
              error.promise,
            ]);
          } catch (cause) {
            const journal = await readControl(
              'fixture-subagent-turn',
              { id, inspect: true },
              signal,
            );
            throw new Error(
              `Missing turn result for ${ack.messageId}: ${JSON.stringify(journal)}`,
              { cause },
            );
          }
        }
        expect(
          rootTools.length > rootRequests,
          JSON.stringify({
            title: text,
            diagnostics: fixture.nativeDiagnostics(),
            accepted: await readInbox(requestId, issue.scopeId, signal),
          }),
        ).toBe(terminalReason === 'completed');
        const journalOwner = {
          ...binding,
          vmInstanceId: binding.instanceId,
          workspaceId: root.workspaceId,
          employeeInstanceId: root.employeeInstanceId,
          employeeRelease: identity.employeeVersionId,
        };
        const { candidates } =
          await listDEntryNativeRunCandidates(journalOwner);
        // Candidates arrive in Run/step-sequence order. Publish the last
        // assistant step once for each Run, including the child and relay Runs.
        const finalSteps = new Map(candidates.map((row) => [row.runId, row]));
        expect(finalSteps.has(task.id)).toBe(true);
        for (const candidate of finalSteps.values()) {
          const readTerminal = () =>
            fixture.owner.readPersistedRunTerminalFor(
              dEntryNativeRunJournalSelection(candidate),
              async (active) => {
                if (
                  !(await isDEntryNativeRunJournalCurrent(
                    candidate,
                    journalOwner,
                    active,
                  ))
                )
                  throw Error('Run journal owner changed');
              },
              signal,
            );
          try {
            await expect
              .poll(
                async () => {
                  const terminal = await readTerminal();
                  return (
                    terminal?.reason ===
                      (candidate.runId === task.id
                        ? terminalReason
                        : 'completed') &&
                    publishDEntryNativeRunTerminal(
                      candidate,
                      terminal,
                      signal,
                      { owner: journalOwner },
                    )
                  );
                },
                { timeout: 8_000 },
              )
              .toBe(true);
          } catch (cause) {
            const unsettled = await db`
              select a.kind, (a.receipt->>'outcome') outcome, a.receipt->>'terminal' terminal,
                a.receipt->>'dispatchObserved' dispatched, a.closed_at is not null closed,
                slot.attempt_id is not null held
              from allrice_model_gateway_attempts a
              join allrice_model_gateway_calls c on c.id=a.call_id
              left join allrice_model_gateway_slots slot on slot.attempt_id=a.id
              where c.binding->'execution'->>'runId'=${candidate.runId}
              order by a.intent_at`;
            throw Error(
              JSON.stringify({
                session: candidate.attempt.accountDelegated ? 'child' : 'root',
                attempt: candidate.attempt.kind,
                terminal: await readTerminal(),
                metering: unsettled,
              }),
              { cause },
            );
          }
        }
        if (terminalReason === 'completed') {
          expect(
            await queue.terminal(host, task, 'succeeded', randomUUID()),
          ).toBe(true);
        } else {
          const accepted = await readInbox(requestId, issue.scopeId, signal);
          if (!accepted) throw Error('Missing accepted native prompt');
          const currentTask = await queue.readModelAdmission(
            host,
            root,
            'prompt',
            accepted.messageId,
            accepted.cursor,
          );
          if (!currentTask) throw Error('Missing running A4 prompt');
          let observation: Awaited<ReturnType<typeof observeTask>> | undefined;
          await expect
            .poll(async () => {
              observation = await observeTask(currentTask, signal);
              return observation;
            })
            .toMatchObject({
              kind: 'failed',
              acceptance: {
                messageId: ack.messageId,
                cursor: accepted.cursor,
              },
            });
          if (observation?.kind !== 'failed')
            throw Error('Missing failed native prompt');
          expect(
            await queue.terminal(
              host,
              currentTask,
              observation.kind,
              observation.receiptId,
              observation.acceptance,
            ),
          ).toBe(true);
        }
        return ack.messageId;
      }
      const pluginScope = { ...identity, threadId: null };
      await changeTeamTaskPlugin(
        context,
        pluginScope,
        { operation: 'install', revision: 0, employeeIds: [employee.id] },
        signal,
        db,
      );
      const { epoch: teamEpoch } = await readAccountGuestTeamGrant(root);
      expect(teamEpoch).toEqual(expect.any(String));
      await expect(
        readControl(
          'set-ant-collab',
          {
            id,
            state: { enabled: true, revision: 0 },
            grantEpoch: teamEpoch,
          },
          signal,
        ),
      ).resolves.toMatchObject({ enabled: true });
      const initialView = await readSubagentPlugin(context, pluginScope);
      expect({
        ...initialView,
        enabledEmployeeIds: [...initialView.enabledEmployeeIds].sort(),
      }).toEqual({
        installed: true,
        revision: 0,
        enabledEmployeeIds: [employee.id, colleague.id].sort(),
      });
      const initial = await db.begin((tx) =>
        readSubagentPluginGrant(tx, root, true),
      );
      expect(initial).toEqual(expect.any(String));
      await prompt('第一条热身');
      await prompt('第二条热身');
      await db`insert into allrice_organization_industry_packs
        (organization_id,pack_id,pack_version,release_digest,updated_by,reason)
        values (${org},${MATERIALS_SCIENCE_PACK_ID},${MATERIALS_SCIENCE_PACK_VERSION},
          ${MATERIALS_SCIENCE_PACK_RELEASE_DIGEST},${user},'Native concurrent industry skill')`;
      startChildren = true;
      await prompt('派八个子智能体各报一个数，然后你加总', {
        value: expectedSum,
        completion: result.promise,
        persisted: { reply: expectedReply, toolCallId: () => parallelListId },
      });
      startChildren = false;
      await expect(modelDenials.get(true)).resolves.toEqual({
        status: 403,
        reason: 'D_ENTRY_ACCOUNT_SUBAGENT_MODEL_DENIED',
      });
      await expect(modelDenials.get(false)).resolves.toEqual({
        status: 502,
        reason: null,
      });
      expect(summary).toBe(expectedReply);
      expect(droppedTeamReads).toBe(2);
      expect(
        new Set(childCalls.map(({ native }) => native.sessionId)).size,
      ).toBe(assignments.length);
      expect(childSkillCalls.size).toBe(assignments.length);
      expect(
        childCalls.every(
          ({ native }) => native.attemptCursor! < rootCursors.at(-1)!,
        ),
      ).toBe(true);
      expect(peakChildSlots).toBe(assignments.length);
      const bills = await db<{ receipt: unknown }[]>`
        select a.receipt from allrice_model_gateway_attempts a
        join allrice_model_gateway_calls c on c.id=a.call_id
        where c.person_id=${user}
          and c.binding->'native'->>'parentSessionId'=${root.nativeSessionId}
        order by a.id`;
      expect(bills).toHaveLength(assignments.length * 2);
      for (const { receipt } of bills)
        expect(receipt).toMatchObject({
          dispatchObserved: true,
          terminal: 'completed',
          outcome: 'closed',
          usage: {
            inputTokens: 19,
            outputTokens: 3,
            totalTokens: 22,
            usageComplete: true,
          },
        });
      const attributions = await db<{ kind: string; parent_run_id: string }[]>`
        select origin->'source'->>'kind' kind, origin->'source'->>'parentRunId' parent_run_id
        from allrice_d_entry_business_run_origins
        where run_id in ${db(childCalls.map(({ execution }) => execution.runId))}`;
      expect(attributions).toHaveLength(assignments.length);
      expect(attributions).toEqual(
        Array.from({ length: assignments.length }, () => ({
          kind: 'child',
          parent_run_id: armed!.id,
        })),
      );
      const disabled = await changeSubagentPlugin(
        context,
        pluginScope,
        {
          revision: initialView.revision,
          operation: 'configure',
          employeeChanges: [{ employeeId: employee.id, enabled: false }],
        },
        signal,
      );
      await prompt('停用后的普通对话');
      for (const tool of [
        'subagent',
        'send_message',
        'interrupt_agent',
        'list_agents',
      ])
        expect(rootTools.at(-1)).not.toContain(tool);
      const removed = await changeSubagentPlugin(
        context,
        pluginScope,
        {
          revision: disabled.revision,
          operation: 'uninstall',
        },
        signal,
      );
      await expect(
        db.begin((tx) => readSubagentPluginGrant(tx, root, true)),
      ).resolves.toBeNull();
      await prompt('卸载后的普通对话');
      for (const tool of [
        'subagent',
        'send_message',
        'interrupt_agent',
        'list_agents',
      ])
        expect(rootTools.at(-1)).not.toContain(tool);
      await changeSubagentPlugin(
        context,
        pluginScope,
        {
          revision: removed.revision,
          operation: 'install',
          employeeIds: [employee.id],
        },
        signal,
      );
      const reinstalled = await db.begin((tx) =>
        readSubagentPluginGrant(tx, root, true),
      );
      expect(reinstalled).toEqual(expect.any(String));
      expect(reinstalled).not.toBe(initial);
      await prompt('重装后的普通对话');
      expect(rootTools.at(-1)).toContain('subagent');
      reinstallation.active = true;
      await prompt('重新安装后派一个子智能体算 2+2，检查清单并汇总。', {
        value: 4,
        completion: reinstallation.result.promise,
        idle: {
          reply: waitingForChild,
          releaseChild: () => reinstallation.finishChild.resolve(),
        },
      });
      expect(children.size).toBe(assignments.length + 1);
      expect(registrationGrants).toEqual([
        ...assignments.map(() => initial),
        reinstalled,
      ]);
      expect(await readControl('fixture-subagent-reply', { id }, signal)).toBe(
        restoredReply,
      );
      const restoredChild = childCalls.filter(
        ({ native }) => native.sessionId === reinstallation.childId,
      );
      expect(restoredChild).toHaveLength(3);
      expect(
        await db`select origin->'source' source from allrice_d_entry_business_run_origins
          where run_id=${restoredChild[0]!.execution.runId}`,
      ).toEqual([
        {
          source: {
            kind: 'child',
            parentSessionId: root.nativeSessionId,
            parentRunId: armed!.id,
            inheritedRequestIds: [armed!.requestId],
          },
        },
      ]);
      reinstallation.active = false;
      checkCatalog = { callId: randomUUID(), started: false, allowed: true };
      await prompt('读取仍符合当前技能权限的子级目录。');
      checkCatalog = {
        callId: randomUUID(),
        started: false,
        allowed: false,
        invalid: true,
      };
      await prompt('用错误的范围读取子级目录并核对修正提示。');
      await changeMarket('disable');
      checkCatalog = { callId: randomUUID(), started: false, allowed: false };
      await prompt('撤销技能授权后再次读取子级目录。');
      checkCatalog = undefined;
      await changeMarket('enable');
      // Cross the native token-meter pressure threshold only after the second
      // long prompt. The following turn starts compression before step/start.
      const history = ' Batch A52 reports observation value 37.'.repeat(2500);
      await prompt('第一份观测。' + history);
      await prompt('第二份观测。' + history);
      expect(compactions).toHaveLength(0);
      const messageId = await prompt('继续讨论刚才的批次。');
      expect(compactions).toHaveLength(1);
      expect(compactions[0]).toMatchObject({
        execution: { runId: armed!.id },
        native: { attemptKind: 'compaction', sessionId: id },
        accountModelSelection: {
          connectionId,
          pickerRevision: modelSelection.revision,
          reasoningEffort: 'high',
        },
      });
      const trace = await readControl(
        'fixture-subagent-turn',
        { id, messageId, readPreStepCompaction: true },
        signal,
      );
      expect(trace).toMatchObject({
        preStepCompaction: [
          { type: 'compaction/start', id: expect.any(String), error: null },
          { type: 'compaction/summary', id: expect.any(String), error: null },
          { type: 'compaction/end', id: expect.any(String), error: null },
        ],
      });
      const { preStepCompaction } = trace as {
        preStepCompaction: { id: string }[];
      };
      expect(new Set(preStepCompaction.map(({ id }) => id)).size).toBe(1);
      expect(
        await db`select a.receipt from allrice_model_gateway_attempts a
          join allrice_model_gateway_calls c on c.id=a.call_id
          where c.person_id=${user} and c.binding->'execution'->>'runId'=${armed!.id}
            and c.binding->'native'->>'attemptKind'='compaction'`,
      ).toMatchObject([
        {
          receipt: {
            dispatchObserved: true,
            outcome: 'closed',
            usage: { totalTokens: 22, usageComplete: true },
          },
        },
      ]);
      await prompt('补充观测。' + history);
      denyAssistantReference = true;
      await prompt('继续讨论，并模拟回复引用被拒。', undefined, 'error');
      expect(compactions).toHaveLength(2);
      expect(compactions[1]!.execution.runId).toBe(armed!.id);
      expect(
        await db`select state from allrice_runs where id=${armed!.id}`,
      ).toEqual([{ state: 'failed' }]);
      denyAssistantReference = false;
      await prompt('新增观测。' + history);
      blockedCompaction.armed = true;
      const canceled = await prompt(
        '在压缩中取消此请求。',
        undefined,
        'aborted',
      );
      expect(
        await readControl(
          'fixture-subagent-turn',
          { id, messageId: canceled },
          signal,
        ),
      ).toBeNull();
      expect(compactions).toHaveLength(3);
      expect(compactions[2]!.execution.runId).toBe(armed!.id);
      expect(
        await db`select state from allrice_runs where id=${armed!.id}`,
      ).toEqual([{ state: 'canceled' }]);
      blockedCompaction.armed = false;
      for (const missing of [false, true]) {
        const beforeBatch = childCalls.length;
        const batch = {
          missing,
          rootCalls: 0,
          childCalls: 0,
          callIds: Array.from({ length: missing ? 5 : 10 }, () =>
            ToolCallId(randomUUID()),
          ),
        };
        skillBatch = batch;
        await prompt('请原来的子智能体再核对一次市场技能。');
        skillBatch = undefined;
        const expectedCalls = 2;
        expect(batch.childCalls).toBe(expectedCalls);
        const calls = childCalls.slice(beforeBatch);
        expect(calls).toHaveLength(expectedCalls);
        const ledger =
          await db`select c.binding->'native'->>'attemptKind' as kind,
          c.native_key like '%:authority' as reservation,
          a.id is not null as attempted, a.receipt, slot.attempt_id is not null as held
          from allrice_model_gateway_calls c
          left join allrice_model_gateway_attempts a on a.call_id=c.id
          left join allrice_model_gateway_slots slot on slot.attempt_id=a.id
          where c.binding->'execution'->>'runId'=${calls[0]!.execution.runId}
            and c.binding->'native'->>'sessionId'=${reinstallation.childId}
          order by reservation desc`;
        expect(ledger).toEqual([
          // The gateway reserves authority before creating each metered call.
          ...Array.from({ length: expectedCalls }, () => ({
            kind: 'assistant',
            reservation: true,
            attempted: false,
            receipt: null,
            held: false,
          })),
          ...Array.from({ length: expectedCalls }, () => ({
            kind: 'assistant',
            reservation: false,
            attempted: true,
            receipt: expect.objectContaining({
              outcome: 'closed',
              usage: expect.objectContaining({
                totalTokens: 22,
                usageComplete: true,
              }),
            }),
            held: false,
          })),
        ]);
      }
      expect(
        await readControl(
          'fixture-subagent-turn',
          { id, messageId: canceled },
          signal,
        ),
      ).toBeNull();

      // Hold the admitted compaction between route selection and the wire
      // guard while a new picker write commits the same tuple at a new revision.
      const admitted = compactions[0]!.accountModelSelection!;
      const dispatch = deferred<void>();
      const send = vi.fn(async () => {});
      const wire = dispatch.promise.then(() =>
        withDEntryAccountModelPoolDispatch(
          root,
          { ...admitted, model },
          signal,
          send,
        ),
      );
      try {
        const next = await saveDEntryAccountModelSelection(
          context,
          host,
          root,
          connectionId,
          selected,
          signal,
        );
        expect(next.revision).toBe(modelSelection.revision + 1);
      } finally {
        dispatch.resolve();
        await expect(wire).rejects.toMatchObject({
          code: 'authorization_denied',
        });
      }
      expect(send).not.toHaveBeenCalled();
    } finally {
      try {
        for (const close of cleanup.reverse()) await close();
      } finally {
        await closeDEntryAuthorityFeeds();
        for (const root of roots)
          await rm(root, { recursive: true, force: true });
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        await isolated.close();
      }
    }
  },
);

it.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'deduplicates two governed Skills on a sealed Team return and bounds historical authorization SQL',
  { timeout: 60_000 },
  async () => {
    const signal = AbortSignal.timeout(55_000);
    const isolated = await createRuntimeFixtureDatabase();
    const { db } = isolated;
    const databaseRead = vi.spyOn(database, 'getDatabase').mockReturnValue(db);
    const ctx = new Context();
    const root = await mkdtemp(join(tmpdir(), 'allrice-team-skill-'));
    const lifetime = new AbortController();
    let server: ReturnType<typeof createServer> | undefined;
    try {
      const { user, org, workspace } = await createRunAuthorityFixture(db, {
        configure: false,
      });
      await db`insert into allrice_settings(scope_type,key,value)
        values ('system', ${dEntryReleasePolicyKey}, ${db.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: [{ organizationId: org, personId: user }],
        })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
      const login = await createSession(user);
      const context = await authenticateSession(login.token, {
        organizationId: org,
        workspaceId: workspace,
      });
      if (!context?.sessionId) throw Error('Missing Team fixture login');
      const loginId = context.sessionId;
      const host: DEntryAccountHostKey = {
        organizationId: org,
        personId: user,
        vmId: randomUUID(),
        instanceId: randomUUID(),
        leaseEpoch: 1,
        generation: randomUUID(),
      };
      const createEmployee = (name: string) =>
        createEmployeeInstance(context, {
          expectedOwnerId: user,
          workspaceId: workspace,
          requestId: randomUUID(),
          profile: { name },
        });
      const leader = await createEmployee('Team lead');
      const colleague = await createEmployee('Team member');
      await db`insert into person_virtual_machines
        (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
        values (${user},${host.vmId},${org},'running','warm',true,${host.instanceId},1,'{}')`;
      await db`insert into allrice_d_entry_account_hosts
        (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
        values (${user},${org},${host.vmId},${host.instanceId},1,${host.generation},'running',${randomUUID()},clock_timestamp())`;
      async function makeRoot(employee: typeof leader, name: string) {
        const thread = await createChatSession(
          context!,
          {
            workspaceId: workspace,
            employeeInstanceId: employee.id,
            title: name,
          },
          { executionGeneration: '4.0' },
        );
        const identity = await requireEmployeePanelsAccess(
          context!,
          {
            workspaceId: workspace,
            employeeInstanceId: employee.id,
            threadId: thread.id,
          },
          db,
        );
        const preset = {
          employeeRevision: identity.employeeRevision,
          employeeVersionId: identity.employeeVersionId,
          agentPreset: dEntryEmployeeAgentPresetId(
            employee.id,
            identity.employeeRevision,
            identity.employeeVersionId,
          ),
        };
        const address = {
          vmId: host.vmId,
          personId: user,
          organizationId: org,
          workspaceId: workspace,
          employeeInstanceId: employee.id,
          threadId: thread.id,
          nativeWorkspaceId: randomUUID(),
          cwd: '/work/employees/' + employee.id,
        };
        const binding = await db.begin(async (tx) => {
          await claimDEntryEmployeeSessionRoot(tx, address, {
            ...preset,
            instructions: name,
          });
          return pinDEntryEmployeeSession(tx, {
            ...address,
            preset,
            nativeSessionId: randomUUID(),
            parentNativeSessionId: null,
          });
        });
        return { binding, identity };
      }
      const lead = await makeRoot(leader, 'Team lead');
      const member = await makeRoot(colleague, 'Team member');
      await changeTeamTaskPlugin(
        context,
        { ...lead.identity, threadId: null },
        {
          operation: 'install',
          revision: 0,
          employeeIds: [lead.binding.employeeInstanceId],
        },
        signal,
        db,
      );
      const grant = await db.begin((tx) =>
        readTeamTaskPluginGrant(tx, lead.binding),
      );
      if (!grant) throw Error('Missing Team grant');
      const authorization = { grantEpoch: grant, preferenceRevision: 1 };
      const queue = createDEntryTaskQueue(db, createDEntryAccountHostStore(db));
      await queue.configureAccount(user, 2);

      await ctx.plugin(AgentRegistry);
      await ctx.plugin(jsonl, { root, compression: 'none' });
      await ctx.plugin(SessionStore);
      await ctx.plugin(SessionData).await();
      await ctx.plugin(SessionProjectionRegistry).await();
      await ctx.plugin(LocalFileSystem, { cwd: root });
      await ctx.plugin(WorkingDirectory, { defaultDirectory: root });
      await ctx.plugin(SystemPrompt, {});
      await ctx.plugin(ToolRuntime, {}).await();
      await ctx.plugin(NativeTools).await();
      await ctx.plugin(LlmRuntime);
      await ctx.plugin(SkillRegistry);
      await ctx.plugin(AgentLoop, {});
      ctx.provide('shellEnv', { collect: () => ({}) });
      ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'read-only' }) });
      const bindings = new Map(
        [lead, member].map(({ binding }) => [binding.nativeSessionId, binding]),
      );
      const delegation = createAccountDelegationToolFence();
      ctx.on(
        'agent/inbox/claimed',
        ({ agent, message, turn }) => delegation.claimed(agent, message, turn),
        { global: true },
      );
      ctx.on(
        'session/event',
        (session, event) => {
          const agent = ctx.agents.get(session.id);
          if (agent?.session === session && event.type === 'turn/end')
            delegation.finished(agent, event.data.turn);
        },
        { global: true },
      );
      const names = ['campaign-plan', 'doc-coauthoring'];
      const catalog = names.map((name, index) => ({
        name,
        description: 'Managed instructions for ' + name,
        revision: 'sha256:' + String(index + 1).repeat(64),
        userInvocable: true,
        modelInvocable: true,
      }));
      let revokeDuringDelivery = false;
      let authorityReadsDuringRace = 0;
      const reads: string[] = [];
      function skillScope(scopeId: string, participant: typeof lead) {
        const abort = new AbortController();
        const skills = new PrincipalSkillClient(
          scopeId,
          abort.signal,
          (frame) => {
            if (frame.type !== 'skill-read') return;
            if (frame.read.kind === 'list') {
              skills.receive({
                type: 'skill-result',
                id: frame.id,
                result: {
                  kind: 'catalog',
                  entries: catalog,
                  fence: 'sha256:' + 'f'.repeat(64),
                },
              });
            } else {
              reads.push(frame.read.name);
              skills.receive({
                type: 'skill-result',
                id: frame.id,
                result: {
                  kind: 'body',
                  content: 'Verified body for ' + frame.read.name,
                },
              });
            }
          },
          principal.invalidate,
        );
        return {
          issue: {
            access: 'execute' as const,
            identity: participant.identity,
            root: {
              nativeSessionId: participant.binding.nativeSessionId,
              rootBindingRef: 'team-root',
              rootOriginDigest: 'team-origin',
            },
            scopeId,
          },
          abort,
          skills,
          current: <T>(read: () => Promise<T>) => read(),
        };
      }
      const scopes = new Map<string, ReturnType<typeof skillScope>>();
      const principal = installPrincipalSkillProvider(ctx, scopes);
      ctx.provide('allricePrincipal', {
        skills: principal,
      } as unknown as Context['allricePrincipal']);
      await ctx.inject(['skills', 'agents', 'tools'], () => {});
      const tools = await installAccountEmployeeTools(ctx, {
        modules: await loadAccountEmployeeToolModules(import.meta.filename),
        plugins: [
          { name: '@deepseek-ai/dsh-tool-bash' },
          {
            name: '@deepseek-ai/dsh-tool-todo',
            config: { allowParallelInProgress: true },
          },
          { name: '@deepseek-ai/dsh-tool-skill' },
        ],
        readToolTurn: (id) => {
          const agent = ctx.agents.get(SessionId(id));
          return agent && delegation.blocks(agent) ? 'other' : 'human';
        },
        teamReturnHistory: delegation.returnHistory,
        lifetime: lifetime.signal,
        appendSkillHistory: (session, record) =>
          appendPluginRecord(session, skillHistoryRecord, record),
        async readCurrent(agent, active) {
          active.throwIfAborted();
          const binding = bindings.get(agent.id);
          if (!binding) throw Error('Unknown Team fixture agent');
          if (revokeDuringDelivery && ++authorityReadsDuringRace === 2) {
            catalog[0]!.modelInvocable = false;
            for (const scope of scopes.values())
              scope.skills.receive({ type: 'skills-changed' });
          }
          return { binding, revoked: lifetime.signal };
        },
        linux: {
          async run() {
            throw Error('Unexpected shell call');
          },
        },
        writes: {
          async register() {
            throw Error('Unexpected external write');
          },
          async finish() {
            throw Error('Unexpected external receipt');
          },
        },
      });
      const loaded = names.map(() => ToolCallId(randomUUID()));
      const repeated = names.map(() => ToolCallId(randomUUID()));
      const racingCall = ToolCallId(randomUUID());
      const returns: GatewayModelInput[] = [];
      let leadRequests = 0;
      const upstreamError = deferred<never>();
      void upstreamError.promise.catch(() => undefined);
      server = createServer((request, response) => {
        void (async () => {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(chunk);
          const input = JSON.parse(
            Buffer.concat(chunks).toString(),
          ) as GatewayModelInput;
          const history = JSON.stringify(input.messages);
          const memberTurn = history.includes('Send the team confirmation');
          const requestNumber = memberTurn ? 0 : ++leadRequests;
          if (requestNumber >= 3) returns.push(input);
          const callIds =
            requestNumber === 1
              ? loaded
              : requestNumber === 3
                ? repeated
                : requestNumber === 5
                  ? [racingCall]
                  : undefined;
          const frames = callIds
            ? callIds.flatMap((id, index) => {
                const call = {
                  type: 'tool-call',
                  id,
                  name: 'skill',
                  arguments: JSON.stringify({ name: names[index] }),
                };
                return [
                  { type: 'block-start', index, blockType: 'tool-call' },
                  {
                    type: 'tool-call-delta',
                    index,
                    id,
                    name: call.name,
                    argumentsDelta: call.arguments,
                  },
                  { type: 'block-end', index, block: call },
                ];
              })
            : [
                { type: 'block-start', index: 0, blockType: 'text' },
                {
                  type: 'text-delta',
                  index: 0,
                  text: memberTurn ? 'Confirmed 42' : 'Completed',
                },
              ];
          response.end(
            [
              ...frames,
              {
                type: 'finish',
                reason: { kind: callIds ? 'tool-calls' : 'stop' },
              },
            ]
              .map((frame) => JSON.stringify(frame))
              .join('\n') + '\n',
          );
        })().catch((error: unknown) => {
          upstreamError.reject(error);
          response.destroy();
        });
      });
      const provider = 'fixture';
      const model = 'team-return-model';
      ctx.llm.registerAdapter(
        [provider],
        new GatewayLlmAdapter(await listen(server), 'test', {
          provider,
          model,
          lifetime: lifetime.signal,
          modelInfo: {
            provider,
            id: model,
            name: model,
            toolUpdate: 'in-history',
            systemPromptUpdate: 'in-history',
          },
          prepareTeamModelRequest: tools.prepareTeamModelRequest,
          prepareSkillHistory: tools.prepareSkillHistory,
          observeSkillLoadContext: tools.observeSkillLoadContext,
          resolveCallReference: async () => 'a'.repeat(43),
        }),
      );
      const open = async (participant: typeof lead) =>
        (
          await ctx.agents.create({
            sessionId: SessionId(participant.binding.nativeSessionId),
            agentOptions: { provider, model },
          })
        ).agent;
      const leadAgent = await open(lead);
      const memberAgent = await open(member);

      async function arm(taskId: string) {
        const ticket = await queue.reserve(host);
        if (ticket?.id !== taskId)
          throw Error('Expected the reserved Team fixture task');
        const task = await queue.arm(host, ticket, 'dispatch');
        if (!task?.attempt) throw Error('Missing dispatch attempt');
        return task;
      }
      async function offer(
        task: DEntryTaskClaim,
        agent: Agent,
        participant: typeof lead,
        text: string,
      ) {
        if (task.source !== 'prompt' && task.source !== 'delegation')
          throw Error('Unexpected Team fixture input source');
        const scopeId = task.attempt!.attemptId;
        const scope = skillScope(scopeId, participant);
        scopes.set(scopeId, scope);
        try {
          agent.send(
            createUserMessage({
              content: [{ type: 'text', text }],
              source: {
                kind: 'user',
                rpcId: task.requestId,
                principal: {
                  kind: 'allrice-d-entry',
                  scopeId,
                  identity: participant.identity,
                },
              },
            }),
            'next-turn',
            true,
          );
          await waitForPromptFact(
            Promise.race([agent.whenIdle(), upstreamError.promise]),
            signal,
          );
          expect(await ctx.sessions.flush(agent.session)).toBe(true);
          const accepted = nativeInboxFacts(
            {
              events: agent.session.snapshotEvents(),
              inheritedEventCount: SessionLogOffset(0),
            },
            { source: task.source, requestId: task.requestId, scopeId },
          );
          expect(
            accepted?.terminal,
            JSON.stringify(agent.session.snapshotEvents().slice(-6)),
          ).toBe('succeeded');
          if (!accepted) throw Error('Missing native receipt');
          const receipt = { ...accepted, receiptId: accepted.messageId };
          expect(await queue.accepted(host, task, receipt)).toBe(true);
          return receipt;
        } finally {
          scopes.delete(scopeId);
          scope.abort.abort();
        }
      }
      async function runState(
        task: DEntryTaskClaim,
        state: 'running' | 'succeeded',
      ) {
        await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
          values (${task.id},${org},${workspace},${user},${state},'{}') on conflict (id) do update set state=excluded.state`;
      }
      const first = await queue.enqueuePrompt(
        context,
        lead.binding,
        {
          requestId: randomUUID(),
          input: { text: 'Load the two skills' },
        },
        signal,
      );
      const firstTask = await arm(first.id);
      const firstReceipt = await offer(
        firstTask,
        leadAgent,
        lead,
        'Load the two skills',
      );
      await runState(firstTask, 'running');
      await db`insert into allrice_d_entry_business_run_origins (run_id,origin)
        values (${first.id},${db.json({
          employee: {
            session: lead.binding,
            rootNativeSessionId: leadAgent.id,
          },
          source: { kind: 'human', loginSessionId: loginId },
        })})`;
      const memberRequestId = randomUUID();
      const origin = {
        runId: first.id,
        nativeSessionId: leadAgent.id,
        callId: randomUUID(),
      };
      const assignment = {
        sessionId: memberAgent.id,
        requestId: memberRequestId,
        mode: 'queue',
        content: [{ type: 'text', text: 'Send the team confirmation' }],
      };
      const delegated = await queue.enqueueDelegation(
        host,
        member.binding,
        {
          requestId: memberRequestId,
          input: {
            delegation: origin,
            teamReturnAuthorization: authorization,
            request: assignment,
          },
        },
        signal,
      );
      const memberTask = await arm(delegated.id);
      const memberReceipt = await offer(
        memberTask,
        memberAgent,
        member,
        'Send the team confirmation',
      );
      await runState(memberTask, 'succeeded');
      await runState(firstTask, 'succeeded');
      expect(
        await queue.terminal(
          host,
          memberTask,
          'succeeded',
          memberReceipt.receiptId,
          memberReceipt,
        ),
      ).toBe(true);
      expect(
        await queue.terminal(
          host,
          firstTask,
          'succeeded',
          firstReceipt.receiptId,
          firstReceipt,
        ),
      ).toBe(true);

      const [delivery] = await readDEntryTeamReturns(db, host, first.id);
      if (!delivery) throw Error('Missing terminal Team delivery');
      const reply = memberAgent.session
        .deriveMessages()
        .findLast((message) => message.role === 'assistant');
      expect(reply?.content).toContainEqual({
        type: 'text',
        text: 'Confirmed 42',
      });
      const reportText =
        teamReturnInstruction +
        '\n' +
        JSON.stringify({
          originatingRunId: first.id,
          reports: [
            {
              delegationId: delegated.id,
              employee: 'Team member',
              status: 'succeeded',
              task: 'Confirm',
              result: 'Confirmed 42',
            },
          ],
        });
      const returnRow = await queue.enqueueTeamReturn(
        host,
        delivery,
        reportText,
        grant,
        [delegated.id],
        async () => true,
        signal,
      );
      const returnTask = await arm(returnRow.id);
      expect(returnTask.source).toBe('delegation');
      const prepared = await prepareAccountTeamReturn(
        async (use) => {
          const { result } = await db.begin(async (tx) => ({
            result: await use(signal, tx),
          }));
          return result;
        },
        host,
        lead.binding,
        returnTask,
        async () => ({ enabled: true, revision: 1 }),
        signal,
      );
      if (!prepared) throw Error('Missing sealed Team report');
      await db.begin((tx) => prepared.assertBeforeOffer(tx, signal));
      delegation.prepare(
        leadAgent.id,
        returnTask.attempt!.attemptId,
        returnTask.requestId,
        prepared.history,
      );
      const returnReceipt = await offer(
        returnTask,
        leadAgent,
        lead,
        prepared.text,
      );
      await runState(returnTask, 'succeeded');
      expect(
        await queue.terminal(
          host,
          returnTask,
          'succeeded',
          returnReceipt.receiptId,
          returnReceipt,
        ),
      ).toBe(true);

      expect(returns).toHaveLength(2);
      expect(returns[0]!.tools).toContainEqual(
        expect.objectContaining({ name: 'skill' }),
      );
      expect(returns[0]!.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: returnReceipt.messageId }),
          ...loaded.map((id, index) =>
            expect.objectContaining({
              role: 'tool',
              toolCallId: id,
              isError: false,
              content: [
                expect.objectContaining({
                  text: expect.stringContaining(
                    'Verified body for ' + names[index],
                  ),
                }),
              ],
            }),
          ),
        ]),
      );
      const events = leadAgent.session.snapshotEvents();
      expect(events.filter(({ type }) => type === 'turn/end')).toMatchObject(
        [1, 2].map((turn) => ({
          data: { turn, reason: { kind: 'completed' } },
        })),
      );
      expect(
        events.filter(
          (event) => event.type === 'tool/result' && event.data.turn === 2,
        ),
      ).toMatchObject(
        repeated.map((toolCallId) => ({
          data: {
            message: { toolCallId, isError: true },
            error: { code: 'SKILL_ALREADY_LOADED' },
          },
        })),
      );
      expect(reads).toEqual(names);

      revokeDuringDelivery = true;
      const racePrompt = 'Recheck the first skill';
      const race = await queue.enqueuePrompt(
        context,
        lead.binding,
        {
          requestId: randomUUID(),
          input: { text: racePrompt },
        },
        signal,
      );
      const raceTask = await arm(race.id);
      const raceReceipt = await offer(raceTask, leadAgent, lead, racePrompt);
      await runState(raceTask, 'succeeded');
      expect(
        await queue.terminal(
          host,
          raceTask,
          'succeeded',
          raceReceipt.receiptId,
          raceReceipt,
        ),
      ).toBe(true);
      expect(authorityReadsDuringRace).toBe(2);
      expect(reads).toEqual(names);
      expect(
        leadAgent.session
          .snapshotEvents()
          .find(
            (event) =>
              event.type === 'tool/result' &&
              event.data.message.toolCallId === racingCall,
          ),
      ).toMatchObject({
        data: {
          message: { isError: true },
          error: { code: 'SKILL_LOAD_CONTEXT' },
        },
      });
      expect(returns.at(-1)?.messages).not.toContainEqual(
        expect.objectContaining({
          toolCallId: loaded[0],
        }),
      );

      // The first sample uses the real accepted report above. Seed more terminal
      // histories with distinct run/member pairs and two original login sessions.
      const anotherLogin = await createSession(user);
      const original = await authenticateSession(anotherLogin.token, {
        organizationId: org,
        workspaceId: workspace,
      });
      if (!original?.sessionId) throw Error('Missing second original login');
      const extra = Array.from({ length: 49 }, () => ({
        runId: randomUUID(),
        preferenceRevision: 1,
        memberIds: [randomUUID()],
      }));
      const fixtures = extra.flatMap(({ runId, memberIds }, index) => {
        const originalLoginId = index % 2 ? original.sessionId! : loginId;
        function row(binding: DEntryEmployeeSessionBinding, offset: number) {
          const position = 100 + index * 3 + offset;
          return {
            person_id: user,
            organization_id: org,
            vm_id: host.vmId,
            workspace_id: workspace,
            employee_instance_id: binding.employeeInstanceId,
            thread_id: binding.threadId,
            native_session_id: binding.nativeSessionId,
            login_session_id: originalLoginId,
            position,
            dispatch_position: position,
            state: 'succeeded',
            native_message_id: randomUUID(),
            native_cursor: position,
          };
        }
        return [
          {
            ...row(lead.binding, 0),
            id: runId,
            source: 'prompt',
            request_id: randomUUID(),
            input: db.json({}),
          },
          {
            ...row(lead.binding, 1),
            id: randomUUID(),
            source: 'delegation',
            request_id: dEntryTeamReturnRequestId(runId),
            input: db.json({
              teamReturnToLead: true,
              teamReturnDisclosedMemberIds: memberIds,
              teamReturnAuthorization: authorization,
            }),
          },
          {
            ...row(member.binding, 2),
            id: memberIds[0]!,
            source: 'delegation',
            request_id: randomUUID(),
            input: db.json({
              delegation: { runId, nativeSessionId: leadAgent.id },
              teamReturnAuthorization: authorization,
            }),
          },
        ];
      });
      await db`insert into allrice_d_entry_task_queue ${db(fixtures)}`;
      const reports = [prepared.history, ...extra];
      function checkHistory(
        requested: typeof reports,
        options?: Parameters<typeof lockAccountTeamHistory>[6],
        subjects?: readonly string[],
      ) {
        return db.begin(async (tx) => {
          const assertCurrent = await lockAccountTeamHistory(
            tx,
            host,
            lead.binding,
            grant!,
            { returns: requested, subjects },
            signal,
            options,
          );
          assertCurrent();
        });
      }
      const counts: number[] = [];
      const queryMilliseconds: number[] = [];
      const previousDebug = db.options.debug;
      try {
        for (const size of [0, 1, 8, 50]) {
          const connections = new Set<number>();
          let queries = 0;
          db.options.debug = (connection) => {
            queries++;
            connections.add(connection);
          };
          const start = performance.now();
          await checkHistory(reports.slice(0, size), {
            transactionLoginId: loginId,
          });
          queryMilliseconds.push(performance.now() - start);
          counts.push(queries);
          expect(connections.size).toBe(1);
        }
      } finally {
        db.options.debug = previousDebug;
      }
      console.info(
        'Team history 0/1/8/50 SQL counts:',
        counts,
        'milliseconds:',
        queryMilliseconds.map(Math.round),
      );
      expect(counts[0]).toBeGreaterThan(0);
      expect(counts.slice(1)).toEqual(Array<number>(3).fill(counts[1]!));
      expect(counts[1]).toBeLessThanOrEqual(24);

      // A settled lead can be dismissed, but cannot change while a batch
      // holds its read fence. A bad member set excludes only its own report.
      const dismissed = extra[0]!;
      await db.begin(async (tx) => {
        await tx`update allrice_d_entry_task_queue
          set input=input || '{"teamReturnDismissed":true}' where id=${dismissed.runId}`;
        await expect(checkHistory(reports)).rejects.toMatchObject({
          code: '55P03',
        });
      });
      const changed = { ...extra[1]!, memberIds: extra[2]!.memberIds };
      const exclude = vi.fn();
      await expect(
        checkHistory([prepared.history, dismissed, changed, extra[2]!], {
          exclude,
        }),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      expect(exclude.mock.calls).toEqual([
        ['returns', dismissed.runId],
        ['returns', changed.runId],
      ]);
      const frozen = extra[2]!;
      const frozenEmployee = member.binding.employeeInstanceId;
      await db`insert into allrice_d_entry_a2_revocation_freezes
        (organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
        values (${org},'instance',${workspace},${frozenEmployee},1,clock_timestamp()+interval '1 minute')`;
      try {
        for (const subjects of [[], [frozenEmployee]]) {
          for (const pair of [
            [dismissed, frozen],
            [frozen, dismissed],
          ]) {
            exclude.mockClear();
            await expect(
              checkHistory(pair, { exclude }, subjects),
            ).rejects.toBeInstanceOf(DEntryA2WriteFrozenError);
            expect(exclude.mock.calls).toEqual([['returns', dismissed.runId]]);
          }
        }
      } finally {
        await db`delete from allrice_d_entry_a2_revocation_freezes
          where organization_id=${org} and scope_kind='instance' and subject_id=${frozenEmployee}`;
      }
      await checkHistory([prepared.history, extra[2]!], {
        currentLoginSessionId: loginId,
      });
    } finally {
      lifetime.abort();
      try {
        if (server) await closeServer(server);
        await ctx.fiber.dispose();
      } finally {
        databaseRead.mockRestore();
        await isolated.close();
        await rm(root, { recursive: true, force: true });
      }
    }
  },
);
