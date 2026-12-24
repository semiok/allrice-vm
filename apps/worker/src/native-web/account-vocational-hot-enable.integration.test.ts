import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  DEntryDelegationToolName,
  DEntryDelegationToolInputSchema,
  DSH_INSTALLED_DISTRIBUTION,
  dEntryEmployeeAgentPresetId,
  employeeSkillAuthorTool,
  EmployeeSkillAuthorResultSchema,
  vocationalManagedTools,
  type DEntryEmployeeSessionBinding,
  type DEntryTaskEnqueue,
} from '@allrice/contracts';
import {
  authenticateSession,
  claimDEntryEmployeeSessionRoot,
  closeDEntryAuthorityFeeds,
  createChatSession,
  createDEntryAccountHostStore,
  createDEntryCutoverGateStore,
  createDEntryTaskQueue,
  dEntryDelegationDeliveryIds,
  createEmployeeInstance,
  getDraftInvocableSkillCatalog,
  createSession,
  dEntryReleasePolicyKey,
  isDEntryNativeRunJournalCurrent,
  listDEntryNativeRunCandidates,
  listPersonalSkills,
  managePersonalSkill,
  manageOfficialVocationalSkill,
  pinDEntryEmployeeSession,
  publishDEntryNativeRunTerminal,
  readActiveOfficialSkills,
  readDEntryAccountDirectory,
  readDEntryDelegationTeam,
  runtimePolicyDigest,
  skillBytesChecksum,
  subscribeDEntrySkillChanges,
  dEntryTeamReturnRequestId,
  requireEmployeePanelsAccess,
  revokeSession,
  updateEmployeeInstance,
  type DEntryTaskClaim,
} from '@allrice/database';
import type { DEntryPrincipalIssue } from '@allrice/d-entry-principal/types';
import type { DEntryEmployeeSessionNativePort } from '@allrice/d-entry-principal/policy';
import {
  ModelGatewayError,
  type ModelCallBinding,
  type PreparedModelReferences,
} from '@allrice/model-gateway';
import { parsePersonalSkill } from '@allrice/skill-import';
import { LocalStorageAdapter } from '@allrice/storage';
import { lockTeamTaskEmployee } from '@allrice/database/team-task-plugin';
import { changeTeamTaskPlugin } from '../../../../packages/database/src/team-task-plugin.fixture.ts';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import * as database from '../../../../packages/database/src/core/client.ts';
import {
  readOfficialSkillBody,
  readOfficialSkillSources,
} from '../../../../packages/database/src/platform-content/vocational-skill-sources.ts';
import { createRunAuthorityFixture } from '../../../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import * as buildIdentity from '../../../../packages/database/src/service-build-identity.ts';
import {
  closeServer,
  deferred,
  listen,
} from '../../../../packages/model-gateway/src/gateway.fixture.ts';
import {
  AccountAuthorityLeaseBusy,
  awaitAccountAuthorityRead,
} from '../d-entry/account-stream-authority.js';
import { createProductionPersonVmAuthority } from '../person-vm/production-authority.js';
import {
  createProductionNativeMemorySource,
  selectNativeMemoryConfiguration,
} from '../person-vm/production-native-memory.js';
import { createProductionNativeModelExecution } from '../person-vm/production-native-model-execution.js';
import { vocationalTools } from '../person-vm/production-vocational-tools.js';
import { dEntryNativeRunJournalSelection } from '../person-vm/retained-native-run-reader.js';
import { withAccountPromptScope } from './account-prompt-scope.js';
import { setupNativeWebFixture } from './owner.native.fixture.js';
import {
  AccountGuestReadSessionRequestSchema,
  readAccountGuestSession,
  readAccountGuestSubagentGrant,
  readAccountGuestTeamGrant,
  readCurrentAccountGuestSessionOrigin,
  resolveAccountTeamReturn,
  runAccountTeamDelegation,
  withAccountTeamDelegationAuthority,
} from './production-account-control.js';
import { readCurrentAccountGuestDelegationSessions } from './account-host/sessions.js';
import { waitForPromptFact } from './prompt-observation.js';
import { createAccountTaskRuntime } from './account-task-runtime.js';
import { readAccountDispatchReceipt } from './account-task-observer.js';
import { prepareAccountTeamReturn } from './account-team-return-authority.js';
import {
  createEmployeeSessionAuthority,
  type EmployeeSessionNativePort,
} from './employee-session-authority.js';
import { createEmployeeTaskDispatcher } from './employee-task-queue.js';
import { runAccountTeamTaskControl } from '../../test/account-team-task-control.fixture.js';
import * as nativeSkills from './skill-source.js';
import { createBrowserArtifacts } from '../../../../packages/dsh-web-composition/tests/browser-artifacts.ts';
import { assertSkillModelHistory } from '../person-vm/model-authorization/account-model-history.js';
import {
  matchesSkillDispatchFence,
  readSkillDispatchFence,
} from './skill-dispatch-fence.js';

it.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'admits concurrent first writes for three employees and eight children of one employee',
  { timeout: 30_000 },
  async () => {
    const fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    const { db } = fixture;
    const getDb = vi.spyOn(database, 'getDatabase').mockReturnValue(db);
    try {
      const { user, org, workspace } = await createRunAuthorityFixture(db);
      const login = await createSession(user);
      const context = await authenticateSession(login.token, {
        organizationId: org,
        workspaceId: workspace,
      });
      if (!context) throw Error('Missing fixture login');
      const scopes = [];
      for (let i = 0; i < 3; i++) {
        const employee = await createEmployeeInstance(context, {
          expectedOwnerId: user,
          workspaceId: workspace,
          requestId: randomUUID(),
          profile: { name: `Concurrent scientist ${i}` },
        });
        scopes.push({
          organizationId: org,
          workspaceId: workspace,
          personId: user,
          employeeInstanceId: employee.id,
        });
      }
      await db`insert into allrice_organization_industry_packs
        (organization_id,pack_id,pack_version,release_digest,updated_by,reason)
        values (${org},'allrice.materials-science','1.0.0',
          ${'sha256:' + 'a'.repeat(64)},${user},'fixture pack')`;
      const signal = AbortSignal.timeout(10_000);
      const readers = await Promise.all(
        scopes.map(async (scope) => ({
          scope,
          fence: (await readSkillDispatchFence(scope, signal, db)) + ':pack',
        })),
      );
      const [lead, ...colleagues] = readers;
      if (!lead) throw Error('Missing lead reader');
      const locked = deferred<void>();
      const release = deferred<void>();
      const read = ({ scope, fence }: typeof lead) =>
        db.begin((tx) => matchesSkillDispatchFence(scope, fence, signal, tx));
      const first = db.begin(async (tx) => {
        try {
          expect(
            await matchesSkillDispatchFence(lead.scope, lead.fence, signal, tx),
          ).toBe(true);
          locked.resolve();
          await release.promise;
        } catch (error) {
          locked.reject(error);
          throw error;
        }
      });
      void first.catch(() => {});
      try {
        await locked.promise;
        const results = [
          ...(await Promise.allSettled(colleagues.map(read))),
          ...(await Promise.allSettled(
            Array.from({ length: 8 }, () => read(lead)),
          )),
        ];
        expect(results).toEqual(
          results.map(() => ({ status: 'fulfilled', value: true })),
        );
      } finally {
        release.resolve();
        await first;
      }
      const [namespace] = await db<
        { schema: string }[]
      >`select current_schema() schema`;
      const url = new URL(process.env.ALLRICE_TEST_DATABASE_URL!);
      url.searchParams.set('options', `-csearch_path=${namespace!.schema}`);
      vi.stubEnv('DATABASE_URL', url.toString());
      const openThread = (employeeInstanceId: string) =>
        createChatSession(
          context,
          {
            workspaceId: workspace,
            employeeInstanceId,
            title: 'Scope notification fixture',
          },
          { executionGeneration: '4.0' },
        );
      const scoped = await openThread(lead.scope.employeeInstanceId);
      const unrelated = await openThread(lead.scope.employeeInstanceId);
      const changed = vi.fn();
      const lost = vi.fn();
      const watch = await subscribeDEntrySkillChanges(
        { ...lead.scope, threadId: scoped.id },
        context.sessionId ?? undefined,
        signal,
        changed,
        lost,
      );
      try {
        await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${unrelated.id}`;
        await watch.throughCommit(signal);
        expect(changed).not.toHaveBeenCalled();
        await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${scoped.id}`;
        await watch.throughCommit(signal);
        expect(changed).toHaveBeenCalledOnce();
        expect(lost).not.toHaveBeenCalled();
      } finally {
        watch.close();
      }
    } finally {
      await closeDEntryAuthorityFeeds();
      vi.unstubAllEnvs();
      getDb.mockRestore();
      await fixture.close();
    }
  },
);

