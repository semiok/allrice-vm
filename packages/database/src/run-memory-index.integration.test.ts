// @ts-expect-error The shared real DSH Host fixture is JavaScript.
import * as NativeHost from '../../../apps/worker/test/native-subagent/fixture.mjs';
import { randomUUID } from 'node:crypto';
import type { TransactionSql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  readDshToolResult,
  renderMemoryDetailV2,
  type ExecutionContext,
  type RunMemoryContextV2State,
} from '@allrice/contracts';
import { resolveTaskRuntimePolicy } from './task-runtime-policy.ts';
import { lockOrigins, qualifyMemoryOrigins } from './memory-pins.ts';
import { transactionRetryCounts } from './core/transaction-retries.ts';
import * as client from './core/client.ts';
import { traceMemory, seedIndex, sizes } from './memory-performance.fixture.ts';
import { createStorageMetadata, markStorageReady } from './data.ts';
import { checkMemoryReceipt } from './employee-memory-receipt.ts';
import { createRuntimeFixtureDatabase } from './runtime.fixture.ts';
import { createRunAuthorityFixture } from './run-authority.fixture.ts';
import { runtimePolicyDigest } from './runtime-policy-digest.ts';
import { ensureGeneralEmployeeInstance } from './employees/employee-instances.ts';
import { freezeEmployeeMemoryIndexV2 } from './employees/employee-documents.ts';
import {
  employeeMemoryCounts,
  listPersonalEmployeeMemories,
} from './employee-memory-management.ts';
import {
  assertRunMemoryContextCurrent,
  prepareRunMemoryContext,
  readRunMemoryOrdinal,
  rememberRunMemory,
} from './run-memory-context.ts';
import { executeRiceTool } from '../../../apps/worker/src/tool-broker.ts';
import { createEmployeeAdministrationFixture } from './employee-administration.fixture.ts';
import { savePlatformEmployeeDraft } from './employees/platform-employees.ts';
import { contextCheckpointChecksum } from './conversation/conversation-checkpoint.ts';
import { authenticateSession, createSession } from './identity.ts';
import {
  createChatSession,
  getEmployeeWorkspace,
  sendChatMessage,
  createPersonalEmployeeMemory,
} from './workspace/service.ts';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
suite(
  'v2 memory: actual frozen Run, complete ordinal disclosure and native text',
  () => {
    let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    beforeAll(async () => {
      fixture = await createRuntimeFixtureDatabase();
      vi.spyOn(client, 'getDatabase').mockReturnValue(fixture.db);
    }, 120000);
    afterAll(async () => {
      vi.restoreAllMocks();
      await fixture?.close();
    });
    type Pair = { summary: string; details: string | null };
    const defaultPair: Pair = {
      summary: '财务日报用公司模板',
      details: '月结前不得外发。',
    };
    async function setup(
      pairs: Pair[] = [defaultPair],
      allowed = true,
      freezeDisclosure: boolean | 'historical' = allowed,
      write = false,
      seedTotal = 0,
    ) {
      const tools = [
        'workspace.memory.read',
        ...(write ? ['workspace.memory.remember'] : []),
      ];
      let projection: Awaited<ReturnType<typeof freezeEmployeeMemoryIndexV2>>;
      const f = await createRunAuthorityFixture(fixture.db, {
        toolNames: allowed ? tools : ['workspace.file.read'],
        allowedTools: allowed ? tools : [],
        memoryContextStateV2: () => projection.memoryContextStateV2,
        preparePrompt: async (transaction, who) => {
          const tx = transaction as unknown as TransactionSql;
          await ensureGeneralEmployeeInstance(tx, who.employeeAssignmentId);
          const [assignment] =
            await tx`select employee_id from allrice_employee_assignments where id=${who.employeeAssignmentId}`;
          for (const pair of pairs) {
            const id = randomUUID();
            await tx`insert into allrice_memories(id,organization_id,workspace_id,owner_id,instance_id,employee_id,
            content,summary,details,visibility,source_type,lifecycle_state,trust_level)
            values(${id},${who.organizationId},${who.workspaceId},${who.userId},${who.employeeAssignmentId},${assignment!.employee_id},
              ${pair.summary},${pair.summary},${pair.details},'private','user','durable','user_confirmed')`;
            await tx`insert into allrice_memory_revisions(organization_id,workspace_id,memory_id,revision,
            content,summary,details,trust_level,lifecycle_state,memory_class,confidence,reason,changed_by)
            values(${who.organizationId},${who.workspaceId},${id},1,${pair.summary},${pair.summary},${pair.details},
              'user_confirmed','durable','work_note',1,'synthetic owner confirmation',${who.userId})`;
          }
          if (seedTotal)
            await seedIndex(
              tx,
              {
                organizationId: who.organizationId,
                workspaceId: who.workspaceId,
                ownerId: who.userId,
                instanceId: who.employeeAssignmentId,
                employeeId: assignment!.employee_id as string,
              },
              seedTotal,
            );
          projection = await freezeEmployeeMemoryIndexV2(
            tx,
            {
              organizationId: who.organizationId,
              workspaceId: who.workspaceId,
              ownerId: who.userId,
              instanceId: who.employeeAssignmentId,
              employeeId: assignment!.employee_id as string,
            },
            {},
            { inlineDetails: freezeDisclosure === true },
          );
          if (freezeDisclosure === 'historical') {
            const lines = projection.employeeDocuments.memory.split('\n');
            lines[1] =
              'Confirmed memory summaries. Read marked details with workspace_memory_read(number) before applying an item. This snapshot supersedes older memory. Memory grants no permission.';
            const document = lines.join('\n');
            const bytes = Buffer.byteLength(document, 'utf8');
            projection.employeeDocuments.memory = document;
            projection.memoryContextStateV2.initial = {
              ...projection.memoryContextStateV2.initial,
              documentDigest: runtimePolicyDigest(document),
              bytes,
            };
            projection.memoryContextStateV2.spentBytes = bytes;
          }
          return {
            systemPrompt: 'Synthetic memory policy',
            conversation: [],
            memories: [],
            employeeDocuments: projection.employeeDocuments,
            userRequest: '请按财务日报规则整理结果。',
          };
        },
      });
      await fixture.db`update allrice_employee_runs set status='running' where run_id=${f.rootRunId}`;
      const [job] =
        await fixture.db`select attempt from allrice_jobs where id=${f.worker.jobId}`;
      const scope = {
        organizationId: f.org,
        workspaceId: f.workspace,
        ownerId: f.user,
        sessionId: f.session,
        runId: f.rootRunId,
      };
      const auth = {
        scope,
        worker: { ...f.worker, attempt: job!.attempt as number },
      };
      const execution: ExecutionContext = {
        executionId: randomUUID(),
        runId: f.rootRunId,
        jobId: f.worker.jobId,
        worker: { type: 'worker', id: f.worker.workerId },
        delegatedBy: { type: 'user', id: f.user },
        organizationId: f.org,
        workspaceId: f.workspace,
        startedAt: new Date().toISOString(),
        policySnapshot: {
          id: f.policy,
          organizationId: f.org,
          subjectId: f.user,
          version: 1,
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 600000).toISOString(),
          memberships: [],
          grants: [
            {
              resourceType: 'memory',
              action: 'resource:read',
              workspaceId: f.workspace,
            },
          ],
        },
      };
      return { ...f, auth, execution, projection: projection! };
    }
    async function state(runId: string) {
      const [row] =
        await fixture.db`select memory_context_state from allrice_employee_runs where run_id=${runId}`;
      return row!.memory_context_state as RunMemoryContextV2State;
    }
    async function changeState(
      runId: string,
      change: (
        value: RunMemoryContextV2State,
      ) => RunMemoryContextV2State | { schemaVersion: 1; pending: true } | null,
    ) {
      await fixture.db`update allrice_employee_runs set memory_context_state=${fixture.db.json(change(await state(runId)))} where run_id=${runId}`;
    }

    it('measures bounded Run issuance, resume and write using real frozen pins', async () => {
      for (const total of sizes) {
        const f = await setup([], true, true, true, total);
        const [row] =
          await fixture.db`select er.user_message_id,er.employee_assignment_id,a.employee_id from allrice_employee_runs er join allrice_employee_assignments a on a.id=er.employee_assignment_id where er.run_id=${f.rootRunId}`;
        const scope = {
          ...f.auth.scope,
          instanceId: String(row!.employee_assignment_id),
          employeeId: String(row!.employee_id),
        };
        const context = (await authenticateSession(
          (await createSession(f.user)).token,
          { organizationId: f.org, workspaceId: f.workspace },
        ))!;
        const t = await traceMemory(fixture.db);
        try {
          const projection = await t.measure('run-issue', total, () =>
            t.traced.begin((tx) =>
              freezeEmployeeMemoryIndexV2(
                tx,
                scope,
                {},
                { inlineDetails: true },
              ),
            ),
          );
          const { employeeDocuments, memoryContextStateV2: state } = projection;
          expect(state.initial.bytes).toBeLessThanOrEqual(18303);
          expect(state).toEqual(f.projection.memoryContextStateV2);
          await t.measure('run-resume', total, () =>
            prepareRunMemoryContext(f.auth, employeeDocuments.memory),
          );
          if (total === 101)
            expect(
              await readRunMemoryOrdinal(f.auth, { number: 101 }),
            ).toContain('事实101');
          const result = await t.measure('run-write', total, () =>
            rememberRunMemory(
              f.auth,
              context,
              row!.user_message_id,
              {
                nativeSessionId: f.session,
                callId: randomUUID(),
                adoption: { messageId: 'prompt', sequence: 1 },
              },
              {
                action: 'remember',
                summary: '周报先列风险',
                details: '财务除外',
              },
            ),
          );
          if (total === 2048) expect(result.budgetTight).toBe(true);
        } finally {
          await t.close();
        }
      }
    }, 60000);
    async function writer(pairs: Pair[]) {
      const f = await setup(pairs, true, false, true);
      const [run] =
        await fixture.db`select er.user_message_id,a.employee_id from allrice_employee_runs er join allrice_employee_assignments a on a.id=er.employee_assignment_id where er.run_id=${f.rootRunId}`;
      const context = (await authenticateSession(
        (await createSession(f.user)).token,
        { organizationId: f.org, workspaceId: f.workspace },
      ))!;
      const messageId = String(run!.user_message_id);
      const adoption = { messageId: 'prompt', sequence: 1 };
      const apply = (input: unknown, callId: string = randomUUID()) =>
        rememberRunMemory(
          f.auth,
          context,
          messageId,
          { nativeSessionId: f.session, callId, adoption },
          input,
        );
      const reference = (id: string) =>
        'run:v3:' +
        runtimePolicyDigest([f.rootRunId, messageId, adoption, f.session, id]);
      const receipt = (key: string) =>
        checkMemoryReceipt(
          context,
          {
            workspaceId: f.workspace,
            instanceId: f.assignment,
            reference: key,
          },
          new AbortController().signal,
        );
      return {
        ...f,
        apply,
        receipt,
        reference,
        context,
        messageId,
        scope: {
          ...f.auth.scope,
          instanceId: f.assignment,
          employeeId: String(run!.employee_id),
        },
      };
    }

    async function attachFile(
      owner: Parameters<typeof createStorageMetadata>[0],
      workspaceId: string,
      memoryId: string,
    ) {
      const fileId = randomUUID();
      await createStorageMetadata(owner, {
        id: fileId,
        workspaceId,
        category: 'uploads',
        mediaType: 'text/plain',
        sizeBytes: 1,
        checksum: `sha256:${'f'.repeat(64)}`,
        visibility: 'private',
        retentionUntil: null,
        immutable: false,
      });
      await markStorageReady(owner, fileId);
      await fixture.db`update allrice_memories set source_type='file', source_id=${fileId}
        where id=${memoryId}`;
      return fileId;
    }
    it.each([false, true])(
      'bounds a clocked Run that forgets one fact then updates another (file=%s)',
      clockedActions,
    );
    async function clockedActions(withFile: boolean) {
      const f = await writer([
        { summary: '周报按地区分组', details: null },
        { summary: '月报用表格', details: null },
        ...(withFile ? [{ summary: '复盘模板', details: '先看指标' }] : []),
      ]);
      const { db } = fixture;
      const policy = resolveTaskRuntimePolicy([]);
      await db`insert into allrice_task_clocks(run_id,organization_id,workspace_id,policy,phase)
        values(${f.rootRunId},${f.org},${f.workspace},${db.json({ ...policy })},'active')`;
      const pins = f.projection.memoryContextStateV2.pins;
      const [first, second] = pins.filter((p) => !p.hasDetails);
      if (withFile) {
        const file = pins.find((p) => p.hasDetails)!;
        await attachFile(f.context, f.workspace, file.id);
        expect(
          await readRunMemoryOrdinal(f.auth, { number: file.number }),
        ).toContain('先看指标');
      }
      await db`update allrice_memories set source_type='message',source_id=${f.messageId},trust_level='derived',
        metadata='{"memoryWriteVersion":3}',last_verified_at=null where id=any(${[first!.id, second!.id]}::uuid[])`;
      const t = await traceMemory(db);
      try {
        const forget = await t.measure('clocked-forget', pins.length, () =>
          f.apply({
            action: 'forget',
            number: first!.number,
            reason: 'explicit',
          }),
        );
        expect(forget.status).toBe('applied');
        const update = await t.measure(
          'clocked-update-after-forget',
          pins.length,
          () =>
            f.apply({
              action: 'update',
              number: second!.number,
              summary: '报告先列进度',
              details: '月末改用表格。',
              memoryClass: 'user_preference',
            }),
        );
        expect(update.status).toBe('applied');
        expect(
          t.queries().filter((s) => s.includes('allrice_task_clocks')),
        ).toHaveLength(2);
        expect(t.queries().some((s) => s.includes('allrice_task_calls'))).toBe(
          false,
        );
        await db`update allrice_task_clocks set active_ms=${policy.timeoutMs} where run_id=${f.rootRunId}`;
        await expect(
          f.apply({ action: 'remember', summary: '日报用中文', details: null }),
        ).rejects.toMatchObject({ code: 'MEMORY_CONTEXT_UNAVAILABLE' });
      } finally {
        await t.close();
      }
    }

    it.each(['update', 'forget', 'duplicate'])(
      'blocks %s on a revoked unread target or keeper before any archive, spend or receipt',
      async (action) => {
        const f = await writer([defaultPair, defaultPair]);
        const [a, b] = f.projection.memoryContextStateV2.pins;
        const denied = action === 'duplicate' ? b! : a!;
        await fixture.db`update allrice_memories set source_type='message',source_id=${f.messageId},trust_level='derived',metadata='{"memoryWriteVersion":3}',last_verified_at=null where id=${a!.id}`;
        const thread = randomUUID(),
          message = randomUUID();
        await fixture.db`insert into allrice_chat_sessions(id,organization_id,workspace_id,project_id,owner_id,title,employee_assignment_id,employee_version_id,archived_at)
        select ${thread},organization_id,workspace_id,project_id,owner_id,'Withdrawn',employee_assignment_id,employee_version_id,now()
        from allrice_chat_sessions where id=${f.session}`;
        await fixture.db`insert into allrice_messages(id,organization_id,workspace_id,session_id,owner_id,role,content)
        values(${message},${f.org},${f.workspace},${thread},${f.user},'user','{"text":"原约定","citations":[]}')`;
        await fixture.db`update allrice_memories set source_type='message',source_id=${message} where id=${denied.id}`;
        const before = await state(f.rootRunId);
        await assertRunMemoryContextCurrent(f.auth.scope);
        await expect(
          readRunMemoryOrdinal(f.auth, { number: denied.number }),
        ).rejects.toMatchObject({ code: 'MEMORY_CONTEXT_UNAVAILABLE' });
        const input =
          action === 'update'
            ? {
                action,
                number: a!.number,
                summary: '改口',
                details: null,
                memoryClass: 'work_note',
              }
            : {
                action: 'forget',
                number: a!.number,
                ...(action === 'duplicate'
                  ? { reason: 'duplicate', keepNumber: b!.number }
                  : { reason: 'explicit' }),
              };
        const call = randomUUID();
        await expect(f.apply(input, call)).rejects.toMatchObject({
          code: 'MEMORY_CONTEXT_UNAVAILABLE',
        });
        expect(await f.receipt(f.reference(call))).toEqual({
          status: 'unknown',
        });
        expect(await state(f.rootRunId)).toEqual(before);
        expect(
          await fixture.db`select revision,archived_at from allrice_memories where owner_id=${f.user}`,
        ).toEqual(Array(2).fill({ revision: 1, archived_at: null }));
        await fixture.db`update allrice_chat_sessions set archived_at=null where id=${thread}`;
        await expect(f.apply(input)).resolves.toMatchObject({
          status: 'applied',
        });
      },
    );
    it.each(['draft', 'expired'])(
      'does not suppress a new V3 fact with an identical %s',
      async (kind) => {
        const f = await writer([]);
        const request = { action: 'remember', ...defaultPair };
        await f.apply(request);
        const [stale] =
          await fixture.db`update allrice_memories set metadata='{}',trust_level=${kind === 'expired' ? 'user_confirmed' : 'derived'},
        captured_at=clock_timestamp()-interval '2 days', expires_at=case when ${kind === 'expired'} then clock_timestamp()-interval '1 day' end where owner_id=${f.user} returning id`;
        const call = randomUUID();
        const result = await f.apply(request, call);
        expect(result).toMatchObject({ status: 'applied', current: true });
        expect(await f.receipt(result.operationKey)).toEqual({
          status: 'applied',
          current: true,
        });
        expect(await f.apply(request, call)).toEqual(result);
        expect(await f.apply(request)).toMatchObject({ status: 'no_change' });
        const fresh = await freezeEmployeeMemoryIndexV2(
          fixture.db,
          f.scope,
          {},
        );
        expect(fresh.memoryContextStateV2.pins).toHaveLength(1);
        expect(fresh.memoryContextStateV2.pins[0]!.id).not.toBe(stale!.id);
        expect(
          await fixture.db`select id from allrice_memories where owner_id=${f.user} and archived_at is null`,
        ).toHaveLength(2);
      },
    );
    async function waiter(tx: TransactionSql, pid: number) {
      const blocked = async () => {
        const [r] =
          await tx`select pid from pg_locks where not granted and ${pid}=any(pg_blocking_pids(pid)) limit 1`;
        return r?.pid as number | undefined;
      };
      await expect
        .poll(blocked, { timeout: 1500, interval: 10 })
        .toBeTypeOf('number');
      return (await blocked())!;
    }
    it('leaves the Job free for archive while the Broker waits for the caller session', async () => {
      const f = await writer([]);
      let writing: ReturnType<typeof f.apply> | undefined;
      try {
        await fixture.db.begin(async (tx) => {
          const [session] =
            await tx`select pg_backend_pid() pid from allrice_chat_sessions where id=${f.session} for update`;
          writing = f.apply({ action: 'remember', ...defaultPair });
          void writing.catch(() => {});
          const pid = await waiter(tx, session!.pid);
          const [wait] =
            await tx`select extract(epoch from clock_timestamp()-waitstart)*1000 ms from pg_locks where pid=${pid} and not granted`;
          const jobs =
            await tx`select id from allrice_jobs where id=${f.worker.jobId} for update nowait`;
          expect(jobs).toHaveLength(1);
          console.info('MEMORY_ARCHIVE_WAIT_MS', wait!.ms);
        });
      } finally {
        await writing;
      }
    });
    it('restarts admission on 40001 when a locked pin changes source after prelocation', async () => {
      const f = await writer([defaultPair]);
      const key = 'employee-memory-run-current:40001:retrying';
      const before = transactionRetryCounts()[key] ?? 0;
      let pending: Promise<void> | undefined;
      try {
        await fixture.db.begin(async (tx) => {
          const [blocker] =
            await tx`update allrice_memories set source_type='message',source_id=${f.messageId} where owner_id=${f.user} returning pg_backend_pid() pid`;
          pending = assertRunMemoryContextCurrent(f.auth.scope);
          void pending.catch(() => {});
          await waiter(tx, blocker!.pid);
        });
      } finally {
        await pending;
      }
      expect(transactionRetryCounts()[key]).toBe(before + 1);
    });
    it('rechecks a true miss under both locks and waits for a live Broker commit before resolving its source', async () => {
      const f = await writer([]);
      const id = randomUUID(),
        ref = f.reference(id);
      const key = 'employee-memory-run-receipt:40001:retrying';
      const before = transactionRetryCounts()[key] ?? 0;
      expect(await f.receipt(ref)).toEqual({ status: 'unknown' });
      let writing: ReturnType<typeof f.apply> | undefined,
        checking: ReturnType<typeof f.receipt> | undefined;
      try {
        await fixture.db.begin(async (tx) => {
          await tx`lock table allrice_memory_revisions in share mode`;
          const [blocker] = await tx`select pg_backend_pid() pid`;
          writing = f.apply({ action: 'remember', ...defaultPair }, id);
          void writing.catch(() => {});
          const writingPid = await waiter(tx, blocker!.pid);
          checking = f.receipt(ref);
          void checking.catch(() => {});
          await waiter(tx, writingPid);
        });
      } finally {
        await Promise.all([writing, checking]);
      }
      expect(await writing).toMatchObject({
        operationKey: ref,
        status: 'applied',
      });
      expect(await checking).toEqual({ status: 'applied', current: true });
      expect(transactionRetryCounts()[key]).toBe(before + 1);
      expect(
        await fixture.db`select id from allrice_memories where owner_id=${f.user}`,
      ).toHaveLength(1);
    });
    it('locks caller, legacy messages and native sources in one ordered session batch before Runs and files', async () => {
      const f = await writer([]);
      const thread = randomUUID();
      await fixture.db`insert into allrice_chat_sessions(id,organization_id,workspace_id,project_id,owner_id,title,employee_assignment_id,employee_version_id,execution_generation)
       select ${thread},organization_id,workspace_id,project_id,owner_id,'Native',employee_assignment_id,employee_version_id,'4.0' from allrice_chat_sessions where id=${f.session}`;
      const file = randomUUID();
      await createStorageMetadata(f.context, {
        id: file,
        workspaceId: f.workspace,
        category: 'uploads',
        mediaType: 'text/plain',
        sizeBytes: 1,
        checksum: 'sha256:' + 'a'.repeat(64),
        visibility: 'private',
        retentionUntil: null,
        immutable: false,
      });
      await markStorageReady(f.context, file);
      const native = {
        version: 1,
        canonicalTool: 'workspace.memory.remember',
        nativeOwnerRef: 'owner',
        nativeProfileRef: 'profile',
        scope: {
          organizationId: f.org,
          workspaceId: f.workspace,
          ownerId: f.user,
          employeeInstanceId: f.assignment,
          employeeId: f.scope.employeeId,
        },
        threadId: thread,
        b: randomUUID(),
        executionBoundaryRef: 'execution',
        rootOriginRef: 'root',
        nativeCall: {
          rootSessionRef: 'root',
          parentSessionRef: null,
          sessionRef: 'root',
          callRef: randomUUID(),
          toolId: 'memory_remember',
          toolVersion: 'v3',
        },
        sourceRef: 'human',
        kind: 'ordinary-human-message',
        proof: { version: 'v1', digest: 'digest' },
      };
      const rows = [
        {
          id: randomUUID(),
          source_type: 'message',
          source_id: null,
          native_source: true,
          metadata: { allriceEmployeeMemoryV4: native },
        },
        {
          id: randomUUID(),
          source_type: 'file',
          source_id: file,
          native_source: false,
          metadata: {},
        },
        {
          id: randomUUID(),
          source_type: 'message',
          source_id: f.messageId,
          native_source: false,
          metadata: {},
        },
      ];
      const t = await traceMemory(fixture.db);
      try {
        await t.traced.begin(async (tx) => {
          const permitted = await lockOrigins(
            tx,
            f.scope,
            rows,
            async (_, roots) => {
              expect([...roots.keys()]).toEqual([thread]);
              await tx`select id from allrice_runs where id=${f.rootRunId} for share`;
              return { allowed: new Set(rows.map(({ id }) => id)) };
            },
            { messageId: f.messageId, sessionId: f.session },
          );
          expect(rows.every(permitted)).toBe(true);
        });
        const queries = t.queries();
        const sessions = queries.filter(
          (q) => q.includes('allrice_chat_sessions') && q.includes('for share'),
        );
        expect(sessions).toHaveLength(1);
        expect(sessions[0]).toContain('order by s.id for share of s');
        const run = queries.findIndex((q) => q.includes('from allrice_runs'));
        expect(run).toBeGreaterThan(queries.indexOf(sessions[0]!));
        expect(
          queries.findIndex(
            (q) =>
              q.includes('from allrice_storage_objects o') &&
              q.includes('for share of o'),
          ),
        ).toBeGreaterThan(run);
        let retired!: (pid: number) => void;
        let commit!: () => void;
        const ready = new Promise<number>((resolve) => {
          retired = resolve;
        });
        const release = new Promise<void>((resolve) => {
          commit = resolve;
        });
        const retirement = fixture.db.begin(async (tx) => {
          const [row] = await tx<{ pid: number }[]>`with changed as (
            update allrice_chat_sessions set archived_at=clock_timestamp() where id=${thread} returning *
          ), logged as (
            insert into allrice_audit_events
              (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,occurred_at)
            select organization_id,workspace_id,owner_id,'session.retire_native_root','chat_session',
              id,'recorded','native_root_unavailable',archived_at from changed
          ) select pg_backend_pid() pid`;
          retired(row!.pid);
          await release;
        });
        const holdPid = await ready;
        const reading = t.traced.begin(async (tx) => {
          const { permitted } = await qualifyMemoryOrigins(
            tx,
            f.scope,
            rows.slice(0, 1),
            {
              sourceMode: 'resident',
              async qualify([row], roots) {
                return {
                  allowed: new Set(row && roots.has(thread) ? [row.id] : []),
                };
              },
            },
          );
          return permitted(rows[0]!);
        });
        try {
          await expect
            .poll(
              async () =>
                (
                  await fixture.db`select pid from pg_stat_activity
            where ${holdPid}=any(pg_blocking_pids(pid))`
                ).length,
            )
            .toBeGreaterThan(0);
        } finally {
          commit();
          await retirement;
          await expect(reading).resolves.toBe(false);
        }
      } finally {
        await t.close();
      }
    });
    it('preserves a Run after correction and forgetting, rejects the old numbers without spend, and checks receipts before CAS', async () => {
      const f = await setup(
        [
          defaultPair,
          { summary: '周报风险', details: '财务周报除外' },
          { summary: '旧项目', details: '周四发' },
        ],
        true,
        true,
        true,
      );
      const [run] =
        await fixture.db`select user_message_id from allrice_employee_runs where run_id=${f.rootRunId}`;
      const { pins } = f.projection.memoryContextStateV2;
      const [a, b, keep] = pins;
      // The archived item's author and the actual forgetting invocation
      // are in separate sessions. Reconciliation must require both sources.
      const priorThread = randomUUID(),
        priorMessage = randomUUID();
      await fixture.db`insert into allrice_chat_sessions(id,organization_id,workspace_id,project_id,owner_id,title,employee_assignment_id,employee_version_id)
        select ${priorThread},organization_id,workspace_id,project_id,owner_id,'Earlier conversation',employee_assignment_id,employee_version_id
        from allrice_chat_sessions where id=${f.session}`;
      await fixture.db`insert into allrice_messages(id,organization_id,workspace_id,session_id,owner_id,role,content)
        values(${priorMessage},${f.org},${f.workspace},${priorThread},${f.user},'user','{"text":"原周报约定","citations":[]}')`;
      await fixture.db`update allrice_memories set source_type='message',source_id=${priorMessage},trust_level='derived',metadata='{"memoryWriteVersion":3}',last_verified_at=null where id=any(${[a!.id, b!.id]}::uuid[])`;
      const context = (await authenticateSession(
        (await createSession(f.user)).token,
        { organizationId: f.org, workspaceId: f.workspace },
      ))!;
      const apply = (input: unknown, callId = randomUUID()) =>
        rememberRunMemory(
          f.auth,
          context,
          run!.user_message_id,
          {
            nativeSessionId: f.session,
            callId,
            adoption: { messageId: 'prompt', sequence: 1 },
          },
          input,
        );
      await readRunMemoryOrdinal(f.auth, { number: a!.number });
      const before = await state(f.rootRunId);
      const call = randomUUID();
      const update = {
        action: 'update',
        number: a!.number,
        summary: '周报先列进度',
        details: '财务周报除外',
        memoryClass: 'work_note',
      };
      // Hold the archival side of the origin lock. A continuation cannot
      // take m/r before the blocked session lock, nor can a waiting write
      // occupy the scope's memory-order lock.
      const resume = () =>
        assertRunMemoryContextCurrent(
          f.auth.scope,
          f.projection.employeeDocuments.memory,
        );
      for (const start of [resume, () => apply(update, call)]) {
        let pending: Promise<unknown> | undefined;
        try {
          await fixture.db.begin(async (tx) => {
            const [blocker] =
              await tx`select pg_backend_pid() pid from allrice_chat_sessions where id=${priorThread} for update`;
            pending = start();
            void pending.catch(() => {});
            await expect
              .poll(
                async () => {
                  const [r] =
                    await tx`select count(distinct pid)::int n from pg_locks where not granted and ${blocker!.pid}=any(pg_blocking_pids(pid))`;
                  return r!.n;
                },
                { timeout: 1500, interval: 10 },
              )
              .toBe(1);
            await tx`select id from allrice_memories where id=any(${[a!.id, b!.id]}::uuid[]) order by id for update nowait`;
            const [order] =
              await tx`select pg_try_advisory_xact_lock(hashtextextended(${'memory-order:' + f.org + ':' + f.user + ':' + f.assignment},0)) acquired`;
            expect(order!.acquired).toBe(true);
          });
        } finally {
          await pending;
        }
      }
      const receipt = await apply(update, call);
      expect(receipt.status).toBe('applied');
      expect(await apply(update, call)).toEqual(receipt);
      const forget = {
        action: 'forget',
        number: b!.number,
        reason: 'explicit',
      };
      const forgotten = randomUUID();
      const outcome = await apply(forget, forgotten);
      expect(outcome.status).toBe('applied');
      const reconcile = () =>
        checkMemoryReceipt(
          context,
          {
            workspaceId: f.workspace,
            instanceId: f.assignment,
            reference: outcome.operationKey,
          },
          new AbortController().signal,
        );
      expect(await reconcile()).toEqual({ status: 'applied', current: true });
      const [effect] =
        await fixture.db`select response->>'sourceMessageId' source from allrice_employee_memory_operations where operation_key=${outcome.operationKey}`;
      expect(effect!.source).toBe(run!.user_message_id);
      expect(await apply(forget, forgotten)).toEqual(outcome);
      for (const pin of [a!, b!]) {
        await expect(
          readRunMemoryOrdinal(f.auth, { number: pin.number }),
        ).rejects.toMatchObject({ code: 'MEMORY_TARGET_INVALIDATED' });
        await expect(
          apply({ ...forget, number: pin.number }),
        ).rejects.toMatchObject({ code: 'MEMORY_TARGET_INVALIDATED' });
      }
      await assertRunMemoryContextCurrent(
        f.auth.scope,
        f.projection.employeeDocuments.memory,
      );
      expect(await state(f.rootRunId)).toEqual(before);
      expect(
        await readRunMemoryOrdinal(f.auth, { number: keep!.number }),
      ).toBeTruthy();
      const [successor] =
        await fixture.db`select supersedes_memory_id,details,trust_level from allrice_memories where owner_id=${f.user} and summary=${update.summary}`;
      expect(successor).toEqual({
        supersedes_memory_id: a!.id,
        details: update.details,
        trust_level: 'derived',
      });
      await fixture.db`update allrice_chat_sessions set archived_at=now() where id=${priorThread}`;
      await expect(reconcile()).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      await expect(resume()).rejects.toMatchObject({
        code: 'MEMORY_CONTEXT_UNAVAILABLE',
      });
    });
    it('binds write, replay and independent facts to one human Run and protects owner items', async () => {
      const f = await setup([defaultPair], true, true, true);
      const [run] =
        await fixture.db`select user_message_id from allrice_employee_runs where run_id=${f.rootRunId}`;
      const context = (await authenticateSession(
        (await createSession(f.user)).token,
        { organizationId: f.org, workspaceId: f.workspace },
      ))!;
      const apply = (
        input: unknown,
        callId = randomUUID(),
        messageId = run!.user_message_id,
      ) =>
        rememberRunMemory(
          f.auth,
          context,
          messageId,
          {
            nativeSessionId: f.session,
            callId,
            adoption: { messageId: 'adopted', sequence: 1 },
          },
          input,
        );
      const call = randomUUID();
      await expect(
        rememberRunMemory(
          f.auth,
          context,
          run!.user_message_id,
          {
            nativeSessionId: f.session,
            callId: call,
            adoption: {
              messageId: 'absent',
              sequence: 2,
              inputId: randomUUID(),
            },
          },
          { action: 'remember', summary: '未采用' },
        ),
      ).rejects.toMatchObject({ code: 'MEMORY_CONTEXT_UNAVAILABLE' });
      const first = {
        action: 'remember',
        summary: '周报先列风险',
        details: '财务周报除外',
      };
      const result = await apply(first, call);
      expect(result).toMatchObject({ status: 'applied', current: true });
      expect(await apply(first, call)).toEqual(result);
      const [profile] =
        await fixture.db`select instance_id from allrice_memories where owner_id=${f.user} limit 1`;
      expect(
        await checkMemoryReceipt(
          context,
          {
            workspaceId: f.workspace,
            instanceId: profile!.instance_id,
            reference: result.operationKey,
          },
          new AbortController().signal,
        ),
      ).toEqual({ status: 'applied', current: true });
      const second = { ...first, summary: '月报先列进展' };
      await expect(apply(second, call)).rejects.toThrow();
      expect(await apply(second)).toMatchObject({ status: 'applied' });
      await expect(
        apply(first, randomUUID(), randomUUID()),
      ).rejects.toMatchObject({ code: 'MEMORY_CONTEXT_UNAVAILABLE' });
      await expect(
        apply({ action: 'forget', number: 1, reason: 'explicit' }),
      ).rejects.toThrow();
      const ai =
        await fixture.db`select trust_level,last_verified_at,metadata->>'memoryWriteVersion' version from allrice_memories where owner_id=${f.user} and source_id=${run!.user_message_id}`;
      expect(ai).toEqual(
        Array(2).fill({
          trust_level: 'derived',
          last_verified_at: null,
          version: '3',
        }),
      );
    });
    it('freezes a real owner chat at queue INSERT and preserves it on duplicate submission', async () => {
      const source = await createEmployeeAdministrationFixture(fixture.db);
      await savePlatformEmployeeDraft(source.employeeId, {
        definition: {
          ...source.definition,
          capabilities: {
            ...source.definition.capabilities,
            toolNames: ['workspace.skill.read', 'workspace.memory.read'],
          },
        },
      });
      await source.preview();
      expect((await source.publish()).valid).toBe(true);
      const context = (await authenticateSession(
        (await createSession(source.ownerId)).token,
        {
          organizationId: source.organizationId,
          workspaceId: source.workspaceId,
        },
      ))!;
      const assignment = (
        await getEmployeeWorkspace(context, source.workspaceId)
      ).employees.find(
        (entry) =>
          entry.currentVersion.manifest.schemaVersion === 2 &&
          entry.currentVersion.manifest.runtimePackage?.skills.some(
            (skill) => skill.id === source.skillId,
          ),
      )!;
      await ensureGeneralEmployeeInstance(fixture.db, assignment.id);
      const memory = await createPersonalEmployeeMemory(context, {
        workspaceId: source.workspaceId,
        instanceId: assignment.id,
        idempotencyKey: randomUUID(),
        ...defaultPair,
      });
      const session = await createChatSession(context, {
        workspaceId: source.workspaceId,
        employeeInstanceId: assignment.id,
        title: 'Memory index admission',
      });
      const input = {
        text: '请按我的财务日报规则整理今天的记录。',
        clientMessageId: randomUUID(),
      };
      const sent = await sendChatMessage(
        context,
        source.workspaceId,
        session.id,
        input,
      );
      const [saved] =
        await fixture.db`select prompt_snapshot,execution_snapshot,memory_context_state from allrice_employee_runs where run_id=${sent.run.id}`;
      expect(saved!.prompt_snapshot.memories).toEqual([]);
      expect(saved!.prompt_snapshot.employeeDocuments.schemaVersion).toBe(2);
      const documents = saved!.prompt_snapshot.employeeDocuments;
      expect(documents.persona).toContain('PERSONA.md');
      expect(
        JSON.parse(documents.persona.slice('# 人设\n'.length)).source,
      ).toEqual(saved!.execution_snapshot.persona.source);
      expect(Buffer.byteLength(documents.persona)).toBeLessThanOrEqual(16384);
      expect(documents.memory).toContain(
        `[1] ${defaultPair.summary}\n  说明: ${defaultPair.details}`,
      );
      expect(saved!.memory_context_state.pins).toEqual([
        {
          number: 1,
          id: memory.id,
          revision: memory.revision,
          pairDigest: memory.pairDigest,
          hasDetails: true,
        },
      ]);
      expect(saved!.memory_context_state.spentBytes).toBe(
        Buffer.byteLength(saved!.prompt_snapshot.employeeDocuments.memory),
      );
      expect(saved!.memory_context_state.initial.bytes).toBe(
        Buffer.byteLength(documents.memory),
      );
      expect(saved!.memory_context_state.spentBytes).toBeLessThan(
        Buffer.byteLength(documents.memory + documents.persona),
      );
      expect(
        saved!.execution_snapshot.capabilitySnapshot.bindings.toolNames,
      ).toContain('workspace.memory.read');
      expect(
        saved!.execution_snapshot.capabilitySnapshot.bindings.toolNames,
      ).not.toContain('workspace.memory.search');
      const replay = await sendChatMessage(
        context,
        source.workspaceId,
        session.id,
        input,
      );
      expect(replay.run.id).toBe(sent.run.id);
      expect(await state(sent.run.id)).toEqual(saved!.memory_context_state);
      const failedSession = await createChatSession(context, {
        workspaceId: source.workspaceId,
        employeeInstanceId: assignment.id,
        title: 'Synthetic queue rollback',
      });
      const queueState = async () =>
        (
          await fixture.db`select
        (select count(*) from allrice_runs where workspace_id=${source.workspaceId}) runs,
        (select count(*) from allrice_jobs where workspace_id=${source.workspaceId}) jobs,
        (select count(*) from allrice_employee_runs where workspace_id=${source.workspaceId}) employee_runs,
        (select count(*) from allrice_policy_snapshots where organization_id=${source.organizationId} and subject_id=${source.ownerId}) policies,
        (select count(*) from allrice_task_clocks where workspace_id=${source.workspaceId}) task_clocks,
        (select count(*) from allrice_conversation_followups where session_id=${failedSession.id}) followups,
        (select count(*) from allrice_conversation_commands where session_id=${failedSession.id}) commands,
        (select coalesce(jsonb_agg(jsonb_build_object('runId',r.run_id,'state',r.memory_context_state) order by r.run_id),'[]')
          from allrice_employee_runs r where r.workspace_id=${source.workspaceId}) memory_states,
        (select coalesce(jsonb_agg(to_jsonb(r)),'[]') from allrice_conversation_runtimes r where r.session_id=${failedSession.id}) runtime`
        )[0];
      const beforeFailure = await queueState();
      const failedInput = { ...input, clientMessageId: randomUUID() };
      await fixture.db`create function fail_memory_queue_insert() returns trigger language plpgsql as $$ begin
        if new.prompt_snapshot#>>'{employeeDocuments,schemaVersion}' is distinct from '2'
          or new.memory_context_state->>'schemaVersion' is distinct from '2' then
          raise exception 'fixture_v2_projection_missing'; end if;
        raise exception 'synthetic_memory_queue_failure'; end $$`;
      await fixture.db`create trigger fail_memory_queue_insert before insert on allrice_employee_runs
        for each row execute function fail_memory_queue_insert()`;
      try {
        await expect(
          sendChatMessage(
            context,
            source.workspaceId,
            failedSession.id,
            failedInput,
          ),
        ).rejects.toThrow('synthetic_memory_queue_failure');
        expect(await queueState()).toEqual(beforeFailure);
        // Message persistence precedes queue admission. Its durable input and
        // failed assistant receipt survive; only queue-owned writes roll back.
        const messages =
          await fixture.db`select * from allrice_messages where session_id=${failedSession.id}`;
        expect(messages).toHaveLength(2);
        const human = messages.find((row) => row.role === 'user');
        expect(human).toMatchObject({
          owner_id: source.ownerId,
          status: 'completed',
          client_message_id: failedInput.clientMessageId,
          content: { text: failedInput.text, citations: [] },
          completed_at: expect.any(Date),
        });
        expect(messages.find((row) => row.role === 'assistant')).toMatchObject({
          owner_id: source.ownerId,
          reply_to_id: human!.id,
          status: 'failed',
          error_code: 'EMPLOYEE_ENQUEUE_FAILED',
          completed_at: expect.any(Date),
          content: {
            text: 'Rice 暂时无法开始这次执行，请稍后重试。',
            citations: [],
          },
        });
        const receipts =
          await fixture.db`select * from allrice_chat_input_requests where session_id=${failedSession.id}`;
        expect(receipts).toEqual([
          expect.objectContaining({
            user_message_id: human!.id,
            client_message_id: failedInput.clientMessageId,
            owner_id: source.ownerId,
            kind: 'message',
            request_digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
          }),
        ]);
        expect(
          await fixture.db`select id from allrice_audit_events where resource_id=${human!.id} and action='message.create'`,
        ).toHaveLength(1);
        expect(
          await fixture.db`select run_id from allrice_employee_runs where user_message_id=${human!.id}`,
        ).toHaveLength(0);
        const [activity] =
          await fixture.db`select owner_id,employee_assignment_id,employee_instance_id,updated_at
          from allrice_chat_sessions where id=${failedSession.id}`;
        expect(activity).toMatchObject({
          owner_id: source.ownerId,
          employee_assignment_id: assignment.id,
          employee_instance_id: assignment.id,
        });
        expect(activity!.updated_at.getTime()).toBeGreaterThanOrEqual(
          new Date(failedSession.updatedAt).getTime(),
        );
      } finally {
        await fixture.db`drop trigger fail_memory_queue_insert on allrice_employee_runs`;
        await fixture.db`drop function fail_memory_queue_insert()`;
      }
    }, 120000);

    it('includes expired ordinary rows in clear totals but excludes them from the index at100 and refuses a whole over-budget detail', async () => {
      const pair = { summary: '🧑'.repeat(40), details: '🧑'.repeat(2000) };
      const f = await setup(Array.from({ length: 100 }, () => pair));
      expect(f.projection.memoryContextStateV2.pins).toHaveLength(100);
      expect(
        f.projection.memoryContextStateV2.initial.bytes,
      ).toBeLessThanOrEqual(18_303);
      expect(f.projection.employeeDocuments.memory).toContain(
        `[100] ${pair.summary}（有说明）`,
      );
      expect(JSON.stringify(f.projection)).not.toContain(pair.details);
      const scope = {
        ...f.auth.scope,
        instanceId: f.assignment,
        employeeId: f.employee,
      };
      // Synthetic first-INSERT fixtures for every excluded category; no
      // classification trigger or source/permission gate is disabled.
      await fixture.db`insert into allrice_memories(organization_id,workspace_id,owner_id,instance_id,employee_id,
        content,summary,visibility,source_type,lifecycle_state,trust_level)
        select ${f.org},${f.workspace},${f.user},${f.assignment},${f.employee},'待确认','待确认','private','user','candidate','derived'
        from generate_series(1,73)`;
      const excluded = Array.from({ length: 6 }, () => randomUUID());
      await fixture.db`insert into allrice_memories(id,organization_id,workspace_id,owner_id,instance_id,employee_id,
        content,summary,visibility,source_type,lifecycle_state,trust_level,captured_at)
        select id,${f.org},${f.workspace},${f.user},${f.assignment},${f.employee},'隔离规则','隔离规则','private','user','durable','user_confirmed',clock_timestamp()-interval '2 days'
        from unnest(${excluded}::uuid[]) id`;
      await fixture.db`update allrice_memories set archived_at=now() where id=${excluded[0]!}`;
      await fixture.db`update allrice_memories set expires_at=clock_timestamp()-interval '1 day' where id=${excluded[1]!}`;
      await fixture.db`update allrice_memories set visibility='workspace' where id=${excluded[2]!}`;
      await fixture.db`update allrice_memories set employee_id=null where id=${excluded[3]!}`;
      const [source] =
        await fixture.db`select * from allrice_employee_runs where run_id=${f.rootRunId}`;
      const methodRun = randomUUID(),
        userMessage = randomUUID(),
        assistantMessage = randomUUID();
      await fixture.db`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec,input)
        values(${methodRun},${f.org},${f.workspace},${f.user},'running','{}','{}')`;
      await fixture.db`insert into allrice_messages(id,organization_id,workspace_id,session_id,owner_id,role,content)
        values(${userMessage},${f.org},${f.workspace},${f.session},${f.user},'user','{"text":"Synthetic authoring","citations":[]}'),
          (${assistantMessage},${f.org},${f.workspace},${f.session},${f.user},'assistant','{"text":"Synthetic authoring","citations":[]}')`;
      await fixture.db`insert into allrice_employee_runs(run_id,organization_id,workspace_id,owner_id,employee_assignment_id,employee_version_id,
        session_id,user_message_id,assistant_message_id,provider_snapshot,prompt_snapshot,execution_snapshot,method_authoring)
        values(${methodRun},${f.org},${f.workspace},${f.user},${f.assignment},${f.version},${f.session},${userMessage},${assistantMessage},
          ${fixture.db.json(source!.provider_snapshot)},'{}',${fixture.db.json(source!.execution_snapshot)},true)`;
      await fixture.db`update allrice_memories set source_type='message',source_id=${userMessage} where id=${excluded[4]!}`;
      const checkpointId = randomUUID();
      const checkpoint = {
        sessionId: f.session,
        harness: 'dsh' as const,
        threadId: null,
        generation: 0,
        coveredThroughMessageId: userMessage,
        summaryVersion: 'extractive-v1' as const,
        summary: 'Synthetic method checkpoint',
        configChecksum: f.snapshot.employee.definitionChecksum,
        estimatedTokens: 10,
        messageCount: 1,
      };
      await fixture.db`insert into allrice_context_checkpoints(id,organization_id,workspace_id,session_id,owner_id,harness,thread_id,
        thread_generation,covered_through_message_id,summary_version,summary,checksum,config_checksum,estimated_tokens,message_count)
        values(${checkpointId},${f.org},${f.workspace},${f.session},${f.user},'dsh',null,0,${userMessage},'extractive-v1',
          ${checkpoint.summary},${contextCheckpointChecksum(checkpoint)},${checkpoint.configChecksum},10,1)`;
      await fixture.db`update allrice_memories set source_type='checkpoint',source_id=${checkpointId} where id=${excluded[5]!}`;
      const ownerContext = (await authenticateSession(
        (await createSession(f.user)).token,
        { organizationId: f.org, workspaceId: f.workspace },
      ))!;
      const page = await listPersonalEmployeeMemories(
        ownerContext,
        f.workspace,
        f.assignment,
      );
      const quota = await fixture.db.begin((tx) =>
        employeeMemoryCounts(tx, scope),
      );
      const next = await freezeEmployeeMemoryIndexV2(fixture.db, scope, {});
      expect(page.counts).toEqual({ active: 101, pending: 73 });
      expect(quota).toEqual(page.counts);
      expect(page.active.map((row) => row.id)).toEqual(
        next.memoryContextStateV2.pins.slice(0, 20).map((pin) => pin.id),
      );
      expect(next.memoryContextStateV2).toEqual(
        f.projection.memoryContextStateV2,
      );
      await expect(
        prepareRunMemoryContext(f.auth, f.projection.employeeDocuments.memory),
      ).resolves.toEqual([]);
      const before = await state(f.rootRunId);
      await expect(
        readRunMemoryOrdinal(f.auth, { number: 100 }),
      ).rejects.toMatchObject({ code: 'MEMORY_CONTEXT_BUDGET_EXHAUSTED' });
      expect(await state(f.rootRunId)).toEqual(before);
    }, 120000);

    it('freezes empty0, accepts101 and damaged pairs without truncation or repair', async () => {
      const empty = await setup([]);
      expect(empty.projection.employeeDocuments).toMatchObject({
        schemaVersion: 2,
        memory: '',
      });
      expect(await state(empty.rootRunId)).toMatchObject({
        pins: [],
        spentBytes: 0,
        toolReads: 0,
      });
      await expect(
        readRunMemoryOrdinal(empty.auth, { number: 1 }),
      ).rejects.toMatchObject({ code: 'MEMORY_CONTEXT_ORDINAL_OUTSIDE_INDEX' });
      const many = await setup(
        Array.from({ length: 101 }, () => ({
          ...defaultPair,
          details: '文'.repeat(401),
        })),
      );
      expect(many.projection.memoryContextStateV2.pins).toHaveLength(101);
      expect(await readRunMemoryOrdinal(many.auth, { number: 101 })).toContain(
        '文'.repeat(401),
      );
      const damaged = await setup();
      const pin = damaged.projection.memoryContextStateV2.pins[0]!;
      const pairState = async () =>
        (
          await fixture.db`select content,summary,details,revision from allrice_memories where id=${pin.id}`
        )[0]!;
      const frozenRun = async () =>
        (
          await fixture.db`select * from allrice_employee_runs where run_id=${damaged.rootRunId}`
        )[0]!;
      const beforePair = await pairState();
      const beforeRun = await frozenRun();
      await expect(
        fixture.db`update allrice_memories set summary=null where id=${pin.id}`,
      ).rejects.toMatchObject({
        code: '23514',
        constraint_name: 'allrice_memories_pair_check',
      });
      expect(await pairState()).toEqual(beforePair);
      // SQL permits an unconverted legacy pair; v2 must refuse to repair it.
      await fixture.db`update allrice_memories set summary=null,details=null where id=${pin.id}`;
      const legacyPair = { ...beforePair, summary: null, details: null };
      expect(await pairState()).toEqual(legacyPair);
      await expect(
        freezeEmployeeMemoryIndexV2(
          fixture.db,
          {
            ...damaged.auth.scope,
            instanceId: damaged.assignment,
            employeeId: damaged.employee,
          },
          {},
        ),
      ).rejects.toThrow();
      expect(await pairState()).toEqual(legacyPair);
      expect(await frozenRun()).toEqual(beforeRun);
    });

    it('reads one historical complete pair and does not reset on prepare/resume', async () => {
      const f = await setup();
      const pin = f.projection.memoryContextStateV2.pins[0]!;
      const output = await readRunMemoryOrdinal(f.auth, { number: 1 });
      expect(output).toBe(renderMemoryDetailV2(1, defaultPair));
      const first = await state(f.rootRunId);
      expect(first.toolReads).toBe(1);
      expect(first.readOrdinals).toEqual([1]);
      expect(first.spentBytes).toBe(
        first.initial.bytes + Buffer.byteLength(output),
      );
      // A later independently confirmed revision must not replace an issued pin.
      await fixture.db`update allrice_memories set summary='新规则',details='新的完整条件',content='新规则',revision=2 where id=${pin.id}`;
      await fixture.db`insert into allrice_memory_revisions(organization_id,workspace_id,memory_id,revision,
      content,summary,details,trust_level,lifecycle_state,memory_class,confidence,reason,changed_by)
      values(${f.org},${f.workspace},${pin.id},2,'新规则','新规则','新的完整条件',
        'user_confirmed','durable','work_note',1,'synthetic independent owner edit',${f.user})`;
      await assertRunMemoryContextCurrent(f.auth.scope);
      expect(await readRunMemoryOrdinal(f.auth, { number: 1 })).toBe(output);
      const spent = await state(f.rootRunId);
      await prepareRunMemoryContext(
        f.auth,
        f.projection.employeeDocuments.memory,
      );
      expect(await state(f.rootRunId)).toEqual(spent);
      const next = await freezeEmployeeMemoryIndexV2(
        fixture.db,
        { ...f.auth.scope, instanceId: f.assignment, employeeId: f.employee },
        {},
      );
      expect(next.memoryContextStateV2.pins[0]!.revision).toBe(2);
      expect(next.memoryContextStateV2.pins[0]!.pairDigest).not.toBe(
        pin.pairDigest,
      );
    });

    it('retains a historical V2 document and an earlier spend without ordinal receipts across resume', async () => {
      const f = await setup([defaultPair], true, 'historical');
      const document = f.projection.employeeDocuments.memory;
      expect(document).toContain('Confirmed memory summaries.');
      const text = renderMemoryDetailV2(1, defaultPair);
      await changeState(f.rootRunId, (ledger) => ({
        ...ledger,
        toolReads: 1,
        spentBytes: ledger.initial.bytes + Buffer.byteLength(text),
      }));
      const before = await state(f.rootRunId);
      expect(before.readOrdinals).toBeUndefined();
      await expect(prepareRunMemoryContext(f.auth, document)).resolves.toEqual(
        [],
      );
      await expect(
        assertRunMemoryContextCurrent(f.auth.scope, document),
      ).resolves.toBeUndefined();
      expect(await state(f.rootRunId)).toEqual(before);
      await expect(readRunMemoryOrdinal(f.auth, { number: 1 })).resolves.toBe(
        text,
      );
      const after = await state(f.rootRunId);
      expect(after).toEqual({
        ...before,
        toolReads: 2,
        spentBytes: before.spentBytes + Buffer.byteLength(text),
      });
      await expect(
        assertRunMemoryContextCurrent(f.auth.scope, document),
      ).resolves.toBeUndefined();
    });

    it('counts rereads to12, admits actual short results below512, and cannot double-spend', async () => {
      const f = await setup([{ summary: '短', details: null }]);
      const bytes = Buffer.byteLength(
        renderMemoryDetailV2(1, { summary: '短', details: null }),
      );
      for (let i = 0; i < 12; i++)
        await readRunMemoryOrdinal(f.auth, { number: 1 });
      expect((await state(f.rootRunId)).toolReads).toBe(12);
      await expect(
        readRunMemoryOrdinal(f.auth, { number: 1 }),
      ).rejects.toMatchObject({ code: 'MEMORY_CONTEXT_BUDGET_EXHAUSTED' });
      const g = await setup([{ summary: '短', details: null }]);
      await changeState(g.rootRunId, (value) => ({
        ...value,
        spentBytes: 24000 - bytes,
        toolReads: 0,
      }));
      const reads = await Promise.allSettled([
        readRunMemoryOrdinal(g.auth, { number: 1 }),
        readRunMemoryOrdinal(g.auth, { number: 1 }),
      ]);
      expect(reads.filter((read) => read.status === 'fulfilled')).toHaveLength(
        1,
      );
      expect((await state(g.rootRunId)).spentBytes).toBe(24000);
      expect((await state(g.rootRunId)).toolReads).toBe(1);
    });

    it('rejects corrupt, retired or ungranted memory state', async () => {
      const f = await setup();
      for (const input of [
        { number: 0 },
        { number: 101 },
        { number: '1' },
        { number: 1, ownerId: f.user },
      ])
        await expect(readRunMemoryOrdinal(f.auth, input)).rejects.toThrow();
      await changeState(f.rootRunId, (value) => ({
        ...value,
        pins: [{ ...value.pins[0]!, pairDigest: `sha256:${'b'.repeat(64)}` }],
      }));
      await expect(
        readRunMemoryOrdinal(f.auth, { number: 1 }),
      ).rejects.toMatchObject({ code: 'MEMORY_CONTEXT_UNAVAILABLE' });
      for (const old of [null, { schemaVersion: 1, pending: true }] as const) {
        await changeState(f.rootRunId, () => old);
        await expect(
          prepareRunMemoryContext(
            f.auth,
            f.projection.employeeDocuments.memory,
          ),
        ).rejects.toThrow();
        expect(await state(f.rootRunId)).toEqual(old);
      }
      const denied = await setup([defaultPair], false);
      expect(denied.projection.employeeDocuments.memory).toContain(
        `[1] ${defaultPair.summary}（有说明）`,
      );
      expect(denied.projection.employeeDocuments.memory).not.toContain(
        defaultPair.details,
      );
      await expect(
        readRunMemoryOrdinal(denied.auth, { number: 1 }),
      ).rejects.toMatchObject({ code: 'MEMORY_CONTEXT_UNAVAILABLE' });
      const damaged = await setup();
      const before = await state(damaged.rootRunId);
      await fixture.db`update allrice_memory_revisions set details='incomplete replacement'
      where memory_id=${before.pins[0]!.id} and revision=1`;
      const document = damaged.projection.employeeDocuments.memory;
      expect(document).toContain(`  说明: ${defaultPair.details}`);
      await expect(
        prepareRunMemoryContext(damaged.auth, document),
      ).rejects.toMatchObject({
        code: 'MEMORY_CONTEXT_UNAVAILABLE',
      });
      await expect(
        assertRunMemoryContextCurrent(damaged.auth.scope, document),
      ).rejects.toMatchObject({
        code: 'MEMORY_CONTEXT_UNAVAILABLE',
      });
      await expect(
        readRunMemoryOrdinal(damaged.auth, { number: 1 }),
      ).rejects.toMatchObject({ code: 'MEMORY_CONTEXT_UNAVAILABLE' });
      expect(await state(damaged.rootRunId)).toEqual(before);
    });

    it.each([
      'inline',
      'unreferenced read',
      'unread source',
      'historical unread source',
    ] as const)(
      'checks the current file source at freeze, preparation and provider admission for %s',
      async (mode) => {
        const other = { summary: '本人沟通习惯', details: '中文解释要简洁' };
        const historical = mode === 'historical unread source';
        const unread = historical || mode === 'unread source';
        const filePair = historical
          ? { ...defaultPair, details: '源'.repeat(401) }
          : defaultPair;
        const f = await setup(
          unread ? [filePair, other] : [filePair],
          true,
          historical ? 'historical' : mode === 'inline',
        );
        const [fileMemory] = await fixture.db<{ id: string }[]>`
          select id from allrice_memories where owner_id=${f.auth.scope.ownerId}
            and summary=${defaultPair.summary}`;
        const pins = f.projection.memoryContextStateV2.pins;
        const filePin = pins.find(({ id }) => id === fileMemory?.id)!;
        const { organizationId, workspaceId, ownerId } = f.auth.scope;
        const owner = await authenticateSession(
          (await createSession(ownerId)).token,
          { organizationId, workspaceId },
        );
        if (!owner) throw Error('Missing fixture owner');
        const fileId = await attachFile(owner, workspaceId, filePin.id);
        const freeze = () =>
          freezeEmployeeMemoryIndexV2(
            fixture.db,
            {
              organizationId,
              workspaceId,
              ownerId,
              employeeId: f.employee,
              instanceId: f.assignment,
            },
            {},
            { inlineDetails: true },
          );
        const document = f.projection.employeeDocuments.memory;
        const ready = await freeze();
        expect(ready.employeeDocuments.memory).toContain(
          historical
            ? `[${filePin.number}] ${filePair.summary}（有说明） ref:`
            : filePair.details,
        );
        await expect(
          prepareRunMemoryContext(f.auth, document),
        ).resolves.toEqual([]);
        await expect(
          assertRunMemoryContextCurrent(f.auth.scope, document),
        ).resolves.toBeUndefined();
        if (mode === 'unreferenced read') {
          expect(document).not.toContain(' ref:');
          const text = await readRunMemoryOrdinal(f.auth, {
            number: filePin.number,
          });
          expect(text).toBe(renderMemoryDetailV2(filePin.number, defaultPair));
        }
        await fixture.db`update allrice_storage_objects
        set created_at=clock_timestamp()-interval '2 minutes',
          retention_until=clock_timestamp()-interval '1 minute' where id=${fileId}`;
        const fresh = await freeze();
        expect(fresh.employeeDocuments.memory).toContain(
          `[${filePin.number}] ${defaultPair.summary}（有说明）\n`,
        );
        expect(fresh.employeeDocuments.memory).not.toContain(filePair.details);
        expect(fresh.memoryContextStateV2.pins).toEqual(
          f.projection.memoryContextStateV2.pins,
        );
        const refused = { code: 'MEMORY_CONTEXT_UNAVAILABLE' };
        if (unread) {
          const otherPin = pins.find(({ id }) => id !== filePin.id)!;
          const read = renderMemoryDetailV2(otherPin.number, other);
          if (historical) {
            expect(
              Buffer.byteLength(renderMemoryDetailV2(filePin.number, filePair)),
            ).toBeGreaterThan(Buffer.byteLength(read));
            await changeState(f.rootRunId, (ledger) => ({
              ...ledger,
              toolReads: 1,
              spentBytes: ledger.initial.bytes + Buffer.byteLength(read),
            }));
            expect((await state(f.rootRunId)).readOrdinals).toBeUndefined();
          } else {
            await expect(
              readRunMemoryOrdinal(f.auth, { number: otherPin.number }),
            ).resolves.toBe(read);
            expect((await state(f.rootRunId)).readOrdinals).toEqual([
              otherPin.number,
            ]);
          }
          await expect(
            prepareRunMemoryContext(f.auth, document),
          ).resolves.toEqual([]);
          await expect(
            assertRunMemoryContextCurrent(f.auth.scope, document),
          ).resolves.toBeUndefined();
          await expect(
            readRunMemoryOrdinal(f.auth, { number: filePin.number }),
          ).rejects.toMatchObject(refused);
          return;
        }
        await expect(
          prepareRunMemoryContext(f.auth, document),
        ).rejects.toMatchObject(refused);
        await expect(
          assertRunMemoryContextCurrent(f.auth.scope, document),
        ).rejects.toMatchObject(refused);
        await expect(
          readRunMemoryOrdinal(f.auth, { number: filePin.number }),
        ).rejects.toMatchObject(refused);
      },
    );

    it.each(['grant', 'revision'] as const)(
      'fails closed before sending an omitted-detail ref if the %s fails revalidation',
      async (change) => {
        const f = await setup(
          [{ ...defaultPair, details: 'x'.repeat(401) }],
          change !== 'grant',
          true,
        );
        const { memory } = f.projection.employeeDocuments;
        const pin = f.projection.memoryContextStateV2.pins[0]!;
        expect(memory).toContain('（有说明） ref:');
        expect(memory).not.toContain('  说明: ');
        if (change === 'revision') {
          await expect(
            readRunMemoryOrdinal(f.auth, { number: 1 }),
          ).resolves.toContain('ref=');
          await fixture.db`update allrice_memory_revisions set details='损坏的原始修订'
            where memory_id=${pin.id} and revision=${pin.revision}`;
        }
        const before = await state(f.rootRunId);
        const refused = { code: 'MEMORY_CONTEXT_UNAVAILABLE' };
        await expect(
          prepareRunMemoryContext(f.auth, memory),
        ).rejects.toMatchObject(refused);
        await expect(
          assertRunMemoryContextCurrent(f.auth.scope, memory),
        ).rejects.toMatchObject(refused);
        await expect(
          readRunMemoryOrdinal(f.auth, { number: 1 }),
        ).rejects.toMatchObject(refused);
        expect(await state(f.rootRunId)).toEqual(before);
      },
    );

    it.each(['attempt', 'worker', 'expired', 'canceled'] as const)(
      'memory-owned Worker guard rejects %s without spending the V2 ledger',
      async (mode) => {
        const f = await setup(),
          before = await state(f.rootRunId);
        const auth = structuredClone(f.auth);
        if (mode === 'attempt') auth.worker.attempt++;
        if (mode === 'worker') auth.worker.workerId = randomUUID();
        if (mode === 'expired')
          await fixture.db`update allrice_jobs set lease_expires_at=clock_timestamp()-interval '1 second' where id=${f.worker.jobId}`;
        if (mode === 'canceled')
          await fixture.db`update allrice_jobs set cancel_requested_at=clock_timestamp() where id=${f.worker.jobId}`;
        await expect(
          readRunMemoryOrdinal(auth, { number: 1 }),
        ).rejects.toMatchObject({ code: 'MEMORY_CONTEXT_UNAVAILABLE' });
        expect(await state(f.rootRunId)).toEqual(before);
      },
    );
    it.each(['expired', 'token'] as const)(
      'Broker retains the memory refusal and audit contract for %s lease authority',
      async (mode) => {
        const f = await setup(),
          before = await state(f.rootRunId);
        const auth = structuredClone(f.auth);
        if (mode === 'token') auth.worker.leaseToken = randomUUID();
        else
          await fixture.db`update allrice_jobs set lease_expires_at=clock_timestamp()-interval '1 second' where id=${f.worker.jobId}`;
        const callId = randomUUID();
        await expect(
          executeRiceTool({
            context: f.execution,
            employeeDocuments: f.projection.employeeDocuments,
            capabilities: ['storage:read'],
            storageRoot: '/must-not-export',
            sessionId: f.session,
            memoryReadAuthority: auth,
            call: {
              id: callId,
              name: 'workspace.memory.read',
              arguments: { number: 1 },
              nativeSessionId: 'synthetic-' + f.session,
            },
          }),
        ).rejects.toMatchObject({
          code: 'MEMORY_CONTEXT_UNAVAILABLE',
          retryable: false,
        });
        expect(await state(f.rootRunId)).toEqual(before);
        const audit =
          await fixture.db`select decision,reason,metadata from allrice_audit_events
          where organization_id=${f.org} and workspace_id=${f.workspace} and actor_id=${f.user}
            and action='tool.execute' and metadata->>'nativeCallId'=${callId}`;
        expect(audit).toEqual([
          expect.objectContaining({
            decision: 'denied',
            reason: 'memory_context_unavailable',
            metadata: expect.objectContaining({
              runId: f.rootRunId,
              toolName: 'workspace.memory.read',
              errorCode: 'MEMORY_CONTEXT_UNAVAILABLE',
              retryable: false,
            }),
          }),
        ]);
      },
    );

    it('rechecks current owner, principal, instance, confirmation and the exact worker lease', async () => {
      const f = await setup();
      const before = await state(f.rootRunId);
      await expect(
        readRunMemoryOrdinal(
          { ...f.auth, worker: { ...f.auth.worker, leaseToken: randomUUID() } },
          { number: 1 },
        ),
      ).rejects.toThrow();
      await expect(
        readRunMemoryOrdinal(
          { ...f.auth, scope: { ...f.auth.scope, ownerId: randomUUID() } },
          { number: 1 },
        ),
      ).rejects.toThrow();
      await fixture.db`update allrice_memories set trust_level='derived' where id=${before.pins[0]!.id}`;
      await expect(
        readRunMemoryOrdinal(f.auth, { number: 1 }),
      ).rejects.toThrow();
      await fixture.db`update allrice_memories set trust_level='user_confirmed' where id=${before.pins[0]!.id}`;
      await fixture.db`update allrice_memories set employee_id=null where id=${before.pins[0]!.id}`;
      await expect(
        readRunMemoryOrdinal(f.auth, { number: 1 }),
      ).rejects.toThrow();
      await expect(
        assertRunMemoryContextCurrent(f.auth.scope),
      ).rejects.toThrow();
      await fixture.db`update allrice_memories set employee_id=${f.employee},visibility='workspace' where id=${before.pins[0]!.id}`;
      await expect(
        readRunMemoryOrdinal(f.auth, { number: 1 }),
      ).rejects.toThrow();
      await expect(
        assertRunMemoryContextCurrent(f.auth.scope),
      ).rejects.toThrow();
      await fixture.db`update allrice_memories set visibility='private' where id=${before.pins[0]!.id}`;
      await fixture.db`update allrice_employee_instances set archived_at=now() where id=${f.assignment}`;
      await expect(
        readRunMemoryOrdinal(f.auth, { number: 1 }),
      ).rejects.toThrow();
      await fixture.db`update allrice_employee_instances set archived_at=null where id=${f.assignment}`;
      await fixture.db`update allrice_memberships set active=false where id=${f.membership}`;
      await expect(
        readRunMemoryOrdinal(f.auth, { number: 1 }),
      ).rejects.toThrow();
      expect(await state(f.rootRunId)).toEqual(before);
    });

    it('stops an old context on deletion ofA without deleting the independent confirmedB', async () => {
      const f = await setup([
        defaultPair,
        { summary: 'B独立规则', details: null },
      ]);
      const [a, b] = f.projection.memoryContextStateV2.pins;
      // Both rules can originate in the same user message; only A identity is withdrawn.
      const [message] =
        await fixture.db`select user_message_id from allrice_employee_runs where run_id=${f.rootRunId}`;
      await fixture.db`update allrice_memories set source_type='message',source_id=${message!.user_message_id} where id=any(${[a!.id, b!.id]}::uuid[])`;
      await fixture.db`update allrice_memories set archived_at=now() where id=${a!.id}`;
      await expect(
        assertRunMemoryContextCurrent(f.auth.scope),
      ).rejects.toMatchObject({ code: 'MEMORY_CONTEXT_UNAVAILABLE' });
      await expect(
        readRunMemoryOrdinal(f.auth, { number: a!.number }),
      ).rejects.toThrow();
      const next = await freezeEmployeeMemoryIndexV2(
        fixture.db,
        { ...f.auth.scope, instanceId: f.assignment, employeeId: f.employee },
        {},
      );
      expect(
        next.memoryContextStateV2.pins.slice(0, 20).map((pin) => pin.id),
      ).toEqual([b!.id]);
      const [row] =
        await fixture.db`select archived_at,lifecycle_state from allrice_memories where id=${b!.id}`;
      expect(row).toMatchObject({
        archived_at: null,
        lifecycle_state: 'durable',
      });
    });

    it('passes real DB→Broker→DSH output to the next synthetic provider request without innerJSON', async () => {
      const details = '\u0001'.repeat(1995) + '不得外发。';
      const f = await setup([{ summary: defaultPair.summary, details }]);
      const ref =
        f.projection.employeeDocuments.memory.match(/ ref:([0-9a-f]{32})/)?.[1];
      expect(ref).toBeDefined();
      const output = renderMemoryDetailV2(
        1,
        { summary: defaultPair.summary, details },
        ref,
      );
      const calls: string[] = [];
      const invoked = new Set<string>();
      const h = await NativeHost.host({
        runId: f.rootRunId,
        rootSystemInstructions: 'Stable employee policy',
        employeeDocuments: f.projection.employeeDocuments,
        nativeTools: ['workspace.memory.read'],
        model: async (request: { sessionId: string }) => {
          if (invoked.has(request.sessionId)) return NativeHost.text('完成');
          invoked.add(request.sessionId);
          return [
            {
              type: 'tool-call',
              id: 'memory1',
              name: 'workspace_memory_read',
              arguments: '{"number":1}',
            },
          ];
        },
        bridge: async (
          method: string,
          params: {
            toolCallId: string;
            name: string;
            arguments: Record<string, unknown>;
            nativeSessionId: string;
          },
        ) => {
          if (method === 'allrice/run-authorize') {
            await assertRunMemoryContextCurrent(f.auth.scope);
            return { allowed: true };
          }
          if (method !== 'allrice/tool-call') throw Error(method);
          const result = await executeRiceTool({
            context: f.execution,
            employeeDocuments: f.projection.employeeDocuments,
            capabilities: ['storage:read'],
            storageRoot: '/must-not-export',
            sessionId: f.session,
            memoryReadAuthority: f.auth,
            call: {
              id: params.toolCallId,
              name: params.name,
              arguments: params.arguments,
              nativeSessionId: params.nativeSessionId,
            },
          });
          calls.push(result.modelContent);
          return result;
        },
      });
      await h.prompt('请按已确认的财务日报规则整理记录。');
      await h.wait();
      expect(h.initialization.capabilities.employeeDocumentsSchemaVersion).toBe(
        2,
      );
      expect(calls).toEqual([output]);
      const first = h.calls[0];
      expect(JSON.stringify(first.messages)).toContain('MEMORY_INDEX_V2');
      expect(JSON.stringify(first.messages)).not.toContain(
        JSON.stringify(details).slice(1, -1),
      );
      const request = h.calls[1];
      const result = request.messages
        .map(readDshToolResult)
        .find(
          (message: Record<string, unknown> | null) =>
            message?.toolCallId === 'memory1',
        );
      expect(result).toBeDefined();
      expect(
        (result!.content as { type: string; text: string }[])
          .filter((block) => block.type === 'text')
          .map((block) => block.text)
          .join(''),
      ).toBe(output);
      const child = await h.spawn();
      await child.result;
      await h.wait();
      expect(calls).toEqual([output, output]);
      const childRequest = h.calls.find(
        (entry: { sessionId: string }) => entry.sessionId === child.childId,
      );
      expect(JSON.stringify(childRequest.messages)).not.toContain(
        'MEMORY_INDEX_V2',
      );
      expect(
        childRequest.tools.some(
          (tool: { name: string }) => tool.name === 'workspace_memory_read',
        ),
      ).toBe(true);
      const ledger = await state(f.rootRunId);
      expect(ledger.toolReads).toBe(2);
      expect(ledger.spentBytes).toBe(
        ledger.initial.bytes + 2 * Buffer.byteLength(output),
      );
    }, 45000);
  },
);
