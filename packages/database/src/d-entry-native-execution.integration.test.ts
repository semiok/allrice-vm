import { createHash, randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import postgres, { type TransactionSql } from 'postgres';
import {
  DSH_INSTALLED_DISTRIBUTION,
  type StoragePort,
} from '@allrice/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from './core/client.ts';
import { lockWorkspaceStorageQuota } from './core/storage-quota.ts';
import { DataAccessError } from './data.ts';
import { createDeliverablesPort } from './deliverables-port.ts';
import { createEnterpriseMaterialsPort } from './enterprise-materials-port.ts';
import { requireEmployeePanelsAccess } from './employee-panels-access.ts';
import { withEmployeeFileMentions } from './employee-file-mention.ts';
import { createDEntryAuthorityFeed } from './d-entry-authority.ts';
import { requireDEntryNativeIdentity } from './d-entry.ts';
import * as rootPin from './d-entry-native-root.ts';
import { dEntryReleasePolicyKey } from './d-entry-release-policy.ts';
import { pinDEntryToolOperationFixture } from './d-entry-tool-operation.fixture.ts';
import {
  assertDEntryNativeDeliveryRun,
  isDEntryNativeRunJournalCurrent,
  listDEntryNativeRunCandidates,
  nextRetainedDEntryNativeRunJournalOwner,
  publishDEntryNativeRunTerminal,
} from './d-entry-native-execution.ts';
import {
  findDEntryNativeDelivery,
  publishCapturedDEntryDelivery,
  sweepDEntryNativeDeliveryReservations,
} from './d-entry-native-delivery.ts';
import { getRun, getRunForRead, listRunEvents } from './execution/queue.ts';
import {
  authenticateSession,
  createSession,
  revokeSession,
} from './identity.ts';
import { ensureGeneralEmployeeInstance } from './employees/employee-instances.ts';
import {
  claimReferenceProcessing,
  finishReferenceProcessing,
} from './reference-processing.ts';
import { createRunAuthorityFixture } from './run-authority.fixture.ts';
import {
  readWorkbenchDeliverables,
  readWorkbenchFile,
} from './workbench-files.ts';
import { createChatSession } from './workspace/service.ts';
import {
  createRuntimeFixtureDatabase,
  runtimeFixtureStorage,
} from './runtime.fixture.ts';
import {
  createRuntimeOperationLedger,
  runtimeLedgerInputDigest,
} from './runtime-ledger/ledger.ts';
import { LocalStorageAdapter } from '../../storage/src/local.ts';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

suite('4.0 native Run audit projection with real PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;

  beforeAll(async () => {
    fixture = await createRuntimeFixtureDatabase();
    vi.spyOn(database, 'getDatabase').mockReturnValue(fixture.db);
  }, 120_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await fixture?.close();
  });

  it('requires a verified Guest before a legacy root is created and retains its birth for the next request', async () => {
    const { db } = fixture;
    const f = await createRunAuthorityFixture(db, {
      configure: false,
      executionGeneration: '4.0',
    });
    const login = await createSession(f.user);
    const context = (await authenticateSession(login.token, {
      organizationId: f.org,
      workspaceId: f.workspace,
    }))!;
    await db.begin((tx) => ensureGeneralEmployeeInstance(tx, f.assignment));
    await db`insert into allrice_settings(scope_type,key,value)
      values ('system',${dEntryReleasePolicyKey},${db.json({
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections: [{ organizationId: f.org, personId: f.user }],
      })}) on conflict(scope_type,scope_id,key) do update set value=excluded.value`;
    const selection = {
      workspaceId: f.workspace,
      employeeInstanceId: f.assignment,
      threadId: f.session,
    };
    const identity = await requireDEntryNativeIdentity(context, selection);
    const host = {
      binding: {
        organizationId: f.org,
        personId: f.user,
        vmId: randomUUID(),
        instanceId: randomUUID(),
        leaseEpoch: 1,
      },
      bindingRef: randomUUID(),
      rosterDigest: 'sha256:' + 'a'.repeat(64),
    };
    await db`insert into person_virtual_machines
      (person_id,organization_id,vm_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
      values (${f.user},${f.org},${host.binding.vmId},'running','warm',true,${host.binding.instanceId},1,'{}')`;
    const birthArtifact = {
      birthGeneration: DSH_INSTALLED_DISTRIBUTION.generation,
      artifactId: 'sha256:' + 'b'.repeat(64),
    };
    const create = vi.fn(async () => ({
      nativeSessionId: randomUUID(),
      birthArtifact,
      host,
    }));
    const dispatch = {
      operationId: randomUUID(),
      host,
      signal: AbortSignal.timeout(5_000),
      create,
    };
    vi.stubEnv('ALLRICE_SERVICE_ROLE', 'worker');
    try {
      await expect(
        rootPin.ensureDEntryNativeRoot(context, selection, identity, dispatch),
      ).rejects.toThrow('DSH_NATIVE_D_ENTRY_CONTEXT_INCOMPATIBLE');
      expect(create).not.toHaveBeenCalled();
      const pin = await rootPin.ensureDEntryNativeRoot(
        context,
        selection,
        identity,
        { ...dispatch, birthArtifact },
      );
      expect(create).toHaveBeenCalledTimes(1);
      await expect(
        rootPin.getDEntryNativeRootPin(context, selection),
      ).resolves.toEqual(pin);
      await expect(
        rootPin.requireDEntrySessionChangeRoot(context, selection),
      ).resolves.toMatchObject({
        rootOriginDigest: pin.rootOriginDigest,
      });
      expect(
        await db`select d_entry_native_root->'birthArtifact' birth from allrice_chat_sessions where id=${f.session}`,
      ).toEqual([{ birth: birthArtifact }]);
    } finally {
      vi.stubEnv('ALLRICE_SERVICE_ROLE', undefined);
    }
  });

  it('observes committed thread authority changes before the fence despite restoration, without invalidating a title edit', async () => {
    const { db } = fixture;
    const f = await createRunAuthorityFixture(db, {
      configure: false,
      executionGeneration: '4.0',
    });
    const [namespace] = await db<
      { schema: string }[]
    >`select current_schema() as schema`;
    const feed = createDEntryAuthorityFeed(
      process.env.ALLRICE_TEST_DATABASE_URL!,
    );
    const abort = new AbortController();
    const changed = vi.fn();
    try {
      const unsubscribe = await feed.subscribe(
        {
          changed(change) {
            if (
              change.schema === namespace!.schema &&
              change.table === 'allrice_chat_sessions' &&
              change.id === f.session
            )
              changed();
          },
          lost: (error) => abort.abort(error),
        },
        abort.signal,
      );
      try {
        await db`update allrice_chat_sessions set title='Ordinary title edit' where id=${f.session}`;
        await feed.observeThroughCommit(
          AbortSignal.any([abort.signal, AbortSignal.timeout(3000)]),
        );
        expect(changed).not.toHaveBeenCalled();
        await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${f.session}`;
        await db`update allrice_chat_sessions set archived_at=null where id=${f.session}`;
        await feed.observeThroughCommit(
          AbortSignal.any([abort.signal, AbortSignal.timeout(3000)]),
        );
        expect(changed).toHaveBeenCalledTimes(2);
      } finally {
        unsubscribe();
      }
    } finally {
      await feed.close();
    }
  });

  it.each(['closed socket', 'reconnected pool'] as const)(
    'refuses an old transaction after backend termination with a %s',
    async (mode) => {
      const { db } = fixture;
      const table = db(
        `disconnect_${mode === 'closed socket' ? 'closed' : 'reused'}`,
      );
      await db`create table ${table} (id integer primary key)`;
      const pool = database.createDedicatedDatabase(db, {
        max: 1,
        lockTimeoutMs: 5000,
        statementTimeoutMs: 5000,
      });
      const entered = deferred<number>();
      const resume = deferred<void>();
      const operation = vi.fn(async (tx: TransactionSql) => {
        await tx`insert into ${table} (id) values (1)`;
        const [backend] = await tx<
          { pid: number }[]
        >`select pg_backend_pid() as pid`;
        entered.resolve(backend!.pid);
        await resume.promise;
        const staleWrite = tx`insert into ${table} (id) values (2)`.execute();
        // Keep the same deferred execution contract as a live transaction.
        await setImmediate();
        await staleWrite;
      });
      const transaction = pool.begin(operation);
      const settled = transaction.then(
        () => ({ status: 'fulfilled' }) as const,
        (reason: unknown) => ({ status: 'rejected', reason }) as const,
      );
      try {
        const pid = await Promise.race([
          entered.promise,
          settled.then((result) => {
            if (result.status === 'rejected') throw result.reason;
            throw Error('Transaction settled before the disconnect test');
          }),
        ]);
        const [stopped] = await db<{ stopped: boolean }[]>`
          select pg_terminate_backend(${pid}::int, 5000) as stopped`;
        expect(stopped?.stopped).toBe(true);
        expect(await settled).toMatchObject({
          status: 'rejected',
          reason: { code: 'CONNECTION_CLOSED' },
        });
        if (mode === 'reconnected pool') {
          const [replacement] = await pool<{ pid: number }[]>`
            select pg_backend_pid() as pid`;
          expect(replacement?.pid).toEqual(expect.any(Number));
          expect(replacement?.pid).not.toBe(pid);
        }
        resume.resolve();
        await expect(operation.mock.results[0]!.value).rejects.toMatchObject({
          code: 'CONNECTION_CLOSED',
        });
        await pool.begin(async (tx) => {
          await tx`insert into ${table} (id) values (3)`;
        });
        expect(await db`select id from ${table} order by id`).toEqual([
          { id: 3 },
        ]);
      } finally {
        resume.resolve();
        await Promise.allSettled([
          transaction,
          operation.mock.results[0]?.value,
        ]);
        await pool.end({ timeout: 5 });
      }
    },
  );

  it('settles running, pipelined and queued transaction SQL when the backend dies', async () => {
    const { db } = fixture;
    const pool = postgres(process.env.ALLRICE_TEST_DATABASE_URL!, {
      max: 1,
      connection: { statement_timeout: 5000 },
    });
    const entered = deferred<number>();
    const operation = vi.fn(async (tx: TransactionSql) => {
      const [backend] = await tx<
        { pid: number }[]
      >`select pg_backend_pid() as pid`;
      const settled = Promise.allSettled([
        tx`select pg_sleep(10)`.execute(),
        // The fresh parameterized statement fills the driver pipeline until described.
        tx`select ${2}::integer`.execute(),
        tx`select 3`.execute(),
      ]);
      entered.resolve(backend!.pid);
      return settled;
    });
    const transaction = pool.begin(operation);
    const settled = transaction.then(
      () => ({ status: 'fulfilled' }) as const,
      (reason: unknown) => ({ status: 'rejected', reason }) as const,
    );
    try {
      const pid = await Promise.race([
        entered.promise,
        settled.then((result) => {
          if (result.status === 'rejected') throw result.reason;
          throw Error('Transaction settled before the disconnect test');
        }),
      ]);
      await expect
        .poll(
          async () => {
            const [active] = await db<{ sleeping: boolean }[]>`
            select wait_event = 'PgSleep' as sleeping from pg_stat_activity where pid=${pid}`;
            return active?.sleeping;
          },
          { timeout: 3000 },
        )
        .toBe(true);
      const [stopped] = await db<{ stopped: boolean }[]>`
        select pg_terminate_backend(${pid}::int, 5000) as stopped`;
      expect(stopped?.stopped).toBe(true);
      expect(await settled).toMatchObject({
        status: 'rejected',
        reason: { code: 'CONNECTION_CLOSED' },
      });
      const results: readonly PromiseSettledResult<unknown>[] =
        await operation.mock.results[0]!.value;
      expect(results.map((result) => result.status)).toEqual([
        'rejected',
        'rejected',
        'rejected',
      ]);
      const [after] = await pool<{ answer: number }[]>`select 42 as answer`;
      expect(after?.answer).toBe(42);
    } finally {
      await Promise.allSettled([transaction, operation.mock.results[0]?.value]);
      await pool.end({ timeout: 5 });
    }
  });

  async function prepareNativeDelivery(
    upgradeEmployee = false,
    delegated = false,
  ) {
    const { db } = fixture;
    const f = await createRunAuthorityFixture(db, {
      configure: false,
      executionGeneration: '4.0',
    });
    const { organizationId, workspaceId } = f.task.scope;
    const personId = f.context.actor.id;
    const login = await createSession(personId);
    const context = (await authenticateSession(login.token, {
      organizationId,
      workspaceId,
    }))!;
    const publishRollout = (
      enabled: boolean,
      additionalPeople: string[] = [],
    ) =>
      db`insert into allrice_settings(scope_type,key,value)
        values ('system',${dEntryReleasePolicyKey},${db.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: enabled
            ? [personId, ...additionalPeople].map((id) => ({
                organizationId,
                personId: id,
              }))
            : [],
        })})
        on conflict(scope_type,scope_id,key) do update set value=excluded.value`;
    await publishRollout(true);
    const rootSessionId = 'session-' + randomUUID();
    const runId = randomUUID();
    const executionId = randomUUID();
    const prompt = {
      generation: '4.0',
      source: delegated ? 'dsh-native-delegation' : 'dsh-native-prompt',
      threadId: f.session,
      employeeInstanceId: f.assignment,
      employeeRelease: f.version,
      personId,
      vmId: randomUUID(),
      rootSessionId,
      adapterId: 'native-adapter',
      loginSessionId: context.sessionId,
      nativeRequestId: randomUUID(),
    };
    const attempt = {
      source: 'dsh-native-attempt',
      profile: prompt.adapterId,
      sessionId: delegated ? 'delegate-' + randomUUID() : rootSessionId,
      parentSessionId: delegated ? rootSessionId : null,
      nativeInstanceId: randomUUID(),
      vmInstanceId: randomUUID(),
      leaseEpoch: 3,
      attemptId: rootSessionId + ':1',
      kind: 'assistant',
      cursor: 11,
      turn: 1,
      contributingRequestIds: [prompt.nativeRequestId],
    };
    const owner = {
      organizationId,
      workspaceId,
      personId,
      vmId: prompt.vmId,
      vmInstanceId: attempt.vmInstanceId,
      leaseEpoch: attempt.leaseEpoch,
      employeeInstanceId: prompt.employeeInstanceId,
      employeeRelease: prompt.employeeRelease,
    };
    const identity = {
      organizationId,
      workspaceId,
      personId,
      employeeInstanceId: prompt.employeeInstanceId,
      employeeRevision: 1,
      employeeVersionId: prompt.employeeRelease,
      threadId: prompt.threadId,
    };
    const originalCreation = {
      schemaVersion: 1,
      identity,
      host: {
        binding: {
          organizationId,
          personId,
          vmId: owner.vmId,
          instanceId: owner.vmInstanceId,
          leaseEpoch: owner.leaseEpoch,
        },
        bindingRef: randomUUID(),
        rosterDigest: 'sha256:' + 'a'.repeat(64),
      },
      operationId: randomUUID(),
      releaseRevision: 'native-run-fixture',
    };
    const readPin = vi
      .spyOn(rootPin, 'getDEntryNativeRootPin')
      .mockResolvedValue({
        vmId: prompt.vmId,
        rootNativeSessionId: rootSessionId,
        rootOriginDigest: 'sha256:' + 'a'.repeat(64),
        rootBindingRef: originalCreation.operationId,
        identity,
      });
    await db.begin(async (tx) => {
      await ensureGeneralEmployeeInstance(tx, f.assignment);
      await tx`update allrice_chat_sessions
        set d_entry_native_root_claim=${tx.json(originalCreation)} where id=${f.session}`;
      await tx`update allrice_chat_sessions
        set d_entry_native_root=${tx.json({ ...originalCreation, nativeSessionId: rootSessionId })}
        where id=${f.session}`;
      if (upgradeEmployee) {
        // Persistent root keeps its birth release while later runs use the new one.
        const release = randomUUID();
        await tx`insert into allrice_employee_versions
          (id,organization_id,workspace_id,employee_id,version,name,model,system_prompt,
            capabilities,config_checksum,manifest,provider_snapshot,skill_version_ids)
          select ${release},organization_id,workspace_id,employee_id,version+1,name,model,system_prompt,
            capabilities,config_checksum,manifest,provider_snapshot,skill_version_ids
          from allrice_employee_versions where id=${f.version}`;
        await tx`update allrice_employee_assignments set employee_version_id=${release} where id=${f.assignment}`;
        prompt.employeeRelease = release;
        owner.employeeRelease = release;
      }
      await tx`insert into person_virtual_machines
        (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
        values (${personId},${owner.vmId},${organizationId},'running','warm',true,
          ${owner.vmInstanceId},${owner.leaseEpoch},'{}')`;
      await tx`insert into allrice_runs
        (id,organization_id,workspace_id,owner_id,state,execution_spec,started_at)
        values (${runId},${organizationId},${workspaceId},${personId},'running',${tx.json(prompt)},clock_timestamp())`;
      await tx`insert into allrice_run_events
        (id,organization_id,workspace_id,run_id,sequence,event_type,payload)
        values (${executionId},${organizationId},${workspaceId},${runId},0,'step.started',${tx.json(attempt)})`;
    });
    return {
      f,
      context,
      login,
      publishRollout,
      prompt,
      attempt,
      owner,
      readPin,
      runId,
      executionId,
      rootSessionId,
    };
  }

  it('waits for an in-flight operation admission before settling a native Run', async () => {
    const { db } = fixture;
    const { owner, prompt, rootSessionId, runId } =
      await prepareNativeDelivery();
    const candidate = (await listDEntryNativeRunCandidates(owner))
      .candidates[0]!;
    const { organizationId, workspaceId, personId } = owner;
    const targetId = randomUUID();
    const operationId = randomUUID();
    const task = {
      scope: { organizationId, workspaceId, projectId: null },
      chatSessionId: prompt.threadId,
      runId,
      rootRunId: runId,
      parentRunId: null,
      frozenConfiguration: {
        employeeVersionId: prompt.employeeRelease,
        digest: runtimeLedgerInputDigest(prompt),
      },
    };
    const admitted = deferred<number>();
    const release = deferred<void>();
    const ledger = createRuntimeOperationLedger({
      database: db,
      async admission({ transaction }) {
        const [row] = await transaction<
          { pid: number }[]
        >`select pg_backend_pid() as pid`;
        admitted.resolve(row!.pid);
        await release.promise;
      },
    });
    await db`insert into allrice_execution_targets
      (id,organization_id,workspace_id,target_key,kind,label,state,capabilities)
      values(${targetId},${organizationId},${workspaceId},'a5.recovery','cloud_sandbox','Scoped fixture','online','[]')`;
    await ledger.createRoot({
      task,
      deadlineAt: new Date(Date.now() + 60_000).toISOString(),
      budgets: [
        {
          metric: 'tool_calls',
          unit: 'calls',
          currency: null,
          capacity: 1,
          source: { kind: 'worker', sourceId: 'a5-terminal-fixture' },
        },
      ],
    });
    const digest = runtimeLedgerInputDigest({});
    const input = {
      snapshot: {
        contractVersion: 1,
        binding: {
          task,
          attempt: {
            operationId,
            attemptId: randomUUID(),
            attemptNumber: 1,
            generation: owner.leaseEpoch,
            fence: 1,
          },
          requestedBy: { type: 'user', id: personId },
          policy: { snapshotId: randomUUID(), digest },
          execution: {
            targetId,
            targetKind: 'cloud_sandbox',
            deviceId: null,
            grantId: randomUUID(),
            grantVersion: 1,
            scopeDigest: digest,
            workCopy: { id: randomUUID(), kind: 'cloud_copy' },
          },
          action: 'cloud.process.execute',
          inputDigest: digest,
          dataScope: [],
          baseline: [],
          command: null,
        },
        stepId: null,
        agentInstanceId: null,
        processId: null,
        cancelRequestId: null,
        idempotencyKey: randomUUID(),
        status: 'planned',
        result: null,
      },
      reservations: [
        { metric: 'tool_calls', accountingId: randomUUID(), amount: 1 },
      ],
    } satisfies Parameters<typeof ledger.createOperation>[0];
    const claim = await pinDEntryToolOperationFixture(
      db,
      input.snapshot.binding,
    );
    const creation = ledger.createOperation({
      ...input,
      dEntrySource: { claim, async registerBackendInputs() {} },
    });
    const terminal = () =>
      publishDEntryNativeRunTerminal(
        candidate,
        {
          sessionId: rootSessionId,
          turn: 1,
          sequence: candidate.attempt.cursor + 100,
          reason: 'completed',
          occurredAt: new Date().toISOString(),
        },
        AbortSignal.timeout(5_000),
        { owner },
      );
    let pending: ReturnType<typeof terminal> | undefined;
    try {
      const pid = await Promise.race([
        admitted.promise,
        creation.then(() => {
          throw Error('operation bypassed admission');
        }),
      ]);
      pending = terminal();
      void pending.catch(() => {});
      await vi.waitFor(
        async () => {
          const blockers = await db`select pid from pg_stat_activity
          where ${pid}=any(pg_blocking_pids(pid)) and query like '%allrice_runs%'`;
          expect(blockers).toHaveLength(1);
        },
        { timeout: 3_000 },
      );
    } finally {
      release.resolve();
      await creation;
    }
    expect(await pending).toBe(false);
    expect((await ledger.readOperation(task.scope, operationId)).status).toBe(
      'ready',
    );
    await ledger.cancelDEntryOperation(task.scope, operationId, randomUUID());
    expect(await terminal()).toBe(true);
  });

  it('recovers an atomic failure through a new owner of the original retained VM and root', async () => {
    const { db } = fixture;
    const {
      f,
      context,
      login,
      publishRollout,
      prompt,
      attempt,
      owner,
      readPin,
      runId,
      executionId,
      rootSessionId,
    } = await prepareNativeDelivery();
    const { organizationId, workspaceId, personId } = owner;
    expect(
      (
        await listDEntryNativeRunCandidates({
          ...owner,
          vmInstanceId: randomUUID(),
        })
      ).candidates,
    ).toHaveLength(0);
    const scan = await listDEntryNativeRunCandidates(owner);
    expect(scan.candidates).toHaveLength(1);
    const candidate = scan.candidates[0]!;
    expect(candidate).toMatchObject({ runId, executionId, prompt, attempt });
    const terminal = {
      sessionId: rootSessionId,
      turn: 1,
      sequence: 23,
      reason: 'completed' as const,
      occurredAt: new Date().toISOString(),
    };
    const signal = new AbortController().signal;
    expect(
      await isDEntryNativeRunJournalCurrent(candidate, owner, signal),
    ).toBe(true);
    const coordinate = (parts: (string | number)[]) =>
      createHash('sha256').update(JSON.stringify(parts)).digest('hex');
    const file = '/work/report.md';
    const capture = (callId: string, bytes: string, callSequence = 17) => ({
      ticket: randomUUID(),
      sessionId: rootSessionId,
      turn: 1,
      callId,
      callSequence,
      attemptId: attempt.attemptId,
      cursor: attempt.cursor,
      files: [{ path: file, base64: Buffer.from(bytes).toString('base64') }],
    });
    const stored = new Map<string, Parameters<StoragePort['put']>[0]>();
    const disk = runtimeFixtureStorage(db);
    const storage: StoragePort = {
      async put(object, content) {
        await disk.put(object, content);
        stored.set(object.id, object);
      },
      get: (object) => disk.get(object),
      async delete(object) {
        await disk.delete(object);
        stored.delete(object.id);
      },
      exists: (object) => disk.exists(object),
    };
    let boundaries = 0;
    const onPublished = vi.fn(() => {
      throw Error('speculative preview unavailable');
    });
    const first = capture('first-present', 'exact first bytes');
    await expect(
      publishCapturedDEntryDelivery(
        candidate,
        first,
        storage,
        async (tx) => {
          await assertDEntryNativeDeliveryRun(tx, candidate, owner, signal);
          if (++boundaries === 2) {
            const [connection] = await tx<
              { pid: number }[]
            >`select pg_backend_pid() as pid`;
            const [stopped] = await db<{ stopped: boolean }[]>`
              select pg_terminate_backend(${connection!.pid}::int, 5000) as stopped`;
            expect(stopped?.stopped).toBe(true);
          }
        },
        signal,
        db,
        undefined,
        { onPublished },
      ),
    ).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
    expect(onPublished).not.toHaveBeenCalled();
    expect(boundaries).toBe(2);
    expect(stored.size).toBe(1);
    const [pendingObject] =
      await db`select id,state from allrice_storage_objects where id=${[...stored.keys()][0]!}`;
    expect(pendingObject?.state).toBe('pending');
    const selection = {
      workspaceId,
      threadId: f.session,
      employeeInstanceId: f.assignment,
    };
    const pathDigest = coordinate([rootSessionId, file]);
    await expect(
      findDEntryNativeDelivery(context, selection, pathDigest),
    ).rejects.toThrow();
    const assertCurrent = (
      tx: Parameters<typeof assertDEntryNativeDeliveryRun>[0],
    ) => assertDEntryNativeDeliveryRun(tx, candidate, owner, signal);
    const begin = db.begin.bind(db);
    let replies = 0;
    const lostCommitReply = vi.spyOn(db, 'begin').mockImplementation(((
      operation: (
        tx: Parameters<typeof assertDEntryNativeDeliveryRun>[0],
      ) => Promise<unknown>,
    ) =>
      begin(operation).then((committed) => {
        if (++replies === 2) throw Error('fixture disconnected after COMMIT');
        return committed;
      })) as typeof db.begin);
    try {
      await expect(
        publishCapturedDEntryDelivery(
          candidate,
          first,
          storage,
          assertCurrent,
          signal,
          db,
          undefined,
          { onPublished },
        ),
      ).rejects.toThrow('fixture disconnected after COMMIT');
    } finally {
      lostCommitReply.mockRestore();
    }
    expect(await disk.exists(stored.get(pendingObject!.id)!)).toBe(true);
    // A replacement reader recovers the committed receipt from the same disk.
    await publishCapturedDEntryDelivery(
      candidate,
      first,
      new LocalStorageAdapter(fixture.storageRoot),
      assertCurrent,
      signal,
      db,
      undefined,
      { onPublished },
    );
    expect(onPublished).not.toHaveBeenCalled();
    expect(stored.size).toBe(1);
    expect(await findDEntryNativeDelivery(context, selection, pathDigest)).toBe(
      pendingObject?.id,
    );
    const second = capture('first-present', 'new immutable bytes', 26);
    await publishCapturedDEntryDelivery(
      candidate,
      second,
      storage,
      assertCurrent,
      signal,
      db,
      undefined,
      { onPublished },
    );
    const latest = await findDEntryNativeDelivery(
      context,
      selection,
      pathDigest,
    );
    expect(latest).not.toBe(pendingObject?.id);
    expect(onPublished).toHaveBeenCalledExactlyOnceWith({
      path: file,
      object: expect.objectContaining({ id: latest }),
    });
    expect(await new Response(await disk.get(stored.get(latest)!)).text()).toBe(
      'new immutable bytes',
    );
    expect(
      await findDEntryNativeDelivery(
        context,
        selection,
        pathDigest,
        coordinate([1, 17, 'first-present', 0]),
      ),
    ).toBe(pendingObject?.id);
    await expect(
      findDEntryNativeDelivery(
        context,
        selection,
        pathDigest,
        coordinate([1, 17, 'first-present', 1]),
      ),
    ).rejects.toThrow();
    await expect(
      findDEntryNativeDelivery(
        { ...context, actor: { type: 'user', id: randomUUID() } },
        selection,
        pathDigest,
      ),
    ).rejects.toThrow();
    await expect(
      findDEntryNativeDelivery(
        context,
        { ...selection, employeeInstanceId: randomUUID() },
        pathDigest,
      ),
    ).rejects.toThrow();
    await expect(
      publishCapturedDEntryDelivery(
        candidate,
        capture('first-present', 'replacement'),
        storage,
        assertCurrent,
        signal,
      ),
    ).rejects.toThrow();
    const rows = await db`select v.version, o.visibility, o.state
      from allrice_deliverable_versions v join allrice_storage_objects o on o.id=v.object_id
      where v.session_id=${f.session} order by v.version`;
    expect(rows).toEqual([
      { version: 1, visibility: 'private', state: 'ready' },
      { version: 2, visibility: 'private', state: 'ready' },
    ]);
    const sourceNames = ['POSCAR', 'sample.cif', 'analysis.py', 'figure.SVG'];
    const sourceCapture = {
      ...capture('source-present', '', 27),
      files: sourceNames.map((name) => ({
        path: '/work/' + name,
        base64: Buffer.from(name).toString('base64'),
      })),
    };
    const sourceDelivery = await publishCapturedDEntryDelivery(
      candidate,
      sourceCapture,
      disk,
      assertCurrent,
      signal,
      db,
    );
    expect(sourceDelivery.outcome).toBe('published');
    const delivered = await db`select v.file_name, v.format, o.id, o.media_type
      from allrice_deliverable_versions v join allrice_storage_objects o on o.id=v.object_id
      where v.id in ${db(sourceDelivery.versionIds)}`;
    expect(delivered).toHaveLength(sourceNames.length);
    for (const row of delivered) {
      expect(row).toMatchObject({ format: 'text', media_type: 'text/plain' });
      expect(sourceNames).toContain(row.file_name);
      const { object } = await readWorkbenchFile(context, row.id, db);
      expect(await new Response(await disk.get(object)).text()).toBe(
        row.file_name,
      );
    }

    let didLock!: () => void;
    let releaseLock!: () => void;
    const held = new Promise<void>((resolve) => {
      didLock = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const lock = db.begin(async (tx) => {
      await lockWorkspaceStorageQuota(tx, organizationId, workspaceId);
      didLock();
      await release;
    });
    const bounded = database.createDedicatedDatabase(db, {
      max: 1,
      lockTimeoutMs: 150,
      statementTimeoutMs: 800,
    });
    try {
      await held;
      await expect(
        publishCapturedDEntryDelivery(
          candidate,
          capture('blocked-lock', 'never staged'),
          storage,
          assertCurrent,
          signal,
          bounded,
        ),
      ).rejects.toMatchObject({ code: '55P03' });
      expect(stored.size).toBe(2);
    } finally {
      releaseLock();
      await lock;
      await bounded.end({ timeout: 1 });
    }

    let livenessChecks = 0;
    const canceled = capture(
      'canceled-before-commit',
      'saved but not published',
      31,
    );
    await expect(
      publishCapturedDEntryDelivery(
        candidate,
        canceled,
        storage,
        async (tx) => {
          await assertCurrent(tx);
          if (++livenessChecks === 3)
            throw Error('native offer canceled before COMMIT');
        },
        signal,
      ),
    ).rejects.toThrow('native offer canceled before COMMIT');
    await expect(
      findDEntryNativeDelivery(
        context,
        selection,
        pathDigest,
        coordinate([1, 31, canceled.callId, 0]),
      ),
    ).rejects.toThrow();

    const abandoned = capture('unacknowledged', 'abandoned bytes');
    await expect(
      publishCapturedDEntryDelivery(
        candidate,
        abandoned,
        {
          ...storage,
          async put(object, content) {
            await storage.put(object, content);
            throw Error('storage lost reply');
          },
        },
        assertCurrent,
        signal,
      ),
    ).rejects.toThrow('storage lost reply');
    for (const boundary of ['original login', '4.0 rollout'] as const) {
      const revoked = capture(boundary, 'private bytes pending', 32);
      const newerLogin = await createSession(personId);
      const put = vi.fn(async (...args: Parameters<StoragePort['put']>) => {
        await storage.put(...args);
        if (boundary === 'original login') await revokeSession(login.token);
        else await publishRollout(false);
      });
      try {
        await expect(
          publishCapturedDEntryDelivery(
            candidate,
            revoked,
            { ...storage, put },
            assertCurrent,
            signal,
          ),
        ).rejects.toMatchObject({ code: 'not_found' });
        expect(put).toHaveBeenCalledOnce();
        const newer = await authenticateSession(newerLogin.token, {
          organizationId,
          workspaceId,
        });
        expect(newer?.sessionId).toBeDefined();
        expect(newer?.sessionId).not.toBe(prompt.loginSessionId);
        const [object] = put.mock.calls[0]!;
        expect(
          await db`select state from allrice_storage_objects where id=${object.id}`,
        ).toEqual([{ state: 'pending' }]);
        expect(
          await db`select id from allrice_deliverable_versions where object_id=${object.id}`,
        ).toEqual([]);
        await expect(db.begin(assertCurrent)).rejects.toMatchObject({
          code: 'not_found',
        });
        expect(
          await isDEntryNativeRunJournalCurrent(candidate, owner, signal),
        ).toBe(true);
      } finally {
        if (boundary === 'original login')
          await db`update allrice_sessions set revoked_at=null where id=${prompt.loginSessionId}`;
        else await publishRollout(true);
        await revokeSession(newerLogin.token);
      }
    }

    const expired =
      await db`update allrice_storage_objects set updated_at=clock_timestamp()-interval '2 hours'
      where workspace_id=${workspaceId} and state='pending' returning id`;
    expect(expired).toHaveLength(4);
    await sweepDEntryNativeDeliveryReservations(storage, signal);
    await db`update allrice_storage_objects set deleted_at=clock_timestamp()-interval '6 minutes'
      where workspace_id=${workspaceId} and state='deleted'`;
    await sweepDEntryNativeDeliveryReservations(storage, signal);
    for (const { id } of expired) expect(stored.has(id)).toBe(false);
    expect(stored.size).toBe(2);
    await db.unsafe(`
      create function refuse_native_terminal_fixture() returns trigger
      language plpgsql as $$
      begin
        if new.payload->>'source'='dsh-native-turn-end' then
          raise exception 'fixture missed terminal commit';
        end if;
        return new;
      end $$;
      create trigger refuse_native_terminal_fixture before insert on allrice_run_events
      for each row execute procedure refuse_native_terminal_fixture();
    `);
    try {
      await expect(
        publishDEntryNativeRunTerminal(candidate, terminal, signal, { owner }),
      ).rejects.toThrow('fixture missed terminal commit');
      expect(await getRunForRead(context, workspaceId, runId)).toMatchObject({
        status: 'running',
        completedAt: null,
      });
    } finally {
      await db`drop trigger refuse_native_terminal_fixture on allrice_run_events`;
    }

    const restarted = {
      ...owner,
      vmInstanceId: randomUUID(),
      leaseEpoch: owner.leaseEpoch + 1,
    };
    await db`update person_virtual_machines
      set instance_id=${restarted.vmInstanceId},lease_epoch=${restarted.leaseEpoch}
      where person_id=${personId}`;
    expect(
      await isDEntryNativeRunJournalCurrent(candidate, owner, signal),
    ).toBe(false);
    expect(
      (await listDEntryNativeRunCandidates(owner)).candidates,
    ).toHaveLength(0);
    expect(
      await isDEntryNativeRunJournalCurrent(candidate, restarted, signal),
    ).toBe(true);
    await expect(
      publishCapturedDEntryDelivery(
        candidate,
        capture('stale-epoch', 'stale'),
        storage,
        (tx) => assertDEntryNativeDeliveryRun(tx, candidate, restarted, signal),
        signal,
      ),
    ).rejects.toThrow();
    expect(stored.size).toBe(2);

    expect(
      await isDEntryNativeRunJournalCurrent(
        {
          ...candidate,
          attempt: { ...candidate.attempt, leaseEpoch: restarted.leaseEpoch },
        },
        restarted,
        signal,
      ),
    ).toBe(false);
    expect(
      await isDEntryNativeRunJournalCurrent(
        {
          ...candidate,
          attempt: {
            ...candidate.attempt,
            leaseEpoch: restarted.leaseEpoch + 1,
          },
        },
        restarted,
        signal,
      ),
    ).toBe(false);
    expect(
      await isDEntryNativeRunJournalCurrent(
        {
          ...candidate,
          prompt: { ...candidate.prompt, rootSessionId: 'another-root' },
        },
        restarted,
        signal,
      ),
    ).toBe(false);
    const [reread] = (await listDEntryNativeRunCandidates(restarted))
      .candidates;
    expect(reread).toEqual(candidate);
    expect(await nextRetainedDEntryNativeRunJournalOwner()).toEqual(restarted);
    const leaseOwner = randomUUID();
    await db`update person_virtual_machines
      set lease_owner=${leaseOwner},lease_expires_at=clock_timestamp()+interval '1 minute'
      where person_id=${personId}`;
    try {
      expect(
        await isDEntryNativeRunJournalCurrent(
          candidate,
          restarted,
          signal,
          leaseOwner,
        ),
      ).toBe(true);
      expect(
        await isDEntryNativeRunJournalCurrent(
          candidate,
          restarted,
          signal,
          randomUUID(),
        ),
      ).toBe(false);
      expect(
        await isDEntryNativeRunJournalCurrent(candidate, restarted, signal),
      ).toBe(false);
    } finally {
      await db`update person_virtual_machines
        set lease_owner=null,lease_expires_at=null where person_id=${personId}`;
    }
    // A stale positive Guest read cannot settle the Run after the actual
    // publication boundary has lost its employee binding.
    await db`update allrice_employee_assignments set active=false where id=${f.assignment}`;
    try {
      await expect(
        publishDEntryNativeRunTerminal(candidate, terminal, signal, {
          owner: restarted,
        }),
      ).resolves.toBe(false);
    } finally {
      await db`update allrice_employee_assignments set active=true where id=${f.assignment}`;
    }
    // A successor authenticates with its own adapter. The birth provenance
    // remains the original payload on both the Run and the exact execution.
    expect(
      await publishDEntryNativeRunTerminal(
        {
          ...reread!,
          prompt: { ...reread!.prompt, adapterId: 'new-live-adapter' },
          attempt: {
            ...reread!.attempt,
            profile: 'new-live-adapter',
            nativeInstanceId: randomUUID(),
          },
        },
        terminal,
        signal,
        { owner: restarted },
      ),
    ).toBe(false);
    const racing = await Promise.all([
      publishDEntryNativeRunTerminal(reread!, terminal, signal, {
        owner: restarted,
      }),
      publishDEntryNativeRunTerminal(reread!, terminal, signal, {
        owner: restarted,
      }),
    ]);
    expect(racing.sort()).toEqual([false, true]);
    expect(
      (await listDEntryNativeRunCandidates(restarted)).candidates,
    ).toHaveLength(0);

    const persisted = await getRunForRead(context, workspaceId, runId);
    expect(persisted).toMatchObject({
      generation: '4.0',
      id: runId,
      organizationId,
      workspaceId,
      ownerId: personId,
      threadId: prompt.threadId,
      employeeRelease: prompt.employeeRelease,
      status: 'succeeded',
      completedAt: terminal.occurredAt,
    });
    expect(persisted).not.toHaveProperty('job');
    await db`insert into allrice_run_events
      (organization_id,workspace_id,run_id,sequence,event_type,payload)
      values (${organizationId},${workspaceId},${runId},2,'harness.native',
        '{"source":"dsh-native-execution-evidence-v1","kind":"tool","human":"private-fact"}'::jsonb)`;
    const events = await listRunEvents(context, workspaceId, runId);
    expect(events).toMatchObject([
      { eventId: executionId, runId, type: 'step.started', sequence: 0 },
      {
        runId,
        type: 'run.succeeded',
        sequence: 1,
        occurredAt: terminal.occurredAt,
        payload: { executionId, nativeSequence: 23, reason: 'completed' },
      },
    ]);
    expect(JSON.stringify(events)).not.toContain(prompt.adapterId);
    expect(await listRunEvents(context, workspaceId, runId, 0)).toEqual([
      events[1],
    ]);
    readPin.mockRejectedValueOnce(new DataAccessError('authorization_denied'));
    await expect(
      listRunEvents(context, workspaceId, runId),
    ).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(
      await db`select id from allrice_jobs where run_id=${runId}`,
    ).toHaveLength(0);
    await expect(getRun(context, workspaceId, runId)).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(await getRunForRead(context, workspaceId, f.task.runId)).toEqual(
      await getRun(context, workspaceId, f.task.runId),
    );

    const peer = randomUUID();
    await db`insert into allrice_users(id,email,display_name,password_hash)
      values (${peer},${peer + '@example.test'},'Same workspace peer','not-login')`;
    await db`insert into allrice_memberships(organization_id,workspace_id,user_id,role)
      values (${organizationId},${workspaceId},${peer},'admin')`;
    const peerLogin = await createSession(peer);
    const peerContext = (await authenticateSession(peerLogin.token, {
      organizationId,
      workspaceId,
    }))!;
    await expect(
      getRunForRead(peerContext, workspaceId, runId),
    ).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(
      listRunEvents(peerContext, workspaceId, runId),
    ).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it.each(['prompt', 'delegation'] as const)(
    'offers and publishes a captured native %s file through the employee panels',
    async (source) => {
      const { db } = fixture;
      const {
        f,
        context,
        owner,
        prompt,
        attempt,
        runId,
        executionId,
        readPin,
        publishRollout,
      } = await prepareNativeDelivery(true, source === 'delegation');
      const { organizationId, workspaceId, personId } = owner;
      const peerId = randomUUID();
      await db`insert into allrice_users(id,email,display_name,password_hash)
      values (${peerId},${peerId + '@example.test'},'Material reader','not-login')`;
      await db`insert into allrice_memberships(organization_id,workspace_id,user_id,role)
      values (${organizationId},${workspaceId},${peerId},'member')`;
      const peerEmployee = randomUUID();
      await db.begin(async (tx) => {
        await tx`insert into allrice_employee_assignments
        (id,organization_id,workspace_id,employee_id,employee_version_id,user_id,is_default)
        select ${peerEmployee},organization_id,workspace_id,employee_id,employee_version_id,${peerId},false
        from allrice_employee_assignments where id=${f.assignment}`;
        await ensureGeneralEmployeeInstance(tx, peerEmployee);
      });
      await publishRollout(true, [peerId]);
      const peer = (await authenticateSession(
        (await createSession(peerId)).token,
        {
          organizationId,
          workspaceId,
        },
      ))!;
      const peerThread = await createChatSession(
        peer,
        { workspaceId, employeeInstanceId: peerEmployee },
        { executionGeneration: '4.0' },
      );
      const storage = runtimeFixtureStorage(db);
      const signal = new AbortController().signal;
      const {
        candidates: [candidate],
      } = await listDEntryNativeRunCandidates(owner);
      if (!candidate) throw Error('Expected a native Run candidate');
      const path = '/work/native-present.md';
      const bytes = '# Native present\nPublished exact bytes';
      await publishCapturedDEntryDelivery(
        candidate,
        {
          ticket: randomUUID(),
          sessionId: attempt.sessionId,
          turn: attempt.turn,
          callId: 'native-present',
          callSequence: attempt.cursor + 1,
          attemptId: attempt.attemptId,
          cursor: attempt.cursor,
          files: [{ path, base64: Buffer.from(bytes).toString('base64') }],
        },
        storage,
        (tx) => assertDEntryNativeDeliveryRun(tx, candidate, owner, signal),
        signal,
      );
      const objectId = await findDEntryNativeDelivery(
        context,
        {
          workspaceId,
          threadId: f.session,
          employeeInstanceId: f.assignment,
        },
        createHash('sha256')
          .update(JSON.stringify([attempt.sessionId, path]))
          .digest('hex'),
      );
      readPin.mockRestore();
      // The archived delivery is available independently of the VM and the Run's live phase.
      await db`update allrice_runs set state='succeeded',completed_at=clock_timestamp() where id=${runId}`;
      await db`delete from person_virtual_machines where person_id=${personId}`;
      expect(
        await db`select run_id from allrice_employee_runs where run_id=${runId}`,
      ).toEqual([]);

      const { files } = await readWorkbenchDeliverables(context, {
        workspaceId,
        objectId,
      });
      expect(files).toMatchObject([{ objectId, canPublishReference: true }]);
      const options = { storage, async requireCurrentAccess() {} };
      const deliverables = createDeliverablesPort(options);
      const materials = createEnterpriseMaterialsPort(options);
      const input = {
        workspaceId,
        requestId: randomUUID(),
        origin: 'file' as const,
        objectId,
        purpose: 'Native present',
        audience: { scope: 'company' as const, departmentIds: [] },
      };
      const publish = (actor = context, target = objectId) =>
        materials.publishFile(
          actor,
          {
            ...input,
            workspaceId: actor.workspaceId!,
            objectId: target,
            requestId: randomUUID(),
          },
          (reading) =>
            deliverables.download(actor, { objectId: target }, reading),
          signal,
        );
      await expect(publish(peer)).rejects.toMatchObject({
        code: 'source_unavailable',
      });
      const otherWorkspace = randomUUID();
      await db`insert into allrice_workspaces(id,organization_id,slug,name)
      values (${otherWorkspace},${organizationId},'other-materials','Other workspace')`;
      await db`insert into allrice_memberships(organization_id,workspace_id,user_id,role)
      values (${organizationId},${otherWorkspace},${personId},'admin')`;
      const elsewhere = { ...context, workspaceId: otherWorkspace };
      await expect(publish(elsewhere)).rejects.toMatchObject({
        code: 'source_unavailable',
      });
      const outsider = await createRunAuthorityFixture(db, {
        configure: false,
      });
      const foreign = (await authenticateSession(
        (await createSession(outsider.context.actor.id)).token,
        {
          organizationId: outsider.context.organizationId,
          workspaceId: outsider.workspace,
        },
      ))!;
      await expect(publish(foreign)).rejects.toMatchObject({
        code: 'source_unavailable',
      });

      for (const mismatched of [
        { ...prompt, generation: '3.x' },
        { ...prompt, rootSessionId: 'other-native-root' },
        { ...prompt, threadId: randomUUID() },
        { ...prompt, employeeInstanceId: randomUUID() },
      ]) {
        await db`update allrice_runs set execution_spec=${db.json(mismatched)} where id=${runId}`;
        expect(
          (await readWorkbenchDeliverables(context, { workspaceId, objectId }))
            .files,
        ).toMatchObject([{ objectId, canPublishReference: false }]);
        await expect(publish()).rejects.toMatchObject({
          code: 'source_unavailable',
        });
      }
      await db`update allrice_runs set execution_spec=${db.json(prompt)} where id=${runId}`;
      const wrongScope =
        source === 'delegation'
          ? { ...attempt, parentSessionId: attempt.sessionId }
          : { ...attempt, sessionId: 'another-native-session' };
      for (const wrongStep of [
        wrongScope,
        { ...attempt, turn: null },
        { ...attempt, turn: 0 },
        {
          ...attempt,
          contributingRequestIds: { [prompt.nativeRequestId]: true },
        },
      ]) {
        await db`update allrice_run_events set payload=${db.json(wrongStep)} where id=${executionId}`;
        expect(
          (await readWorkbenchDeliverables(context, { workspaceId, objectId }))
            .files,
        ).toMatchObject([{ objectId, canPublishReference: false }]);
        await expect(publish()).rejects.toMatchObject({
          code: 'source_unavailable',
        });
      }
      await db`delete from allrice_run_events where id=${executionId}`;
      await expect(publish()).rejects.toMatchObject({
        code: 'source_unavailable',
      });
      await db`insert into allrice_run_events(id,organization_id,workspace_id,run_id,sequence,event_type,payload)
      values (${executionId},${organizationId},${workspaceId},${runId},0,'step.started',${db.json(attempt)})`;
      await db`update allrice_memberships set role='viewer' where user_id=${personId}`;
      expect(
        (await readWorkbenchDeliverables(context, { workspaceId, objectId }))
          .files,
      ).toMatchObject([{ objectId, canPublishReference: false }]);
      await expect(publish()).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      await db`update allrice_memberships set role='admin' where user_id=${personId}`;

      const platformTestId = randomUUID();
      await db`insert into allrice_platform_employee_test_runs
      (id,employee_id,revision_id,requested_by_label,status,input,purpose,completed_at)
      select ${platformTestId},employee_id,id,'fixture','succeeded','{}','platform_preview',clock_timestamp()
      from allrice_platform_employee_revisions order by id limit 1`;
      for (const boundary of [
        'pending',
        'expired',
        'deleted',
        'platform',
        'legacy-run',
      ] as const) {
        // Seed independent rows; a real ready object is immutable.
        const target = randomUUID(),
          version = randomUUID();
        const state =
          boundary === 'pending' || boundary === 'deleted' ? boundary : 'ready';
        const platform = boundary === 'platform';
        const sourceRun = boundary === 'legacy-run' ? f.task.runId : runId;
        await db`insert into allrice_storage_objects
        (id,organization_id,workspace_id,owner_id,object_key,category,media_type,size_bytes,checksum,visibility,immutable,state,retention_until,deleted_at,created_at)
        select ${target},organization_id,workspace_id,owner_id,replace(object_key,id::text,${target}),
          category,media_type,size_bytes,checksum,visibility,immutable,${state},
          case when ${boundary === 'expired'} then clock_timestamp()-interval '1 hour' end,
          case when ${state === 'deleted'} then clock_timestamp() end,
          clock_timestamp()-interval '2 hours'
        from allrice_storage_objects where id=${objectId}`;
        await db`insert into allrice_deliverable_versions
        (id,organization_id,workspace_id,owner_id,object_id,series_id,version,session_id,platform_test_run_id,file_name,format)
        values (${version},${organizationId},${workspaceId},${personId},${target},${randomUUID()},1,
          ${platform ? null : f.session},${platform ? platformTestId : null},${boundary + '.md'},'markdown')`;
        await db`insert into allrice_workbench_artifacts
        (version_id,organization_id,workspace_id,owner_id,run_id,kind,provenance,request_id,request_digest)
        values (${version},${organizationId},${workspaceId},${personId},${sourceRun},'file',
          ${db.json({ kind: 'tool_result', runId: sourceRun, operationId: null, stepId: executionId })},
          ${'dsh-delivery:' + randomUUID()},${'sha256:' + '0'.repeat(64)})`;
        await expect(publish(context, target), boundary).rejects.toMatchObject({
          code: 'source_unavailable',
        });
      }
      expect(
        (await materials.listCurrent(peer, { workspaceId }, signal)).references,
      ).toEqual([]);

      const panels = createEnterpriseMaterialsPort({
        storage,
        async requireCurrentAccess(actor, active, tx) {
          active.throwIfAborted();
          await requireEmployeePanelsAccess(
            actor,
            {
              workspaceId,
              employeeInstanceId:
                actor.actor.id === peerId ? peerEmployee : f.assignment,
            },
            tx,
          );
        },
      });
      const publication = await panels.publishFile(
        context,
        input,
        (reading) => deliverables.download(context, { objectId }, reading),
        signal,
      );
      const { revisionId, sourceId } = publication;
      const list = (actor = peer) =>
        panels.query(
          actor,
          { category: 'all', query: 'native-present' },
          signal,
        );
      expect((await list()).references).toMatchObject([
        { revisionId, sourceId },
      ]);
      const claim = await claimReferenceProcessing();
      if (claim?.revisionId !== revisionId)
        throw Error(
          'Expected the published file to enter reference processing',
        );
      const retainedText = await new Response(
        await storage.get(claim.object),
      ).text();
      expect(retainedText).toBe(bytes);
      await finishReferenceProcessing(claim, [
        { content: retainedText, start: 0, end: retainedText.length },
      ]);
      const selected = await panels.captureSelection(
        peer,
        { workspaceId, revisionId },
        signal,
      );
      expect(selected).toMatchObject({
        canReference: true,
        selection: { revisionId, sourceId, fileName: 'native-present.md' },
      });
      const open = () =>
        panels.authorizedRevisionResource(
          peer,
          { workspaceId, revisionId },
          signal,
        );
      expect(await new Response(await (await open()).open(signal)).text()).toBe(
        bytes,
      );
      const { revision, digest, checksum } = selected.selection;
      const readMention = (actor = peer) =>
        withEmployeeFileMentions(
          actor,
          {
            workspaceId,
            employeeInstanceId:
              actor.actor.id === peerId ? peerEmployee : f.assignment,
            employeeVersionId: owner.employeeRelease,
            threadId: actor.actor.id === peerId ? peerThread.id : f.session,
          },
          [
            {
              kind: 'material',
              revisionId,
              sourceId,
              revision,
              digest,
              checksum,
            },
          ],
          signal,
          async (identity) => {
            expect(identity.personId).toBe(actor.actor.id);
          },
          async ([file]) =>
            new Response(await storage.get(file!.object)).text(),
        );
      expect(await readMention()).toBe(bytes);
      const change = (
        actor: typeof context,
        body:
          | {
              action: 'audience';
              audience: { scope: 'personal'; departmentIds: string[] };
            }
          | { action: 'revoke' },
        expectedRevision: number,
      ) =>
        panels.changePublication(
          actor,
          {
            target: { sourceId },
            body: {
              workspaceId,
              requestId: randomUUID(),
              expectedRevision,
              ...body,
            },
          },
          signal,
        );
      const personal = {
        action: 'audience' as const,
        audience: { scope: 'personal' as const, departmentIds: [] },
      };
      await expect(change(peer, personal, 1)).rejects.toMatchObject({
        code: 'not_found',
      });
      await change(context, personal, 1);
      expect((await list()).references).toEqual([]);
      await expect(open()).rejects.toMatchObject({ code: 'not_found' });
      await expect(readMention()).rejects.toMatchObject({
        code: 'REFERENCE_UNAVAILABLE',
      });
      expect((await list(context)).references).toMatchObject([
        { revisionId, sourceId },
      ]);
      await change(context, { action: 'revoke' }, 2);
      await expect(readMention(context)).rejects.toMatchObject({
        code: 'REFERENCE_UNAVAILABLE',
      });
      expect((await list(context)).references).toEqual([]);
      await expect(
        panels.captureSelection(context, { workspaceId, revisionId }, signal),
      ).rejects.toMatchObject({ code: 'REFERENCE_SELECTION_UNAVAILABLE' });
      expect(
        (await readWorkbenchDeliverables(context, { workspaceId, objectId }))
          .files,
      ).toMatchObject([{ objectId, canPublishReference: true }]);
    },
  );
});