it.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'executes hot-enabled market and authored Skills alongside memory and Team Tasks on the same running rc.2 conversation',
  { timeout: 120_000 },
  async () => {
    const signal = AbortSignal.timeout(110_000);
    const isolated = await createRuntimeFixtureDatabase({
      ownSchemaOnly: true,
    });
    const { db } = isolated;
    const [namespace] = await db<
      { schema: string }[]
    >`select current_schema() schema`;
    if (!namespace) throw Error('Missing fixture schema');
    const url = new URL(process.env.ALLRICE_TEST_DATABASE_URL!);
    url.searchParams.set('options', `-csearch_path=${namespace.schema}`);
    vi.stubEnv('DATABASE_URL', url.toString());

    const getDb = vi.spyOn(database, 'getDatabase').mockReturnValue(db);
    const warnings = vi.spyOn(console, 'warn');
    const build = {
      sourceSha: 'a'.repeat(40),
      sourceTree: 'b'.repeat(40),
      manifestDigest: 'sha256:' + 'c'.repeat(64),
      webBuildId: 'market-memory-fixture',
    };
    const seal = vi
      .spyOn(buildIdentity, 'readServiceBuildIdentity')
      .mockResolvedValue({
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
    const firstError = deferred<never>();
    void firstError.promise.catch(() => {});
    const failures: unknown[] = [];
    try {
      const gate = createDEntryCutoverGateStore(db);
      const plan = {
        cutoverId: randomUUID(),
        generation: '41' as const,
        fence: randomUUID(),
        plan: 'a'.repeat(64),
      };
      await gate.freeze(plan);
      const receipt = 'b'.repeat(64);
      await gate.openOnce(plan, receipt, async () => receipt);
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
      vi.stubEnv('ALLRICE_STORAGE_ROOT', isolated.storageRoot);
      const authenticated = await authenticateSession(login.token, {
        organizationId: org,
        workspaceId: workspace,
      });
      if (!authenticated?.sessionId) throw Error('Missing fixture login');
      const context = authenticated;
      const loginSessionId = context.sessionId;
      const employee = await createEmployeeInstance(context, {
        expectedOwnerId: user,
        workspaceId: workspace,
        requestId: randomUUID(),
        profile: { name: '小明哥' },
      });
      const colleague = await createEmployeeInstance(context, {
        expectedOwnerId: user,
        workspaceId: workspace,
        requestId: randomUUID(),
        profile: { name: '小蓝哥' },
      });
      const colleagueProfile = await requireEmployeePanelsAccess(context, {
        workspaceId: workspace,
        employeeInstanceId: colleague.id,
      });
      const secondColleague = await createEmployeeInstance(context, {
        expectedOwnerId: user,
        workspaceId: workspace,
        requestId: randomUUID(),
        profile: { name: '小红妹' },
      });
      const secondColleagueProfile = await requireEmployeePanelsAccess(
        context,
        {
          workspaceId: workspace,
          employeeInstanceId: secondColleague.id,
        },
      );
      const thread = await createChatSession(
        context,
        {
          workspaceId: workspace,
          employeeInstanceId: employee.id,
          title: 'Market hot-enable chat',
        },
        { executionGeneration: '4.0' },
      );
      const selection = {
        workspaceId: workspace,
        employeeInstanceId: employee.id,
        threadId: thread.id,
      };
      const identity = await requireEmployeePanelsAccess(context, selection);
      const host = {
        vmId: randomUUID(),
        instanceId: randomUUID(),
        personId: identity.personId,
        organizationId: identity.organizationId,
        leaseEpoch: 1,
        generation: randomUUID(),
      };
      const { skills, read } = await readOfficialSkillSources(
        signal,
        vocationalManagedTools,
      );
      const market = skills.find(({ name }) => name === 'market-data')!;
      const definitions = vocationalTools.filter(({ ref }) =>
        market.requiredToolRefs.includes(ref),
      );
      const instructions = await readOfficialSkillBody(market, read);
      expect(definitions).toHaveLength(2);
      for (const { name } of definitions) expect(instructions).toContain(name);
      const quote = definitions.find(({ ref }) => ref === 'market.quote')!;
      const marketNames = new Set(definitions.map(({ name }) => name));
      const marketRefs = new Set(market.requiredToolRefs);
      const quoteArgs = { symbol: 'AAPL' };

      const lookup = vi.fn(async () =>
        Response.json({
          chart: {
            result: [{ meta: { currency: 'USD', regularMarketPrice: 123 } }],
          },
        }),
      );
      const realFetch = globalThis.fetch;
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          input instanceof Request ? input.url : input.toString(),
        );
        if (url.hostname !== 'query1.finance.yahoo.com')
          return realFetch(input, init);
        expect(url.pathname).toBe('/v8/finance/chart/AAPL');
        return lookup();
      });

      function writeOfficialSkill(
        installationId: string,
        operation: 'install' | 'enable' | 'disable',
        expectedRevision: number,
        instanceId = employee.id,
      ) {
        return manageOfficialVocationalSkill(
          context,
          {
            source: 'official',
            workspaceId: workspace,
            installationId,
            requestId: randomUUID(),
            expectedRevision,
            operation,
            ...(operation !== 'install' && { instanceId }),
          },
          async (candidate, tx) => {
            await requireEmployeePanelsAccess(candidate, selection, tx, {
              activeThread: true,
            });
          },
          vocationalManagedTools,
        );
      }
      let revision = 0;
      async function change(
        operation: 'install' | 'enable' | 'disable',
        instanceId = employee.id,
      ) {
        const updating = writeOfficialSkill(
          market.id,
          operation,
          revision,
          instanceId,
        );
        const [updated] = await Promise.all([updating, readTeamStatus()]);
        revision = updated.revision;
        expect(updated.enabledEmployeeIds.includes(instanceId)).toBe(
          operation === 'enable',
        );
      }

      const grantReads: { refs?: string[]; failure?: string }[] = [];
      const resultSeen = vi.fn();
      let teamEnabled = false;
      const rootsBySession = new Map<string, DEntryEmployeeSessionBinding>();
      type Delivery = {
        root: DEntryEmployeeSessionBinding;
        ticket: DEntryTaskEnqueue;
        id: string;
      };
      const deliveries = new Map<string, Delivery>();
      type NativeCall = { name: string; args: unknown };
      function expectSkillRepeatReminder(messages: unknown) {
        const history = z
          .array(z.object({ role: z.string(), source: z.unknown() }))
          .parse(messages);
        const lastResult = history.findLastIndex(({ role }) => role === 'tool');
        expect(lastResult).toBeGreaterThanOrEqual(0);
        expect(history.slice(lastResult + 1)).toContainEqual(
          expect.objectContaining({
            role: 'user',
            source: {
              kind: 'repeat-tool-reminder',
              form: 'notice',
              summary: 'skill × 3',
            },
          }),
        );
      }
      const repeatedSkillResult = {
        isError: true,
        text: '该技能已在当前上下文中且版本未变，请直接推进任务，勿重复加载。',
      };
      type Turn = {
        expected: boolean;
        upstreamUnavailable: boolean;
        frames: number;
        callId: string;
        armed: DEntryTaskClaim;
        accepted?: boolean;
        messageId?: string;
        delegated?: true;
        runtimeDispatch?: true;
        expectedModelFrames?: number;
        beforeTool?: () => Promise<void>;
        beforeReference?: (frames: number) => Promise<void>;
        prepareSteerFiles?: (
          prepare: () => Promise<PreparedModelReferences | undefined>,
        ) => Promise<PreparedModelReferences | undefined>;
        modelTools?: (names: readonly string[]) => void;
        issuerRevoked?: true;
        issuerDenial?: 'AUTHORIZATION_DENIED';
        nativeCalls: NativeCall[];
        nativeResults: { isError: boolean; text: string }[];
        reply?: (messages: unknown) => string | Promise<string>;
      };
      const turns = new Map<string, Turn>();
      let delayedGrant:
        | {
            command: 'read-ant-collab-grant' | 'read-subagent-grant';
            delayMs: number;
            disconnect?: true;
            reads: number;
            aborted: boolean;
          }
        | undefined;
      let upgradeGrantTimeout: { reads: number; closed: number } | undefined;
      type ToggleProfile = {
        id: string;
        reverseDelayMs: number;
        started: number;
        reverse: { command: string; ms: number }[];
        guestMs?: number;
        exactRootMs: number[];
      };
      let toggleProfile: ToggleProfile | undefined;
      const referenceSkillFence = new AsyncLocalStorage<string | undefined>();
      const issued = new Map<
        string,
        { call: ModelCallBinding; skillHistoryFence?: string } | null
      >();
      const chosenEffort = ReasoningEffortId('xhigh');
      const server = createServer((request, response) => {
        void (async () => {
          if (request.url === '/v1/reference') {
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(Buffer.from(chunk));
            const bytes = Buffer.concat(chunks);
            const { sessionId, skillHistoryFence } = z
              .object({
                sessionId: z.string(),
                skillHistoryFence: z.string().optional(),
              })
              .parse(JSON.parse(bytes.toString()));
            const turn = turns.get(sessionId);
            if (!turn) throw Error('Missing armed A4 task');
            const { armed } = turn;
            if (!turn.accepted) {
              const attempt = await fixture.owner.readNativeAttemptFor(
                context,
                {
                  kind: 'session',
                  sessionId: SessionId(armed.nativeSessionId),
                },
                signal,
              );
              const observed = attempt?.observation?.human;
              if (
                !observed ||
                observed.occurrence.requestId !== armed.requestId
              )
                throw Error('Expected an adopted native human prompt');
              if (turn.runtimeDispatch)
                await vi.waitFor(
                  async () => {
                    const [row] =
                      await db`select state from allrice_d_entry_task_queue
                    where id=${armed.id}`;
                    expect(row?.state).toBe('running');
                  },
                  { timeout: 5_000, interval: 20 },
                );
              else
                expect(
                  await queue.accepted(host, armed, {
                    receiptId: observed.occurrence.messageId,
                    messageId: observed.occurrence.messageId,
                    // The inbox acceptance precedes the assistant's model attempt.
                    cursor: observed.sequence,
                  }),
                ).toBe(true);
              turn.accepted = true;
              turn.messageId = observed.occurrence.messageId;
            }
            if (!resolveReference)
              throw Error('Missing production model reference route');
            await turn.beforeReference?.(turn.frames);
            const input = Object.assign(Readable.from([bytes]), {
              headers: request.headers,
              method: request.method,
              url: request.url,
            }) as IncomingMessage;
            const resolved = await resolveReference(
              input,
              binding,
              signal,
            ).catch((error: unknown) => {
              if (
                turn.issuerRevoked &&
                error instanceof ModelGatewayError &&
                error.code === 'AUTHORIZATION_DENIED'
              ) {
                turn.issuerDenial = error.code;
                response.writeHead(403).end();
                return null;
              }
              throw error;
            });
            if (!resolved) {
              if (turn.issuerDenial) return;
              throw Error('Production model reference denied');
            }
            await referenceSkillFence.run(skillHistoryFence, () =>
              resolved.dispatch(response, signal),
            );
            return;
          }
          const parts: Buffer[] = [];
          for await (const chunk of request) parts.push(Buffer.from(chunk));
          const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
          const json = (value: unknown, status = 200) =>
            response
              .writeHead(status, { 'content-type': 'application/json' })
              .end(JSON.stringify(value));
          if (request.url === '/v1/account-control') {
            expect(request.headers.authorization).toBe(
              'Bearer ' + adapter.capability,
            );
            expect(request.headers['x-allrice-account-control']).toBe(
              '3'.repeat(64),
            );
            expect(body.generation).toBe(host.generation);
            const sample = toggleProfile;
            if (
              sample &&
              sample.id === body.args.id &&
              (body.command === 'read-session' ||
                body.command === 'read-ant-collab-grant')
            ) {
              sample.reverse.push({
                command: body.command,
                ms: performance.now() - sample.started,
              });
              if (sample.reverseDelayMs)
                await delay(sample.reverseDelayMs, undefined, {
                  signal,
                });
            }
            if (body.command === 'delegate') {
              expect(turns.get(body.args.id)?.armed.nativeSessionId).toBe(
                body.args.id,
              );
              const { id, callId, messageId, grantEpoch, preferenceRevision } =
                body.args;
              const request = DEntryDelegationToolInputSchema.parse(
                body.args.request,
              );
              return json(
                await runAccountTeamDelegation(
                  {
                    host,
                    id,
                    callId,
                    messageId,
                    grantEpoch,
                    preferenceRevision,
                    request,
                  },
                  signal,
                  {
                    receiver: receiverNative,
                    async enqueue(
                      nativeSessionId,
                      ticket,
                      active,
                      requireGrant,
                    ) {
                      const origin = await readCurrentAccountGuestSessionOrigin(
                        host,
                        nativeSessionId,
                      );
                      if (!origin)
                        throw Error('Expected the pinned receiver root');
                      const root = origin.binding;
                      rootsBySession.set(root.nativeSessionId, root);
                      const task = await queue.enqueueDelegation(
                        host,
                        root,
                        ticket,
                        active,
                        requireGrant,
                      );
                      deliveries.set(task.id, { root, ticket, id: task.id });
                      return task;
                    },
                  },
                ),
              );
            }
            const fault = delayedGrant;
            if (
              fault &&
              body.command === fault.command &&
              (body.command === 'read-subagent-grant' ||
                body.args.forExecution) &&
              ++fault.reads === 2
            ) {
              response.once('close', () => {
                fault.aborted = !response.writableEnded;
              });
              await delay(fault.delayMs, undefined, { signal });
              if (fault.disconnect) {
                response.destroy();
                return;
              }
              if (response.destroyed) return;
            }
            if (body.command === 'read-ant-collab-grant') {
              const origin = await readCurrentAccountGuestSessionOrigin(
                host,
                body.args.id,
              );
              if (!origin) return json(null, 403);
              return json(
                await readAccountGuestTeamGrant(
                  origin.binding,
                  body.args.forExecution,
                ),
              );
            }
            if (body.command === 'read-subagent-grant') {
              const fault = upgradeGrantTimeout;
              // Let the next step assemble with a valid subagent grant. Hold
              // both attempts at its pre-dispatch recheck, after the tool ran.
              if (
                fault &&
                turns.get(body.args.id)?.frames === 1 &&
                ++fault.reads >= 2 &&
                fault.reads <= 3
              ) {
                const closed = deferred();
                response.once('close', () => {
                  fault.closed++;
                  closed.resolve();
                });
                await waitForPromptFact(closed.promise, signal);
                return;
              }
              const origin = await readCurrentAccountGuestSessionOrigin(
                host,
                body.args.id,
              );
              if (!origin) return json(null, 403);
              return json(await readAccountGuestSubagentGrant(origin.binding));
            }
            if (body.command === 'read-sessions') {
              return json(
                await db.begin('read only', (tx) =>
                  readCurrentAccountGuestDelegationSessions(
                    host,
                    z.array(z.string()).parse(body.args.ids),
                    signal,
                    tx,
                  ),
                ),
              );
            }
            const input = AccountGuestReadSessionRequestSchema.parse(body);
            const { id } = input.args;
            const turn = turns.get(id);
            if (
              input.args.vocational &&
              turn?.frames === 1 &&
              turn.beforeTool
            ) {
              const change = turn.beforeTool;
              turn.beforeTool = undefined;
              await change();
            }
            const origin = await readCurrentAccountGuestSessionOrigin(
              host,
              input.args.id,
            );
            if (!origin) return json(null, 403);
            const projection = await readAccountGuestSession({
              session: origin.binding,
              request: input.args,
              adapter,
              requestId: randomUUID(),
              signal,
            }).catch((error: unknown) => {
              grantReads.push({
                failure: error instanceof Error ? error.message : String(error),
              });
              return undefined;
            });
            if (!projection) return json(null, 403);
            expect(projection.binding).toEqual(rootsBySession.get(id));
            if (input.args.vocational)
              grantReads.push({ refs: projection.vocational });
            return json(projection);
          }
          if (request.url === '/v1/reference/session-title') {
            const reference = randomBytes(32).toString('base64url');
            issued.set(reference, null);
            return json({ reference });
          }
          expect(request.url).toBe('/v1/stream');
          const reference = request.headers['x-allrice-model-call-reference'];
          expect(typeof reference).toBe('string');
          const admission = issued.get(String(reference));
          expect(admission).not.toBeUndefined();
          issued.delete(String(reference));
          const modelCall = admission?.call;
          let callQuote = false;
          const turn = modelCall && turns.get(modelCall.native.rootSessionId);
          if (modelCall && !turn) throw Error('Missing native model turn');
          if (modelCall && turn) {
            expect(body.reasoningEffort).toBe(chosenEffort);
            const stream = new AbortController();
            response.once('close', () => stream.abort());
            const active = AbortSignal.any([signal, stream.signal]);
            attached.redeem!(modelCall, active);
            const document = await attached.readMemoryIndex!(
              modelCall,
              active,
              'seal',
            );
            if (!turn.delegated) expect(document).toEqual(expect.any(String));
            const [memoryRoot] = await db<{ sealed: number }[]>`
              select count(*)::int as sealed from allrice_run_events
              where run_id=${modelCall.execution.runId} and event_type='harness.native'
                and payload->>'kind'='memory-root'`;
            expect(memoryRoot?.sealed).toBe(turn.delegated ? 0 : 1);
            if (turn.frames > 0 && turn.prepareSteerFiles) {
              const prepared = await turn.prepareSteerFiles(() =>
                attached.prepareReferences!(modelCall, body.messages, active),
              );
              if (!prepared) {
                turn.issuerRevoked = true;
                response.writeHead(403).end();
                return;
              }
              body.messages = prepared.messages;
            }
            turn.frames++;
            const pluginDispatch =
              modelExecution.authority.teamModelDispatchGuard?.(
                modelCall,
                active,
              );
            const teamOnThisTurn = teamEnabled && !turn.delegated;
            const names: string[] =
              body.tools?.map(({ name }: { name: string }) => name) ?? [];
            turn.modelTools?.(names);
            expect(names).not.toContain('wait_agent');
            const staleListAgents = upgradeGrantTimeout && turn.frames === 2;
            const withoutSubagents = Boolean(turn.delegated || staleListAgents);
            expect(names.includes('subagent')).toBe(!withoutSubagents);
            if (withoutSubagents)
              expect(
                ['send_message', 'interrupt_agent', 'list_agents'].some(
                  (tool) => names.includes(tool),
                ),
              ).toBe(false);
            if (staleListAgents)
              expect(
                body.toolHistory?.tools?.map(
                  ({ name }: { name: string }) => name,
                ) ?? [],
              ).not.toContain('subagent');
            const managedSkillBody = body.messages?.some(
              (message: {
                role: string;
                content: { type: string; text?: string }[];
              }) =>
                message.role === 'tool' &&
                message.content.some(({ text }) =>
                  text?.includes(
                    'Resources for this skill: AllRice instruction-only Skill',
                  ),
                ),
            );
            if (managedSkillBody)
              expect(admission?.skillHistoryFence).toMatch(
                /^sha256:[a-f0-9]{64}(:pack)?$/u,
              );
            expect(Boolean(pluginDispatch)).toBe(
              !withoutSubagents ||
                turn.armed?.input.teamReturnToLead === true ||
                (turn.delegated === true &&
                  turn.armed.input.teamReturnAuthorization !== undefined) ||
                Boolean(admission?.skillHistoryFence),
            );
            if (pluginDispatch) {
              const check = () =>
                modelExecution.authority.withFirstWritePreparation!(
                  modelCall,
                  active,
                  async () => {
                    await db.begin((tx) => pluginDispatch(tx));
                  },
                );
              if (turn.armed?.input.teamReturnToLead === true) {
                // The local provider fixture stands in for the transport.
                // Apply its predispatch retry policy to the real write guard.
                await awaitAccountAuthorityRead(active, async () => {
                  try {
                    await check();
                  } catch (error) {
                    if (error instanceof AccountAuthorityLeaseBusy) {
                      await db`delete from allrice_d_entry_a2_revocation_freezes
                        where organization_id=${host.organizationId}
                          and scope_kind='instance' and subject_id=${receiver.root.employeeInstanceId}
                          and workspace_id=${receiver.root.workspaceId}`;
                      leadFreezeObserved = true;
                    }
                    throw error;
                  }
                });
              } else {
                await check();
              }
            }
            expect(
              body.tools?.some(
                ({ name }: { name: string }) =>
                  name === DEntryDelegationToolName,
              ) ?? false,
            ).toBe(teamOnThisTurn);
            if (turn.armed?.nativeSessionId !== sessionId)
              expect(
                body.tools?.some(
                  ({ name }: { name: string }) =>
                    name === employeeSkillAuthorTool,
                ) ?? false,
              ).toBe(!turn.delegated);
            if (turn.delegated && turn.frames === 1) {
              const task = turn.armed;
              const receiver = task && rootsBySession.get(task.nativeSessionId);
              if (!receiver || !turn.messageId)
                throw Error('Missing accepted delegation');
              const catalogs = body.messages.filter(
                (message: { source?: { kind?: string } }) =>
                  message.source?.kind === 'skill-catalog',
              );
              expect(
                JSON.stringify(catalogs).includes('market-data'),
                JSON.stringify({
                  catalog: catalogs.map(
                    (message: { source?: unknown }) => message.source,
                  ),
                  nativeCalls: turn.nativeCalls,
                  recentSkillReads: reads.slice(-4),
                }),
              ).toBe(
                turn.nativeCalls.some(
                  ({ name, args }) =>
                    name === 'skill' &&
                    z.object({ name: z.literal('market-data') }).safeParse(args)
                      .success,
                ),
              );
              const { epoch } = await readAccountGuestTeamGrant(receiver);
              if (!epoch)
                throw Error('The receiver needs a current Team grant');
              const id = receiver.nativeSessionId;
              const issue = vi.fn(async () => null);
              await expect(
                withAccountTeamDelegationAuthority(
                  {
                    host,
                    id,
                    callId: randomUUID(),
                    messageId: turn.messageId,
                    grantEpoch: epoch,
                    preferenceRevision: 1,
                  },
                  active,
                  (checking) =>
                    nativeTeamControl(
                      'read-ant-collab-preference',
                      { id, grantEpoch: epoch },
                      checking,
                    ),
                  issue,
                ),
              ).rejects.toMatchObject({ code: 'authorization_denied' });
              expect(issue).not.toHaveBeenCalled();
            }
            const seen = (body.tools ?? [])
              .map(({ name }: { name: string }) => name)
              .filter((name: string) => marketNames.has(name))
              .sort();
            expect(seen, JSON.stringify(grantReads)).toEqual(
              turn.expected ? definitions.map(({ name }) => name).sort() : [],
            );
            callQuote = turn.expected && turn.frames === 1;
            if (turn.expected) await readTeamStatus();
            const next = turn.nativeCalls[turn.frames - 1];
            if (staleListAgents) expect(next?.name).toBe('list_agents');
            else if (next)
              expect(body.tools).toEqual(
                expect.arrayContaining([
                  expect.objectContaining({ name: next.name }),
                ]),
              );
            if (turn.frames > 1 && turn.frames <= turn.nativeCalls.length + 1) {
              const index = turn.frames - 2;
              const callId = index ? turn.callId + '-' + index : turn.callId;
              const result = body.messages.find(
                (message: { role: string; toolCallId?: string }) =>
                  message.role === 'tool' && message.toolCallId === callId,
              );
              expect(
                result?.content[0]?.type,
                JSON.stringify({
                  callId,
                  names: turn.nativeCalls.map(({ name }) => name),
                  frames: turn.frames,
                  agent:
                    turn.armed.nativeSessionId === sessionId ? 'lead' : 'other',
                  history: body.messages?.map(
                    (message: {
                      role: string;
                      source?: { kind?: string };
                      toolCallId?: string;
                    }) => [
                      message.role,
                      message.source?.kind,
                      message.toolCallId,
                    ],
                  ),
                }),
              ).toBe('text');
              turn.nativeResults.push({
                isError: result.isError,
                text: result.content[0].text,
              });
            }
            if (turn.expected && !callQuote) {
              const result = body.messages.find(
                (message: { role: string; toolCallId?: string }) =>
                  message.role === 'tool' && message.toolCallId === turn.callId,
              );
              expect(result).toMatchObject({
                isError: turn.upstreamUnavailable,
              });
              if (turn.upstreamUnavailable) {
                expect(result.content[0].text).toBe(
                  'Error: 本次只读工具暂不可用。',
                );
              } else {
                expect(JSON.parse(result.content[0].text)).toMatchObject({
                  provider: 'yahoo-finance-public',
                  symbol: 'AAPL',
                  quote: { currency: 'USD', marketPrice: 123 },
                });
              }
              resultSeen();
            }
            if (turn.armed?.input.teamReturnToLead === true) {
              expect(JSON.stringify(body.messages)).not.toContain('结果：14');
              const projected = await attached.prepareReferences?.(
                modelCall,
                body.messages,
                active,
              );
              if (!projected) throw Error('Missing authorized team report');
              // The provider has accepted its input. Revoke a disclosed
              // member before any output is offered back to the Guest.
              const authority = modelExecution.authority;
              const delivery = authority.openDelivery?.(modelCall, active);
              if (!delivery?.deliver || !delivery.deliverTerminal)
                throw Error('Missing account model delivery owner');
              await authority.assertDeliveryObserved?.(modelCall, active);
              const disclose = vi.fn();
              async function offer(current: () => void) {
                current();
                disclose();
              }
              const grant = (enabled: boolean) =>
                db.begin(async (tx) => {
                  await tx`set local lock_timeout = '500ms'`;
                  await tx`update allrice_employee_assignments set active=${enabled} where id=(
                  select assignment_id from allrice_employee_instances where id=${receiver.root.employeeInstanceId}
                )`;
                });
              await grant(false);
              try {
                await expect(
                  delivery.deliver(active, offer),
                ).rejects.toMatchObject({
                  code: 'AUTHORIZATION_DENIED',
                });
                await expect(
                  delivery.deliverTerminal(active, offer),
                ).rejects.toMatchObject({
                  code: 'AUTHORIZATION_DENIED',
                });
                expect(disclose).not.toHaveBeenCalled();
              } finally {
                await grant(true);
              }
              expect(admission?.skillHistoryFence).toMatch(
                /^sha256:[a-f0-9]{64}$/u,
              );
              // The provider already received the lead's input. A sibling's
              // skill settings now change while both delivery guards run.
              await change('disable', colleague.id);
              const text = await turn.reply?.(projected.messages);
              if (!text) throw Error('Missing team summary');
              response.writeHead(200, {
                'content-type': 'application/x-ndjson',
              });
              const frame =
                JSON.stringify({ type: 'text-delta', index: 0, text }) + '\n';
              const offered = deferred();
              const drain = deferred();
              let delivered = false;
              const write = vi.spyOn(response, 'write');
              const writing = delivery
                .deliver(active, async (current) => {
                  current();
                  response.write(frame);
                  offered.resolve();
                  await waitForPromptFact(drain.promise, active);
                })
                .then(() => {
                  delivered = true;
                });
              try {
                await Promise.race([offered.promise, writing]);
                // A stalled browser must not keep a member grant locked.
                await grant(false);
                expect(write).toHaveBeenCalledExactlyOnceWith(frame);
                expect(delivered).toBe(false);
              } finally {
                drain.resolve();
                await writing;
                await grant(true);
              }
              expect(delivered).toBe(true);
              expect(write).toHaveBeenCalledExactlyOnceWith(frame);
              await delivery.deliverTerminal(active, async (current) => {
                current();
                response.write(
                  JSON.stringify({ type: 'finish', reason: { kind: 'stop' } }) +
                    '\n',
                );
              });
              write.mockRestore();
              response.end();
              return;
            }
          }
          const tool = callQuote
            ? { name: quote.name, args: quoteArgs }
            : turn
              ? turn.nativeCalls[turn.frames - 1]
              : undefined;
          const callIndex = (turn?.frames ?? 1) - 1;
          const chunk = tool
            ? {
                type: 'tool-call-delta',
                index: 0,
                id: callIndex ? turn!.callId + '-' + callIndex : turn!.callId,
                name: tool.name,
                argumentsDelta: JSON.stringify(tool.args),
              }
            : {
                type: 'text-delta',
                index: 0,
                text:
                  (await turn?.reply?.(body.messages)) ??
                  'Isolated prompt finished.',
              };
          response.writeHead(200, { 'content-type': 'application/x-ndjson' });
          response.end(
            [
              chunk,
              {
                type: 'finish',
                reason: { kind: tool ? 'tool-calls' : 'stop' },
              },
            ]
              .map((entry) => JSON.stringify(entry))
              .join('\n') + '\n',
          );
        })().catch((error: unknown) => {
          firstError.reject(error);
          response.destroy();
        });
      });
      const origin = await listen(server);
      cleanup.push(() => closeServer(server));
      const installed = createRequire(
        new URL(
          '../../../../packages/dsh-web-composition/package.json',
          import.meta.url,
        ),
      ).resolve('@deepseek-ai/dsh/package.json');
      const model = 'market-hot-enable-fixture';
      const adapter = {
        origin,
        model,
        provider: 'openai-codex' as const,
        capability: randomBytes(32).toString('base64url'),
        vocationalTools,
        modelInfo: {
          provider: 'openai-codex',
          id: model,
          name: model,
          toolUpdate: 'in-history' as const,
          reasoning: {
            defaultEffort: ReasoningEffortId('high'),
            efforts: ['low', 'high', chosenEffort].map((id) => ({
              id: ReasoningEffortId(id),
              name: id,
            })),
          },
        },
      };
      const fixture = await setupNativeWebFixture(
        join(dirname(installed), 'lib/bin.js'),
        roots,
        cleanup,
        undefined,
        {
          accountHost: true,
          accountHostKey: host,
          accountVocationalControl: true,
          accountSubagentControl: true,
          accountSteerControl: true,
          additionalAccountEmployees: [
            colleagueProfile,
            secondColleagueProfile,
          ],
          nativeMemoryEnabled: true,
          timeContextRefreshMs: 0,
          identity,
          loginSessionId,
          startupTimeoutMs: 20_000,
        },
        adapter,
      );
      const root = await fixture.owner.createRootFor(context, {}, signal);
      if (!root.ok) throw Error('Missing native root');
      const sessionId = root.value.sessionId;
      const { binding } = fixture.scope;
      const { employeeRevision, employeeVersionId } = identity;
      const preset = {
        employeeRevision,
        employeeVersionId,
        agentPreset: dEntryEmployeeAgentPresetId(
          employee.id,
          employeeRevision,
          employeeVersionId,
        ),
      };
      expect(fixture.accountHost).toEqual(host);
      async function fixtureControl(
        command: string,
        args: object,
        active: AbortSignal,
        verify = (checking: AbortSignal) =>
          fixture.current(context, binding, checking),
      ) {
        const reply = await fixture.owner
          .readAccountControl(
            '3'.repeat(64),
            JSON.stringify({ generation: host.generation, command, args }),
            verify,
            active,
          )
          .catch((cause: unknown) => {
            throw Error('Native account control failed for ' + command, {
              cause,
            });
          });
        if (!reply || typeof reply !== 'object' || !('value' in reply))
          throw Error(
            'Missing authenticated native control result for ' + command,
          );
        return reply.value;
      }
      const nativeWorkspaceId = z
        .uuid()
        .parse(
          await fixtureControl(
            'fixture-session-workspace',
            { id: sessionId },
            signal,
          ),
        );
      const exact = {
        vmId: binding.vmId,
        personId: user,
        organizationId: org,
        workspaceId: workspace,
        employeeInstanceId: employee.id,
        threadId: thread.id,
        nativeWorkspaceId,
        cwd: '/work/employees/' + employee.id,
      };
      const queue = createDEntryTaskQueue(db, createDEntryAccountHostStore(db));
      const session = await db.begin(async (tx) => {
        await tx`insert into person_virtual_machines
          (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
          values (${user},${binding.vmId},${org},'running','warm',true,${binding.instanceId},${binding.leaseEpoch},'{}')`;
        await tx`insert into allrice_d_entry_account_hosts
          (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
          values (${user},${org},${host.vmId},${host.instanceId},${host.leaseEpoch},
            ${host.generation},'running',${fixture.owner.nativeInstanceId},clock_timestamp())`;
        await claimDEntryEmployeeSessionRoot(tx, exact, {
          ...preset,
          instructions: 'Market fixture',
        });
        return pinDEntryEmployeeSession(tx, {
          ...exact,
          nativeSessionId: sessionId,
          parentNativeSessionId: null,
          preset,
        });
      });
      rootsBySession.set(sessionId, session);
      const terminalSignal = new AbortController();
      const scopeId = randomUUID();
      const terminalId = randomUUID();
      const terminalPrincipal = fixture.owner.acquirePrincipal(
        {
          scopeId,
          access: 'page',
          terminalOwner: true,
          identity: { ...identity, threadId: null },
        },
        terminalSignal.signal,
        context,
      );
      cleanup.push(async () => {
        terminalSignal.abort();
        await terminalPrincipal.close();
      });
      const terminalPage = await terminalPrincipal.run(signal);
      await expect(
        terminalPage.invokePage(
          {
            kind: 'page',
            scopeId,
            endpoint: 'terminal/create',
            args: {
              agentId: sessionId,
              request: { id: terminalId, cols: 80, rows: 24 },
            },
          },
          signal,
        ),
      ).resolves.toMatchObject({ value: { id: terminalId, state: 'running' } });
      const terminalStream = terminalPage.streamPage(
        {
          kind: 'page',
          scopeId,
          endpoint: 'terminal/attach',
          args: { agentId: sessionId, id: terminalId },
        },
        AbortSignal.any([signal, terminalSignal.signal]),
      );
      const terminalFrames = terminalStream[Symbol.asyncIterator]();
      await expect(
        waitForPromptFact(terminalFrames.next(), signal),
      ).resolves.toMatchObject({
        done: false,
        value: { value: { type: 'snapshot', writable: true } },
      });
      let terminalSequence = 0;
      async function assertTerminalWrite() {
        const marker = randomBytes(8).toString('hex');
        const sequence = ++terminalSequence;
        terminalStream.send({
          type: 'input',
          value: {
            type: 'write',
            sequence,
            data:
              "printf '%s%s\\n' " +
              marker.slice(0, 8) +
              ' ' +
              marker.slice(8) +
              '\r',
          },
        });
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
        let acknowledged = false;
        let output = '';
        while (!acknowledged || !output.includes(marker)) {
          const frame = await waitForPromptFact(
            terminalFrames.next(),
            deadline,
          );
          if (frame.done)
            throw Error('Native PTY lost while the account was active');
          const item = frame.value.value;
          if (!item || typeof item !== 'object' || Array.isArray(item))
            continue;
          expect(Reflect.get(item, 'writable')).not.toBe(false);
          if (
            Reflect.get(item, 'type') === 'ack' &&
            Reflect.get(item, 'sequence') === sequence
          )
            acknowledged = true;
          if (Reflect.get(item, 'type') === 'output')
            output += String(Reflect.get(item, 'data'));
        }
      }
      const receiverWorkspaces = new Map<
        string,
        { cwd: string; employeeId: string }
      >();
      const inspectReceiver = async (
        id: string,
        workspaceId: string,
        active: AbortSignal,
      ) =>
        (await fixtureControl(
          'inspect-session',
          { id, workspaceId },
          active,
        )) as Awaited<ReturnType<DEntryEmployeeSessionNativePort['inspect']>>;
      const receiverSessions: EmployeeSessionNativePort = {
        runtimeArtifact: {
          runtimeGeneration: DSH_INSTALLED_DISTRIBUTION.generation,
          artifactId: 'sha256:' + 'a'.repeat(64),
        },
        async ensurePreset(preset, active = signal) {
          await fixtureControl('ensure-preset', { preset }, active);
        },
        async create(args) {
          return (await fixtureControl(
            'create-session',
            args,
            signal,
          )) as Awaited<ReturnType<DEntryEmployeeSessionNativePort['create']>>;
        },
        async createAuthorized(args, active, authorizeSend) {
          let response:
            ReturnType<DEntryEmployeeSessionNativePort['create']> | undefined;
          await authorizeSend(() => {
            active.throwIfAborted();
            response = this.create(args);
          });
          if (!response)
            throw Error('Fixture lost the authorized native create');
          return response;
        },
        async inspect(id, workspaceId, active) {
          const enrolled = receiverWorkspaces.get(workspaceId);
          const fact = await inspectReceiver(id, workspaceId, active);
          // Translate only the registered local test mount to its Guest path.
          if (
            !enrolled ||
            fact.cwd !== enrolled.cwd ||
            fact.nativeWorkspaceId !== workspaceId
          )
            throw Error(
              'The receiver is outside the enrolled native workspace',
            );
          return { ...fact, cwd: '/work/employees/' + enrolled.employeeId };
        },
        async selectBlankPreset(id, agentPreset, active = signal) {
          await fixtureControl(
            'select-blank-preset',
            { id, preset: agentPreset },
            active,
          );
        },
      };
      const receiverNative: NonNullable<
        Parameters<typeof runAccountTeamDelegation>[2]['receiver']
      > = {
        opening: new Set(),
        sessions: receiverSessions,
        async enrollEmployee(_context, selected, active) {
          const { employeeInstanceId } = selected;
          const registered = (await fixtureControl(
            'fixture-enroll',
            { id: employeeInstanceId },
            active,
          )) as { id: string; cwd: string };
          expect(
            registered.cwd.endsWith(join('colleagues', employeeInstanceId)),
          ).toBe(true);
          receiverWorkspaces.set(registered.id, {
            cwd: registered.cwd,
            employeeId: employeeInstanceId,
          });
          return registered.id;
        },
      };
      const modelExecution = createProductionNativeModelExecution(
        undefined,
        undefined,
        { workerId: randomUUID(), storageRoot: isolated.storageRoot },
      );
      type Attach = typeof modelExecution.attach;
      const account = {
        runJournalOwners: () => [],
        async currentModel() {
          return {
            key: host,
            guest: fixture.owner,
            readTeamReturnPreference(
              id: string,
              grantEpoch: string,
              active: AbortSignal,
            ) {
              return nativeTeamControl(
                'read-ant-collab-preference',
                { id, grantEpoch, storedOnly: true },
                active,
              );
            },
            async readAcceptedMessage() {
              return null;
            },
            sessions: {
              async inspect(
                id: string,
                workspaceId: string,
                active: AbortSignal,
              ) {
                if (id !== sessionId)
                  return receiverSessions.inspect(id, workspaceId, active);
                const native = rootsBySession.get(id);
                if (!native) throw Error('Unknown native session');
                return {
                  ...native,
                  agentPreset: native.preset.agentPreset,
                  liveAgentPreset: native.preset.agentPreset,
                  started: true,
                  subagent: false,
                };
              },
            },
          };
        },
      };
      const life = fixture.lifetime.signal;
      const attached = await modelExecution.attach(
        {
          account,
          current: createProductionPersonVmAuthority(life),
          lifetime: life,
          providers: { applicationBuild: build },
          nativeExecutionBuild: build,
          nativeMemory: selectNativeMemoryConfiguration(
            createProductionNativeMemorySource(),
            build,
          ),
          issueReference: (async (_call, active, issue) =>
            issue(active)) satisfies Parameters<Attach>[0]['issueReference'],
          async reserveNativeModelCall() {},
        } as unknown as Parameters<Attach>[0],
        {
          route: {
            provider: 'openai-codex',
            model,
            transport: 'sse',
            classify() {
              throw Error(
                'No provider response classification in this fixture',
              );
            },
          },
          async readModelMetadata() {
            throw Error('No provider metadata lookup in this fixture');
          },
          async confirmTransportStopped() {
            throw Error('No provider transport in this fixture');
          },
          routeRevoked: life,
          async assertRouteCurrent() {
            return life;
          },
          bindReference() {},
          async issueCall(call) {
            const reference = randomBytes(32).toString('base64url');
            issued.set(reference, {
              call,
              skillHistoryFence: referenceSkillFence.getStore(),
            });
            return reference;
          },
        },
      );
      cleanup.push(() => attached.close());
      const resolveReference = attached.references?.find(
        ({ path }) => path === '/v1/reference',
      )?.resolve;
      if (!resolveReference)
        throw Error('Missing production model reference route');
      const originalPid = fixture.child.pid;
      const reads: unknown[] = [];
      let churnVmPermitDuringBody = false;
      let committedVmPermits = 0;
      const source = nativeSkills.nativeWebSkillSource;
      const skillProbe = vi
        .spyOn(nativeSkills, 'nativeWebSkillSource')
        .mockImplementation((...args) => {
          const real = source(...args);
          return (
            real && {
              ...real,
              async watch(signal, changed, lost, setup) {
                try {
                  const observation = await real.watch(
                    signal,
                    changed,
                    lost,
                    setup,
                  );
                  reads.push('watch-ready');
                  return observation;
                } catch (error) {
                  reads.push({ watchError: String(error) });
                  throw error;
                }
              },
              async read(request, signal) {
                try {
                  const response = await real.read(request, signal);
                  if (churnVmPermitDuringBody && request.kind === 'body') {
                    // Commit a real raw VM admission hint between the skill SQL
                    // read and its notification delivery cut.
                    churnVmPermitDuringBody = false;
                    await db`update person_virtual_machines
                      set admission_revision=admission_revision+1
                      where person_id=${user}`;
                    committedVmPermits++;
                  }
                  reads.push({
                    request,
                    kind: response.kind,
                    names:
                      response.kind === 'catalog'
                        ? response.entries.map(({ name }) => name)
                        : undefined,
                  });
                  return response;
                } catch (e) {
                  reads.push({ request, error: String(e) });
                  throw e;
                }
              },
            }
          );
        });
      cleanup.push(async () => {
        skillProbe.mockRestore();
      });
      async function beginTurn(
        armed: DEntryTaskClaim,
        root: DEntryEmployeeSessionBinding,
        parameters: Pick<
          Turn,
          | 'expected'
          | 'upstreamUnavailable'
          | 'beforeTool'
          | 'beforeReference'
          | 'prepareSteerFiles'
          | 'modelTools'
          | 'nativeCalls'
          | 'reply'
          | 'runtimeDispatch'
          | 'expectedModelFrames'
        >,
        active: AbortSignal,
        report?: Awaited<ReturnType<typeof prepareAccountTeamReturn>>,
      ) {
        const selected = await requireEmployeePanelsAccess(context, {
          workspaceId: root.workspaceId,
          employeeInstanceId: root.employeeInstanceId,
          threadId: root.threadId,
        });
        const turn: Turn = {
          ...parameters,
          armed,
          frames: 0,
          callId: randomUUID(),
          nativeResults: [],
          ...(armed.source === 'delegation' && { delegated: true }),
        };
        turns.set(root.nativeSessionId, turn);
        const dispatch = new AbortController();
        const issue: DEntryPrincipalIssue = {
          scopeId: armed.attempt!.attemptId,
          access: 'execute',
          identity: selected,
          root: {
            nativeSessionId: SessionId(root.nativeSessionId),
            rootOriginDigest: 'fixture-native-create-proof',
            rootBindingRef: 'fixture-owner-root',
          },
        };
        const ack = await withAccountPromptScope(
          fixture.owner,
          issue,
          context,
          armed.requestId,
          { memory: true, vocational: true },
          AbortSignal.any([active, dispatch.signal]),
          async (scope, observer) => {
            expect(
              await scope.invoke(
                {
                  endpoint: 'session/selectModel',
                  scopeId: issue.scopeId,
                  args: TYPERT_REMOTE.methods['session/selectModel']
                    .input({ strict: true })
                    .create()
                    .parse({
                      request: {
                        sessionId: root.nativeSessionId,
                        provider: adapter.provider,
                        model,
                        reasoningEffort: chosenEffort,
                      },
                    }),
                },
                active,
              ),
            ).toMatchObject({
              value: { selected: { reasoningEffort: chosenEffort } },
            });
            const prompt = TYPERT_REMOTE.methods['session/prompt']
              .input({ strict: true })
              .create()
              .parse({ request: armed.input.request });
            const invoke = () =>
              scope.invoke(
                {
                  endpoint: 'session/prompt',
                  scopeId: issue.scopeId,
                  args: report
                    ? {
                        request: {
                          ...prompt.request,
                          content: [{ type: 'text', text: report.text }],
                        },
                      }
                    : prompt,
                },
                active,
              );
            if (report) {
              await db.begin(async (tx) => {
                await report.assertBeforeOffer(tx, active);
                await invoke();
              });
            } else {
              await invoke();
            }
            const messageId = await observer.readInsertedMessageId(active);
            if (!messageId) throw Error('Missing native input message');
            return { kind: 'accepted', messageId, settled: observer.settled };
          },
        );
        dispatch.abort();
        if (ack.kind !== 'accepted')
          throw Error('Native inbox denied the prompt');
        return { root, selected, turn, ack };
      }

      async function finishTurn({
        root,
        selected,
        turn,
        ack,
      }: Awaited<ReturnType<typeof beginTurn>>) {
        const { armed } = turn;
        await expect(
          Promise.race([
            waitForPromptFact(ack.settled, signal),
            firstError.promise,
          ]),
        ).resolves.toBe('ended');
        const expectedFrames =
          turn.expectedModelFrames ??
          (turn.expected ? 2 : turn.nativeCalls.length + 1);
        if (
          delayedGrant ||
          upgradeGrantTimeout ||
          turn.frames !== expectedFrames
        ) {
          const facts = await fixtureControl(
            'fixture-turn-facts',
            { id: root.nativeSessionId },
            signal,
          );
          const [rows] = await db`
            select (select count(*)::int from allrice_model_gateway_calls
                      where binding->'execution'->>'runId'=${armed.id}) as calls,
                   (select count(*)::int from allrice_run_events
                      where run_id=${armed.id}) as events`;
          console.info(
            'Native plugin pre-dispatch grant recovery',
            JSON.stringify({
              ...delayedGrant,
              referenceReached: turn.accepted === true,
              gatewayFrames: turn.frames,
              pg: rows,
              facts,
              ...(turn.frames !== expectedFrames && {
                recentGrants: grantReads.slice(-4),
                recentSkillReads: reads.slice(-4),
                nativeDiagnostics: fixture.nativeDiagnostics().slice(-8),
              }),
            }),
          );
          if (upgradeGrantTimeout) {
            const drafts =
              await db`select preview->'card'->>'version' as version
              from allrice_employee_authored_skill_drafts where run_id=${armed.id}`;
            console.info('Authored upgrade continuation', {
              ...upgradeGrantTimeout,
              drafts,
            });
          }
        }
        expect(turn.frames).toBe(expectedFrames);

        const journalOwner = {
          ...binding,
          vmInstanceId: binding.instanceId,
          workspaceId: root.workspaceId,
          employeeInstanceId: root.employeeInstanceId,
          employeeRelease: selected.employeeVersionId,
        };
        const { candidates } =
          await listDEntryNativeRunCandidates(journalOwner);
        const candidate = candidates.findLast(
          ({ runId }) => runId === armed.id,
        );
        if (!candidate) throw Error('Missing production Run journal candidate');
        const terminal = await vi.waitFor(
          async () => {
            const persisted = await fixture.owner.readPersistedRunTerminalFor(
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
            if (!persisted) throw Error('Missing native turn terminal');
            return persisted;
          },
          { timeout: 2_000 },
        );
        expect(
          await publishDEntryNativeRunTerminal(candidate, terminal, signal, {
            owner: journalOwner,
          }),
        ).toBe(true);
        turns.delete(root.nativeSessionId);
        return terminal;
      }

      async function claim(id: string) {
        const reserved = await queue.reserve(host);
        if (!reserved) throw Error('Expected A4 task reservation');
        expect(reserved.id).toBe(id);
        const armed = await queue.arm(host, reserved, 'dispatch');
        if (!armed) throw Error('Expected A4 dispatch');
        return armed;
      }

      async function prompt(
        expected: boolean,
        upstreamUnavailable = false,
        nativeCall?: NativeCall,
        options?: {
          receiver?: DEntryEmployeeSessionBinding;
          beforeTool?: () => Promise<void>;
          beforeReference?: Turn['beforeReference'];
          prepareSteerFiles?: Turn['prepareSteerFiles'];
          expectedModelFrames?: number;
          modelTools?: Turn['modelTools'];
          moreCalls?: NativeCall[];
          prompt?: string;
          reply?: Turn['reply'];
          queuedTicketId?: string;
          afterClaim?: () => Promise<void>;
        },
      ) {
        const root = options?.receiver ?? session;
        const requestId = randomUUID();
        const input = {
          request: {
            sessionId: root.nativeSessionId,
            requestId,
            mode: 'queue' as const,
            content: [
              {
                type: 'text' as const,
                text:
                  options?.prompt ??
                  (nativeCall
                    ? '请准备或使用这项通用技能。'
                    : '只用已启用的 market_quote 查 AAPL。'),
              },
            ],
          },
        };
        const preference = teamEnabled
          ? await teamControl(undefined, root.nativeSessionId)
          : undefined;
        const ticketId =
          options?.queuedTicketId ??
          (
            await queue.enqueuePrompt(
              context,
              root,
              { requestId, input },
              signal,
              undefined,
              {
                admittedTeamIntent: preference?.enabled
                  ? {
                      rootSessionId: root.nativeSessionId,
                      enabled: true,
                      preferenceRevision: preference.revision,
                      grantEpoch: preference.grantEpoch,
                    }
                  : {
                      rootSessionId: root.nativeSessionId,
                      enabled: false,
                      preferenceRevision: preference?.revision ?? 0,
                      ...(preference && { grantEpoch: preference.grantEpoch }),
                    },
              },
            )
          ).id;
        const armed = await claim(ticketId);
        await options?.afterClaim?.();
        const active = await beginTurn(
          armed,
          root,
          {
            expected,
            upstreamUnavailable,
            nativeCalls: nativeCall
              ? [nativeCall, ...(options?.moreCalls ?? [])]
              : [],
            beforeTool: options?.beforeTool,
            beforeReference: options?.beforeReference,
            prepareSteerFiles: options?.prepareSteerFiles,
            expectedModelFrames: options?.expectedModelFrames,
            modelTools: options?.modelTools,
            reply: options?.reply,
          },
          signal,
        );
        const terminal = await finishTurn(active);
        if (upgradeGrantTimeout) expect(terminal.reason).toBe('completed');
        expect(
          await queue.terminal(
            host,
            armed,
            terminal.reason === 'completed' ? 'succeeded' : 'failed',
            randomUUID(),
          ),
        ).toBe(true);
        return {
          callId: active.turn.callId,
          result: active.turn.nativeResults[0],
          results: active.turn.nativeResults,
          issuerDenial: active.turn.issuerDenial,
          runId: armed.id,
          terminal,
        };
      }

      const teamIdentity = await requireEmployeePanelsAccess(context, {
        workspaceId: workspace,
        employeeInstanceId: employee.id,
      });
      const teamInstall = await changeTeamTaskPlugin(
        context,
        teamIdentity,
        {
          operation: 'install',
          revision: 0,
          employeeIds: [employee.id, colleague.id, secondColleague.id],
        },
        signal,
        db,
      );
      let teamReadCount = 0;
      async function nativeTeamControl(
        command:
          'read-ant-collab' | 'set-ant-collab' | 'read-ant-collab-preference',
        args: {
          id: string;
          grantEpoch: string;
          storedOnly?: true;
          state?: { enabled: boolean; revision: number };
        },
        signal: AbortSignal,
      ) {
        async function exactRoot() {
          const origin = await readCurrentAccountGuestSessionOrigin(
            host,
            args.id,
          );
          expect(origin?.binding).toEqual(rootsBySession.get(args.id));
          signal.throwIfAborted();
        }
        return fixtureControl(command, args, signal, exactRoot);
      }
      async function teamControl(
        state?: Awaited<ReturnType<typeof runAccountTeamTaskControl>>,
        id: string = sessionId,
        readbackGrantEpoch?: string,
        beforeNative?: () => Promise<void>,
      ) {
        const checking = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
        function exactRoot() {
          return readCurrentAccountGuestSessionOrigin(host, id).then(
            (origin) => {
              expect(origin?.binding).toEqual(rootsBySession.get(id));
              checking.throwIfAborted();
            },
          );
        }
        return runAccountTeamTaskControl({
          host,
          context,
          rootSessionId: id,
          state,
          signal: checking,
          readbackGrantEpoch,
          async assertCurrent() {
            const profile = toggleProfile;
            const started = performance.now();
            await exactRoot();
            profile?.exactRootMs.push(performance.now() - started);
          },
          async invoke(command, args) {
            expect(command).toBe(
              state
                ? 'set-ant-collab'
                : readbackGrantEpoch
                  ? 'read-ant-collab-preference'
                  : 'read-ant-collab',
            );
            expect(args.storedOnly).toBe(readbackGrantEpoch ? true : undefined);
            await beforeNative?.();
            const profile = toggleProfile;
            const started = performance.now();
            const value = await nativeTeamControl(command, args, checking);
            if (profile) profile.guestMs = performance.now() - started;
            return value;
          },
        });
      }
      async function readTeamStatus() {
        expect(await teamControl()).toEqual({
          enabled: teamEnabled,
          revision: teamEnabled ? 1 : 0,
          grantEpoch: expect.any(String),
        });
        teamReadCount++;
      }
      expect(teamInstall.installed).toBe(true);
      await assertTerminalWrite();
      await prompt(false);
      await change('install');
      await prompt(false);
      await change('enable');
      await prompt(true);
      await assertTerminalWrite();
      lookup.mockResolvedValueOnce(
        new Response('untrusted provider details', { status: 503 }),
      );
      await prompt(true, true);
      await assertTerminalWrite();
      expect(
        warnings.mock.calls.filter(
          ([message]) => message === '[person-vm.vocational] failed',
        ),
      ).toEqual([
        [
          '[person-vm.vocational] failed',
          {
            tool: 'market.quote',
            stage: 'dispatch',
            errorCode: 'MARKET_DATA_UNAVAILABLE',
            aborted: false,
          },
        ],
      ]);
      await expect(
        db.begin((tx) =>
          readActiveOfficialSkills(
            { ...context, sessionId: randomUUID() },
            employee.id,
            signal,
            tx,
            vocationalManagedTools,
          ),
        ),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await expect(
        readAccountGuestSession({
          session: { ...session, workspaceId: randomUUID() },
          requestId: randomUUID(),
          request: { id: sessionId, vocational: true },
          adapter,
          signal,
        }),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      const pageId = randomUUID();
      const observedPage = fixture.owner.acquirePrincipal(
        {
          scopeId: pageId,
          access: 'page',
          identity,
          root: {
            nativeSessionId: SessionId(sessionId),
            rootOriginDigest: 'fixture-native-create-proof',
            rootBindingRef: 'fixture-owner-root',
          },
        },
        signal,
        context,
      );
      try {
        const page = await observedPage.run(signal);
        const catalog = await page.invokePage(
          {
            kind: 'page',
            scopeId: pageId,
            endpoint: 'skills/list',
            args: { request: { sessionId } },
          },
          signal,
        );
        expect(catalog.value).toMatchObject({
          skills: expect.arrayContaining([
            expect.objectContaining({ name: market.name }),
          ]),
        });
        const cold = await getDraftInvocableSkillCatalog(
          context,
          employee.id,
          signal,
        );
        const visible = z
          .object({
            skills: z.array(
              z.object({
                name: z.string(),
                description: z.string(),
                modelInvocable: z.boolean(),
              }),
            ),
          })
          .parse(catalog.value).skills;
        expect(
          cold.map(({ revision, ...skill }) => {
            expect(revision).toMatch(/^sha256:[a-f0-9]{64}$/);
            return skill;
          }),
        ).toEqual(
          expect.arrayContaining([
            visible.find(({ name }) => name === market.name),
          ]),
        );
        expect(visible).toEqual(
          expect.arrayContaining(
            cold.map(({ name, description, modelInvocable }) => ({
              name,
              description,
              modelInvocable,
            })),
          ),
        );
        if (!catalog.skillObservation || !page.pinSkillPublication)
          throw Error('Missing scoped native catalog observation');
        const publication = page.pinSkillPublication(catalog.skillObservation);
        await publication.verify(signal);
        expect(publication.catalog).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              name: market.name,
              revision: cold.find(({ name }) => name === market.name)!.revision,
            }),
          ]),
        );
        const fence = catalog.skillObservation.fence;
        const waiting = deferred<void>();
        const providerWrite = vi.fn();
        const send = waiting.promise.then(() =>
          db.begin(async (tx) => {
            await assertSkillModelHistory(tx, session, fence, signal);
            providerWrite();
          }),
        );
        try {
          await change('disable');
        } finally {
          waiting.resolve();
          await expect(send).rejects.toThrow();
        }
        expect(providerWrite).not.toHaveBeenCalled();
        expect(
          await getDraftInvocableSkillCatalog(context, employee.id, signal),
        ).not.toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: market.name }),
          ]),
        );
        await expect(publication.verify(signal)).rejects.toHaveProperty(
          'reason',
          'catalog_changed',
        );
      } finally {
        await observedPage.close();
      }
      await prompt(false);
      await assertTerminalWrite();
      expect(teamReadCount).toBeGreaterThanOrEqual(7);
      expect(grantReads.every(({ failure }) => !failure)).toBe(true);
      expect(
        grantReads.some(({ refs }) =>
          market.requiredToolRefs.every((ref) => refs?.includes(ref)),
        ),
      ).toBe(true);
      expect(grantReads.at(-1)?.refs).toEqual(grantReads[0]?.refs);
      expect(grantReads.at(-1)?.refs?.some((ref) => marketRefs.has(ref))).toBe(
        false,
      );
      expect(
        await db`select payload from allrice_run_events
        where organization_id=${org} and workspace_id=${workspace}
          and event_type='harness.native' and payload->>'kind'='research-result'
        order by payload->>'outcome' desc`,
      ).toEqual([
        {
          payload: expect.objectContaining({
            tool: 'market.quote',
            outcome: 'succeeded',
            itemCount: 1,
          }),
        },
        {
          payload: expect.objectContaining({
            tool: 'market.quote',
            outcome: 'failed',
            itemCount: null,
          }),
        },
      ]);
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(resultSeen).toHaveBeenCalledTimes(2);
      async function acceptSteer(
        requestId: string,
        content: (
          { type: 'text'; text: string } | { type: 'file'; receiptId: string }
        )[],
        issuer = context,
      ) {
        const allriceOccurrence = turns.get(sessionId)?.messageId;
        if (!allriceOccurrence) throw Error('Missing accepted Steer target');
        const ticket = await queue.enqueuePrompt(
          context,
          session,
          {
            requestId,
            input: {
              request: { sessionId, requestId, content, mode: 'queue' },
            },
          },
          signal,
        );
        const begin = await queue.beginSteerQueued(
          host,
          issuer,
          ticket.id,
          session.threadId,
        );
        if (begin.kind !== 'armed')
          throw Error('Expected a running root for Steer');
        const scopeId = begin.attempt.attemptId;
        const observer = fixture.owner.observeAccountPrompt(
          {
            adapterId: fixture.owner.modelAdapterId!,
            sessionId,
            requestId,
            scopeId,
            steerTargetMessageId: allriceOccurrence,
            prepareTurn: false,
          },
          fixture.owner.revoked,
          false,
          true,
        );
        await observer.ready;
        const receipt = z
          .object({
            kind: z.literal('steered'),
            messageId: z.string(),
            cursor: z.number(),
          })
          .parse(
            await fixtureControl(
              'steer-running-turn',
              {
                binding: session,
                sessionId,
                requestId,
                scopeId,
                allriceOccurrence,
                content,
              },
              signal,
            ),
          );
        expect(
          await queue.commitSteerQueued(host, ticket.id, scopeId, {
            ...receipt,
            receiptId: receipt.messageId,
          }),
        ).toBe(true);
        return {
          taskId: ticket.id,
          scopeId,
          rootMessageId: allriceOccurrence,
          messageId: receipt.messageId,
          settled: observer.settled,
        };
      }
      const fileSkill = skills.find(
        ({ name }) => name === 'business-reconciliation',
      )!;
      const fileInstalled = await writeOfficialSkill(
        fileSkill.id,
        'install',
        0,
      );
      const fileEnabled = await writeOfficialSkill(
        fileSkill.id,
        'enable',
        fileInstalled.revision,
      );
      const documentRead = vocationalTools.find(
        ({ ref }) => ref === 'workspace.document.read',
      )!;
      for (const revoked of [false, true]) {
        const steeringLogin = await createSession(user);
        const issuer = (await authenticateSession(steeringLogin.token, {
          organizationId: org,
          workspaceId: workspace,
        }))!;
        expect(issuer.sessionId).not.toBe(context.sessionId);
        const fileName = 'steered-evidence.csv';
        const csvRow = `${randomUUID()},42`;
        const data = Buffer.from(`item,total\n${csvRow}\n`);
        const checksum =
          'sha256:' + createHash('sha256').update(data).digest('hex');
        const {
          value: { receiptId },
        } = await fixture.owner.uploadAccountAttachment(
          '3'.repeat(64),
          { name: fileName, sessionId, operationId: randomUUID() },
          async function* () {
            yield data;
          },
          (checking) => fixture.current(issuer, binding, checking),
          signal,
        );
        const args = { objectId: '' };
        let steer: Awaited<ReturnType<typeof acceptSteer>> | undefined;
        let stagedId: string | undefined;
        const originalPut = LocalStorageAdapter.prototype.put;
        const turn = await prompt(
          false,
          false,
          { name: 'list_agents', args: {} },
          {
            moreCalls: [
              { name: documentRead.name, args },
              {
                name: 'mcp__allrice__memory_remember',
                args: { action: 'remember', summary: csvRow },
              },
            ],
            expectedModelFrames: revoked ? 1 : 4,
            async beforeReference(frames) {
              if (frames !== 0) return;
              steer = await acceptSteer(
                randomUUID(),
                [
                  { type: 'text', text: '读取附上的当前对账样本。' },
                  { type: 'file', receiptId },
                ],
                issuer,
              );
            },
            async prepareSteerFiles(prepare) {
              const storage = vi
                .spyOn(LocalStorageAdapter.prototype, 'put')
                .mockImplementationOnce(async function (
                  this: LocalStorageAdapter,
                  object,
                  content,
                ) {
                  expect(object.checksum).toBe(checksum);
                  stagedId = object.id;
                  await originalPut.call(this, object, content);
                  if (revoked) await revokeSession(steeringLogin.token);
                });
              try {
                if (revoked) {
                  await expect(prepare()).rejects.toMatchObject({
                    code: 'AUTHORIZATION_DENIED',
                  });
                  return undefined;
                }
                const prepared = await prepare();
                expect(stagedId).toEqual(expect.any(String));
                args.objectId = stagedId!;
                expect(
                  prepared?.messages.find(({ id }) => id === steer?.messageId)
                    ?.content,
                ).toContainEqual({
                  type: 'text',
                  text: expect.stringContaining(
                    JSON.stringify([
                      { name: fileName, objectId: stagedId, checksum },
                    ]),
                  ),
                });
                return prepared;
              } finally {
                storage.mockRestore();
              }
            },
          },
        );
        expect(stagedId).toEqual(expect.any(String));
        expect(await steer?.settled).toBe('ended');
        const [stored] =
          await db`select state,object_key from allrice_storage_objects where id=${stagedId!}`;
        const references =
          await db`select file_name from allrice_file_references where object_id=${stagedId!}`;
        const evidence = await db`select payload from allrice_run_events
          where run_id=${turn.runId} and payload->>'source'='dsh-native-vocational-attachment-v1'`;
        if (revoked) {
          expect(turn.terminal.reason).toBe('error');
          expect(turn.issuerDenial).toBe('AUTHORIZATION_DENIED');
          expect(turn.results).toEqual([]);
          expect(stored?.state).toBe('pending');
          expect(references).toEqual([]);
          expect(evidence).toEqual([]);
          await expect(
            authenticateSession(login.token, {
              organizationId: org,
              workspaceId: workspace,
            }),
          ).resolves.toMatchObject({ sessionId: context.sessionId });
        } else {
          expect(turn.terminal.reason).toBe('completed');
          expect(turn.results[1]).toMatchObject({
            isError: false,
            text: expect.stringContaining(csvRow),
          });
          expect(turn.results[2]).toMatchObject({
            isError: true,
            text: expect.stringContaining('不得包含附件'),
          });
          expect(stored?.state).toBe('ready');
          expect(
            await readFile(join(isolated.storageRoot, stored!.object_key)),
          ).toEqual(data);
          expect(references).toEqual([{ file_name: fileName }]);
          expect(evidence).toEqual([
            {
              payload: expect.objectContaining({
                taskId: turn.runId,
                messageId: steer?.rootMessageId,
                steer: {
                  taskId: steer?.taskId,
                  scopeId: steer?.scopeId,
                  messageId: steer?.messageId,
                },
                objectId: stagedId,
                checksum,
              }),
            },
          ]);
        }
      }
      await writeOfficialSkill(fileSkill.id, 'disable', fileEnabled.revision);
      await expect(
        teamControl({ ...(await teamControl()), enabled: true }),
      ).resolves.toMatchObject({ enabled: true, revision: 1 });
      teamEnabled = true;
      await readTeamStatus();
      const listColleagues = {
        name: DEntryDelegationToolName,
        args: {
          operation: 'list',
          employeeInstanceId: null,
          instructions: null,
        },
      };
      const returnedToOldRoom = await prompt(false, false, listColleagues, {
        prompt: '先看看有哪些同事可以帮忙。',
      });
      const nativeWithTime = await fixtureControl(
        'fixture-turn-facts',
        { id: sessionId },
        signal,
      );
      console.info('Team origin after native time snapshot', {
        facts: nativeWithTime,
        result: returnedToOldRoom.result,
      });
      expect(nativeWithTime).toMatchObject({
        sources: expect.arrayContaining(['user', 'time-context']),
        tools: [DEntryDelegationToolName],
      });
      expect(returnedToOldRoom.result).toMatchObject({ isError: false });
      for (const interruption of [
        {
          command: 'read-ant-collab-grant',
          delayMs: 1_250,
          abortExpected: false,
        },
        { command: 'read-subagent-grant', delayMs: 2_250, abortExpected: true },
        {
          command: 'read-ant-collab-grant',
          delayMs: 45,
          disconnect: true,
          abortExpected: true,
        },
      ] as const) {
        const fault = { ...interruption, reads: 0, aborted: false };
        delayedGrant = fault;
        try {
          const retried = await prompt(false, false, listColleagues, {
            prompt: '再看看同事名单。',
          });
          expect(retried.terminal.reason).toBe('completed');
          expect(retried.result).toMatchObject({ isError: false });
        } finally {
          delayedGrant = undefined;
        }
        expect(fault).toMatchObject({ aborted: interruption.abortExpected });
        expect(fault.reads).toBeGreaterThanOrEqual(3);
      }
      const instruction = '请独立报一个整数。';
      const delegate = (employeeInstanceId: string) => ({
        name: DEntryDelegationToolName,
        args: {
          operation: 'delegate',
          employeeInstanceId,
          instructions: instruction,
        },
      });
      const issuedDelegation = await prompt(false, false, listColleagues, {
        prompt: '请小蓝哥和小红妹各报一个数，再把结果相加。',
        moreCalls: [delegate(colleague.id), delegate(secondColleague.id)],
        reply: () => '已请两位同事各报一个数。',
      });
      const roster = JSON.parse(issuedDelegation.results[0]!.text);
      expect(roster.colleagues).toEqual(
        expect.arrayContaining([
          { id: colleague.id, name: '小蓝哥' },
          { id: secondColleague.id, name: '小红妹' },
        ]),
      );
      expect(issuedDelegation.results.map(({ isError }) => isError)).toEqual([
        false,
        false,
        false,
      ]);
      const [receiver, second] = issuedDelegation.results
        .slice(1)
        .map(({ text }) => {
          const receipt = z
            .object({ state: z.literal('queued'), delegationId: z.string() })
            .parse(JSON.parse(text));
          const delivery = deliveries.get(receipt.delegationId);
          if (!delivery)
            throw Error('No delegation left the genuine rc.2 root');
          return delivery;
        }) as [Delivery, Delivery];
      const scores = new Map([
        [receiver.id, 14],
        [second.id, 5],
      ]);
      await change('enable', colleague.id);
      for (const [delivery, target] of [
        [receiver, colleague],
        [second, secondColleague],
      ] as const) {
        expect(delivery.root.nativeSessionId).not.toBe(sessionId);
        expect(delivery.root.employeeInstanceId).toBe(target.id);
        const { requestId: deliveryRequest, operationId: deliveryRoot } =
          dEntryDelegationDeliveryIds(
            issuedDelegation.runId,
            target.id,
            instruction,
          );
        expect(delivery.ticket.requestId).toBe(deliveryRequest);
        expect(delivery.root.nativeSessionId).toBe(deliveryRoot);
        expect(delivery.root.threadId).toBe(deliveryRoot);
        expect(
          await inspectReceiver(
            delivery.root.nativeSessionId,
            delivery.root.nativeWorkspaceId,
            signal,
          ),
        ).toMatchObject({
          nativeSessionId: deliveryRoot,
          nativeWorkspaceId: delivery.root.nativeWorkspaceId,
          agentPreset: dEntryEmployeeAgentPresetId(
            target.id,
            target.revision,
            target.source.employeeVersionId,
          ),
          cwd: expect.stringContaining(join('colleagues', target.id)),
          started: false,
        });
        await teamControl(
          {
            ...(await teamControl(undefined, delivery.root.nativeSessionId)),
            enabled: true,
          },
          delivery.root.nativeSessionId,
        );
      }

      const executing = new Map<
        string,
        {
          active: Awaited<ReturnType<typeof beginTurn>>;
          receipt: {
            executionId: string;
            attemptId: string;
            receiptId: string;
            messageId: string;
            cursor: number;
          };
        }
      >();
      const workersStarted = new Set<string>();
      const bothStarted = deferred<void>();
      const releaseScores = deferred<void>();
      const summaryText = deferred<string>();
      let leadFreezeObserved = false;
      const nativePort: DEntryEmployeeSessionNativePort = {
        ...receiverSessions,
        async inspect(id, workspaceId, active) {
          if (id !== sessionId)
            return receiverSessions.inspect(id, workspaceId, active);
          return {
            nativeSessionId: sessionId,
            nativeWorkspaceId: session.nativeWorkspaceId,
            parentNativeSessionId: null,
            cwd: session.cwd,
            agentPreset: session.preset.agentPreset,
            liveAgentPreset: session.preset.agentPreset,
            started: true,
            subagent: false,
          };
        },
      };
      const unexpected = async () => {
        throw Error('Unexpected authority path in isolated Team Task');
      };
      const runtime = createAccountTaskRuntime({
        host,
        lifetime: signal,
        store: createDEntryAccountHostStore(db),
        authorizePrompt: unexpected,
        businessProof: {
          assertSource: unexpected,
          assertBuiltinModule: unexpected,
          assertScheduleAdmission: unexpected,
        },
        async resolveTeamReturn(delivery, active) {
          try {
            return await resolveAccountTeamReturn(
              host,
              delivery,
              active,
              (request, checking) =>
                fixtureControl('read-delegation-results', request, checking),
              (checking) =>
                nativeTeamControl(
                  'read-ant-collab-preference',
                  {
                    id: delivery.nativeSessionId,
                    grantEpoch: delivery.authorization.grantEpoch,
                    storedOnly: true,
                  },
                  checking,
                ),
            );
          } catch (error) {
            firstError.reject(error);
            throw error;
          }
        },
        ports: {
          sessionNative: nativePort,
          sessionAuthority: createEmployeeSessionAuthority(nativePort),
          recoveryAuthority: { withCurrent: unexpected },
          nativeInbox: {
            prepareOutsideDispatchFence: true,
            resume: unexpected,
            async send(task, active, authority) {
              try {
                const root = rootsBySession.get(task.nativeSessionId);
                if (!root || !task.attempt)
                  throw Error('Missing admitted team root');
                const withInboxAuthority = authority?.withInboxAuthority;
                if (!withInboxAuthority)
                  throw Error('Missing team inbox authority');
                const report =
                  task.input.teamReturnToLead === true
                    ? await prepareAccountTeamReturn(
                        withInboxAuthority,
                        host,
                        root,
                        task,
                        (id, grantEpoch, checking) =>
                          nativeTeamControl(
                            'read-ant-collab-preference',
                            { id, grantEpoch, storedOnly: true },
                            checking,
                          ),
                      )
                    : undefined;
                const score = scores.get(task.id);
                const checksSkillRepeat = task.id === receiver.id;
                const started = await beginTurn(
                  task,
                  root,
                  {
                    expected: false,
                    upstreamUnavailable: false,
                    runtimeDispatch: true,
                    nativeCalls: checksSkillRepeat
                      ? Array.from({ length: 3 }, () => ({
                          name: 'skill',
                          args: { name: market.name },
                        }))
                      : [],
                    async reply(messages) {
                      if (score !== undefined) {
                        if (checksSkillRepeat)
                          expectSkillRepeatReminder(messages);
                        workersStarted.add(root.nativeSessionId);
                        if (workersStarted.size === 2) bothStarted.resolve();
                        await waitForPromptFact(releaseScores.promise, active);
                        return String(score);
                      }
                      expect(task.requestId).toBe(
                        dEntryTeamReturnRequestId(issuedDelegation.runId),
                      );
                      expect(root.nativeSessionId).toBe(sessionId);
                      expect(leadFreezeObserved).toBe(true);
                      const received = z
                        .array(
                          z.object({
                            role: z.string(),
                            content: z.array(
                              z.object({
                                type: z.string(),
                                text: z.string().optional(),
                              }),
                            ),
                          }),
                        )
                        .parse(messages);
                      const report = received
                        .filter(({ role }) => role === 'user')
                        .flatMap(({ content }) => content)
                        .find(({ text }) =>
                          text?.startsWith('团队任务的结果已返回。'),
                        )?.text;
                      if (!report)
                        throw Error('Missing coalesced native result message');
                      const results = Array.from(
                        report.matchAll(
                          /^(.+) · 已完成\n> 任务：.+\n> 结果：(\d+)$/gmu,
                        ),
                        ([, employee, result]) => ({
                          employee,
                          result: Number(result),
                        }),
                      );
                      expect(results).toEqual([
                        { employee: '小蓝哥', result: 14 },
                        { employee: '小红妹', result: 5 },
                      ]);
                      expect(report).not.toContain(issuedDelegation.runId);
                      const sum = results.reduce(
                        (total, { result }) => total + result,
                        0,
                      );
                      const response =
                        results
                          .map(
                            ({ employee, result }) =>
                              employee + '报了 ' + result,
                          )
                          .join('，') +
                        '，加总为 ' +
                        sum +
                        '。';
                      summaryText.resolve(response);
                      return response;
                    },
                  },
                  active,
                  report,
                );
                if (report) {
                  // The native Inbox has accepted this report, but model
                  // egress cannot precede its A4 acceptance. Freeze one
                  // disclosed member in that window and keep the same call.
                  await db`
                    insert into allrice_d_entry_a2_revocation_freezes
                      (organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
                    values (${host.organizationId},'instance',${receiver.root.workspaceId},
                      ${receiver.root.employeeInstanceId},1,clock_timestamp()+interval '30 seconds')`;
                }
                const fact = z
                  .object({
                    messageId: z.string(),
                    cursor: z.number().int().nonnegative(),
                  })
                  .parse(
                    await fixtureControl(
                      'read-inbox',
                      {
                        id: task.nativeSessionId,
                        requestId: task.requestId,
                        messageId: started.ack.messageId,
                        source: task.source,
                        scopeId: task.attempt.attemptId,
                      },
                      active,
                    ),
                  );
                const receipt = {
                  executionId: task.id,
                  attemptId: task.attempt.attemptId,
                  receiptId: fact.messageId,
                  messageId: fact.messageId,
                  cursor: fact.cursor,
                };
                executing.set(task.id, { active: started, receipt });
                return { kind: 'accepted', ...receipt };
              } catch (error) {
                firstError.reject(error);
                throw error;
              }
            },
            async observe(task) {
              const current = executing.get(task.id);
              if (!current) return { kind: 'unknown' };
              const terminal = await finishTurn(current.active);
              expect(terminal.reason).toBe('completed');
              if (task.id === receiver.id) {
                expect(current.active.turn.nativeResults).toEqual([
                  {
                    isError: false,
                    text: expect.stringContaining(instructions),
                  },
                  repeatedSkillResult,
                  repeatedSkillResult,
                ]);
              }
              executing.delete(task.id);
              return {
                kind: 'succeeded',
                ...current.receipt,
                acceptance: current.receipt,
              };
            },
          },
        },
      });
      try {
        await Promise.race([
          waitForPromptFact(bothStarted.promise, signal),
          firstError.promise,
        ]);
        const board = await readDEntryDelegationTeam(
          context,
          host,
          session.threadId,
          signal,
        );
        expect(board.tasks).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              employeeName: '小蓝哥',
              state: 'running',
              threadId: receiver.root.threadId,
            }),
            expect.objectContaining({
              employeeName: '小红妹',
              state: 'running',
              threadId: second.root.threadId,
            }),
          ]),
        );
        releaseScores.resolve();
        await expect(
          Promise.race([
            waitForPromptFact(summaryText.promise, signal),
            firstError.promise,
          ]),
        ).resolves.toBe('小蓝哥报了 14，小红妹报了 5，加总为 19。');
        await Promise.race([
          firstError.promise,
          vi.waitFor(
            async () => {
              expect(
                await db`select state,native_session_id,login_session_id
            from allrice_d_entry_task_queue
            where person_id=${user} and request_id=${dEntryTeamReturnRequestId(issuedDelegation.runId)}`,
              ).toEqual([
                {
                  state: 'succeeded',
                  native_session_id: sessionId,
                  login_session_id: loginSessionId,
                },
              ]);
            },
            { timeout: 10_000, interval: 50 },
          ),
        ]);
        const [returned] = await db`
          select q.id,q.native_message_id,q.request_id,r.state as run_state
          from allrice_d_entry_task_queue q join allrice_runs r on r.id=q.id
          where q.person_id=${user} and q.request_id=${dEntryTeamReturnRequestId(issuedDelegation.runId)}
        `;
        expect(returned?.run_state).toBe('succeeded');
        const persisted = await fixtureControl(
          'read-delegation-result',
          {
            id: sessionId,
            messageId: returned!.native_message_id,
            requestId: returned!.request_id,
          },
          signal,
        );
        expect(persisted).toBe('小蓝哥报了 14，小红妹报了 5，加总为 19。');
        if (process.env.ALLRICE_RUN_TEAM_TASK_HISTORY_SCREENSHOTS === '1') {
          const { chromium } = await import('playwright-core');
          const browser = await chromium.launch({
            headless: true,
            executablePath: process.env.ALLRICE_BROWSER_EXECUTABLE,
          });
          try {
            const initial = {
              workspaceId: session.workspaceId,
              employeeInstanceId: session.employeeInstanceId,
              threadId: session.threadId,
            };
            const [directory, board, team] = await Promise.all([
              readDEntryAccountDirectory(context, initial, host.vmId, signal),
              readDEntryDelegationTeam(context, host, session.threadId, signal),
              teamControl(),
            ]);
            const account = JSON.stringify({
              initial,
              directory,
              board,
              team,
              principal: {
                organizationId: host.organizationId,
                personId: host.personId,
                vmId: host.vmId,
              },
            });
            const page = await browser.newPage({ reducedMotion: 'reduce' });
            const browserFailures: string[] = [];
            page.on('pageerror', (error) => browserFailures.push(error.name));
            await page.addInitScript({
              content: `
                const { initial, directory, board, team, principal } = ${account};
                const signal = new AbortController().signal;
                const roots = directory.roots.map(target => ({ target, signal }));
                window.__ALLRICE_ACCOUNT_WORKBENCH__ = {
                  initial, signal, principal, sidebar: {},
                  getDirectory: () => ({ workspace: directory.workspace, roots }),
                  subscribeDirectory: () => () => {},
                  openThread: async ({ threadId }) => threadId,
                  readDelegationTeam: async () => board,
                  antCollab: async () => team,
                };
              `,
            });
            await page.goto(fixture.browserUrl()).catch(() => {
              throw Error('Isolated rc.2 browser handoff did not load');
            });
            const confirm = page.getByRole('button', {
              name: /^(Continue|继续)$/,
            });
            if (await confirm.isVisible()) await confirm.click();
            await page
              .locator(`[data-conversation-session="${sessionId}"]`)
              .getByText(persisted as string)
              .first()
              .waitFor({ timeout: 10_000 })
              .catch(async () => {
                const state = await page.evaluate(() => ({
                  path: location.pathname,
                  sidebar: !!document.querySelector(
                    '[data-allrice-employee-sidebar]',
                  ),
                  conversations: Array.from(
                    document.querySelectorAll('[data-conversation-session]'),
                    (node) => node.getAttribute('data-conversation-session'),
                  ),
                  leadNameVisible: document.body.innerText.includes('小明哥'),
                  replyInDocument:
                    document.body.textContent?.includes('加总为 19'),
                  buttons: Array.from(document.querySelectorAll('button'))
                    .slice(0, 12)
                    .map(
                      (button) =>
                        button.getAttribute('aria-label') ?? button.innerText,
                    ),
                }));
                throw Error(
                  'Missing retained conversation in isolated Chromium ' +
                    JSON.stringify({
                      ...state,
                      target: sessionId,
                      browserFailures,
                    }),
                );
              });
            const output = await createBrowserArtifacts();
            for (const width of [1440, 390]) {
              await page.setViewportSize({ width, height: 900 });
              for (const theme of ['light', 'dark'] as const) {
                await page.emulateMedia({ colorScheme: theme });
                await page.waitForFunction(
                  (dark) =>
                    document.body.hasAttribute('data-ds-dark-theme') === dark,
                  theme === 'dark',
                );
                await page.screenshot({
                  path: join(output, `team-summary-${width}-${theme}.png`),
                  animations: 'disabled',
                });
              }
            }
            console.info(
              'Team Task retained native browser evidence:',
              output,
              browser.version(),
            );
          } finally {
            await browser.close();
          }
        }
        expect(
          await db`select r.state, o.origin->'source' source
          from allrice_runs r join allrice_d_entry_business_run_origins o on o.run_id=r.id
          where r.id in ${db([receiver.id, second.id])}`,
        ).toMatchObject([
          {
            state: 'succeeded',
            source: {
              kind: 'delegation',
              issuer: {
                runId: issuedDelegation.runId,
                nativeSessionId: sessionId,
              },
            },
          },
          {
            state: 'succeeded',
            source: {
              kind: 'delegation',
              issuer: {
                runId: issuedDelegation.runId,
                nativeSessionId: sessionId,
              },
            },
          },
        ]);
        console.info(
          'Team Task native closure',
          JSON.stringify({
            leadRunId: issuedDelegation.runId,
            returnedRunId: returned!.id,
            currentConversation: session.threadId,
            memberThreads: [receiver.root.threadId, second.root.threadId],
            summary: persisted,
          }),
        );
      } finally {
        releaseScores.resolve();
        await runtime.close();
      }
      expect(
        await teamControl(undefined, receiver.root.nativeSessionId),
      ).toMatchObject({ enabled: true, revision: 1 });
      const directTurn = await prompt(
        false,
        false,
        {
          name: DEntryDelegationToolName,
          args: {
            operation: 'list',
            employeeInstanceId: null,
            instructions: null,
          },
        },
        { receiver: receiver.root },
      );
      expect(directTurn.terminal.reason).toBe('completed');
      expect(directTurn.result?.isError).toBe(false);
      const directRoster = JSON.parse(directTurn.result!.text);
      expect(directRoster.colleagues).toContainEqual(
        expect.objectContaining({ id: employee.id }),
      );
      expect(directRoster.colleagues).not.toContainEqual(
        expect.objectContaining({ id: colleague.id }),
      );
      const repeatedDelegation = await prompt(
        false,
        false,
        {
          name: DEntryDelegationToolName,
          args: {
            operation: 'delegate',
            employeeInstanceId: colleague.id,
            instructions: '独立核对市场技能的授权目录。',
          },
        },
        { reply: () => '已委派技能目录核对。' },
      );
      expect(repeatedDelegation.terminal.reason).toBe('completed');
      const repeatedReceipt = z
        .object({ state: z.literal('queued'), delegationId: z.string() })
        .parse(JSON.parse(repeatedDelegation.result!.text));
      const repeated = deliveries.get(repeatedReceipt.delegationId)!;
      expect(repeated.root.employeeInstanceId).toBe(colleague.id);
      await change('enable', colleague.id);
      await teamControl(
        {
          ...(await teamControl(undefined, repeated.root.nativeSessionId)),
          enabled: true,
        },
        repeated.root.nativeSessionId,
      );
      const repeatedTask = await claim(repeated.id);
      const readRecipientInbox: Parameters<
        typeof readAccountDispatchReceipt
      >[0] = async (root, wanted, active) =>
        z
          .object({
            messageId: z.string(),
            cursor: z.number().int().nonnegative(),
            terminal: z.enum(['succeeded', 'failed']).nullable(),
          })
          .nullable()
          .parse(
            await fixtureControl('read-inbox', { id: root, ...wanted }, active),
          );
      const recipient = await beginTurn(
        repeatedTask,
        repeated.root,
        {
          expected: false,
          upstreamUnavailable: false,
          runtimeDispatch: true,
          nativeCalls: Array.from({ length: 5 }, () => ({
            name: 'skill',
            args: { name: market.name },
          })),
        },
        signal,
      );
      const acceptedRecipient = await readAccountDispatchReceipt(
        readRecipientInbox,
        repeatedTask,
        signal,
        recipient.ack.messageId,
      );
      if (!acceptedRecipient)
        throw Error('Missing native recipient acceptance');
      expect(await queue.accepted(host, repeatedTask, acceptedRecipient)).toBe(
        true,
      );
      expect((await finishTurn(recipient)).reason).toBe('completed');
      expect(recipient.turn.nativeResults).toEqual([
        { isError: false, text: expect.stringContaining(instructions) },
        repeatedSkillResult,
        repeatedSkillResult,
        repeatedSkillResult,
        repeatedSkillResult,
      ]);
      const observeRecipient = vi.fn(
        async (task: DEntryTaskClaim, active: AbortSignal) => {
          const attempt = task.attempt!;
          expect(task.id).toBe(repeatedTask.id);
          const receipt = await readRecipientInbox(
            task.nativeSessionId,
            {
              requestId: task.requestId,
              source: 'delegation',
              messageId: recipient.ack.messageId,
            },
            active,
          );
          if (receipt?.terminal !== 'succeeded')
            throw Error('Missing native success terminal');
          expect(receipt.messageId).toBe(recipient.ack.messageId);
          expect(receipt.cursor).toBe(acceptedRecipient.cursor);
          return {
            kind: receipt.terminal,
            executionId: task.id,
            attemptId: attempt.attemptId,
            receiptId: receipt.messageId,
            acceptance: {
              messageId: receipt.messageId,
              cursor: receipt.cursor,
              receiptId: receipt.messageId,
            },
          };
        },
      );
      const recipientDispatcher = createEmployeeTaskDispatcher({
        host,
        queue,
        lifetime: signal,
        sessionNative: nativePort,
        sessionAuthority: createEmployeeSessionAuthority(nativePort),
        scheduleAuthority: { withCurrent: unexpected },
        recoveryAuthority: { withCurrent: unexpected },
        nativeInbox: {
          send: unexpected,
          resume: unexpected,
          observe: observeRecipient,
        },
      });
      await expect(
        recipientDispatcher.observeRunning(signal, [repeatedTask.id]),
      ).resolves.toBe(true);
      expect(observeRecipient).toHaveBeenCalledOnce();
      await expect(recipientDispatcher.dispatchOne(signal)).resolves.toBe(
        false,
      );
      expect(await queue.reserve(host)).toBeNull();
      expect(
        await db`select state from allrice_d_entry_task_queue
        where native_session_id=${repeated.root.nativeSessionId}
          and source='delegation'`,
      ).toEqual([{ state: 'succeeded' }]);
      await change('disable', colleague.id);
      const {
        confirmEmployeePanelAuthoredSkill,
        readEmployeePanelAuthoredSkill,
      } = await vi.importActual<
        Record<
          | 'confirmEmployeePanelAuthoredSkill'
          | 'readEmployeePanelAuthoredSkill',
          (
            request: Request,
            route: {
              params: Promise<{
                panelEmployeeInstanceId: string;
                draftId?: string;
              }>;
            },
          ) => Promise<Response>
        >
      >('../../../../apps/web/lib/d-entry/employee-panels-skill-writes.ts');
      const originWeb = 'http://localhost:3320';
      const panel = `/api/v1/d-entry/panels/${employee.id}`;
      const query = `?workspaceId=${workspace}&threadId=${thread.id}`;
      const panelParams = { panelEmployeeInstanceId: employee.id };
      const headers = {
        origin: originWeb,
        host: new URL(originWeb).host,
        'content-type': 'application/json',
        cookie: 'allrice_session=' + login.token,
        'x-allrice-expected-viewer-id': user,
        'x-allrice-organization-id': org,
        'x-allrice-workspace-id': workspace,
      };
      const submitSkill = (
        args: unknown,
        beforeTool?: () => Promise<void>,
        moreCalls?: NativeCall[],
      ) =>
        prompt(
          false,
          false,
          { name: employeeSkillAuthorTool, args },
          { beforeTool, moreCalls },
        );
      const name = 'employee-report-review';
      const marker = randomUUID();
      const missing = await submitSkill({
        operation: 'create',
        installationId: null,
        changeSummary: null,
        files: null,
        skillMd: `---\nname: ${name}\ndescription: 核对报告。\n---\n\n核对摘要。\n`,
      });
      expect(missing.result?.isError).toBe(true);
      expect(
        JSON.parse(missing.result!.text.replace(/^Error: /, '')),
      ).toMatchObject({
        code: 'invalid_frontmatter',
        missingFields: ['title', 'version', 'examples'],
      });
      expect(
        await db`select id from allrice_employee_authored_skill_drafts`,
      ).toEqual([]);
      const buildSkill = (version: string, text: string) =>
        `---\nname: ${name}\ntitle: 员工周报核对\ndescription: 核对周报关键数字。\nversion: ${version}\nexamples:\n  - 核对本周周报中的数据\n---\n\n${text}\n使用 templates/check.txt。\n`;
      const openDraft = async (
        operation: 'create' | 'update',
        version: string,
        text: string,
        invocable = true,
        beforeTool?: () => Promise<void>,
      ) => {
        const { callId, result, results } = await submitSkill(
          {
            operation,
            installationId: null,
            changeSummary: operation === 'update' ? '增加异常检查' : null,
            skillMd: buildSkill(version, text).replace(
              'examples:',
              `disable-model-invocation: ${!invocable}\nuser-invocable: true\nexamples:`,
            ),
            files: [
              {
                path: 'templates/check.txt',
                content: text + 'x'.repeat(17_000),
              },
            ],
          },
          beforeTool,
          // The RC.4 catalog accepts an empty object. Exercise the stale-grant
          // refusal independently of the invalid-arguments history fence.
          upgradeGrantTimeout ? [{ name: 'list_agents', args: {} }] : undefined,
        );
        expect(result?.isError).toBe(false);
        if (upgradeGrantTimeout)
          expect(results[1]).toMatchObject({
            isError: true,
            text: expect.stringContaining(
              'D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_UNAVAILABLE',
            ),
          });
        const { draftId } = EmployeeSkillAuthorResultSchema.parse(
          JSON.parse(result!.text),
        );
        const href = originWeb + panel + '/skills/authored/' + draftId + query;
        const route = { params: Promise.resolve({ ...panelParams, draftId }) };
        const review = await readEmployeePanelAuthoredSkill(
          new Request(href, { headers }),
          route,
        );
        expect(review.status).toBe(200);
        const differentLogin = await createSession(user);
        const differentLoginHeaders = {
          ...headers,
          cookie: 'allrice_session=' + differentLogin.token,
        };
        const reopened = await readEmployeePanelAuthoredSkill(
          new Request(href, {
            headers: differentLoginHeaders,
          }),
          route,
        );
        expect(reopened.status).toBe(200);
        const preview = await review.json();
        expect(await reopened.json()).toEqual(preview);
        expect(preview).toMatchObject({
          id: draftId,
          callId,
          status: 'pending',
          card: {
            title: '员工周报核对',
            version,
            examples: ['核对本周周报中的数据'],
          },
        });
        return {
          draftId,
          confirm: (enabledEmployeeIds: string[], useDifferentLogin = false) =>
            confirmEmployeePanelAuthoredSkill(
              new Request(href, {
                method: 'POST',
                headers: useDifferentLogin ? differentLoginHeaders : headers,
                body: JSON.stringify({ enabledEmployeeIds }),
              }),
              route,
            ),
        };
      };
      let revokedTeam:
        Awaited<ReturnType<typeof changeTeamTaskPlugin>> | undefined;
      await queue.configureAccount(user, 3);
      await change('enable', secondColleague.id);
      const revokeWithMembers = await prompt(
        false,
        false,
        delegate(colleague.id),
        {
          prompt: '请两位同事分别核对当前数字。',
          moreCalls: [delegate(secondColleague.id)],
        },
      );
      const memberGate = deferred<void>();
      cleanup.push(async () => {
        memberGate.resolve();
      });
      const memberTurns: Awaited<ReturnType<typeof beginTurn>>[] = [];
      const memberReceipts = new Map<
        string,
        NonNullable<Awaited<ReturnType<typeof readAccountDispatchReceipt>>>
      >();
      for (const [index, result] of revokeWithMembers.results.entries()) {
        const delivery = deliveries.get(JSON.parse(result.text).delegationId)!;
        const waiting = deferred<void>();
        const task = await claim(delivery.id);
        const member = await beginTurn(
          task,
          delivery.root,
          {
            expected: false,
            upstreamUnavailable: false,
            runtimeDispatch: true,
            expectedModelFrames: index,
            nativeCalls: index
              ? [{ name: 'skill', args: { name: market.name } }]
              : [],
            async beforeReference(frames) {
              if (frames !== index) return;
              waiting.resolve();
              await memberGate.promise;
            },
          },
          signal,
        );
        const receipt = await readAccountDispatchReceipt(
          readRecipientInbox,
          task,
          signal,
          member.ack.messageId,
        );
        if (!receipt)
          throw Error('Missing member acceptance before issuer revocation');
        expect(await queue.accepted(host, task, receipt)).toBe(true);
        memberReceipts.set(task.id, receipt);
        await waitForPromptFact(
          Promise.race([waiting.promise, firstError.promise]),
          AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        ).catch((cause: unknown) => {
          throw Error(
            `Member ${index} did not reach the revocation gate after ${member.turn.frames} model requests`,
            { cause },
          );
        });
        memberTurns.push(member);
      }
      expect(memberTurns.map(({ turn }) => turn.frames)).toEqual([0, 1]);
      await db.begin(async (tx) => {
        const assignmentProbeComplete = Error(
          'Rollback test setup for the separate plugin revocation',
        );
        await expect(
          tx.savepoint(async (probe) => {
            await probe`update allrice_employee_assignments set active=false where id=${employee.assignmentId}`;
            for (const { root, turn } of memberTurns) {
              const receipt = memberReceipts.get(turn.armed.id)!;
              await expect(
                queue.readModelAdmission(
                  host,
                  root,
                  'delegation',
                  receipt.messageId,
                  receipt.cursor,
                  probe,
                ),
              ).rejects.toMatchObject({ code: 'authorization_denied' });
            }
            throw assignmentProbeComplete;
          }),
        ).rejects.toBe(assignmentProbeComplete);
      });
      const earlier = await openDraft(
        'create',
        '1.0.0',
        marker,
        true,
        async () => {
          revokedTeam = await changeTeamTaskPlugin(
            context,
            teamIdentity,
            {
              operation: 'configure',
              revision: teamInstall.revision,
              employeeChanges: [{ employeeId: employee.id, enabled: false }],
            },
            signal,
            db,
          );
          expect(revokedTeam.enabledEmployeeIds).toEqual(
            expect.arrayContaining([colleague.id, secondColleague.id]),
          );
          teamEnabled = false;
          for (const { turn } of memberTurns) turn.issuerRevoked = true;
          memberGate.resolve();
          for (const member of memberTurns) {
            const { root, turn, ack } = member;
            if (turn.frames) await finishTurn(member);
            else
              expect(await waitForPromptFact(ack.settled, signal)).toBe(
                'ended',
              );
            expect(turn.issuerDenial).toBe('AUTHORIZATION_DENIED');
            expect(
              await queue.terminal(host, turn.armed, 'failed', randomUUID()),
            ).toBe(true);
            turns.delete(root.nativeSessionId);
          }
          expect(memberTurns.map(({ turn }) => turn.frames)).toEqual([0, 1]);
        },
      );
      expect(revokedTeam).toBeDefined();
      const newVersionId = randomUUID();
      // Publish a compatible version in the isolated fixture while retaining
      // the original native root and its immutable preset.
      await db.begin(async (tx) => {
        await tx`insert into allrice_employee_versions
          (id,organization_id,workspace_id,employee_id,version,name,description,model,
            system_prompt,capabilities,manifest,provider_snapshot,skill_version_ids,config_checksum)
          select ${newVersionId},organization_id,workspace_id,employee_id,version+1,name,
            description,model,system_prompt,capabilities,manifest,provider_snapshot,
            skill_version_ids,config_checksum
          from allrice_employee_versions where id=${employeeVersionId}`;
        await tx`update allrice_employee_assignments set employee_version_id=${newVersionId}
          where id=${employee.assignmentId}`;
      });
      expect((await earlier.confirm([employee.id])).status).toBe(404);
      const revisionOnly = await openDraft('create', '1.0.0', marker);
      const edited = await updateEmployeeInstance(context, employee.id, {
        workspaceId: workspace,
        expectedRevision: employee.revision,
        requestId: randomUUID(),
        profile: { name: 'Employee profile updated after native enrollment' },
      });
      expect(edited.source.employeeVersionId).toBe(newVersionId);
      expect((await revisionOnly.confirm([employee.id])).status).toBe(404);
      const create = await openDraft('create', '1.0.0', marker);
      expect(edited.revision).toBeGreaterThan(session.preset.employeeRevision);
      expect(
        await db`select employee_version_id,employee_revision
        from allrice_employee_authored_skill_drafts where id=${create.draftId}`,
      ).toEqual([
        {
          employee_version_id: newVersionId,
          employee_revision: edited.revision,
        },
      ]);
      expect(
        await db`select id from allrice_personal_skill_installations where name=${name}`,
      ).toEqual([]);
      expect((await create.confirm([randomUUID()])).status).toBe(404);
      const [installedSkill, concurrentReplay] = await Promise.all([
        create.confirm([employee.id], true),
        create.confirm([employee.id]),
      ]);
      expect(installedSkill.status).toBe(200);
      const first = await installedSkill.json();
      expect(first).toMatchObject({
        status: 'installed',
        skill: {
          source: { kind: 'employee_authored' },
          card: { version: '1.0.0' },
        },
      });
      expect(concurrentReplay.status).toBe(200);
      expect(await concurrentReplay.json()).toEqual(first);
      const duplicate = await create.confirm([employee.id]);
      expect(duplicate.status).toBe(200);
      expect(await duplicate.json()).toEqual(first);
      expect(await listPersonalSkills(context)).toEqual([
        expect.objectContaining({
          name,
          state: 'installed',
          id: first.skill.id,
        }),
      ]);
      const assertSkillVm = vi.fn(async () => {});
      const skillSource = source(
        context,
        {
          scopeId: randomUUID(),
          access: 'execute',
          identity: await requireEmployeePanelsAccess(context, selection),
          root: {
            nativeSessionId: SessionId(sessionId),
            rootOriginDigest: 'fixture-native-create-proof',
            rootBindingRef: 'fixture-owner-root',
          },
        },
        binding,
        { assertCurrentBinding: assertSkillVm },
        true,
      );
      const catalog = await skillSource?.read({ kind: 'list' }, signal);
      expect(catalog).toMatchObject({
        kind: 'catalog',
        entries: expect.arrayContaining([expect.objectContaining({ name })]),
      });
      expect(assertSkillVm).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ workspaceId: workspace }),
        binding,
        signal,
      );
      const listed =
        catalog?.kind === 'catalog'
          ? catalog.entries.find((entry) => entry.name === name)
          : undefined;
      if (!listed || !skillSource) throw Error('Missing authored Skill');
      assertSkillVm.mockClear();
      expect(
        await skillSource.read(
          { kind: 'body', name, revision: listed.revision },
          signal,
        ),
      ).toMatchObject({
        kind: 'body',
        content: expect.stringContaining(marker),
      });
      expect(assertSkillVm).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ workspaceId: workspace }),
        binding,
        signal,
        { shortRead: true },
      );
      expect(assertSkillVm).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ workspaceId: workspace }),
        binding,
        signal,
      );
      expect(assertSkillVm).toHaveBeenCalledTimes(2);
      const missingSkill = {
        name: 'skill',
        args: { name: 'missing-hf1-skill' },
      };
      let queuedAfterFailure: string | undefined;
      const recovered = await prompt(false, false, missingSkill, {
        moreCalls: [missingSkill, missingSkill],
        reply(messages) {
          expectSkillRepeatReminder(messages);
          return '已继续核对当前任务。';
        },
        async afterClaim() {
          const requestId = randomUUID();
          const ticket = await queue.enqueuePrompt(
            context,
            session,
            {
              requestId,
              input: {
                request: {
                  sessionId: session.nativeSessionId,
                  requestId,
                  mode: 'queue',
                  content: [
                    { type: 'text', text: '请按已授权的技能核对周报。' },
                  ],
                },
              },
            },
            signal,
          );
          queuedAfterFailure = ticket.id;
          expect(await queue.reserve(host)).toBeNull();
        },
      });
      expect(recovered.results).toEqual(
        Array.from({ length: 3 }, () => ({
          isError: true,
          text: expect.stringContaining('unknown or no longer available'),
        })),
      );
      expect(recovered.terminal.reason).toBe('completed');
      if (!queuedAfterFailure) throw Error('Missing queued A4 follow-up');
      reads.length = 0;
      const loadSkill = { name: 'skill', args: { name } };
      churnVmPermitDuringBody = true;
      const load = await prompt(false, false, loadSkill, {
        queuedTicketId: queuedAfterFailure,
        moreCalls: [loadSkill, loadSkill],
        reply(messages) {
          expectSkillRepeatReminder(messages);
          return '已按技能完成核对。';
        },
      });
      expect(committedVmPermits).toBe(1);
      expect(load.result, JSON.stringify(reads)).toMatchObject({
        isError: false,
        text: expect.stringContaining(marker),
      });
      expect(load.terminal.reason).toBe('completed');
      expect(load.results.slice(1)).toEqual([
        repeatedSkillResult,
        repeatedSkillResult,
      ]);
      const continued = await prompt(false, false, loadSkill, {
        moreCalls: [loadSkill, loadSkill, loadSkill, loadSkill],
        reply(messages) {
          expect(messages).toContainEqual(
            expect.objectContaining({
              role: 'tool',
              toolCallId: load.callId,
              isError: false,
              content: expect.arrayContaining([
                expect.objectContaining({
                  type: 'text',
                  text: expect.stringContaining(marker),
                }),
              ]),
            }),
          );
          return '已按上下文中的技能完成核对。';
        },
      });
      expect(continued.terminal.reason).toBe('completed');
      expect(continued.results).toEqual(
        Array.from({ length: 5 }, () => repeatedSkillResult),
      );
      // Seed a separate Skill so its body marker can only enter the model
      // transcript through the loader, rather than a draft authoring call.
      const privateBody = `授权内容 ${randomUUID()}`;
      const catalogMarker = `目录可见 ${randomUUID()}`;
      const catalogDerived = `目录派生 ${randomUUID()}`;
      const derived = `核对结论 ${randomUUID()}`;
      const egressName = 'history-disclosure-fixture';
      const { definition, originalText } = await parsePersonalSkill(
        Buffer.from(
          `---\nname: ${egressName}\ndescription: ${catalogMarker}\n---\n\n${privateBody}\n`,
        ),
      );
      const installationId = randomUUID(),
        versionId = randomUUID();
      const sourceReceipt = {
        kind: 'attachment',
        objectId: randomUUID(),
        fileName: 'SKILL.md',
        originalChecksum: skillBytesChecksum(originalText),
        byteLength: Buffer.byteLength(originalText),
      };
      await db.begin(async (tx) => {
        await tx`insert into allrice_personal_skill_installations(id,organization_id,owner_id,name,state,current_version_id)
          values(${installationId},${org},${user},${egressName},'installed',${versionId})`;
        await tx`insert into allrice_personal_skill_versions(id,organization_id,owner_id,installation_id,version,source,original_text,definition,definition_checksum)
          values(${versionId},${org},${user},${installationId},1,${tx.json(sourceReceipt)},${originalText},${tx.json(definition)},${runtimePolicyDigest(definition)})`;
        await tx`insert into allrice_personal_skill_bindings(organization_id,workspace_id,owner_id,instance_id,installation_id,enabled)
          values(${org},${workspace},${user},${employee.id},${installationId},true)`;
      });
      const catalogOnly = vi.fn((messages: unknown) => {
        const history = JSON.stringify(messages);
        expect(history).toContain(catalogMarker);
        expect(history).not.toContain(privateBody);
        return catalogDerived;
      });
      await prompt(false, false, undefined, { reply: catalogOnly });
      expect(catalogOnly).toHaveBeenCalledOnce();
      const privateLoad = await prompt(
        false,
        false,
        { name: 'skill', args: { name: egressName } },
        { reply: () => derived },
      );
      expect(privateLoad.result).toMatchObject({
        isError: false,
        text: expect.stringContaining(privateBody),
      });
      const stillAuthorized = vi.fn((messages: unknown) => {
        const history = JSON.stringify(messages);
        expect(history).toContain(privateBody);
        expect(history).toContain(derived);
        return '保留同一授权的上下文。';
      });
      await prompt(false, false, undefined, { reply: stillAuthorized });
      expect(stillAuthorized).toHaveBeenCalledOnce();
      await managePersonalSkill(context, {
        workspaceId: workspace,
        instanceId: employee.id,
        installationId,
        operation: 'disable',
        expectedRevision: 1,
        requestId: randomUUID(),
      });
      const afterRevoke = vi.fn((messages: unknown) => {
        const history = JSON.stringify(messages);
        expect(history).not.toContain(privateBody);
        expect(history).not.toContain(catalogMarker);
        expect(history).not.toContain(catalogDerived);
        expect(history).not.toContain(derived);
        expect(history).not.toContain(privateLoad.callId);
        expect(history).toContain('请继续核对当前任务。');
        return '已继续核对当前任务。';
      });
      await prompt(false, false, undefined, {
        prompt: '请继续核对当前任务。',
        reply: afterRevoke,
      });
      expect(afterRevoke).toHaveBeenCalledOnce();
      const readResource = {
        operation: 'read_resource',
        skillName: name,
        resourcePath: 'templates/check.txt',
        offset: null,
      };
      const resource = await submitSkill(readResource);
      const resourceStart = JSON.parse(resource.result!.text);
      expect(resourceStart).toMatchObject({
        kind: 'skill-resource',
        content: expect.stringContaining(marker),
        nextOffset: 16_384,
        resourcePin: expect.stringMatching(/^sha256:/),
      });
      for (const batches of [[], [1], [2], [1, 1], [15]]) {
        const memoryFact =
          batches.length === 1
            ? (
                {
                  1: '周报以北京时间统计',
                  2: '周报指标保留两位小数',
                } as Partial<Record<number, string>>
              )[batches[0]!]
            : undefined;
        const admitted: {
          requestId: string;
          text: string;
          messageId: string;
        }[] = [];
        const settled: Promise<'ended' | 'discarded'>[] = [];
        const declarationOrder: string[][] = [];
        const result = await prompt(
          false,
          false,
          { name: 'skill', args: { name } },
          {
            prompt: '读取周报核对技能，再使用其模板。',
            moreCalls: [
              { name: employeeSkillAuthorTool, args: readResource },
              ...(memoryFact
                ? [
                    {
                      name: 'mcp__allrice__memory_remember',
                      args: { action: 'remember', summary: memoryFact },
                    },
                  ]
                : []),
            ],
            modelTools: (names) => declarationOrder.push([...names]),
            async beforeReference(frames) {
              const count = batches[frames];
              if (!count) return;
              for (let index = 0; index < count; index++) {
                const requestId = randomUUID();
                const text = memoryFact
                  ? `请记住：${memoryFact}。核对编号 ${requestId}`
                  : '追加周报核对项 ' + requestId;
                const steer = await acceptSteer(requestId, [
                  { type: 'text', text },
                ]);
                settled.push(steer.settled);
                admitted.push({ requestId, text, messageId: steer.messageId });
              }
            },
            reply(messages) {
              for (const entry of admitted)
                expect(JSON.stringify(messages)).toContain(entry.text);
              return '已读取当前轮次要求的模板。';
            },
          },
        );
        expect(result.terminal.reason).toBe('completed');
        expect(result.results[1]).toMatchObject({
          isError: false,
          text: expect.stringContaining(marker),
        });
        expect(declarationOrder).toHaveLength(memoryFact ? 4 : 3);
        for (const names of declarationOrder)
          expect(names).toEqual(declarationOrder[0]);
        expect(await Promise.all(settled)).toEqual(admitted.map(() => 'ended'));
        const [evidence] = await db`
          select payload from allrice_run_events
          where run_id=${result.runId} and payload->>'source'='dsh-native-execution-evidence-v1'
            and payload->>'kind'='request'
          order by sequence desc limit 1`;
        const last = admitted.at(-1);
        expect(evidence?.payload).toMatchObject({
          contributingRequestIds: expect.arrayContaining(
            admitted.map(({ requestId }) => requestId),
          ),
          human:
            batches.at(-1) === 1
              ? {
                  kind: 'adopted-steering',
                  occurrence: { messageId: last?.messageId },
                }
              : { kind: 'ordinary-human-message' },
        });
        if (memoryFact) {
          const stored = await db`select summary from allrice_memories
            where instance_id=${employee.id} and summary=${memoryFact} and archived_at is null`;
          if (batches[0] === 1) {
            expect(result.results[2]).toMatchObject({ isError: false });
            expect(stored).toEqual([{ summary: memoryFact }]);
            const [write] = await db`select payload->'tool'->'human' as human
              from allrice_run_events where run_id=${result.runId}
                and payload->>'source'='dsh-native-execution-evidence-v1'
                and payload->>'kind'='memory-tool'`;
            expect(write?.human).toMatchObject({
              kind: 'adopted-steering',
              occurrence: {
                requestId: last?.requestId,
                messageId: last?.messageId,
              },
            });
          } else {
            expect(result.results[2]).toMatchObject({
              isError: true,
              text: expect.stringContaining('当前唯一已采用的真人纯文本'),
            });
            expect(stored).toEqual([]);
          }
        }
      }
      const resourceCatalog = (messages: unknown) =>
        z
          .array(z.object({ source: z.unknown() }))
          .parse(messages)
          .flatMap(({ source }) => {
            const catalog = z
              .object({
                kind: z.literal('skill-catalog'),
                entries: z.array(
                  z.object({ name: z.string(), description: z.string() }),
                ),
                allriceCatalogRevisions: z.array(z.string().nullable()),
              })
              .safeParse(source);
            if (!catalog.success) return [];
            const index = catalog.data.entries.findIndex(
              (entry) => entry.name === name,
            );
            return index < 0
              ? []
              : [
                  {
                    description: catalog.data.entries[index]!.description,
                    revision: catalog.data.allriceCatalogRevisions[index],
                  },
                ];
          });
      let previousResourcePin: string | null | undefined;
      const resourceKept = vi.fn((messages: unknown) => {
        expect(messages).toContainEqual(
          expect.objectContaining({
            role: 'tool',
            toolCallId: resource.callId,
          }),
        );
        const catalog = resourceCatalog(messages);
        expect(catalog).toEqual(
          expect.arrayContaining([
            {
              description: '核对周报关键数字。',
              revision: expect.stringMatching(/^sha256:/u),
            },
          ]),
        );
        previousResourcePin = catalog.at(-1)?.revision;
        return '继续使用已授权的同版本资源。';
      });
      await prompt(false, false, undefined, { reply: resourceKept });
      expect(resourceKept).toHaveBeenCalledOnce();
      const timeout = { reads: 0, closed: 0 };
      upgradeGrantTimeout = timeout;
      const upgrade = await openDraft(
        'update',
        '1.1.0',
        marker + ' upgraded',
      ).finally(() => {
        upgradeGrantTimeout = undefined;
      });
      expect(timeout).toEqual({ reads: 3, closed: 2 });
      const updatedSkill = await upgrade.confirm([]);
      expect(updatedSkill.status).toBe(200);
      expect(await updatedSkill.json()).toMatchObject({
        status: 'upgraded',
        skill: { id: first.skill.id, version: 2, card: { version: '1.1.0' } },
      });
      expect((await create.confirm([employee.id])).status).toBe(409);
      const resourceRetired = vi.fn((messages: unknown) => {
        expect(messages).not.toContainEqual(
          expect.objectContaining({
            role: 'tool',
            toolCallId: resource.callId,
          }),
        );
        const catalog = resourceCatalog(messages);
        expect(catalog).toEqual(
          expect.arrayContaining([
            {
              description: '核对周报关键数字。',
              revision: expect.stringMatching(/^sha256:/u),
            },
          ]),
        );
        expect(catalog.map(({ revision }) => revision)).not.toContain(
          previousResourcePin,
        );
        return '重新核对当前版本。';
      });
      await prompt(false, false, undefined, { reply: resourceRetired });
      expect(resourceRetired).toHaveBeenCalledOnce();
      const stale = await submitSkill({
        operation: 'read_resource',
        skillName: name,
        resourcePath: 'templates/check.txt',
        offset: resourceStart.nextOffset,
        resourcePin: resourceStart.resourcePin,
      });
      expect(stale.result?.isError).toBe(true);
      expect(JSON.parse(stale.result!.text.replace(/^Error: /, ''))).toEqual({
        kind: 'skill-resource-stale',
      });
      const final = await prompt(false, false, {
        name: 'skill',
        args: { name },
      });
      expect(final.result).toMatchObject({
        isError: false,
        text: expect.stringContaining(marker + ' upgraded'),
      });
      const missingPin = await submitSkill({
        operation: 'read_resource',
        skillName: name,
        resourcePath: 'templates/check.txt',
        offset: 40,
      });
      expect(missingPin.result?.isError).toBe(true);
      expect(
        JSON.parse(missingPin.result!.text.replace(/^Error: /, '')),
      ).toMatchObject({
        code: 'invalid_arguments',
        missingFields: ['resourcePin'],
      });
      const hidden = await openDraft(
        'update',
        '1.2.0',
        marker + ' user only',
        false,
      );
      expect((await hidden.confirm([])).status).toBe(200);
      const blocked = await submitSkill({
        operation: 'read_resource',
        skillName: name,
        resourcePath: 'templates/check.txt',
      });
      expect(blocked.result?.isError).toBe(true);
      const sibling = await createChatSession(
        context,
        {
          workspaceId: workspace,
          employeeInstanceId: employee.id,
          title: 'Team preference in a second conversation',
        },
        { executionGeneration: '4.0' },
      );
      const nativeSibling = await fixture.owner.createRootFor(
        context,
        {},
        signal,
      );
      if (!nativeSibling.ok) throw Error('Missing second native root');
      const siblingId = nativeSibling.value.sessionId;
      expect(
        await fixtureControl(
          'fixture-session-workspace',
          { id: siblingId },
          signal,
        ),
      ).toBe(nativeWorkspaceId);
      const currentEmployee = await requireEmployeePanelsAccess(context, {
        workspaceId: workspace,
        employeeInstanceId: employee.id,
      });
      const currentPreset = {
        employeeRevision: currentEmployee.employeeRevision,
        employeeVersionId: currentEmployee.employeeVersionId,
        agentPreset: dEntryEmployeeAgentPresetId(
          employee.id,
          currentEmployee.employeeRevision,
          currentEmployee.employeeVersionId,
        ),
      };
      const siblingRoot = await db.begin(async (tx) => {
        const address = { ...exact, threadId: sibling.id };
        await claimDEntryEmployeeSessionRoot(tx, address, {
          ...currentPreset,
          instructions: 'Second Team conversation fixture',
        });
        return pinDEntryEmployeeSession(tx, {
          ...address,
          nativeSessionId: siblingId,
          parentNativeSessionId: null,
          preset: currentPreset,
        });
      });
      rootsBySession.set(siblingId, siblingRoot);
      await expect(teamControl(undefined, siblingId)).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      await changeTeamTaskPlugin(
        context,
        currentEmployee,
        {
          operation: 'configure',
          revision: revokedTeam!.revision,
          employeeChanges: [{ employeeId: employee.id, enabled: true }],
        },
        signal,
        db,
      );
      const fresh = await teamControl();
      expect(fresh).toMatchObject({ enabled: false, revision: 1 });
      const freshSibling = await teamControl(undefined, siblingId);
      expect(freshSibling).toEqual({ ...fresh, revision: 0 });
      const switchedOn = await teamControl({ ...fresh, enabled: true });
      expect(await teamControl(undefined, siblingId)).toEqual(freshSibling);
      await expect(teamControl({ ...fresh, enabled: false })).rejects.toThrow();
      const siblingOn = await teamControl(
        { ...freshSibling, enabled: true },
        siblingId,
      );
      const switchedOff = await teamControl(
        { ...siblingOn, enabled: false },
        siblingId,
      );
      expect(switchedOff).toMatchObject({ enabled: false, revision: 2 });
      expect(await teamControl()).toEqual(switchedOn);
      expect(
        await teamControl(undefined, receiver.root.nativeSessionId),
      ).toMatchObject({
        enabled: true,
        revision: 1,
      });
      await db.begin(async (tx) => {
        await lockTeamTaskEmployee(tx, session, true);
        expect(
          await db.begin((read) => lockTeamTaskEmployee(read, siblingRoot)),
        ).toBe(false);
        expect(
          await db.begin((read) => lockTeamTaskEmployee(read, receiver.root)),
        ).toBe(true);
      });
      if (process.env.ALLRICE_RUN_TEAM_TOGGLE_PROFILE === '1') {
        let current = switchedOff;
        for (const reverseDelayMs of [0, 150]) {
          for (let iteration = 0; iteration < 10; iteration++) {
            const enabled = !current.enabled;
            const sample: ToggleProfile = {
              id: siblingId,
              reverseDelayMs,
              started: performance.now(),
              reverse: [],
              exactRootMs: [],
            };
            toggleProfile = sample;
            try {
              const result = await teamControl(
                { ...current, enabled },
                siblingId,
              );
              const elapsedMs = performance.now() - sample.started;
              const { reverse, guestMs, exactRootMs } = toggleProfile;
              expect(result.enabled).toBe(enabled);
              expect(result.revision).toBe(current.revision + 1);
              current = result;
              console.info(
                'TEAM-TOGGLE-PROFILE ' +
                  JSON.stringify({
                    enabled,
                    reverseDelayMs,
                    elapsedMs,
                    reverse,
                    guestMs,
                    exactRootMs,
                  }),
              );
            } finally {
              toggleProfile = undefined;
            }
          }
        }
      }
      const peerId = receiver.root.nativeSessionId;
      const beforePeer = await teamControl(undefined, peerId);
      const beforeLead = await teamControl(undefined, siblingId);
      const [lead, peer] = await Promise.all([
        teamControl({ ...beforeLead, enabled: true }, siblingId),
        teamControl({ ...beforePeer, enabled: false }, peerId),
      ]);
      expect(lead).toEqual({
        ...beforeLead,
        enabled: true,
        revision: beforeLead.revision + 1,
      });
      expect(peer).toEqual({
        ...beforePeer,
        enabled: false,
        revision: beforePeer.revision + 1,
      });
      const readback = await teamControl(
        undefined,
        siblingId,
        lead.grantEpoch,
        async () => {
          // The model admission fence in a second root can join a readback.
          expect(
            await db.begin((tx) => lockTeamTaskEmployee(tx, siblingRoot)),
          ).toBe(true);
        },
      );
      expect(readback).toEqual(lead);
      expect(await teamControl(undefined, peerId, peer.grantEpoch)).toEqual(
        peer,
      );
      await expect(
        teamControl(undefined, peerId, lead.grantEpoch),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await db`insert into allrice_audit_events
        (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason)
        values (${siblingRoot.organizationId},${siblingRoot.workspaceId},${siblingRoot.personId},
          'session.brand_media.prepare','chat_session',${siblingRoot.threadId},'recorded','fixture')`;
      // Even the correct employee grant and revision cannot target this root.
      await expect(
        teamControl({ ...lead, enabled: false }, siblingId),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await expect(
        teamControl(undefined, siblingId, lead.grantEpoch),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      expect(await teamControl()).toEqual(switchedOn);
      expect(fixture.child.pid).toBe(originalPid);
      expect(fixture.child.exitCode).toBeNull();
      await fixture.owner.close();
    } catch (error) {
      failures.push(error);
    } finally {
      for (const release of cleanup.reverse())
        await release().catch((error: unknown) => failures.push(error));
      for (const root of roots)
        await rm(root, { recursive: true, force: true }).catch(
          (error: unknown) => failures.push(error),
        );
      getDb.mockRestore();
      warnings.mockRestore();
      seal.mockRestore();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await closeDEntryAuthorityFeeds().catch((error: unknown) =>
        failures.push(error),
      );
      await isolated.close().catch((error: unknown) => failures.push(error));
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length)
      throw new AggregateError(failures, 'Market Skill test failed');
  },
);
