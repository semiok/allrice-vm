import { randomBytes, randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import {
  createDshGatewayProvider,
  MODEL_GATEWAY_CONTRACT_VERSION,
  ModelGatewayError,
  type ModelCallBinding,
} from '@allrice/model-gateway';
import { TYPERT_REMOTE as Native } from '@deepseek-ai/dsh-api-session-controller/remote';
import { SessionId } from '@deepseek-ai/dsh-session';
import { createFileArchive } from '@allrice/file-archives';
import {
  PersonalSkillConfirmResponseSchema,
  PersonalSkillPreviewResponseSchema,
  type RequestContext,
} from '@allrice/contracts';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import * as client from '../../../../packages/database/src/core/client.ts';
import { traceMemory } from '../../../../packages/database/src/memory-performance.fixture.ts';
import {
  readLockedDEntryNativeRootPin,
  syncDEntryNativeRootArchive,
} from '../../../../packages/database/src/d-entry-native-root.ts';
import { dEntryReleasePolicyKey } from '../../../../packages/database/src/d-entry-release-policy.ts';
import { createNativeEmployeeMemoryHost } from '../../../../packages/database/src/employee-memory-runtime.ts';
import {
  changeEmployeeInstanceLifecycle,
  createEmployeeInstance,
  ensureGeneralEmployeeInstance,
} from '../../../../packages/database/src/employees/employee-instances.ts';
import {
  authenticateSession,
  createSession,
} from '../../../../packages/database/src/identity.ts';
import { createRunAuthorityFixture } from '../../../../packages/database/src/run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import { closeDEntryAuthorityFeeds } from '../../../../packages/database/src/d-entry-authority.ts';
import { manageVocationalSkill } from '../../../../packages/database/src/employees/personal-skills.ts';
import { requireEmployeePanelsAccess } from '../../../../packages/database/src/employee-panels-access.ts';
import * as buildIdentity from '../../../../packages/database/src/service-build-identity.ts';
import { lockEmployeeMemoryOrder } from '../../../../packages/database/src/employee-memory-management.ts';
import { listPersonalEmployeeMemories } from '../../../../packages/database/src/employee-memory-management.ts';
import { clearEmployeeMemory } from '../../../../packages/database/src/employee-memory-clear.ts';
import { checkMemoryReceipt } from '../../../../packages/database/src/employee-memory-receipt.ts';
import { insertEmployeeMemoryPair } from '../../../../packages/database/src/workspace/employee-memory-mutation.ts';
import { memoryPairDigest } from '../../../../packages/database/src/workspace/employee-memory-primitives.ts';
import {
  correctManagedEmployeeMemory,
  createChatSession,
  deleteManagedEmployeeMemory,
} from '../../../../packages/database/src/workspace/service.ts';
import {
  listen,
  closeServer,
  gatewayFixture,
} from '../../../../packages/model-gateway/src/gateway.fixture.js';
import { responsesFixture } from '../../../../packages/model-gateway/src/revision.fixture.js';
import { createProductionCodexRuntime } from '../person-vm/production-codex-runtime.js';
import { createTurnMemoryContext } from '../person-vm/native-model-turn/memory-context.js';
import type {
  NativeTurnCall,
  PromptOwner,
  ToolReceipts,
} from '../person-vm/native-model-turn/types.js';
import {
  bindNativeMemoryExecutionRef,
  nativeAdoptedTextProofVersion,
  recordNativeExecutionRequest,
  recordNativeMemoryToolCall,
} from '../person-vm/production-native-execution-evidence.js';
import {
  createProductionNativeMemorySource,
  executeProductionNativeMemoryTool,
  selectNativeMemoryConfiguration,
  type MemoryHostPublication,
  type MemoryRootObservation,
} from '../person-vm/production-native-memory.js';
import { setupNativeWebFixture } from './owner.native.fixture.js';
import {
  deferredPromptFact,
  waitForPromptFact,
  type NativeMemoryToolResult,
} from './prompt-observation.js';

const cli = process.env.ALLRICE_NATIVE_WEB_TEST_CLI;
const recallCode = 'QA-MEMORY-WILLOW-61';
const updatedRecallCode = 'QA-MEMORY-MAPLE-62';
const casualPrompt = '今天 btc 大跌，我惨了';
const candidate = {
  action: 'remember',
  summary: 'This is a confirmed acceptance note.',
  details: `Recall code: ${recallCode}\nThis is a confirmed acceptance note.`,
};
const confirmed = {
  summary: 'Previously confirmed for this employee',
  details: 'unique authorized memory body',
};
const tools = [
  {
    id: 'memory_read',
    args: { number: 1 },
  },
  {
    id: 'memory_remember',
    args: candidate,
  },
] as const;
const build = {
  sourceSha: 'a'.repeat(40),
  sourceTree: 'b'.repeat(40),
  manifestDigest: 'sha256:' + 'c'.repeat(64),
  webBuildId: 'isolated-memory-build',
};

const nativeMemory = it.skipIf(
  !cli ||
    process.env.NATIVE_MEMORY_POSTGRES !== '1' ||
    process.env.ALLRICE_RUN_DB_INTEGRATION !== '1',
);
nativeMemory.each(['host unknown', 'lost reply'] as const)(
  'commits both sealed rc.2 tool occurrences, fences retries after %s and denies revoked or mismatched evidence',
  { tags: ['manual:NATIVE_MEMORY_POSTGRES'], timeout: 60_000 },
  async (delivery) => {
    const { db, close, storageRoot } = await createRuntimeFixtureDatabase({
      ownSchemaOnly: true,
    });
    const database = vi.spyOn(client, 'getDatabase').mockReturnValue(db);
    const sealWorker = () =>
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
    let seal = sealWorker();
    const roots: string[] = [];
    const cleanup: (() => Promise<void>)[] = [];
    const failures: unknown[] = [];
    try {
      const f = await createRunAuthorityFixture(db, {
        configure: false,
        executionGeneration: '4.0',
      });
      const login = await createSession(f.user);
      const authenticated = await authenticateSession(login.token, {
        organizationId: f.org,
        workspaceId: f.workspace,
      });
      if (!authenticated) throw Error('Isolated owner did not authenticate');
      const context = authenticated;
      await db`insert into allrice_settings(scope_type,key,value) values('system',${dEntryReleasePolicyKey},${db.json({ revision: randomUUID(), defaultGeneration: '3.x', selections: [] })})`;
      // Create two independent employee records before opting the existing
      // member into 4.0, which restricts new employee creation.
      const employee = await createEmployeeInstance(context, {
        workspaceId: f.workspace,
        assignmentId: f.assignment,
        requestId: randomUUID(),
        profile: { name: 'Original memory employee' },
      });
      const peer = {
        employee: randomUUID(),
        assignment: randomUUID(),
        version: randomUUID(),
      };
      await db.begin(async (tx) => {
        await tx`insert into allrice_employees(id,organization_id,workspace_id,employee_key,name)
          values(${peer.employee},${f.org},${f.workspace},'memory-scope-peer','Peer employee')`;
        await tx`insert into allrice_employee_versions(id,organization_id,workspace_id,employee_id,version,name,model,system_prompt,capabilities,config_checksum,manifest,provider_snapshot)
          select ${peer.version},organization_id,workspace_id,${peer.employee},version,name,model,system_prompt,capabilities,config_checksum,manifest,provider_snapshot
          from allrice_employee_versions where id=${f.version}`;
        await tx`insert into allrice_employee_assignments(id,organization_id,workspace_id,employee_id,employee_version_id,user_id,is_default)
          values(${peer.assignment},${f.org},${f.workspace},${peer.employee},${peer.version},${f.user},false)`;
        await ensureGeneralEmployeeInstance(tx, peer.assignment);
      });
      const primary = await createChatSession(
        context,
        {
          workspaceId: f.workspace,
          employeeInstanceId: employee.id,
          title: 'Original native memory thread',
        },
        { executionGeneration: '4.0' },
      );
      const identity = {
        organizationId: f.org,
        workspaceId: f.workspace,
        personId: f.user,
        employeeInstanceId: employee.id,
        employeeRevision: employee.revision,
        employeeVersionId: f.version,
        threadId: primary.id,
      };
      const target = (nativeRequestRef: string) => ({
        workspaceId: f.workspace,
        employeeInstanceId: employee.id,
        threadId: primary.id,
        nativeRequestRef,
      });
      await db.begin(async (tx) => {
        const release = {
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: [{ organizationId: f.org, personId: f.user }],
        };
        await tx`update allrice_settings set value=${tx.json(release)} where scope_type='system' and key=${dEntryReleasePolicyKey}`;
        await insertEmployeeMemoryPair(
          tx,
          context,
          {
            organizationId: f.org,
            workspaceId: f.workspace,
            ownerId: f.user,
            instanceId: employee.id,
            employeeId: f.employee,
          },
          confirmed,
          {
            sourceType: 'user',
            sourceId: null,
            sourceLabel: 'fixture owner confirmed',
            trust: 'user_confirmed',
            lifecycleState: 'durable',
            confidence: 1,
            memoryClass: 'work_note',
          },
        );
      });
      const signal = AbortSignal.timeout(52_000);
      const skillName = 'doc-coauthoring';
      const toolText = 'Office workflow marker MET-308';
      if (delivery === 'host unknown') {
        const [namespace] = await db<
          { schema: string }[]
        >`select current_schema() schema`;
        const isolatedURL = new URL(process.env.ALLRICE_TEST_DATABASE_URL!);
        isolatedURL.searchParams.set(
          'options',
          `-csearch_path=${namespace!.schema}`,
        );
        vi.stubEnv('DATABASE_URL', isolatedURL.toString());
        vi.stubEnv('ALLRICE_STORAGE_ROOT', storageRoot);
        vi.stubEnv('ALLRICE_STORAGE_SIGNING_SECRET', randomUUID());
        const selection = {
          workspaceId: f.workspace,
          employeeInstanceId: employee.id,
          threadId: primary.id,
        };
        const verify = async (
          candidate: RequestContext,
          tx: Parameters<Parameters<typeof manageVocationalSkill>[2]>[1],
        ) => {
          await requireEmployeePanelsAccess(candidate, selection, tx, {
            activeThread: true,
          });
        };
        const bytes = await createFileArchive([
          {
            path: 'SKILL.md',
            bytes: Buffer.from(
              `---\nname: ${skillName}\ndescription: Prepare a report.\n---\n\n${toolText}\n`,
            ),
          },
        ]);
        const previewModule =
          '../../../../apps/web/lib/skills/personal-skill-preview.ts';
        const confirmModule =
          '../../../../apps/web/lib/skills/personal-skill-confirm.ts';
        const { previewPersonalSkillSource } = await import(previewModule);
        const { confirmPersonalSkillSource } = await import(confirmModule);
        const preview = PersonalSkillPreviewResponseSchema.parse(
          await previewPersonalSkillSource(
            context,
            employee.id,
            {
              workspaceId: f.workspace,
              target: { operation: 'install' },
              source: { kind: 'zip', fileName: 'memory-fixture.zip' },
            },
            bytes,
            signal,
          ),
        );
        const { skill } = PersonalSkillConfirmResponseSchema.parse(
          await confirmPersonalSkillSource(
            context,
            employee.id,
            {
              workspaceId: f.workspace,
              requestId: randomUUID(),
              previewId: preview.previewId,
              digest: preview.digest,
            },
            signal,
            (
              candidate: RequestContext,
              target: string,
              tx: Parameters<typeof verify>[1],
            ) => {
              expect(target).toBe(employee.id);
              return verify(candidate, tx);
            },
            { vocational: true },
          ),
        );
        await manageVocationalSkill(
          context,
          {
            workspaceId: f.workspace,
            installationId: skill.id,
            expectedRevision: skill.revision,
            instanceId: employee.id,
            requestId: randomUUID(),
            operation: 'enable',
          },
          verify,
        );
      }
      // Next.js imports belong to the Web project's bundler typecheck.
      const fixture = '../../../web/test/native-memory-receipt-http.fixture.ts';
      const {
        startReceiptServer,
      }: {
        startReceiptServer(): Promise<{
          check(
            session: typeof login,
            organizationId: string,
            workspaceId: string,
            instanceId: string,
            reference: string,
          ): Promise<{ status: number; body: unknown }>;
          close(): Promise<void>;
        }>;
      } = await import(fixture);
      const http = await startReceiptServer();
      cleanup.push(http.close);
      async function webReceipt(
        reference: string,
        instanceId = employee.id,
        session = login,
      ) {
        seal.mockRestore();
        try {
          return await http.check(
            session,
            f.org,
            f.workspace,
            instanceId,
            reference,
          );
        } finally {
          seal = sealWorker();
        }
      }
      const unknown = { status: 200, body: { status: 'unknown' } };
      const host = createNativeEmployeeMemoryHost();
      // Queue a real writer followed by the Web reader on the same serial
      // point. Both have already preflighted the absent operation. No sleeps
      // or synthetic event/operation rows determine the outcome.
      async function raceReceipt(
        ref: string,
        ...request: Parameters<typeof host.remember>
      ) {
        let writing: ReturnType<typeof host.remember> | undefined;
        let reading: ReturnType<typeof webReceipt> | undefined;
        try {
          await db.begin(async (tx) => {
            await lockEmployeeMemoryOrder(tx, {
              organizationId: f.org,
              workspaceId: f.workspace,
              ownerId: f.user,
              instanceId: employee.id,
              employeeId: f.employee,
            });
            const waiting = (n: number) =>
              vi.waitFor(
                async () => {
                  const [row] = await tx<{ count: number }[]>`
                select count(*)::int as count from pg_locks blocker join pg_locks waiter
                  using (locktype, database, classid, objid, objsubid)
                where blocker.pid=pg_backend_pid() and blocker.locktype='advisory'
                  and blocker.granted and not waiter.granted`;
                  expect(row?.count).toBe(n);
                },
                { timeout: 2500, interval: 20 },
              );
            writing = host.remember(...request);
            void writing.catch(() => {});
            await waiting(1);
            reading = webReceipt(ref);
            void reading.catch(() => {});
            await waiting(2);
          });
          expect(await reading).toEqual({
            status: 200,
            body: { status: 'applied', current: true },
          });
          return await writing!;
        } finally {
          await Promise.allSettled([writing, reading]);
        }
      }
      const publication: MemoryHostPublication = host;
      const selected = selectNativeMemoryConfiguration(
        createProductionNativeMemorySource(),
        build,
      );
      const modelName = 'gpt-6.2-sol';
      const capability = randomBytes(32).toString('base64url');
      const nativePromptId = randomUUID();
      const run = {
        runId: randomUUID(),
        organizationId: f.org,
        workspaceId: f.workspace,
        ownerId: f.user,
      };
      const references = new Map<string, boolean>();
      const error = deferredPromptFact<never>();
      void error.promise.catch(() => {});
      const results = deferredPromptFact<void>();
      const delivered = new Map<string, { id: string; value: unknown }>();
      const rememberCallId = randomUUID();
      const retryCallId = randomUUID();
      const modelReferences: (string | undefined)[][] = [];
      const callbackInputs = new Map<
        string,
        Parameters<MemoryHostPublication['call']>[1]
      >();
      const attempts = new Map<
        string,
        {
          receipt: NonNullable<
            Awaited<ReturnType<typeof recordNativeExecutionRequest>>
          >;
          runId: string;
          threadId: string;
        }
      >();
      let rootInput: MemoryRootObservation | undefined;
      let indexDocument: string | undefined;
      let assistantCalls = 0;
      let recallBrandGrantReads = 0;
      type ScriptedCall = { name: string; args: Record<string, unknown> };
      type Script = {
        batches: ScriptedCall[][];
        position: number;
        results: NativeMemoryToolResult[];
        documents: string[];
        inputs: string[];
        dropNextRememberReply?: boolean;
        lostReference?: string;
      };
      let script: Script | undefined;

      const recall: {
        binding?: ModelCallBinding;
        memory?: Extract<MemoryRootObservation, { mode: 'restore' }>;
        forward?(body: Buffer, response: ServerResponse): Promise<void>;
        current?: {
          threadId: string;
          sessionId: SessionId;
          runId: string;
          requestId: string;
          rootOriginDigest: string;
          turn: ReturnType<typeof deferredPromptFact<number>>;
        };
      } = {};

      async function sealRequest() {
        const recalled = recall.current;
        const first = recalled ? !recall.memory : attempts.size === 0;
        const selectedThread = recalled?.threadId ?? primary.id;
        const selectedRoot = recalled?.sessionId ?? nativeSessionId;
        const selectedRun = recalled ? { ...run, runId: recalled.runId } : run;
        const selectedRequest = recalled?.requestId ?? nativePromptId;
        const rootOriginDigest =
          recalled?.rootOriginDigest ?? nativePin.rootOriginDigest;
        const native = await owner.readNativeAttemptFor(
          context,
          { kind: 'session', sessionId: selectedRoot },
          signal,
        );
        const observation = native?.observation;
        if (
          !native ||
          !observation?.human ||
          !observation.request ||
          !owner.modelAdapterId
        )
          throw Error('The actual adopted native request is unavailable');
        expect(observation.proofState).toBe('adopted');
        expect(observation.firstMemoryAttempt).toBe(first);
        expect(observation.memoryToolVersions).toEqual(selected.toolVersions);
        const vm = owner.binding;
        const step: ModelCallBinding = {
          execution: { runId: selectedRun.runId, executionId: randomUUID() },
          context,
          vm,
          employeeInstanceId: employee.id,
          employeeRelease: f.version,
          allriceThreadRef: selectedThread,
          native: {
            instanceId: owner.nativeInstanceId,
            profile: owner.modelAdapterId,
            sessionId: selectedRoot,
            rootSessionId: selectedRoot,
            parentSessionId: null,
            callId: randomUUID(),
            attemptKind: 'assistant',
            attemptId: native.id,
            attemptCursor: native.cursor,
            attemptTurn: native.turn!,
          },
          executionGeneration: '4.0',
          gatewayRelease: build.manifestDigest,
          provider: 'openai-codex',
          model: modelName,
        };
        const model = observation.request,
          human = observation.human;
        const receipt = await db.begin(async (tx) => {
          const executionSpec = {
            source: 'dsh-native-prompt',
            generation: '4.0',
            loginSessionId: login.id,
            threadId: selectedThread,
            employeeInstanceId: employee.id,
            employeeRelease: f.version,
            nativeRequestId: selectedRequest,
            rootSessionId: selectedRoot,
            adapterId: step.native.profile,
            vmId: vm.vmId,
            personId: f.user,
          };
          if (first)
            await tx`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec)
                values (${selectedRun.runId},${f.org},${f.workspace},${f.user},'running',${tx.json(executionSpec)})`;
          await tx`select id from allrice_runs where id=${selectedRun.runId} for update`;
          await tx`insert into allrice_run_events(id,run_id,organization_id,workspace_id,sequence,event_type,payload)
          values (${step.execution.executionId},${selectedRun.runId},${f.org},${f.workspace},
            (select coalesce(max(sequence),-1)+1 from allrice_run_events where run_id=${selectedRun.runId}),
            'step.started',${tx.json({
              source: 'dsh-native-attempt',
              kind: 'assistant',
              sessionId: selectedRoot,
              parentSessionId: null,
              profile: step.native.profile,
              nativeInstanceId: step.native.instanceId,
              vmInstanceId: vm.instanceId,
              leaseEpoch: vm.leaseEpoch,
              cursor: native.cursor,
              turn: native.turn,
              attemptId: native.id,
              contributingRequestIds: native.promptIds,
            })})`;
          return recordNativeExecutionRequest(
            tx,
            selectedRun,
            step,
            {
              originalRequestId: selectedRequest,
              human,
              rootOriginRef: rootOriginDigest,
              rootSessionRef: selectedRoot,
              nativeOwnerRef: step.native.instanceId,
              nativeProfileRef: step.native.profile,
              applicationBuild: build,
              moduleConfigRevisionRef: selected.moduleConfigRevisionRef,
              adoptedModelConfiguration: model,
              employeeInstanceId: employee.id,
              employeeRelease: f.version,
              employeeRevision: identity.employeeRevision,
              threadId: selectedThread,
              vm,
            },
            native.promptIds,
            false,
          );
        });
        if (!receipt) throw Error('Workflow evidence was not committed');
        expect(receipt.firstIssue).toBe(first);
        attempts.set(native.id, {
          receipt,
          runId: selectedRun.runId,
          threadId: selectedThread,
        });
        if (recalled) recall.binding = step;
        if (!first) {
          if (recalled) return;
          if (!rootInput) throw Error('No original root input');
          await expect(
            publication.root(
              context,
              { ...rootInput, mode: 'restore' },
              signal,
            ),
          ).resolves.toEqual({
            executionRef: selectedRun.runId,
            memoryIndexDocument: indexDocument,
          });
          return;
        }
        const input = {
          mode: 'issue' as const,
          nativeRequestRef: step.execution.executionId,
          runId: selectedRun.runId,
          workspaceId: f.workspace,
          employeeInstanceId: employee.id,
          threadId: selectedThread,
          originalPromptRequestId: selectedRequest,
          originalTurn: human.occurrence.turn,
          rootNativeSessionRef: selectedRoot,
          nativeOwnerRef: step.native.instanceId,
          nativeProfileRef: step.native.profile,
          moduleConfigRevisionRef: selected.moduleConfigRevisionRef,
          vm,
        };
        if (recalled) {
          const issued = await publication.root(context, input, signal);
          if (!script) {
            expect(issued.memoryIndexDocument).toContain(candidate.summary);
            expect(issued.memoryIndexDocument).not.toContain(candidate.details);
          }
          expect(
            await bindNativeMemoryExecutionRef(
              receipt,
              issued.executionRef,
              signal,
            ),
          ).toBe(true);
          recall.memory = { ...input, mode: 'restore' };
          recalled.turn.resolve(human.occurrence.turn);
          return;
        }
        rootInput = input;
        const firstStep = rootInput.nativeRequestRef;
        const restore = { ...rootInput, mode: 'restore' as const };
        await expect(
          publication.root(context, restore, signal),
        ).rejects.toMatchObject({ code: 'MEMORY_CONTEXT_UNAVAILABLE' });
        await expect(
          publication.root(
            context,
            { ...rootInput, nativeRequestRef: randomUUID() },
            signal,
          ),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
        const trace = await traceMemory(db);
        const issued = await trace
          .measure('rc2-issue', 1, () =>
            publication.root(context, input, signal),
          )
          .finally(() => trace.close());
        expect(firstStep).toBe(receipt.origin.originalExecutionId);
        indexDocument = issued.memoryIndexDocument;
        expect(indexDocument).toContain(
          `[1] ${confirmed.summary}\n  说明: ${confirmed.details}`,
        );
        expect(
          await bindNativeMemoryExecutionRef(
            receipt,
            issued.executionRef,
            signal,
          ),
        ).toBe(true);
        expect(await publication.root(context, restore, signal)).toEqual(
          issued,
        );
        const [route] = await db<
          { connectionId: string; slot: 1 | 2; revision: string }[]
        >`
          select c.id as "connectionId",s.slot,extract(epoch from s.updated_at)::text
          as revision from allrice_model_connections c
          join allrice_model_providers p on p.id=c.provider_id
          cross join allrice_codex_subscriptions s
          where p.provider_key='codex' and c.credential_reference='deployment:codex-default'
            and c.scope='platform' and c.status='ready' and s.enabled`;
        if (!route) throw Error('Missing isolated ready Codex route');
        const dispatch = vi.fn();
        const send = () =>
          host.dispatchRoot(context, restore, signal, route, dispatch);
        await send();
        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(dispatch.mock.calls[0]?.[0]).toEqual(issued);
        expect(typeof dispatch.mock.calls[0]?.[1]).toBe('function');
        dispatch.mockClear();
        const held = deferredPromptFact<number>();
        const release = deferredPromptFact<void>();
        const blocker = db.begin(async (tx) => {
          await tx`select id from allrice_employee_memory_contexts where budget_ref=${run.runId} for update`;
          const [connection] = await tx<
            { pid: number }[]
          >`select pg_backend_pid() as pid`;
          held.resolve(connection!.pid);
          await release.promise;
        });
        try {
          const pid = await held.promise;
          const sending = send();
          const rejected = expect(sending).rejects.toMatchObject({
            code: 'authorization_denied',
          });
          try {
            await vi.waitFor(
              async () => {
                const [row] = await db<{ waiting: boolean }[]>`
                select exists(select 1 from pg_stat_activity a where a.pid <> ${pid}
                and ${pid}=any(pg_blocking_pids(a.pid))) as waiting`;
                expect(row?.waiting).toBe(true);
              },
              { timeout: 5_000 },
            );
            await db`update allrice_model_connections set status='disabled' where id=${route.connectionId}`;
          } finally {
            release.resolve();
            await rejected;
          }
          expect(dispatch).not.toHaveBeenCalled();
        } finally {
          release.resolve();
          await blocker;
          await db`update allrice_model_connections set status='ready' where id=${route.connectionId}`;
        }
        await send();
        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(dispatch.mock.calls[0]?.[0]).toEqual(issued);
        expect(typeof dispatch.mock.calls[0]?.[1]).toBe('function');
      }

      const canceled = Error('Canceled after the real candidate commit');
      let postCommitFailure: unknown;
      async function commitWithoutDelivery(ref: string, input: unknown) {
        const abort = new AbortController();
        const createDedicated = client.createDedicatedDatabase;
        vi.spyOn(client, 'createDedicatedDatabase').mockImplementationOnce(
          (db) => {
            const dedicated = createDedicated(db);
            return new Proxy(dedicated, {
              get(handle, key, receiver) {
                if (key !== 'reserve')
                  return Reflect.get(handle, key, receiver);
                return async () => {
                  const session = await dedicated.reserve();
                  return new Proxy(session, {
                    apply(handle, receiver, args) {
                      const query: unknown = Reflect.apply(
                        handle,
                        receiver,
                        args,
                      );
                      if (!(
                        Array.isArray(args[0]) &&
                        args[0].join('').trim() === 'commit'
                      ))
                        return query;
                      return Promise.resolve(query).then(() =>
                        abort.abort(canceled),
                      );
                    },
                  });
                };
              },
            });
          },
        );
        try {
          return await host.remember(context, target(ref), input, abort.signal);
        } catch (cause) {
          postCommitFailure = cause;
          throw cause;
        }
      }

      const humanText =
        'Remember the isolated acceptance note.\n' + candidate.details;
      const server = createServer((request, response) => {
        void (async () => {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          if (request.headers.authorization !== 'Bearer ' + capability)
            throw Error('Fixture capability mismatch');
          if (request.url === '/v1/account-control') {
            const {
              args: { id },
            } = z
              .object({
                command: z.literal('read-brand-media-grant'),
                args: z.object({ id: z.string() }),
              })
              .parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            const grant = !!recall.current && id === recall.current.sessionId;
            if (grant) recallBrandGrantReads++;
            response.writeHead(200, { 'content-type': 'application/json' }).end(
              JSON.stringify({
                grant: grant ? 'sha256:' + '4'.repeat(64) : null,
              }),
            );
            return;
          }
          if (
            request.url === '/v1/reference' ||
            request.url === '/v1/reference/session-title'
          ) {
            const title = request.url.endsWith('/session-title');
            if (!title && (assistantCalls < 2 || recall.current))
              await sealRequest();
            if (!title && assistantCalls === 2) {
              const attempt = await owner.readNativeAttemptFor(
                context,
                { kind: 'session', sessionId: nativeSessionId },
                signal,
              );
              expect(attempt?.observation?.proofState).toBe('adopted');
            }
            const reference = randomBytes(32).toString('base64url');
            references.set(reference, title);
            response
              .writeHead(200, { 'content-type': 'application/json' })
              .end(JSON.stringify({ reference }));
            return;
          }
          const title = references.get(
            String(request.headers['x-allrice-model-call-reference']),
          );
          if (request.url !== '/v1/stream' || title === undefined)
            throw Error('Unknown test model request');
          if (!title) assistantCalls++;
          if (!title && script) {
            if (!recall.memory)
              throw Error(
                'The scripted attempt must issue memory before starting',
              );
            await host.dispatchRoot(
              context,
              recall.memory,
              signal,
              undefined,
              ({ memoryIndexDocument }) => {
                script!.documents.push(memoryIndexDocument);
              },
            );
            script.inputs.push(Buffer.concat(chunks).toString('utf8'));
            const calls = script.batches[script.position++] ?? [];
            const frames = calls.length
              ? calls.map(({ name, args }, index) => ({
                  type: 'tool-call-delta',
                  index,
                  id: randomUUID(),
                  name,
                  argumentsDelta: JSON.stringify(args),
                }))
              : [
                  {
                    type: 'text-delta',
                    index: 0,
                    text: 'Memory regression fixture completed.',
                  },
                ];
            response
              .writeHead(200, { 'content-type': 'application/x-ndjson' })
              .end(
                [
                  ...frames,
                  {
                    type: 'usage',
                    usage: {
                      inputTokens: 15,
                      outputTokens: 5,
                      cacheReadTokens: 0,
                      totalTokens: 20,
                    },
                  },
                  {
                    type: 'finish',
                    reason: { kind: calls.length ? 'tool-calls' : 'stop' },
                  },
                ]
                  .map((value) => JSON.stringify(value) + '\n')
                  .join(''),
              );
            return;
          }
          if (!title && recall.current) {
            if (!recall.forward) throw Error('Missing owned recall gateway');
            await recall.forward(Buffer.concat(chunks), response);
            return;
          }
          if (!title && assistantCalls === 1) {
            const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const message = input.messages.find(
              (value: {
                role: string;
                source?: { kind: string };
                content: { text?: string }[];
              }) =>
                value.role === 'user' &&
                value.source?.kind === 'user' &&
                value.content.some((block) => block.text?.includes(humanText)),
            );
            const attempt = await owner.readNativeAttemptFor(
              context,
              { kind: 'session', sessionId: nativeSessionId },
              signal,
            );
            expect(
              attempt?.prompts.map(({ messageId }) => messageId),
            ).toContain(message?.id);
          }

          if (!title && (assistantCalls === 3 || assistantCalls === 4)) {
            const modelInput = Buffer.concat(chunks).toString('utf8');
            modelReferences.push(
              Array.from(
                modelInput.matchAll(
                  /Memory outcome is unknown\. Do not retry\. Check current entries in 员工记忆(?:\. Keep the original operation with reference ([0-9a-f-]+))?\./g,
                ),
                (match) => match[1],
              ),
            );
            if (assistantCalls === 3)
              expect(modelInput).toContain(confirmed.details);
            else {
              expect(modelInput).toContain(retryCallId);
              expect(modelInput).toContain('本项未执行');
              results.resolve();
            }
          }
          const called =
            title || assistantCalls > 3
              ? []
              : assistantCalls === 1
                ? tools
                : tools.filter(({ id }) => id === 'memory_remember');
          const deltas = called.length
            ? called.map(({ id, args }, index) => ({
                type: 'tool-call-delta',
                index,
                id:
                  id === 'memory_remember'
                    ? assistantCalls === 3
                      ? retryCallId
                      : rememberCallId
                    : randomUUID(),
                name: 'mcp__allrice__' + id,
                argumentsDelta: JSON.stringify(args),
              }))
            : [
                {
                  type: 'text-delta',
                  index: 0,
                  text: 'Isolated native memory check.',
                },
              ];
          response
            .writeHead(200, { 'content-type': 'application/x-ndjson' })
            .end(
              [
                ...deltas,
                {
                  type: 'usage',
                  usage: {
                    inputTokens: 15,
                    outputTokens: 5,
                    cacheReadTokens: 0,
                    totalTokens: 20,
                  },
                },
                {
                  type: 'finish',
                  reason: { kind: called.length ? 'tool-calls' : 'stop' },
                },
              ]
                .map((value) => JSON.stringify(value) + '\n')
                .join(''),
            );
        })().catch((cause: unknown) => {
          error.reject(cause);
          response.destroy(Error('Fixture failure', { cause }));
        });
      });
      const origin = await listen(server);
      cleanup.push(() => closeServer(server));
      const owner = (
        await setupNativeWebFixture(
          cli,
          roots,
          cleanup,
          undefined,
          {
            accountHost: true,
            accountBrandMedia: 'synthetic',
            identity,
            loginSessionId: login.id,
            nativeMemoryEnabled: true,
          },
          {
            origin,
            capability,
            provider: 'openai-codex',
            model: modelName,
            modelInfo: {
              provider: 'openai-codex',
              id: modelName,
              name: modelName,
              inputModalities: ['text'],
            },
          },
          async (request) => {
            if (request.endpoint !== 'session/prompt')
              throw Error('Unexpected fixture prompt');
            const observation = request.observe(
              signal,
              undefined,
              async (fact, active, args) => {
                try {
                  const attempt = attempts.get(fact.attemptId);
                  if (!attempt)
                    throw Error('Missing committed attempt receipt');
                  const ref = await recordNativeMemoryToolCall(
                    attempt.receipt,
                    attempt.runId,
                    fact,
                    active,
                  );
                  if (!ref) throw Error('Missing committed tool receipt');
                  const toolId = z
                    .enum(['memory_read', 'memory_remember'])
                    .parse(fact.name.replace('mcp__allrice__', ''));
                  const { human } = fact;
                  if (fact.dispatch.kind !== 'sealed-handler')
                    throw Error('Missing sealed tool body');
                  const input = {
                    executionRef: attempt.runId,
                    nativeRequestRef: ref,
                    nativeSessionRef: fact.executionSessionRef,
                    parentSessionRef: fact.executionParentRef,
                    callRef: fact.callId,
                    toolId,
                    toolVersion: fact.dispatch.version,
                    humanSource: {
                      kind: human.kind,
                      requestId: human.occurrence.requestId,
                      occurrenceId: human.occurrence.messageId,
                      sourceSessionRef: human.occurrence.sessionId,
                      turn: human.occurrence.turn,
                      proofVersion: nativeAdoptedTextProofVersion,
                      proofDigest: human.digest,
                    },
                  };
                  callbackInputs.set(ref, input);
                  const { nativeRequestRef } = await publication.call(
                    context,
                    input,
                    active,
                  );
                  if (nativeRequestRef !== ref || !args)
                    throw Error(
                      'The sealed production tool did not send its own arguments',
                    );
                  const unknownWrite =
                    toolId === 'memory_remember' && attempts.size === 2;
                  if (
                    delivery === 'host unknown' &&
                    toolId === 'memory_remember' &&
                    !unknownWrite &&
                    !script
                  ) {
                    // The real tool event is durable but there is no operation yet.
                    await expect(
                      checkMemoryReceipt(
                        context,
                        {
                          workspaceId: f.workspace,
                          instanceId: employee.id,
                          reference: ref,
                        },
                        signal,
                      ),
                    ).resolves.toEqual({ status: 'unknown' });
                    expect(await webReceipt(ref)).toEqual(unknown);
                  }
                  const toolActions = script
                    ? host
                    : unknownWrite
                      ? {
                          ...host,
                          remember: () =>
                            commitWithoutDelivery(ref, args.value),
                        }
                      : toolId === 'memory_remember'
                        ? {
                            ...host,
                            async remember(
                              ...request: Parameters<typeof host.remember>
                            ) {
                              if (delivery === 'host unknown')
                                return raceReceipt(ref, ...request);
                              const trace = await traceMemory(db);
                              return trace
                                .measure('rc2-write', 1, () =>
                                  host.remember(...request),
                                )
                                .finally(() => trace.close());
                            },
                          }
                        : host;
                  const result = await executeProductionNativeMemoryTool(
                    toolActions,
                    toolId,
                    context,
                    { ...target(ref), threadId: attempt.threadId },
                    args.value,
                    active,
                  );
                  if (script) {
                    script.results.push(result);
                    if (
                      script.dropNextRememberReply &&
                      toolId === 'memory_remember'
                    ) {
                      expect(result.outcome).toBe('result');
                      script.dropNextRememberReply = false;
                      script.lostReference = nativeRequestRef;
                      return null;
                    }
                    return result;
                  }
                  delivered.set(ref, {
                    id: toolId,
                    value: unknownWrite
                      ? null
                      : toolId === 'memory_read'
                        ? result.text
                        : JSON.parse(result.text),
                  });
                  if (unknownWrite) {
                    expect(postCommitFailure).toMatchObject({
                      name: 'EmployeeMemoryWriteOutcomeUnknown',
                      cause: canceled,
                    });
                    expect(result.outcome).toBe('unknown');
                    expect(result.text).toContain(
                      `with reference ${nativeRequestRef}.`,
                    );
                    // Only the transport-loss case drops the Host's actual reply.
                    if (delivery === 'lost reply') return null;
                  }
                  return result;
                } catch (cause) {
                  error.reject(cause);
                  throw cause;
                }
              },
            );
            await observation.ready;
            return {
              undispatched: () => observation.close(),
              accepted() {},
              unknown() {},
            };
          },
        )
      ).owner;

      const created = await owner.createRootFor(context, {}, signal);
      if (!created.ok) throw Error('Root was not created');
      const nativeSessionId = created.value.sessionId;
      const { vmId, instanceId, leaseEpoch } = owner.binding;
      await db`insert into person_virtual_machines
        (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
        values (${f.user},${vmId},${f.org},'running','warm',true,${instanceId},${leaseEpoch},'{}')`;
      const pinRoot = (threadId: string, root: string, member = identity) =>
        db.begin(async (tx) => {
          const selected = { ...member, threadId };
          const creation = {
            schemaVersion: 1,
            identity: selected,
            host: {
              binding: owner.binding,
              bindingRef: randomUUID(),
              rosterDigest: 'fixture',
            },
            operationId: randomUUID(),
            releaseRevision: 'fixture',
          };
          await tx`update allrice_chat_sessions set d_entry_native_root_claim=${tx.json(creation)} where id=${threadId}`;
          await tx`update allrice_chat_sessions set d_entry_native_root=${tx.json({ ...creation, nativeSessionId: root })} where id=${threadId}`;
          const pin = await readLockedDEntryNativeRootPin(tx, selected);
          if (!pin) throw Error('No original root pin');
          return pin;
        });
      const nativePin = await pinRoot(primary.id, nativeSessionId);
      const scopeId = randomUUID();
      const owned = owner.acquirePrincipal(
        {
          access: 'execute',
          scopeId,
          identity,
          root: {
            nativeSessionId,
            rootOriginDigest: nativePin.rootOriginDigest,
            rootBindingRef: nativePin.rootBindingRef,
          },
        },
        signal,
        context,
      );
      cleanup.push(() => owned.close());
      const scope = await owned.run(signal);
      expect(
        await scope.invoke(
          {
            endpoint: 'session/prompt',
            scopeId,
            args: Native.methods['session/prompt']
              .input({ strict: true })
              .create()
              .parse({
                request: {
                  sessionId: nativeSessionId,
                  requestId: nativePromptId,
                  content: [
                    {
                      type: 'text',
                      text: humanText,
                    },
                  ],
                  mode: 'queue',
                },
              }),
          },
          signal,
        ),
      ).toMatchObject({ value: { accepted: true } });
      await waitForPromptFact(
        Promise.race([results.promise, error.promise]),
        signal,
      );

      expect(callbackInputs.size).toBe(3);
      expect(attempts.size).toBe(2);
      const invoked = [...delivered.entries()];
      const read = invoked.find(([, call]) => call.id === 'memory_read');
      if (!read) throw Error('The original memory read did not run');
      const [readRef, readResult] = read;
      expect(readResult.value).toEqual(
        expect.stringContaining(confirmed.details),
      );
      const writes = invoked.filter(
        ([, call]) => call.id === 'memory_remember',
      );
      expect(writes).toHaveLength(2);
      const [ref, remembered] = writes[0]!;
      const [otherRef, otherRemembered] = writes[1]!;
      expect(callbackInputs.get(ref)?.callRef).toBe(rememberCallId);
      expect(callbackInputs.get(otherRef)?.callRef).toBe(rememberCallId);
      const receiptShape = {
        status: 'applied',
        operationKey: expect.any(String),
        current: true,
      };
      expect(remembered.value).toMatchObject(receiptShape);
      await expect(
        checkMemoryReceipt(
          context,
          { workspaceId: f.workspace, instanceId: employee.id, reference: ref },
          signal,
        ),
      ).resolves.toEqual({ status: 'applied', current: true });
      expect(otherRemembered.value).toBeNull();
      if (delivery === 'host unknown') {
        expect(await webReceipt(ref)).toEqual({
          status: 200,
          body: { status: 'applied', current: true },
        });
        expect(await webReceipt(otherRef)).toEqual({
          status: 200,
          body: { status: 'no_change', current: true },
        });
        expect(await webReceipt(readRef)).toEqual(unknown);
        expect(await webReceipt(ref, peer.assignment)).toEqual(unknown);
        expect(await webReceipt(randomUUID())).toEqual(unknown);
        seal.mockRestore();
        try {
          await expect(
            host.reconcileRemember(
              context,
              { ...target(ref), b: run.runId },
              signal,
            ),
          ).rejects.toMatchObject({ code: 'authorization_denied' });
        } finally {
          seal = sealWorker();
        }
      }
      // The second dispatch is a committed no_change. Even when the model
      // retries with a new call ID the Guest must not dispatch a third write.
      expect(modelReferences).toEqual([[otherRef], [otherRef]]);
      if (delivery === 'host unknown') {
        const reference = z.string().uuid().parse(modelReferences[1]![0]);
        expect(reference).not.toBe(ref);
        await expect(
          checkMemoryReceipt(
            context,
            { workspaceId: f.workspace, instanceId: employee.id, reference },
            signal,
          ),
        ).resolves.toEqual({ status: 'no_change', current: true });
      }
      expect(
        await host.remember(context, target(ref), candidate, signal),
      ).toEqual(remembered.value);
      await expect(
        host.readOrdinal(context, target(ref), { number: 1 }, signal),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await expect(
        publication.call(
          context,
          { ...callbackInputs.get(ref)!, callRef: 'forged' },
          signal,
        ),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await expect(
        publication.call(
          { ...context, actor: { type: 'user', id: randomUUID() } },
          callbackInputs.get(ref)!,
          signal,
        ),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await expect(
        host.remember(context, target(randomUUID()), candidate, signal),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      const other = await createChatSession(
        context,
        {
          workspaceId: f.workspace,
          employeeInstanceId: employee.id,
          title: 'Same owner, different caller scope',
        },
        { executionGeneration: '4.0' },
      );
      const alternateRoot = await owner.createRootFor(context, {}, signal);
      if (!alternateRoot.ok)
        throw Error('Alternate native root was not created');
      await pinRoot(other.id, alternateRoot.value.sessionId);
      await expect(
        host.remember(
          context,
          { ...target(ref), threadId: other.id },
          candidate,
          signal,
        ),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      const peerThread = await createChatSession(
        context,
        {
          workspaceId: f.workspace,
          employeeInstanceId: peer.assignment,
          title: 'Different employee for the same owner',
        },
        { executionGeneration: '4.0' },
      );
      const peerRoot = await owner.createRootFor(context, {}, signal);
      if (!peerRoot.ok) throw Error('Peer native root was not created');
      await pinRoot(peerThread.id, peerRoot.value.sessionId, {
        ...identity,
        employeeInstanceId: peer.assignment,
        employeeRevision: 1,
        employeeVersionId: peer.version,
        threadId: peerThread.id,
      });
      const peerTarget = {
        ...target(ref),
        employeeInstanceId: peer.assignment,
        threadId: peerThread.id,
      };
      await expect(
        host.remember(context, peerTarget, candidate, signal),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await expect(
        host.reconcileRemember(
          context,
          { ...peerTarget, b: run.runId },
          signal,
        ),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await expect(
        host.readOrdinal(
          context,
          { ...peerTarget, nativeRequestRef: readRef },
          { number: 1 },
          signal,
        ),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      const candidates = await db<
        { id: string; revision: number; call_ref: string }[]
      >`
        select id,revision,metadata#>>'{allriceEmployeeMemoryV4,nativeCall,callRef}' as call_ref
        from allrice_memories where summary=${candidate.summary}`;
      expect(candidates).toHaveLength(1);
      expect(new Set(candidates.map(({ call_ref }) => call_ref))).toEqual(
        new Set([ref]),
      );
      const pending = candidates.find(({ call_ref }) => call_ref === ref);
      expect(pending?.call_ref).toBe(ref);
      expect(pending?.call_ref).not.toBe(callbackInputs.get(ref)?.callRef);
      const mutation = {
        instanceId: employee.id,
        expectedRevision: pending!.revision,
        pairDigest: memoryPairDigest(candidate),
        idempotencyKey: randomUUID(),
      };
      const correct = () =>
        correctManagedEmployeeMemory(context, f.workspace, pending!.id, {
          ...mutation,
          summary: candidate.summary,
          details: candidate.details,
          reason: 'owner edit',
        });
      const savedIndex = () => db`
        select state, document from allrice_employee_memory_contexts where budget_ref=${run.runId}`;
      const spent = await savedIndex();
      expect(spent).toEqual([
        {
          state: expect.objectContaining({ toolReads: 1 }),
          document: indexDocument,
        },
      ]);
      await db`update allrice_runs set state='succeeded' where id=${run.runId}`;
      await expect(
        host.remember(context, target(ref), candidate, signal),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await expect(
        host.readOrdinal(context, target(readRef), { number: 1 }, signal),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      if (!rootInput) throw Error('No original root input');
      const restore = { ...rootInput, mode: 'restore' as const };
      await expect(publication.root(context, restore, signal)).resolves.toEqual(
        {
          executionRef: run.runId,
          memoryIndexDocument: indexDocument,
        },
      );
      expect(await savedIndex()).toEqual(spent);
      await db`update person_virtual_machines set phase='stopped' where vm_id=${owner.binding.vmId}`;
      await expect(
        publication.root(context, { ...rootInput, mode: 'restore' }, signal),
      ).resolves.toEqual({
        executionRef: run.runId,
        memoryIndexDocument: indexDocument,
      });
      expect(await savedIndex()).toEqual(spent);
      await expect(
        host.remember(context, target(ref), candidate, signal),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      const reconcile = () =>
        host.reconcileRemember(
          context,
          { ...target(ref), b: run.runId },
          signal,
        );
      await expect(reconcile()).resolves.toMatchObject({
        status: 'recorded',
        effect: { status: 'applied' },
        originalReceiptCurrent: true,
      });
      await expect(
        host.reconcileRemember(
          context,
          { ...target(otherRef), b: run.runId },
          signal,
        ),
      ).resolves.toMatchObject({
        status: 'recorded',
        effect: { status: 'no_change' },
        originalReceiptCurrent: true,
      });
      await expect(
        host.reconcileRemember(
          context,
          { ...target(ref), b: randomUUID() },
          signal,
        ),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await db`update allrice_chat_sessions set archived_at=now() where id=${primary.id}`;
      await expect(reconcile()).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      await expect(correct()).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      await db`update allrice_chat_sessions set archived_at=null where id=${primary.id}`;
      const promotedRecall = pending!;
      await db`update person_virtual_machines set phase='running' where vm_id=${owner.binding.vmId}`;
      const recallThread = await createChatSession(
        context,
        {
          workspaceId: f.workspace,
          employeeInstanceId: employee.id,
          title: 'Recall in a fresh native session',
        },
        { executionGeneration: '4.0' },
      );
      const recallIdentity = { ...identity, threadId: recallThread.id };
      const recallRoot = await owner.createRootFor(context, {}, signal);
      if (!recallRoot.ok) throw Error('Recall root was not created');
      const recallId = recallRoot.value.sessionId;
      const recallPin = await pinRoot(
        recallThread.id,
        recallId,
        recallIdentity,
      );
      const recallScopeId = randomUUID();
      const recallOwned = owner.acquirePrincipal(
        {
          access: 'execute',
          scopeId: recallScopeId,
          identity: recallIdentity,
          root: {
            nativeSessionId: recallId,
            rootOriginDigest: recallPin.rootOriginDigest,
            rootBindingRef: recallPin.rootBindingRef,
          },
        },
        signal,
        context,
      );
      cleanup.push(() => recallOwned.close());
      const recallScope = await recallOwned.run(signal);
      const codexHome = await mkdtemp('/tmp/ar-native-recall-codex-');
      roots.push(codexHome);
      vi.stubEnv('ALLRICE_DSH_PLATFORM_HOME', codexHome);
      const access = Buffer.from(
        JSON.stringify({
          'https://api.openai.com/auth': {
            chatgpt_account_id: 'memory-fixture',
          },
        }),
      ).toString('base64url');
      await writeFile(
        join(codexHome, '.credentials.yaml'),
        [
          'version: 1',
          'refs: {}',
          'records:',
          '  llm-pi-ai/openai-codex:',
          '    kind: grant',
          '    payload:',
          '      type: oauth',
          '      access: fixture.' + access + '.signature',
          '      refresh: fixture-refresh',
          '      expires: 4102444800000',
        ].join('\n'),
        { mode: 0o600 },
      );
      const codex = await createProductionCodexRuntime(
        signal,
        'native-memory-recall',
        undefined,
        modelName,
      );
      cleanup.push(() => codex.close());
      let upstreamCalls = 0;
      let originalRef: string | undefined;
      let updatedRef: string | undefined;
      const upstream = await responsesFixture({
        codex: true,
        tools: (count) => count === 2 || count === 5,
        toolCall: { name: 'mcp__allrice__memory_read', args: { number: 1 } },
        responseText: (count) =>
          [
            'That sounds rough.',
            'Reading the note.',
            recallCode,
            recallCode,
            'Reading the updated note.',
            updatedRecallCode,
          ][count - 1]!,
        onRequestBody(body, encoding) {
          const wire = (
            encoding === 'zstd' ? zstdDecompressSync(body) : body
          ).toString();
          const request = JSON.parse(wire);
          expect(request).toMatchObject({ model: modelName });
          const ref = wire
            .split(`[1] ${candidate.summary}（有说明） ref:`)[1]
            ?.slice(0, 32);
          expect(ref).toMatch(/^[0-9a-f]{32}$/);
          expect(wire).toContain(`  说明: ${confirmed.details}`);
          expect(wire).toContain(
            'only if marked, relevant now, unread in snapshot',
          );
          const count = ++upstreamCalls;
          if (count === 1) originalRef = ref;
          if (count === 5) updatedRef = ref;
          expect(ref).toBe(count < 5 ? originalRef : updatedRef);
          if (count >= 5) expect(ref).not.toBe(originalRef);
          if (count === 1) {
            expect(wire).toContain(casualPrompt);
            expect(request.tools).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  name: 'mcp__allrice__memory_read',
                  description: expect.stringContaining(
                    'Do not prefetch for casual chat or unrelated requests.',
                  ),
                }),
              ]),
            );
            const description = request.tools.find(
              ({ name }: { name?: string }) =>
                name === 'mcp__allrice__memory_read',
            )?.description;
            expect(description).toContain('only if its header ref matches');
            expect(description).toContain(
              'Without a ref, reuse only a read from this Run whose header number matches the current item.',
            );
          }
          if (count <= 2) {
            expect(wire).not.toContain(recallCode);
          } else {
            const updated = count === 6;
            expect(request.input).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  type: 'function_call_output',
                  output: expect.stringContaining(
                    `ref=${updated ? updatedRef : originalRef}\nsummary:\n${candidate.summary}\ndetails:\nRecall code: ${updated ? updatedRecallCode : recallCode}`,
                  ),
                }),
              ]),
            );
          }
          if (count < 6) expect(wire).not.toContain(updatedRecallCode);
        },
      });
      cleanup.push(() => upstream.close());
      const fetchLocal = globalThis.fetch;
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
        if (
          input instanceof Request &&
          input.url === 'https://chatgpt.com/backend-api/codex/responses'
        )
          return fetchLocal(upstream.url, {
            ...init,
            method: input.method,
            headers: input.headers,
            signal: input.signal,
          });
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.hostname !== '127.0.0.1')
          throw Error('Unexpected nonlocal fixture request');
        return fetchLocal(input, init);
      });
      let wireGrants = 0;
      let firstWriter: number | undefined;
      const recallCalls = new Map<string, NativeTurnCall>();
      const recallTools: ToolReceipts = new WeakMap();
      const attemptReads = new Map<string, number>();
      const sealReads: number[] = [];
      const timing = channel('allrice:model-gateway:timing');
      const collectSealReads = (message: unknown) => {
        const event = message as { nativeCallId: string; stage: string };
        if (
          event.stage === 'seal-reader' &&
          recallCalls.has(event.nativeCallId)
        )
          sealReads.push(attemptReads.get(event.nativeCallId) ?? 0);
      };
      timing.subscribe(collectSealReads);
      cleanup.push(async () => {
        timing.unsubscribe(collectSealReads);
      });
      async function readAuthorizedCall(
        binding: ModelCallBinding,
        active: AbortSignal,
      ) {
        const current = recallCalls.get(binding.native.callId);
        if (
          !current ||
          JSON.stringify(current.call) !== JSON.stringify(binding)
        )
          throw new ModelGatewayError('AUTHORIZATION_DENIED');
        active.throwIfAborted();
        owner.revoked.throwIfAborted();
        attemptReads.set(
          binding.native.callId,
          (attemptReads.get(binding.native.callId) ?? 0) + 1,
        );
        const attempt = await owner.readNativeAttemptFor(
          binding.context,
          { kind: 'session', sessionId: SessionId(binding.native.sessionId) },
          active,
        );
        if (
          !attempt?.recipient ||
          attempt.id !== binding.native.attemptId ||
          attempt.cursor !== binding.native.attemptCursor ||
          attempt.turn !== binding.native.attemptTurn
        )
          throw new ModelGatewayError('AUTHORIZATION_DENIED');
        return { owner, attempt: { ...attempt, recipient: attempt.recipient } };
      }
      const { readMemoryIndex } = createTurnMemoryContext({
        allowsPersonalMemory: () => true,
        memory: selected,
        calls: recallCalls,
        toolRequests: recallTools,
        run: async (active, work) => work(active),
        vocational: undefined,
        readAuthorizedCall,
      });
      const gateway = await gatewayFixture({
        provider: createDshGatewayProvider(
          codex.llm,
          codex.route,
          codex.transport.fetchOwned,
          codex.transport.beforeDispatch,
          codex.scopeStream,
        ),
        nextBinding() {
          if (!recall.binding) throw Error('Missing adopted recall proof');
          return recall.binding;
        },
        authority: {
          async assertCall(binding, active) {
            await readAuthorizedCall(binding, active);
          },
          openDelivery(binding) {
            const current = recallCalls.get(binding.native.callId)?.delivery;
            if (!current) throw new ModelGatewayError('AUTHORIZATION_DENIED');
            return {
              signal: current,
              canDispatch: () => wireGrants !== 1,
              async close() {},
            };
          },
          async assertDeliveryObserved(_binding, active) {
            active.throwIfAborted();
          },
          async authorizeUsage() {
            throw Error('Unexpected fixture usage request');
          },
          async confirmOwnerStopped() {
            throw Error('Unexpected fixture reconciliation');
          },
        },
        readTrustedContext: readMemoryIndex,
        async withTrustedContext(_binding, active, authority, dispatch) {
          if (!recall.memory || !authority?.codex)
            throw Error('Missing recall authority');
          await host.dispatchRoot(
            context,
            recall.memory,
            active,
            authority.codex,
            async ({ memoryIndexDocument }, tx, writer) => {
              wireGrants++;
              if (wireGrants === 1) {
                const [writer] = await tx<
                  { pid: number }[]
                >`select pg_backend_pid() pid`;
                firstWriter = writer?.pid;
                expect(firstWriter).toBeTypeOf('number');
              } else if (wireGrants === 2) {
                const [writer] = await db<{ active: boolean }[]>`select exists (
                  select 1 from pg_stat_activity where pid=${firstWriter!} and xact_start is not null
                ) active`;
                expect(writer?.active).toBe(false);
                expect(upstream.requests).toHaveLength(0);
              }
              await dispatch(memoryIndexDocument, tx, writer);
            },
          );
        },
      });
      cleanup.push(() => gateway.close());
      recall.forward = async (body, response) => {
        const binding = recall.binding;
        const receipt =
          binding && attempts.get(binding.native.attemptId!)?.receipt;
        const human = receipt?.request.human;
        if (!binding || !receipt || !human)
          throw Error('Missing original memory receipt for the owned call');
        const author: PromptOwner = {
          identity: recallIdentity,
          context,
          binding: binding.vm,
          revoked: owner.revoked,
          runId: receipt.run.runId,
          requestId: human.occurrence.requestId,
          scopeId: human.occurrence.scopeId,
          root: binding.native.rootSessionId,
          sessionId: binding.native.sessionId,
          adapterId: binding.native.profile,
          authorityKey: context.requestId,
          async assertObserved(active) {
            active.throwIfAborted();
            owner.revoked.throwIfAborted();
          },
          assertObservedNow: () => owner.revoked.throwIfAborted(),
          async assertCurrent(active) {
            active.throwIfAborted();
            owner.revoked.throwIfAborted();
          },
          async assertClaimed() {
            throw Error('Unexpected new prompt claim');
          },
        };
        const delivery = AbortSignal.any([signal, owner.revoked]);
        const memoryEvidence = { ...receipt, firstIssue: false };
        recallCalls.set(binding.native.callId, {
          call: binding,
          scope: author,
          revoke() {},
          revokedAt: delivery,
          redeemed: true,
          route: delivery,
          delivery,
          account: { guest: owner } as unknown as NativeTurnCall['account'],
          memoryEvidence,
          memoryAuthor: author,
          delegated: false,
          prompts: [human.occurrence],
          inheritedPromptIndexes: [],
        });
        recallTools.set(
          author,
          new Map([[receipt.request.nativeAttemptId, memoryEvidence]]),
        );
        const result = await fetchLocal(gateway.url + '/v1/stream', {
          method: 'POST',
          body: body.toString(),
          headers: {
            'content-type': 'application/json',
            'x-allrice-model-contract': String(MODEL_GATEWAY_CONTRACT_VERSION),
          },
        });
        response.writeHead(result.status, {
          'content-type': 'application/x-ndjson',
        });
        if (!result.body) throw Error('Missing recall stream');
        const reader = result.body.getReader();
        try {
          for (;;) {
            const frame = await reader.read();
            if (frame.done) break;
            response.write(frame.value);
          }
        } finally {
          reader.releaseLock();
        }
        response.end();
      };
      const recallTarget = {
        threadId: recallThread.id,
        sessionId: recallId,
        rootOriginDigest: recallPin.rootOriginDigest,
        scope: recallScope,
        scopeId: recallScopeId,
      };
      async function sendRecallThreadPrompt(
        text: string,
        destination = recallTarget,
      ) {
        const prompt = {
          threadId: destination.threadId,
          sessionId: destination.sessionId,
          runId: randomUUID(),
          requestId: randomUUID(),
          rootOriginDigest: destination.rootOriginDigest,
          turn: deferredPromptFact<number>(),
        };
        recall.binding = undefined;
        recall.memory = undefined;
        recall.current = prompt;
        await expect(
          destination.scope.invoke(
            {
              endpoint: 'session/prompt',
              scopeId: destination.scopeId,
              args: Native.methods['session/prompt']
                .input({ strict: true })
                .create()
                .parse({
                  request: {
                    sessionId: destination.sessionId,
                    requestId: prompt.requestId,
                    content: [{ type: 'text', text }],
                    mode: 'queue',
                  },
                }),
            },
            signal,
          ),
        ).resolves.toMatchObject({ value: { accepted: true } });
        const turn = await waitForPromptFact(
          Promise.race([prompt.turn.promise, error.promise]),
          signal,
        );
        await expect(
          owner.waitNativeTurnEnd(
            context,
            { kind: 'session', sessionId: destination.sessionId },
            turn,
            signal,
          ),
        ).resolves.toMatchObject({ reason: 'completed' });
        // The gateway check and seal read each reach the actual Guest.
        // A wrapper that drops prepareSeal adds a third read.
        expect(sealReads).toEqual(upstream.requests.map(() => 2));
        const [budget] = await db`
          select state from allrice_employee_memory_contexts
          where budget_ref=${prompt.runId}`;
        return budget?.state;
      }
      const casualBudget = await sendRecallThreadPrompt(casualPrompt);
      expect(casualBudget).toMatchObject({ toolReads: 0 });
      expect(upstream.requests).toHaveLength(1);
      expect(
        await sendRecallThreadPrompt('What recall code did I confirm?'),
      ).toMatchObject({ toolReads: 1 });
      expect(upstream.requests).toHaveLength(3);
      if (!recall.memory) throw Error('Missing original recall snapshot');
      const originalRecall = recall.memory;
      expect(
        await sendRecallThreadPrompt('Repeat the confirmed code.'),
      ).toMatchObject({ toolReads: 0 });
      expect(upstream.requests).toHaveLength(4);
      await correctManagedEmployeeMemory(context, f.workspace, pending!.id, {
        instanceId: employee.id,
        expectedRevision: promotedRecall.revision,
        pairDigest: memoryPairDigest(candidate),
        idempotencyKey: randomUUID(),
        summary: candidate.summary,
        details: `Recall code: ${updatedRecallCode}\nThis note replaces the earlier code.`,
        reason: 'Correct the confirmed code',
      });
      expect(
        (await publication.root(context, originalRecall, signal))
          .memoryIndexDocument,
      ).toContain(`[1] ${candidate.summary}（有说明） ref:${originalRef}`);
      expect(
        await sendRecallThreadPrompt('What is the confirmed code now?'),
      ).toMatchObject({ toolReads: 1 });
      expect(upstream.requests).toHaveLength(6);
      expect(recallBrandGrantReads).toBeGreaterThan(0);
      if (delivery === 'host unknown') {
        const facts = [
          '代号白鹭',
          '周报先列风险',
          '陈一负责审核',
          '版本采用 v2',
          '周二发布',
          '以人民币对账',
        ];
        const remember = (
          summary: string,
          rememberInstruction?: string,
        ): ScriptedCall => ({
          name: 'mcp__allrice__memory_remember',
          args: {
            action: 'remember',
            summary,
            ...(rememberInstruction && { rememberInstruction }),
          },
        });
        const scripted = async (
          text: string,
          batches: ScriptedCall[][],
          destination = recallTarget,
          dropNextRememberReply = false,
        ) => {
          const current = {
            batches,
            position: 0,
            results: [],
            documents: [],
            inputs: [],
            dropNextRememberReply,
          } satisfies Script;
          script = current;
          try {
            await sendRecallThreadPrompt(text, destination);
            expect(current.position).toBe(batches.length + 1);
            return current as Script;
          } finally {
            script = undefined;
          }
        };
        const originalDetails = '本次项目的代号白鹭，仅适用本周。';
        const captured = await scripted(
          [originalDetails, ...facts.slice(1)].join('。'),
          [
            [{ name: 'skill', args: { name: skillName } }],
            [
              {
                ...remember(facts[0]!),
                args: {
                  action: 'remember',
                  summary: facts[0],
                  details: originalDetails,
                },
              },
              ...facts.slice(1).map((fact) => remember(fact)),
              remember(toolText),
            ],
          ],
        );
        const nativeResult = JSON.parse(captured.inputs[1]!).messages.find(
          (message: { role: string; content?: { text?: string }[] }) =>
            message.role === 'tool' &&
            message.content?.some(({ text }) => text?.includes(toolText)),
        );
        expect(nativeResult).toMatchObject({ isError: false });
        expect(
          captured.results.filter(({ outcome }) => outcome === 'result'),
        ).toHaveLength(6);
        expect(
          captured.results.filter(({ outcome }) => outcome === 'rejected'),
        ).toEqual([expect.objectContaining({ code: 'MEMORY_SOURCE_DENIED' })]);
        const newRows = await db<
          { id: string; summary: string; revision: number }[]
        >`
          select id,summary,revision from allrice_memories where instance_id=${employee.id}
          and archived_at is null and summary=any(${[...facts, toolText]}::text[])`;
        expect(newRows.map(({ summary }) => summary).sort()).toEqual(
          [...facts].sort(),
        );
        const lost = await scripted(
          '本月对账用欧元。周会只给项目负责人。',
          [[remember('本月对账用欧元')], [remember('周会只给项目负责人')]],
          recallTarget,
          true,
        );
        expect(lost.results).toHaveLength(1);
        expect(lost.lostReference).toBeDefined();
        expect(lost.inputs.at(-1)).toContain('本项未执行');
        expect(await webReceipt(lost.lostReference!)).toEqual({
          status: 200,
          body: { status: 'applied', current: true },
        });

        const original = newRows.find(({ summary }) => summary === facts[0])!;
        await deleteManagedEmployeeMemory(context, f.workspace, original.id, {
          instanceId: employee.id,
          idempotencyKey: randomUUID(),
          expectedRevision: original.revision,
          pairDigest: memoryPairDigest({
            summary: original.summary,
            details: originalDetails,
          }),
        });
        const unrelated = await scripted('现在讨论 BETA-222。', [
          [remember(original.summary)],
        ]);
        expect(unrelated.results).toEqual([
          expect.objectContaining({ code: 'MEMORY_SOURCE_DENIED' }),
        ]);
        // The user mentioned the same fact as context but did not request that
        // the deleted entry be remembered again.
        const mention = await scripted(
          original.summary + '。继续讨论 BETA-222。',
          [[remember(original.summary)]],
        );
        expect(mention.results).toEqual([
          expect.objectContaining({ code: 'MEMORY_CONFLICT' }),
        ]);
        const confirmation = '请重新记住这个事实';
        const reauthorized = await scripted(
          original.summary + '。' + confirmation,
          [[remember(original.summary, confirmation)]],
        );
        expect(reauthorized.results).toEqual([
          expect.objectContaining({ outcome: 'result' }),
        ]);
        const [restored] =
          await db`select id from allrice_memories where summary=${original.summary}
          and instance_id=${employee.id} and archived_at is null`;
        expect(restored?.id).toBeDefined();
        expect(restored?.id).not.toBe(original.id);
        expect(
          (
            await db`select archived_at from allrice_memories where id=${original.id}`
          )[0]?.archived_at,
        ).toBeTruthy();

        const held = deferredPromptFact<number>();
        const release = deferredPromptFact<void>();
        const archive = db.begin(async (tx) => {
          await tx`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${primary.id}`;
          const [row] = await tx<
            { pid: number }[]
          >`select pg_backend_pid() pid`;
          held.resolve(row!.pid);
          await release.promise;
        });
        const blocker = await held.promise;
        const start = vi.fn();
        const dispatch = expect(
          host.dispatchRoot(context, originalRecall, signal, undefined, start),
        ).rejects.toMatchObject({ code: 'MEMORY_CONTEXT_UNAVAILABLE' });
        try {
          await expect
            .poll(
              async () =>
                (
                  await db`select pid from pg_stat_activity where
            ${blocker}=any(pg_blocking_pids(pid))`
                ).length,
              { timeout: 2_000 },
            )
            .toBeGreaterThan(0);
        } finally {
          release.resolve();
          await archive;
          await dispatch;
        }
        expect(start).not.toHaveBeenCalled();
        // The pre-upgrade retirement path wrote the same archive timestamp
        // as an ordinary archive. Without positive evidence, only this source
        // is withheld and the rest of the employee can still chat.
        const afterAmbiguousArchive = await scripted('继续处理周报。', []);
        expect(afterAmbiguousArchive.documents[0]).not.toContain(
          candidate.summary,
        );
        expect(afterAmbiguousArchive.documents[0]).toContain(facts[1]);
        await syncDEntryNativeRootArchive(
          context,
          nativePin,
          owner.binding,
          async () => true,
          signal,
        );
        const afterOneArchive = await scripted('归档后继续工作。', []);
        expect(afterOneArchive.documents[0]).toContain(candidate.summary);
        expect(afterOneArchive.documents[0]).not.toContain(humanText);

        // New chat AFTER both source dialogs were archived.
        await syncDEntryNativeRootArchive(
          context,
          recallPin,
          owner.binding,
          async () => true,
          signal,
        );
        const thread = await createChatSession(
          context,
          {
            workspaceId: f.workspace,
            employeeInstanceId: employee.id,
            title: 'New after both archives',
          },
          { executionGeneration: '4.0' },
        );
        const fresh = await owner.createRootFor(context, {}, signal);
        if (!fresh.ok) throw Error('The new native root was not created');
        const pin = await pinRoot(thread.id, fresh.value.sessionId, {
          ...identity,
          threadId: thread.id,
        });
        const freshScopeId = randomUUID();
        const freshOwner = owner.acquirePrincipal(
          {
            access: 'execute',
            scopeId: freshScopeId,
            identity: { ...identity, threadId: thread.id },
            root: {
              nativeSessionId: fresh.value.sessionId,
              rootOriginDigest: pin.rootOriginDigest,
              rootBindingRef: pin.rootBindingRef,
            },
          },
          signal,
          context,
        );
        cleanup.push(() => freshOwner.close());
        const destination = {
          threadId: thread.id,
          sessionId: fresh.value.sessionId,
          rootOriginDigest: pin.rootOriginDigest,
          scopeId: freshScopeId,
          scope: await freshOwner.run(signal),
        };
        const afterBothArchives = await scripted(
          '两段来源对话归档后继续工作。',
          [],
          destination,
        );
        for (const fact of [candidate.summary, ...facts])
          expect(afterBothArchives.documents[0]).toContain(fact);
        const managed = await listPersonalEmployeeMemories(
          context,
          f.workspace,
          employee.id,
        );
        expect(
          managed.active
            .filter(({ resident }) => resident)
            .map(({ summary }) => summary),
        ).toEqual(expect.arrayContaining([candidate.summary, ...facts]));

        // A known retirement and one unverifiable old row are isolated. The
        // previously sealed document is rejected and other proven origins work.
        const sealedAfterArchives = recall.memory!;
        await db.begin(async (tx) => {
          await tx`select id from allrice_chat_sessions where id=${primary.id} for no key update`;
          await tx`insert into allrice_audit_events
            (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,occurred_at)
            select organization_id,workspace_id,owner_id,'session.retire_native_root','chat_session',id,
              'recorded','native_root_unavailable',archived_at
            from allrice_chat_sessions where id=${primary.id}`;
          await tx`update allrice_memories bad
            set metadata=good.metadata from allrice_memories good
            where bad.id=${newRows.find(({ summary }) => summary === facts[5])!.id}
              and good.id=${newRows.find(({ summary }) => summary === facts[1])!.id}`;
          await tx`update allrice_memories set summary='未对应任何修订的内容'
            where id=${newRows.find(({ summary }) => summary === facts[4])!.id}`;
        });
        await expect(
          host.dispatchRoot(
            context,
            sealedAfterArchives,
            signal,
            undefined,
            start,
          ),
        ).rejects.toMatchObject({ code: 'MEMORY_CONTEXT_UNAVAILABLE' });
        expect(start).not.toHaveBeenCalled();
        const afterRetirement = await scripted(
          '继续使用已核对的记忆。',
          [],
          destination,
        );
        expect(afterRetirement.documents[0]).not.toContain(candidate.summary);
        expect(afterRetirement.documents[0]).not.toContain(facts[5]);
        expect(afterRetirement.documents[0]).not.toContain(
          '未对应任何修订的内容',
        );
        for (const fact of facts.slice(0, 4))
          expect(afterRetirement.documents[0]).toContain(fact);

        const row = managed.active.find(({ summary }) => summary === facts[3])!;
        const corrected = await correctManagedEmployeeMemory(
          context,
          f.workspace,
          row.id,
          {
            instanceId: employee.id,
            expectedRevision: row.revision,
            pairDigest: row.pairDigest,
            idempotencyKey: randomUUID(),
            summary: '版本由本人更正为 v3',
            details: null,
            reason: '核对发布说明',
          },
        );
        expect(corrected.revision).toBe(row.revision + 1);
        const afterCorrection = await scripted('继续。', [], destination);
        expect(afterCorrection.documents[0]).toContain('版本由本人更正为 v3');
        const ordinal = afterCorrection.documents[0]!.split('\n')
          .find((line) => line.includes(facts[2]!))
          ?.match(/\[(\d+)\]/u)?.[1];
        expect(ordinal).toBeDefined();
        const replacement = '陈二接手审核';
        const changed = await scripted(
          replacement,
          [
            [
              {
                name: 'mcp__allrice__memory_remember',
                args: {
                  action: 'update',
                  number: Number(ordinal),
                  memoryClass: 'work_note',
                  summary: replacement,
                  details: null,
                },
              },
            ],
          ],
          destination,
        );
        expect(changed.results).toEqual([
          expect.objectContaining({ outcome: 'result' }),
        ]);
        const [result] = await db<{ ref: string }[]>`
          select metadata#>>'{allriceEmployeeMemoryV4,nativeCall,callRef}' ref from allrice_memories
          where instance_id=${employee.id} and summary=${replacement} and archived_at is null`;
        await expect(
          checkMemoryReceipt(
            context,
            {
              workspaceId: f.workspace,
              instanceId: employee.id,
              reference: result!.ref,
            },
            signal,
          ),
        ).resolves.toEqual({ status: 'applied', current: true });

        // A clear invalidates frozen pins and blocks exact re-extraction from
        // a different native occurrence. An ordinary new chat still completes.
        await db`update allrice_chat_sessions set archived_at=null where id in (${primary.id},${recallThread.id})`;
        const beforeClear = await listPersonalEmployeeMemories(
          context,
          f.workspace,
          employee.id,
        );
        await clearEmployeeMemory(context, {
          workspaceId: f.workspace,
          instanceId: employee.id,
          idempotencyKey: randomUUID(),
          collectionVersion: beforeClear.collectionVersion,
        });
        const oldOperation = await checkMemoryReceipt(
          context,
          {
            workspaceId: f.workspace,
            instanceId: employee.id,
            reference: ref,
          },
          signal,
        );
        expect(oldOperation).toEqual({ status: 'applied', current: false });
        const afterClear = await scripted(
          original.summary + '。聊聊其他工作。',
          [[remember(original.summary)]],
        );
        expect(afterClear.documents[0]).toBe('');
        expect(afterClear.results).toEqual([
          expect.objectContaining({ code: 'MEMORY_CONFLICT' }),
        ]);
      }
      const transcript = recallScope.stream(
        {
          endpoint: 'session/follow',
          scopeId: recallScopeId,
          args: {
            request: { address: { kind: 'session', sessionId: recallId } },
          },
        },
        signal,
      );
      try {
        const first = await transcript[Symbol.asyncIterator]().next();
        const snapshot = Native.methods['session/follow'].result
          .create()
          .parse(first.value?.value);
        expect(snapshot).toMatchObject({
          type: 'snapshot',
          records: expect.arrayContaining([
            expect.objectContaining({
              event: expect.objectContaining({
                type: 'assistant/message',
                data: expect.objectContaining({
                  message: expect.objectContaining({
                    content: expect.arrayContaining([
                      expect.objectContaining({
                        type: 'text',
                        text: updatedRecallCode,
                      }),
                    ]),
                  }),
                }),
              }),
            }),
          ]),
        });
      } finally {
        await transcript.close();
      }
      expect(wireGrants).toBe(7);
      expect([...gateway.store.rows.values()]).toMatchObject([
        { outcome: 'closed', httpStatus: 200, dispatchObserved: true },
        { outcome: 'closed', httpStatus: 200, dispatchObserved: true },
        { outcome: 'closed', httpStatus: 200, dispatchObserved: true },
        { outcome: 'closed', httpStatus: 200, dispatchObserved: true },
        { outcome: 'closed', httpStatus: 200, dispatchObserved: true },
        { outcome: 'closed', httpStatus: 200, dispatchObserved: true },
      ]);
      await db`update allrice_sessions set revoked_at=now() where id=${login.id}`;
      await expect(
        host.remember(context, target(ref), candidate, signal),
      ).rejects.toThrow();
      await expect(
        publication.root(context, restore, signal),
      ).rejects.toThrow();
      const newLogin = await createSession(f.user);
      const current = await authenticateSession(newLogin.token, {
        organizationId: f.org,
        workspaceId: f.workspace,
      });
      if (!current) throw Error('Current login was not authenticated');
      await expect(
        host.reconcileRemember(
          current,
          { ...target(otherRef), b: run.runId },
          signal,
        ),
      ).resolves.toMatchObject({
        status: 'recorded',
        effect: { status: 'no_change', current: false },
      });
      if (delivery === 'host unknown') {
        expect((await webReceipt(ref)).status).toBe(401);
        expect(await webReceipt(otherRef, employee.id, newLogin)).toEqual({
          status: 200,
          body: { status: 'no_change', current: false },
        });
        await db`update allrice_memories set expires_at=clock_timestamp() where id=${pending!.id}`;
        expect(await webReceipt(ref, employee.id, newLogin)).toEqual(unknown);
        await db`update allrice_memories set expires_at=null where id=${pending!.id}`;
        expect(await webReceipt(ref, employee.id, newLogin)).toEqual({
          status: 200,
          body: { status: 'applied', current: false },
        });
        await db`update allrice_chat_sessions set archived_at=now() where id=${primary.id}`;
        expect(await webReceipt(ref, employee.id, newLogin)).toEqual(unknown);
      }
      await expect(
        changeEmployeeInstanceLifecycle(current, employee.id, {
          workspaceId: f.workspace,
          requestId: randomUUID(),
          expectedRevision: employee.revision,
          operation: 'archive',
        }),
      ).resolves.toMatchObject({ archivedAt: expect.any(String) });
      await expect(
        publication.root(current, restore, signal),
      ).rejects.toMatchObject({
        code: 'instance_archived',
      });
      await expect(
        host.readOrdinal(current, target(readRef), { number: 1 }, signal),
      ).rejects.toMatchObject({ code: 'instance_archived' });
      await expect(
        host.reconcileRemember(
          current,
          { ...target(otherRef), b: run.runId },
          signal,
        ),
      ).rejects.toMatchObject({ code: 'instance_archived' });
      expect(await savedIndex()).toEqual(spent);
      if (delivery === 'host unknown')
        expect((await webReceipt(ref, employee.id, newLogin)).status).toBe(403);
    } catch (cause) {
      failures.push(cause);
    } finally {
      for (const dispose of [
        ...cleanup.reverse(),
        ...roots.map(
          (root) => () => rm(root, { recursive: true, force: true }),
        ),
        closeDEntryAuthorityFeeds,
        close,
      ]) {
        try {
          await dispose();
        } catch (cause) {
          failures.push(cause);
        }
      }
      seal.mockRestore();
      database.mockRestore();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(failures, 'Native memory fixture failed');
  },
);
