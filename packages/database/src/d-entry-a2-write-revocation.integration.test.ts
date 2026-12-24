import { randomUUID } from 'node:crypto';
import { dEntryEmployeeAgentPresetId } from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from './core/client.ts';
import { DataAccessError } from './data.ts';
import {
  assertDEntryA2WriteOpen,
  finishDEntryA2Write,
  hasUnfinishedDEntryA2Writes,
  lockDEntryA2AttachmentOperation,
  recordDEntryA2ModelSync,
  recordDEntryA2Write,
  requireDEntryA2RevocationDrain,
  settleDEntryA2ModelSync,
  withDEntryA2RevocationDrain,
} from './d-entry-a2-write-revocation.ts';
import { createDEntryAccountHostStore } from './d-entry-account-host.ts';
import { prepareDEntryAccountThread } from './d-entry-account-workbench.ts';
import {
  DEntrySavedThreadUnavailable,
  requireDEntryNativeIdentity,
} from './d-entry.ts';
import { createDEntryCutoverGateStore } from './d-entry-account-cutover.ts';
import {
  dEntryTaskWakeChannel,
  type DEntryTaskWake,
} from './d-entry-task-queue/wakeups.ts';
import {
  DEntryAccountModelPolicyBusy,
  readDEntryAccountModelPool,
} from './d-entry-account-model-selection.ts';
import {
  DEntryAccountPublicationSchema,
  DEntryAccountPublicationSourceDenied,
  DEntryAccountPublicationStale,
  publishDEntryAccountOutput,
  type DEntryAccountPublicationSource,
} from './d-entry-account-publication.ts';
import { createEmployeeAdministrationFixture } from './employee-administration.fixture.ts';
import {
  claimDEntryEmployeeSessionRoot,
  pinDEntryEmployeeSession,
} from './d-entry-employee-session.ts';
import { dEntryReleasePolicyKey } from './d-entry-release-policy.ts';
import { readSkillDispatchFence } from './d-entry-skill-fence.ts';
import { archiveUnavailableDEntryAccountSession } from './d-entry-native-root.ts';
import { createEmployeeInstance } from './employees/employee-instances.ts';
import { authenticateSession, createSession } from './identity.ts';
import { createRunAuthorityFixture } from './run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from './runtime.fixture.ts';
import { createChatSession } from './workspace/service.ts';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;
const denied = { code: 'authorization_denied' };

suite('A2 durable write admission and revocation on PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;

  beforeAll(async () => {
    vi.stubEnv('ALLRICE_DSH_NATIVE_ARTIFACT_ID', 'sha256:' + 'a'.repeat(64));
    fixture = await createRuntimeFixtureDatabase({
      ownSchemaOnly: true,
      ownDatabase: true,
    });
    vi.spyOn(database, 'getDatabase').mockReturnValue(fixture.db);
  }, 120_000);

  afterAll(async () => {
    try {
      await fixture?.close();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  }, 30_000);

  async function setup() {
    const { db } = fixture;
    const f = await createRunAuthorityFixture(db, { configure: false });
    const login = await createSession(f.user);
    const context = await authenticateSession(login.token, {
      organizationId: f.org,
      workspaceId: f.workspace,
    });
    if (!context) throw Error('fixture login failed');
    await db`delete from allrice_settings where scope_type='system' and key=${dEntryReleasePolicyKey}`;
    await db`insert into allrice_settings(scope_type,key,value)
      values ('system',${dEntryReleasePolicyKey},${db.json({
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections: [{ organizationId: f.org, personId: f.user }],
      })})`;

    const vm = {
      organizationId: f.org,
      personId: f.user,
      vmId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: 1,
    };
    await db`insert into person_virtual_machines
      (person_id,organization_id,vm_id,instance_id,lease_epoch,phase,disk_tier,native_created,egress_receipt,verified_web_slot_capacity)
      values (${vm.personId},${vm.organizationId},${vm.vmId},${vm.instanceId},${vm.leaseEpoch},
        'running','warm',true,'{}',20)`;
    const store = createDEntryAccountHostStore(db);
    const { record } = await store.reserve(vm);
    const host = record.key;
    const jobId = 'a2-fixture-' + host.generation;
    await store.registerJob(host, jobId);
    await store.publishReady(host);

    async function employeeSession(name: string) {
      const employee = await createEmployeeInstance(context!, {
        expectedOwnerId: f.user,
        workspaceId: f.workspace,
        requestId: randomUUID(),
        profile: { name },
      });
      const thread = await createChatSession(
        context!,
        {
          workspaceId: f.workspace,
          employeeInstanceId: employee.id,
          title: 'A2 write revocation fixture',
        },
        { executionGeneration: '4.0' },
      );
      const target = {
        organizationId: f.org,
        personId: f.user,
        vmId: vm.vmId,
        workspaceId: f.workspace,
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
      const proposed = {
        ...target,
        nativeSessionId: randomUUID(),
        parentNativeSessionId: null,
        preset,
      };
      const binding = await db.begin(async (tx) => {
        const claim = await claimDEntryEmployeeSessionRoot(tx, target, {
          ...preset,
          instructions: 'isolated fixture',
        });
        expect(claim).toBeTruthy();
        return pinDEntryEmployeeSession(tx, proposed);
      });
      const [assignment] = await db<{ employee_id: string }[]>`
        select employee_id from allrice_employee_assignments where id=${employee.assignmentId}`;
      if (!assignment) throw Error('fixture assignment missing');
      return {
        binding,
        employeeId: assignment.employee_id,
        assignmentId: employee.assignmentId,
        start(operationId: string) {
          return store.withWriter(host, ({ tx }) =>
            recordDEntryA2Write(tx, host, jobId, binding, operationId),
          );
        },
        finish(operationId: string) {
          return db.begin((tx) =>
            finishDEntryA2Write(
              tx,
              host,
              jobId,
              binding.nativeSessionId,
              operationId,
            ),
          );
        },
        open() {
          return db.begin((tx) => assertDEntryA2WriteOpen(tx, binding));
        },
      };
    }
    return { db, f, host, jobId, store, employeeSession, login, context };
  }

  it('records a native schedule occurrence once and rejects a different Guest job', async () => {
    const { db, host, jobId, store, employeeSession } = await setup();
    const { binding, finish } = await employeeSession(
      'Register my daily check-in',
    );
    const occurrence = randomUUID();
    const attempt = randomUUID();
    const retry = randomUUID();
    const register = (job: string, id: string) =>
      store.withWriter(host, (writer) =>
        writer.recordScheduleWrite(job, binding, occurrence, id),
      );

    await expect(register('another-job', attempt)).rejects.toThrow();
    await register(jobId, attempt);
    await finish(attempt);
    await expect(register(jobId, retry)).rejects.toThrow();
    const rows =
      await db`select operation_id, native_session_id, job_id, completion_kind
      from allrice_d_entry_a2_write_operations
      where operation_id in ${db([occurrence, attempt, retry])}`;
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining(
        [occurrence, attempt].map((id) => ({
          operation_id: id,
          native_session_id: binding.nativeSessionId,
          job_id: jobId,
          completion_kind: 'guest-joined',
        })),
      ),
    );
  });

  it('separates picker drift, expired login, and trusted publication denial', async () => {
    const { db, f, login, context, host, jobId, employeeSession } =
      await setup();
    const { binding, employeeId } = await employeeSession('Publication picker');
    const cutover = createDEntryCutoverGateStore(db);
    const plan = {
      cutoverId: randomUUID(),
      fence: randomUUID(),
      generation: '41',
      plan: '1'.repeat(64),
    };
    await cutover.freeze(plan);
    expect(
      (await cutover.openOnce(plan, '2'.repeat(64), async () => '2'.repeat(64)))
        .state,
    ).toBe('new-open');
    const proof = {
      organizationId: f.org,
      workspaceId: f.workspace,
      personId: f.user,
      loginSessionId: context.sessionId,
      owner: {
        accountId: randomUUID(),
        vmId: host.vmId,
        instanceId: host.instanceId,
        generation: host.generation,
        leaseEpoch: host.leaseEpoch,
        jobId,
      },
      sources: [
        {
          employeeInstanceId: binding.employeeInstanceId,
          threadId: binding.threadId,
          nativeSessionId: binding.nativeSessionId,
          modelSelectionRevision: null,
        },
      ],
    };
    const enqueue = vi.fn();
    const publish = (stale = false) =>
      publishDEntryAccountOutput(
        stale
          ? {
              ...proof,
              sources: [{ ...proof.sources[0]!, modelSelectionRevision: 1 }],
            }
          : proof,
        login.token,
        new AbortController().signal,
        enqueue,
        db,
      );
    await expect(publish()).resolves.toBeUndefined();
    expect(enqueue).toHaveBeenCalledOnce();
    await expect(publish(true)).rejects.toBeInstanceOf(
      DEntryAccountPublicationStale,
    );
    const skills = (defaultEnabled: boolean) =>
      db.json({
        office: {
          revision: 1,
          installationRevision: 1,
          installed: true,
          defaultEnabled,
          employees: {},
        },
      });
    const skillKey = `vocational-skill-v1:${f.org}`;
    await db`insert into allrice_settings(scope_type,scope_id,key,value,updated_by)
      values('user',${f.user},${skillKey},${skills(true)},${f.user})`;
    const skillFence = await readSkillDispatchFence(
      binding,
      new AbortController().signal,
      db,
    );
    const receipt = DEntryAccountPublicationSchema.parse({
      ...proof,
      sources: [{ ...proof.sources[0]!, skillFence }],
    });
    const sendSkills = vi.fn();
    const publishSkills = () =>
      publishDEntryAccountOutput(
        receipt,
        login.token,
        new AbortController().signal,
        sendSkills,
        db,
      );
    await expect(publishSkills()).resolves.toBeUndefined();
    await db`update allrice_settings set value=${skills(false)}
      where scope_type='user' and scope_id=${f.user} and key=${skillKey}`;
    await expect(publishSkills()).rejects.toBeInstanceOf(
      DEntryAccountPublicationSourceDenied,
    );
    expect(sendSkills).toHaveBeenCalledOnce();
    const portalExpiresAt = Date.now() + 30_000;
    const portalEnqueue = vi.fn();
    const publishPortal = () =>
      publishDEntryAccountOutput(
        { ...proof, portalExpiresAt },
        login.token,
        new AbortController().signal,
        portalEnqueue,
        db,
      );
    await expect(publishPortal()).resolves.toBeUndefined();
    const afterPortalExpiry = () => {
      const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(portalExpiresAt);
      try {
        return publishPortal();
      } finally {
        clock.mockRestore();
      }
    };
    await expect(afterPortalExpiry()).rejects.toMatchObject({
      code: 'authentication_required',
    });
    expect(portalEnqueue).toHaveBeenCalledOnce();

    const waitForPublication = async (hold: TransactionSql, query: string) => {
      const [holder] = await hold<
        { pid: number }[]
      >`select pg_backend_pid() as pid`;
      if (!holder) throw Error('publication blocker missing');
      return vi.waitFor(
        async () => {
          const rows = await db<
            { pid: number }[]
          >`select pid from pg_stat_activity
            where usename=current_user and ${holder.pid}=any(pg_blocking_pids(pid))
            and query like ${query}`;
          expect(rows).toHaveLength(1);
          return rows[0]!;
        },
        { timeout: 400, interval: 10 },
      );
    };
    // The delay is injected only after PG has blocked on this fixture's
    // member row. The session still has time left when PG returns.
    const now = performance.now.bind(performance);
    let queryDelayMs = 0;
    const clock = vi
      .spyOn(performance, 'now')
      .mockImplementation(() => now() + queryDelayMs);
    try {
      const { outcome } = await db.begin(async (hold) => {
        await hold`select id from allrice_memberships where organization_id=${f.org} and user_id=${f.user} for update`;
        await db`update allrice_sessions
          set expires_at=clock_timestamp()+interval '750 milliseconds'
          where id=${context.sessionId}`;
        const outcome = publish().catch((error: unknown) => error);
        await waitForPublication(hold, '%with organization as materialized%');
        queryDelayMs = 850;
        return { outcome };
      });
      expect(await outcome).toMatchObject({
        message: 'D_ENTRY_ACCOUNT_LOGIN_WINDOW_UNCERTAIN',
      });
      const [session] = await db`select expires_at>clock_timestamp() as active
        from allrice_sessions where id=${context.sessionId}`;
      expect(session?.active).toBe(true);
    } finally {
      clock.mockRestore();
      await db`update allrice_sessions
        set expires_at=clock_timestamp()+interval '1 hour'
        where id=${context.sessionId}`;
    }

    // Release is checked only after the login result has been recorded.
    const disconnectAfterLogin = () =>
      db.begin(async (hold) => {
        await hold`select key from allrice_settings where scope_type='system' and key=${dEntryReleasePolicyKey} for update`;
        const outcome = publish().catch((error: unknown) => error);
        const reader = await waitForPublication(hold, '%allrice_settings%');
        const [stopped] = await db<
          { stopped: boolean }[]
        >`select pg_terminate_backend(${reader.pid}) as stopped`;
        expect(stopped?.stopped).toBe(true);
        return outcome;
      });
    const disconnected = await disconnectAfterLogin();
    expect(disconnected).toBeInstanceOf(Error);
    expect(disconnected).not.toBeInstanceOf(DataAccessError);
    await db.begin(async (tx) => {
      await tx`update allrice_codex_subscriptions set enabled=false where enabled and slot<>1`;
      await tx`update allrice_codex_subscriptions set enabled=true where slot=1`;
    });
    const [route] = await readDEntryAccountModelPool(binding, db);
    if (!route?.efforts.length) throw Error('fixture model route missing');
    const routed = {
      ...proof,
      sources: [
        {
          ...proof.sources[0]!,
          modelRoutes: [
            {
              connectionId: route.connectionId,
              provider: route.provider,
              model: route.model,
              efforts: route.efforts,
            },
          ],
        },
      ],
    };
    const publishRouted = () =>
      publishDEntryAccountOutput(
        routed,
        login.token,
        new AbortController().signal,
        enqueue,
        db,
      );
    const whilePolicyBusy = <T>(
      verify: (publication: Promise<void>) => Promise<T>,
    ) =>
      db.begin(async (tx) => {
        await tx`select pg_advisory_xact_lock(hashtextextended(${'employee-model-policy:' + employeeId}, 0))`;
        await expect(
          db.begin((reader) =>
            readDEntryAccountModelPool(binding, reader, true),
          ),
        ).rejects.toBeInstanceOf(DEntryAccountModelPolicyBusy);
        return verify(publishRouted());
      });
    const whileSubscriptionBusy = <T>(
      verify: (publication: Promise<void>) => Promise<T>,
    ) =>
      db.begin(async (tx) => {
        const [enabled] =
          await tx`select slot from allrice_codex_subscriptions where enabled for update`;
        expect(enabled?.slot).toBe(1);
        return verify(publishRouted());
      });
    await whilePolicyBusy((publication) =>
      expect(publication).rejects.toBeInstanceOf(DEntryAccountModelPolicyBusy),
    );
    await whileSubscriptionBusy((publication) =>
      expect(publication).rejects.toMatchObject({ code: '55P03' }),
    );
    await db`update allrice_sessions
      set created_at=clock_timestamp() - interval '2 seconds',
          expires_at=clock_timestamp() - interval '1 second'
      where id=${context.sessionId}`;
    await expect(publish(true)).rejects.toMatchObject({
      code: 'authentication_required',
    });
    expect(await disconnectAfterLogin()).toMatchObject({
      code: 'authentication_required',
    });
    await whilePolicyBusy((publication) =>
      expect(publication).rejects.toMatchObject({
        code: 'authentication_required',
      }),
    );
    await whileSubscriptionBusy((publication) =>
      expect(publication).rejects.toMatchObject({
        code: 'authentication_required',
      }),
    );
    await db`update allrice_memberships set active=false where organization_id=${f.org} and user_id=${f.user}`;
    await expect(publish(true)).rejects.toMatchObject(denied);
    await expect(afterPortalExpiry()).rejects.toMatchObject(denied);
    await whilePolicyBusy((publication) =>
      expect(publication).rejects.toMatchObject(denied),
    );
    await whileSubscriptionBusy((publication) =>
      expect(publication).rejects.toMatchObject(denied),
    );
    expect(enqueue).toHaveBeenCalledOnce();
    expect(portalEnqueue).toHaveBeenCalledOnce();
  });

  it('pins a selection roster in a constant number of PostgreSQL statements', async () => {
    const { db, f, login, context, host, jobId, employeeSession } =
      await setup();
    const store = createDEntryCutoverGateStore(db);
    await db`update person_virtual_machines set verified_web_slot_capacity = 64
      where person_id = ${f.user} and vm_id = ${host.vmId}`;
    if (!(await store.read()).gate) {
      const plan = {
        cutoverId: randomUUID(),
        fence: randomUUID(),
        generation: '41',
        plan: '1'.repeat(64),
      };
      await store.freeze(plan);
      await store.openOnce(plan, '2'.repeat(64), async () => '2'.repeat(64));
    }
    const proof = {
      organizationId: f.org,
      workspaceId: f.workspace,
      personId: f.user,
      loginSessionId: context.sessionId,
      owner: {
        accountId: randomUUID(),
        vmId: host.vmId,
        instanceId: host.instanceId,
        generation: host.generation,
        leaseEpoch: host.leaseEpoch,
        jobId,
      },
    };
    const sources: DEntryAccountPublicationSource[] = [];
    const counts: number[] = [];
    const enqueue = vi.fn();
    const publish = () =>
      publishDEntryAccountOutput(
        { ...proof, sources },
        login.token,
        new AbortController().signal,
        enqueue,
        db,
      );
    for (const size of [1, 8, 50]) {
      while (sources.length < size) {
        const { binding } = await employeeSession('Roster ' + sources.length);
        const {
          employeeInstanceId,
          threadId,
          nativeSessionId,
          nativeWorkspaceId,
        } = binding;
        sources.push({
          employeeInstanceId,
          threadId,
          nativeSessionId,
          nativeWorkspaceId,
        });
      }
      const previous = db.options.debug;
      const statements: string[] = [];
      db.options.debug = (_connection, sql) => statements.push(sql);
      try {
        await publish();
      } finally {
        db.options.debug = previous;
      }
      expect(
        statements.filter((sql) =>
          sql.includes('from allrice_d_entry_employee_sessions'),
        ),
      ).toEqual([expect.stringContaining('from allrice_chat_sessions')]);
      counts.push(statements.length);
    }
    expect(counts).toEqual([counts[0], counts[0], counts[0]]);
    expect(enqueue).toHaveBeenCalledTimes(3);

    const last = sources.at(-1)!;
    await db`update allrice_chat_sessions set archived_at = now() where id = ${last.threadId!}`;
    await expect(publish()).rejects.toMatchObject({
      code: 'authorization_denied',
      selection: {
        threadId: last.threadId,
        employeeInstanceId: last.employeeInstanceId,
      },
    });
    expect(enqueue).toHaveBeenCalledTimes(3);
  }, 30_000);

  it('orders publication with deployment-only revocation and yields to a pending catalog withdrawal', async () => {
    const { db, f, context, login, host, jobId, employeeSession } =
      await setup();
    const { binding, employeeId, assignmentId } = await employeeSession(
      'Switch to my deployed employee',
    );
    const platform = await createEmployeeAdministrationFixture(db);
    const [deployment] = await db<{ id: string }[]>`
      insert into allrice_platform_employee_tenant_assignments
        (employee_id,revision_id,organization_id,workspace_id,tenant_employee_id,tenant_employee_version_id)
      select ${platform.employeeId},${platform.revisionId},a.organization_id,
        a.workspace_id,a.employee_id,a.employee_version_id
      from allrice_employee_assignments a where a.id=${assignmentId}
      returning id`;
    if (!deployment) throw Error('Missing fixture deployment');
    const cutover = createDEntryCutoverGateStore(db);
    if (!(await cutover.read()).gate) {
      const plan = {
        cutoverId: randomUUID(),
        fence: randomUUID(),
        generation: '41',
        plan: '1'.repeat(64),
      };
      await cutover.freeze(plan);
      await cutover.openOnce(plan, '2'.repeat(64), async () => '2'.repeat(64));
    }
    const enqueue = vi.fn();
    const publish = () =>
      publishDEntryAccountOutput(
        {
          organizationId: f.org,
          workspaceId: f.workspace,
          personId: f.user,
          loginSessionId: context.sessionId,
          owner: {
            accountId: randomUUID(),
            vmId: host.vmId,
            instanceId: host.instanceId,
            generation: host.generation,
            leaseEpoch: host.leaseEpoch,
            jobId,
          },
          sources: [
            {
              employeeInstanceId: binding.employeeInstanceId,
              threadId: binding.threadId,
              nativeSessionId: binding.nativeSessionId,
            },
          ],
        },
        login.token,
        AbortSignal.timeout(5_000),
        enqueue,
        db,
      );
    await db`update allrice_platform_employee_tenant_assignments set active=false where id=${deployment.id}`;
    await expect(publish()).rejects.toMatchObject(denied);
    await db`update allrice_platform_employee_tenant_assignments set active=true where id=${deployment.id}`;
    const { publication } = await db.begin(async (hold) => {
      const [holder] = await hold<{ pid: number }[]>`
        select pg_backend_pid() as pid`;
      await hold`select thread_id from allrice_d_entry_employee_sessions
        where vm_id=${host.vmId} and native_session_id=${binding.nativeSessionId}
        for update`;
      const publication = publish().catch((cause: unknown) => cause);
      await vi.waitFor(
        async () => {
          const [waiting] = await db`select pid from pg_stat_activity
          where usename=current_user and ${holder!.pid}=any(pg_blocking_pids(pid))
            and query like '%with catalog as materialized%'`;
          expect(waiting).toBeDefined();
        },
        { timeout: 400, interval: 10 },
      );
      // At this point publication has its deployment lock, but no bytes have
      // been queued. A direct deployment update must wait for publication.
      expect(enqueue).not.toHaveBeenCalled();
      await expect(
        db.begin(async (direct) => {
          await direct`set local lock_timeout='50ms'`;
          await direct`update allrice_platform_employee_tenant_assignments
          set active=false where id=${deployment.id}`;
        }),
      ).rejects.toMatchObject({ code: '55P03' });
      return { publication };
    });
    await expect(publication).resolves.toBeUndefined();
    await db.begin(async (withdraw) => {
      // The catalog writer takes the deployment before the assignment.
      // Publication releases its locks on contention so withdrawal can finish.
      await withdraw`update allrice_platform_employee_tenant_assignments
        set active=false where id=${deployment.id}`;
      await expect(publish()).rejects.toMatchObject({ code: '55P03' });
      await withdraw`update allrice_employee_assignments set active=false where id=${assignmentId}`;
      await withdraw`update allrice_employees set status='archived' where id=${employeeId}`;
    });
    await expect(publish()).rejects.toMatchObject(denied);
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it('settles only the exact model-sync registration across a lost commit acknowledgement', async () => {
    const { db, host, jobId, store, employeeSession } = await setup();
    const { binding } = await employeeSession('Model sync write');
    const operationId = randomUUID();
    let sequence: string | undefined;
    const lost = Error('lost model sync commit acknowledgement');
    const reserve = () =>
      store.withWriter(host, async ({ tx }) => {
        return (sequence = await recordDEntryA2ModelSync(
          tx,
          host,
          jobId,
          binding,
          operationId,
        ));
      });
    const settle = (sequence: string, outcome: 'not-sent' | 'joined') =>
      db.begin((tx) =>
        settleDEntryA2ModelSync(
          tx,
          host,
          jobId,
          {
            sessionId: binding.nativeSessionId,
            operationId,
            sequence,
          },
          outcome,
        ),
      );
    await expect(
      reserve().then(() => {
        throw lost;
      }),
    ).rejects.toBe(lost);
    expect(await hasUnfinishedDEntryA2Writes(host, db)).toBe(true);
    const first = sequence!;
    await settle(first, 'not-sent');
    const second = await reserve();
    expect(second).not.toBe(first);
    await settle(first, 'not-sent');
    await settle(first, 'joined');
    expect(await hasUnfinishedDEntryA2Writes(host, db)).toBe(true);
    await settle(second, 'joined');
    await settle(second, 'joined');
    await expect(reserve()).rejects.toMatchObject(denied);
    expect(await hasUnfinishedDEntryA2Writes(host, db)).toBe(false);
  });

  it('joins the original attachment registration after an ambiguous commit', async () => {
    const { db, host, jobId, store, employeeSession } = await setup();
    const employee = await employeeSession('A2 attachment registration');
    const operationId = randomUUID();
    let inserted!: () => void;
    let release!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      inserted = resolve;
    });
    const canCommit = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = store.withWriter(host, async ({ tx }) => {
      await lockDEntryA2AttachmentOperation(tx, operationId);
      await recordDEntryA2Write(tx, host, jobId, employee.binding, operationId);
      inserted();
      await canCommit;
    });
    const simulatedClientLoss = Error('Commit acknowledgement lost');
    const returned = original.then(() => {
      throw simulatedClientLoss;
    });
    const observed = expect(returned).rejects.toBe(simulatedClientLoss);
    function join(id: string) {
      return db.begin((tx) =>
        finishDEntryA2Write(
          tx,
          host,
          jobId,
          employee.binding.nativeSessionId,
          id,
          'possibly-committed',
        ),
      );
    }
    try {
      await inFlight;
      await expect(join(operationId)).rejects.toMatchObject({ code: '55P03' });
    } finally {
      release();
      await observed;
    }
    expect(await hasUnfinishedDEntryA2Writes(host, db)).toBe(true);
    await join(operationId);
    await join(operationId);
    expect(await hasUnfinishedDEntryA2Writes(host, db)).toBe(false);
    await join(randomUUID());
  });

  it('commits a scoped freeze before waiting, keeps sibling writes open, and commits after the exact namespace join', async () => {
    const { db, f, host, jobId, employeeSession } = await setup();
    const a = await employeeSession('A2 revocation A');
    const b = await employeeSession('A2 revocation B');
    const operationId = randomUUID();
    await expect(
      db.begin((tx) =>
        recordDEntryA2Write(tx, host, 'wrong-job', a.binding, randomUUID()),
      ),
    ).rejects.toMatchObject(denied);
    await a.start(operationId);
    await expect(a.start(operationId)).rejects.toMatchObject(denied);
    expect(await hasUnfinishedDEntryA2Writes(host, db)).toBe(true);
    await expect(
      db.begin((tx) =>
        finishDEntryA2Write(
          tx,
          host,
          jobId,
          b.binding.nativeSessionId,
          operationId,
        ),
      ),
    ).rejects.toMatchObject(denied);

    const authorized = vi.fn();
    const mutation = withDEntryA2RevocationDrain(
      (run) => db.begin(run),
      async (tx) => {
        authorized();
        await requireDEntryA2RevocationDrain(tx, {
          kind: 'instance',
          organizationId: f.org,
          workspaceId: f.workspace,
          employeeInstanceId: a.binding.employeeInstanceId,
        });
        await tx`update allrice_employee_instances set archived_at=clock_timestamp()
          where id=${a.binding.employeeInstanceId}`;
      },
    );
    try {
      await vi.waitFor(async () => {
        expect(
          await db`select subject_id from allrice_d_entry_a2_revocation_freezes where organization_id=${f.org}`,
        ).toEqual([{ subject_id: a.binding.employeeInstanceId }]);
      });
      const [archive] =
        await db`select archived_at from allrice_employee_instances where id=${a.binding.employeeInstanceId}`;
      expect(archive?.archived_at).toBeNull();
      await expect(a.open()).rejects.toMatchObject(denied);
      await expect(
        db.begin((tx) =>
          assertDEntryA2WriteOpen(tx, a.binding, {
            pinRoot: true,
            publication: true,
          }),
        ),
      ).rejects.toMatchObject(denied);
      await expect(a.start(randomUUID())).rejects.toMatchObject(denied);
      await expect(b.open()).resolves.toBeUndefined();
      const siblingOperation = randomUUID();
      await b.start(siblingOperation);
      await b.finish(siblingOperation);
    } finally {
      await a.finish(operationId);
      await mutation;
    }
    expect(authorized).toHaveBeenCalledTimes(2);
    expect(
      await db`select subject_id from allrice_d_entry_a2_revocation_freezes where organization_id=${f.org}`,
    ).toEqual([]);
    await expect(a.start(randomUUID())).rejects.toMatchObject(denied);
    await expect(a.finish(operationId)).resolves.toBeUndefined();
    expect(await hasUnfinishedDEntryA2Writes(host, db)).toBe(false);
  }, 30_000);

  it('keeps an expired abandoned freeze until exact completion without blocking newer registrations afterward', async () => {
    const { db, f, host, employeeSession } = await setup();
    const a = await employeeSession('A2 member revocation');
    const operationId = randomUUID();
    await a.start(operationId);
    const revoke = (authorized: () => void) =>
      withDEntryA2RevocationDrain(
        (run) => db.begin(run),
        async (tx) => {
          authorized();
          await requireDEntryA2RevocationDrain(tx, {
            kind: 'member',
            organizationId: f.org,
            workspaceId: null,
            personId: f.user,
          });
          await tx`update allrice_memberships set active=false where id=${f.membership}`;
        },
      );
    await expect(revoke(() => {})).rejects.toThrow('employee_access_busy');
    await vi.waitFor(
      async () => {
        expect(
          await db`select retry_until <= clock_timestamp() as expired
          from allrice_d_entry_a2_revocation_freezes where organization_id=${f.org}`,
        ).toEqual([{ expired: true }]);
      },
      { timeout: 3_500 },
    );
    await expect(a.open()).rejects.toMatchObject(denied);
    await expect(a.start(randomUUID())).rejects.toMatchObject(denied);
    expect(await hasUnfinishedDEntryA2Writes(host, db)).toBe(true);

    await a.finish(operationId);
    await expect(
      revoke(() => {
        throw Error('fixture_stale_cas');
      }),
    ).rejects.toThrow('fixture_stale_cas');
    expect(
      await db`select workspace_id from allrice_d_entry_a2_revocation_freezes where organization_id=${f.org}`,
    ).toEqual([{ workspace_id: null }]);
    await expect(a.open()).resolves.toBeUndefined();
    const laterOperationId = randomUUID();
    await expect(a.start(laterOperationId)).resolves.toBeUndefined();
    await expect(a.open()).resolves.toBeUndefined();
    expect(await hasUnfinishedDEntryA2Writes(host, db)).toBe(true);
    await a.finish(laterOperationId);

    await revoke(() => {});
    expect(
      await db`select workspace_id from allrice_d_entry_a2_revocation_freezes where organization_id=${f.org}`,
    ).toEqual([]);
    await expect(a.open()).rejects.toMatchObject(denied);
  }, 30_000);

  it('keeps an unrelated person writable while the final membership transaction holds its locks', async () => {
    const { db, f, host, jobId, store, employeeSession } = await setup();
    const unaffected = await employeeSession('A2 unaffected member');
    const member = randomUUID();
    const membership = randomUUID();
    await db`insert into allrice_users (id,email,display_name,password_hash)
      values (${member},${member + '@example.test'},'A2 revoked member','not-login')`;
    await db`insert into allrice_memberships (id,organization_id,workspace_id,user_id,role)
      values (${membership},${f.org},${f.workspace},${member},'member')`;

    let holding!: () => void;
    const finalAcquired = new Promise<void>((resolve) => (holding = resolve));
    let release!: () => void;
    const allowCommit = new Promise<void>((resolve) => (release = resolve));
    const revocation = withDEntryA2RevocationDrain(
      (run) => db.begin(run),
      async (tx) => {
        await tx`select id from allrice_memberships where id=${membership} for update`;
        await requireDEntryA2RevocationDrain(tx, {
          kind: 'member',
          organizationId: f.org,
          workspaceId: f.workspace,
          personId: member,
        });
        await tx`update allrice_memberships set active=false where id=${membership}`;
        holding();
        await allowCommit;
      },
    );
    try {
      await Promise.race([finalAcquired, revocation]);
      await expect(
        db.begin(async (tx) => {
          await tx`set local statement_timeout='500ms'`;
          await assertDEntryA2WriteOpen(tx, unaffected.binding);
        }),
      ).resolves.toBeUndefined();
      const operation = randomUUID();
      await expect(
        store.withWriter(host, async ({ tx }) => {
          await tx`set local statement_timeout='500ms'`;
          await recordDEntryA2Write(
            tx,
            host,
            jobId,
            unaffected.binding,
            operation,
          );
        }),
      ).resolves.toBeUndefined();
      await unaffected.finish(operation);
    } finally {
      release();
      await revocation;
    }
  }, 30_000);

  it('orders matched new registrations after the final prechecked membership change', async () => {
    const { db, f, host, jobId, store, employeeSession } = await setup();
    const employee = await employeeSession('A2 targeted member');
    let holding!: () => void;
    const finalAcquired = new Promise<void>((resolve) => (holding = resolve));
    let release!: () => void;
    const allowCommit = new Promise<void>((resolve) => (release = resolve));
    const revocation = withDEntryA2RevocationDrain(
      (run) => db.begin(run),
      async (tx) => {
        await tx`select id from allrice_memberships where id=${f.membership} for update`;
        await requireDEntryA2RevocationDrain(tx, {
          kind: 'member',
          organizationId: f.org,
          workspaceId: f.workspace,
          personId: f.user,
        });
        holding();
        await allowCommit;
        await tx`update allrice_memberships set active=false where id=${f.membership}`;
      },
    );
    const operationId = randomUUID();
    try {
      await Promise.race([finalAcquired, revocation]);
      await expect(
        store.withWriter(host, async ({ tx }) => {
          await tx`set local statement_timeout='500ms'`;
          await recordDEntryA2Write(
            tx,
            host,
            jobId,
            employee.binding,
            operationId,
          );
        }),
      ).rejects.toMatchObject(denied);
      expect(await hasUnfinishedDEntryA2Writes(host, db)).toBe(false);
    } finally {
      release();
      await revocation;
    }
    await expect(employee.start(operationId)).rejects.toMatchObject(denied);
  }, 30_000);

  it('releases the A3 writer after contended admission so a sibling on the same Host can register', async () => {
    const { db, f, host, jobId, store, employeeSession } = await setup();
    const target = await employeeSession('A2 targeted employee');
    const sibling = await employeeSession('A2 sibling employee');
    let holding!: () => void;
    const finalAcquired = new Promise<void>((resolve) => (holding = resolve));
    let release!: () => void;
    const allowCommit = new Promise<void>((resolve) => (release = resolve));
    const revocation = withDEntryA2RevocationDrain(
      (run) => db.begin(run),
      async (tx) => {
        await requireDEntryA2RevocationDrain(tx, {
          kind: 'instance',
          organizationId: f.org,
          workspaceId: f.workspace,
          employeeInstanceId: target.binding.employeeInstanceId,
        });
        holding();
        await allowCommit;
        await tx`update allrice_employee_instances set archived_at=clock_timestamp()
          where id=${target.binding.employeeInstanceId}`;
      },
    );
    const blocked = randomUUID();
    const allowed = randomUUID();
    try {
      await Promise.race([finalAcquired, revocation]);
      const blockedAttempt = store.withWriter(host, async ({ tx }) => {
        await tx`set local statement_timeout='500ms'`;
        await recordDEntryA2Write(tx, host, jobId, target.binding, blocked);
      });
      await expect(blockedAttempt).rejects.toMatchObject(denied);
      await expect(sibling.start(allowed)).resolves.toBeUndefined();
      expect(await hasUnfinishedDEntryA2Writes(host, db)).toBe(true);
      await sibling.finish(allowed);
      expect(await hasUnfinishedDEntryA2Writes(host, db)).toBe(false);
    } finally {
      release();
      await revocation;
    }
    await expect(target.start(blocked)).rejects.toMatchObject(denied);
  }, 30_000);

  it('orders Tool Grant publication before an assignment freeze even without a LISTEN hint', async () => {
    const { db, f, employeeSession } = await setup();
    const a = await employeeSession('Tool Grant assignment revocation');
    const operationId = randomUUID();
    await a.start(operationId);
    let markFenced!: (pid: number) => void;
    let rejectFence!: (error: unknown) => void;
    const fenced = new Promise<number>((resolve, reject) => {
      markFenced = resolve;
      rejectFence = reject;
    });
    let send!: () => void;
    const publish = new Promise<void>((resolve) => {
      send = resolve;
    });
    const enqueue = vi.fn();
    const grant = db.begin(async (tx) => {
      await assertDEntryA2WriteOpen(tx, a.binding, {
        pinRoot: true,
        publication: true,
      });
      const [backend] = await tx<
        { pid: number }[]
      >`select pg_backend_pid() as pid`;
      markFenced(backend!.pid);
      await publish;
      expect(
        await tx`select 1 from allrice_d_entry_a2_revocation_freezes
        where organization_id=${f.org}`,
      ).toHaveLength(0);
      enqueue();
    });
    void grant.catch(rejectFence);
    let withdrawal: Promise<unknown> | undefined;
    try {
      const publisher = await fenced;
      withdrawal = withDEntryA2RevocationDrain(
        (run) => db.begin(run),
        async (tx) => {
          // The initial freeze transaction acquires the assignment ordering
          // key before it changes any of the tenant rows pinned by the grant.
          await requireDEntryA2RevocationDrain(tx, {
            kind: 'assignment',
            organizationId: f.org,
            workspaceId: f.workspace,
            employeeId: a.employeeId,
          });
          await tx`update allrice_employee_assignments set active=false where id=${a.assignmentId}`;
        },
      );
      void withdrawal.catch(() => {});
      await vi.waitFor(async () => {
        expect(
          await db`select pid from pg_stat_activity where ${publisher}=any(pg_blocking_pids(pid))
          and query like '%pg_advisory_xact_lock%'`,
        ).toHaveLength(1);
      });
      send();
      await grant;
      await vi.waitFor(async () => {
        expect(
          await db`select 1 from allrice_d_entry_a2_revocation_freezes
          where organization_id=${f.org} and subject_id=${a.employeeId}`,
        ).toHaveLength(1);
      });
      await expect(
        db.begin((tx) =>
          assertDEntryA2WriteOpen(tx, a.binding, {
            pinRoot: true,
            publication: true,
          }),
        ),
      ).rejects.toMatchObject(denied);
      expect(enqueue).toHaveBeenCalledOnce();
    } finally {
      send();
      await Promise.allSettled([grant]);
      await a.finish(operationId);
      await withdrawal;
    }
  });

  it('releases an assignment freeze after a joined write and a confirmed competing revision', async () => {
    const { db, f, employeeSession } = await setup();
    const a = await employeeSession('A2 assignment revocation');
    const operationId = randomUUID();
    const stale = Error('fixture_stale_cas');
    await a.start(operationId);
    const [before] = await db<{ revision: number }[]>`
      select revision from allrice_employee_instances where id=${a.binding.employeeInstanceId}`;
    const mutation = withDEntryA2RevocationDrain(
      (run) => db.begin(run),
      async (tx) => {
        const [current] = await tx<{ revision: number }[]>`
          select revision from allrice_employee_instances
          where id=${a.binding.employeeInstanceId} for update`;
        if (current?.revision !== before?.revision) throw stale;
        await requireDEntryA2RevocationDrain(tx, {
          kind: 'assignment',
          organizationId: f.org,
          workspaceId: f.workspace,
          employeeId: a.employeeId,
        });
        await tx`update allrice_employee_assignments set active=false where id=${a.assignmentId}`;
      },
    );
    const rejection = expect(mutation).rejects.toBe(stale);
    try {
      await vi.waitFor(async () => {
        expect(
          await db`select subject_id from allrice_d_entry_a2_revocation_freezes where organization_id=${f.org}`,
        ).toEqual([{ subject_id: a.employeeId }]);
      });
      await expect(a.open()).rejects.toMatchObject(denied);
      await db`update allrice_employee_instances set revision=revision+1 where id=${a.binding.employeeInstanceId}`;
    } finally {
      await a.finish(operationId);
      await rejection;
    }
    expect(
      await db`select subject_id from allrice_d_entry_a2_revocation_freezes where organization_id=${f.org}`,
    ).toEqual([]);
    await expect(a.open()).resolves.toBeUndefined();
  }, 30_000);

  it('settles prior Host generations only with exact positive physical stop evidence', async () => {
    const { db, f, host, jobId, store, employeeSession } = await setup();
    const a = await employeeSession('A2 physical stop A');
    const operationId = randomUUID();
    await a.start(operationId);
    await expect(
      store.confirmStopped({
        kind: 'vm-stopped',
        host,
        receiptId: randomUUID(),
      }),
    ).resolves.toBe(false);
    expect(await hasUnfinishedDEntryA2Writes(host, db)).toBe(true);
    await store.confirmStopped({
      kind: 'job-joined',
      host,
      jobId,
      receiptId: randomUUID(),
    });
    expect(await hasUnfinishedDEntryA2Writes(host, db)).toBe(true);
    const nextHost = (await store.reserve(host)).record.key;
    expect(nextHost.generation).not.toBe(host.generation);
    expect((await store.read(host.personId))?.jobId).toBeNull();
    const proveStop = () =>
      store.confirmStopped({
        kind: 'vm-stopped',
        host: nextHost,
        receiptId: randomUUID(),
      });
    await db`update person_virtual_machines set phase='failed', egress_receipt=null
      where person_id=${host.personId}`;
    await proveStop();
    expect(await hasUnfinishedDEntryA2Writes(host, db)).toBe(true);
    await db`update person_virtual_machines set phase='stopped', stopped_at=clock_timestamp()
      where person_id=${host.personId}`;
    await proveStop();
    expect(await hasUnfinishedDEntryA2Writes(host, db)).toBe(true);
    const audit = (action: string, result: 'started' | 'succeeded') => db`
      insert into person_vm_audit
        (vm_id,person_id,organization_id,request_id,action,result,lease_epoch)
      values (${host.vmId},${host.personId},${f.org},${randomUUID()},${action},${result},${host.leaseEpoch})`;
    await audit('stop.upgrade-dispatch', 'succeeded');
    await audit('stop.upgrade', 'started');
    await proveStop();
    expect(await hasUnfinishedDEntryA2Writes(host, db)).toBe(true);
    await audit('stop.upgrade', 'succeeded');
    await expect(
      store.confirmStopped({
        kind: 'vm-stopped',
        host,
        receiptId: randomUUID(),
      }),
    ).resolves.toBe(false);
    await expect(
      store.confirmStopped({
        kind: 'vm-stopped',
        host: { ...nextHost, instanceId: randomUUID() },
        receiptId: randomUUID(),
      }),
    ).resolves.toBe(false);
    expect(await hasUnfinishedDEntryA2Writes(host, db)).toBe(true);

    const receiptId = randomUUID();
    await store.confirmStopped({
      kind: 'vm-stopped',
      host: nextHost,
      receiptId,
    });
    expect(await hasUnfinishedDEntryA2Writes(host, db)).toBe(false);
    await a.finish(operationId);
    const settled = await db`select job_id,completion_kind,stop_receipt
      from allrice_d_entry_a2_write_operations where operation_id=${operationId}`;
    expect(settled).toEqual([
      { job_id: jobId, completion_kind: 'vm-stopped', stop_receipt: receiptId },
    ]);
  }, 30_000);

  it('settles open A2 writes and retires 0/1/5 Goals with O(1) wire SQL, legacy delete-disk proof, and deterministic Goal lock order', async () => {
    const wireCounts: number[] = [];
    for (const goalCount of [0, 1, 5] as const) {
      const { db, f, host, jobId, login, employeeSession } = await setup();
      const a = await employeeSession(`Goal O(1) ${goalCount}`);
      const opId = randomUUID();
      await a.start(opId);

      // Seed active Goals claimed by this Host generation (distinct sessions per Goal).
      await db`insert into allrice_d_entry_task_quotas (person_id, active_limit, next_position)
        values (${host.personId}, 8, ${goalCount})
        on conflict (person_id) do update set next_position=excluded.next_position`;
      const goalIds: string[] = [];
      for (let i = 0; i < goalCount; i++) {
        const goalSession =
          i === 0 ? a : await employeeSession(`Goal O(1) ${goalCount}-${i}`);
        const goalId = randomUUID();
        goalIds.push(goalId);
        await db`insert into allrice_d_entry_task_queue
          (id,position,dispatch_position,person_id,organization_id,workspace_id,
           employee_instance_id,thread_id,vm_id,native_session_id,source,request_id,
           login_session_id,input,state,claim_id,claim_instance_id,claim_epoch,claim_generation)
          values (${goalId},${i + 1},${i + 1},${host.personId},${f.org},${f.workspace},
            ${goalSession.binding.employeeInstanceId},${goalSession.binding.threadId},${host.vmId},${goalSession.binding.nativeSessionId},'goal',${randomUUID()},
            ${login.id},${db.json({ prompt: `goal-${i}` })},'reserved',${randomUUID()},
            ${host.instanceId},${host.leaseEpoch},${host.generation})`;
      }

      const received: DEntryTaskWake[] = [];
      const listener = await db.listen(dEntryTaskWakeChannel, (payload) => {
        const parsed = JSON.parse(payload) as DEntryTaskWake;
        if (parsed.personId === host.personId && parsed.kind === 'goal')
          received.push(parsed);
      });
      const measuredDb = database.createDedicatedDatabase(db, {
        max: 1,
        lockTimeoutMs: 5_000,
        statementTimeoutMs: 10_000,
      });
      let wireStatements = 0;
      const connections = new Set<number>();
      measuredDb.options.debug = (connection) => {
        wireStatements += 1;
        connections.add(connection);
      };
      try {
        const store = createDEntryAccountHostStore(measuredDb);
        // Count wire-level PG statements across the FULL job-joined -> purge -> readPhysicalStop -> confirmStopped path.
        expect(
          await store.confirmStopped({
            kind: 'job-joined',
            host,
            jobId,
            receiptId: randomUUID(),
          }),
        ).toBe(true);
        expect(await hasUnfinishedDEntryA2Writes(host, db)).toBe(true);
        // P1-4: Even though Host is now 'stopped', a replacement physical VM CANNOT overwrite
        // the old Host generation in reserve() while unfinished A2 writes remain open.
        const replacementVm = {
          organizationId: host.organizationId,
          personId: host.personId,
          vmId: randomUUID(),
          instanceId: randomUUID(),
          leaseEpoch: host.leaseEpoch + 1,
        };
        await db`update person_virtual_machines
          set vm_id=${replacementVm.vmId}, instance_id=${replacementVm.instanceId},
            lease_epoch=${replacementVm.leaseEpoch}, phase='running', disk_retained=true,
            native_created=true, egress_receipt='{}'::jsonb, stopped_at=null
          where person_id=${host.personId}`;
        const blockedReserve =
          await createDEntryAccountHostStore(db).reserve(replacementVm);
        expect(blockedReserve.kind).toBe('existing');
        expect(blockedReserve.record.key).toEqual(host);
        expect(await hasUnfinishedDEntryA2Writes(host, db)).toBe(true);
        // Restore deleted predecessor VM + purge-disk audit so confirmStopped settles open A2 writes.
        await db`update person_virtual_machines
          set vm_id=${host.vmId}, lease_epoch=${host.leaseEpoch},
            phase='deleted', disk_retained=false, native_created=false,
            instance_id=null, egress_receipt=null, stopped_at=clock_timestamp()
          where person_id=${host.personId}`;
        const purgeRequestId = randomUUID();
        await db`insert into allrice_audit_events
          (organization_id,actor_id,action,resource_type,resource_id,decision,reason,request_id,metadata)
          values (${f.org},${f.user},'person_vm.platform.purge-disk.succeeded','person_vm',${host.vmId},
            'recorded','explicit_platform_vm_deletion',${purgeRequestId},
            ${db.json({ personId: f.user, vmId: host.vmId, organizationId: f.org })})`;
        const proof = await store.readPhysicalStop(host);
        expect(proof).toEqual({
          kind: 'vm-stopped',
          host,
          receiptId: purgeRequestId,
        });
        expect(await store.confirmStopped(proof!)).toBe(true);
        wireCounts.push(wireStatements);
        expect(connections.size).toBe(1);
        expect(wireStatements).toBeLessThanOrEqual(24);
        expect(await hasUnfinishedDEntryA2Writes(host, db)).toBe(false);
        if (goalCount > 0) {
          await expect
            .poll(() => received.map((w) => w.taskId).sort(), {
              timeout: 5_000,
            })
            .toEqual([...goalIds].sort());
        } else {
          expect(received).toEqual([]);
        }
        // After physical stop settles A2 writes, reserve() on the replacement physical VM succeeds.
        await db`update person_virtual_machines
          set vm_id=${replacementVm.vmId}, instance_id=${replacementVm.instanceId},
            lease_epoch=${replacementVm.leaseEpoch}, phase='running', disk_retained=true,
            native_created=true, egress_receipt='{}'::jsonb, stopped_at=null
          where person_id=${host.personId}`;
        const allowedReserve =
          await createDEntryAccountHostStore(db).reserve(replacementVm);
        expect(allowedReserve.kind).toBe('launch');
        expect(allowedReserve.record.key.vmId).toBe(replacementVm.vmId);
        expect(allowedReserve.record.key.generation).not.toBe(host.generation);
      } finally {
        await listener.unlisten();
        await measuredDb.end({ timeout: 2 });
      }
    }
    // O(1) wire PG statement count regardless of Goal count (0, 1, 5).
    expect(wireCounts[0]).toBe(wireCounts[1]);
    expect(wireCounts[1]).toBe(wireCounts[2]);

    // P2-7: Legacy person_vm_audit(action='delete-disk', result='succeeded')-ONLY proof
    // (no allrice_audit_events row) settles open A2 writes for both tombstone and replaced VM.
    for (const replaced of [false, true] as const) {
      const { db, f, host, jobId, employeeSession } = await setup();
      const a = await employeeSession(`Legacy delete-disk ${replaced}`);
      await a.start(randomUUID());
      const store = createDEntryAccountHostStore(db);
      await store.confirmStopped({
        kind: 'job-joined',
        host,
        jobId,
        receiptId: randomUUID(),
      });
      expect(await hasUnfinishedDEntryA2Writes(host, db)).toBe(true);
      const legacyReqId = randomUUID();
      await db`insert into person_vm_audit
        (vm_id,person_id,organization_id,request_id,action,result,lease_epoch)
        values (${host.vmId},${host.personId},${f.org},${legacyReqId},'delete-disk','succeeded',${host.leaseEpoch})`;
      if (replaced) {
        await db`update person_virtual_machines
          set vm_id=${randomUUID()}, instance_id=${randomUUID()}, lease_epoch=${host.leaseEpoch + 1},
            phase='running', disk_retained=true, native_created=true, egress_receipt='{}', lease_owner=null
          where person_id=${host.personId}`;
      } else {
        await db`update person_virtual_machines
          set phase='deleted', disk_retained=false, egress_receipt=null, stopped_at=clock_timestamp()
          where person_id=${host.personId}`;
      }
      const proof = await store.readPhysicalStop(host);
      expect(proof).toEqual({
        kind: 'vm-stopped',
        host,
        receiptId: legacyReqId,
      });
      expect(await store.confirmStopped(proof!)).toBe(true);
      expect(await hasUnfinishedDEntryA2Writes(host, db)).toBe(false);
    }

    // P2-8 / D4.1: Deterministic 2-connection interleaving with 3 Goals proving
    // recordJoinedGoalHost locks rows strictly in ORDER BY position, id FOR UPDATE.
    {
      const { db, f, host, login, employeeSession } = await setup();
      await db`insert into allrice_d_entry_task_quotas (person_id, active_limit, next_position)
        values (${host.personId}, 8, 3)
        on conflict (person_id) do update set next_position=excluded.next_position`;
      const goalIds: string[] = [];
      for (let i = 0; i < 3; i++) {
        const s = await employeeSession(`LockOrder Goal ${i}`);
        const id = randomUUID();
        goalIds.push(id);
        await db`insert into allrice_d_entry_task_queue
          (id,position,dispatch_position,person_id,organization_id,workspace_id,
           employee_instance_id,thread_id,vm_id,native_session_id,source,request_id,
           login_session_id,input,state,claim_id,claim_instance_id,claim_epoch,claim_generation)
          values (${id},${i + 1},${i + 1},${host.personId},${f.org},${f.workspace},
            ${s.binding.employeeInstanceId},${s.binding.threadId},${host.vmId},${s.binding.nativeSessionId},'goal',${randomUUID()},
            ${login.id},${db.json({ prompt: `lock-order-${i}` })},'reserved',${randomUUID()},
            ${host.instanceId},${host.leaseEpoch},${host.generation})`;
      }
      const purgeReqId = randomUUID();
      await db`update person_virtual_machines
        set phase='deleted', disk_retained=false, native_created=false,
          instance_id=null, egress_receipt=null, stopped_at=clock_timestamp()
        where person_id=${host.personId}`;
      await db`insert into allrice_audit_events
        (organization_id,actor_id,action,resource_type,resource_id,decision,reason,request_id,metadata)
        values (${f.org},${f.user},'person_vm.platform.purge-disk.succeeded','person_vm',${host.vmId},
          'recorded','explicit_platform_vm_deletion',${purgeReqId},
          ${db.json({ personId: f.user, vmId: host.vmId, organizationId: f.org })})`;

      const holderDb = database.createDedicatedDatabase(db, {
        max: 1,
        lockTimeoutMs: 5_000,
        statementTimeoutMs: 10_000,
      });
      const confirmDb = database.createDedicatedDatabase(db, {
        max: 1,
        lockTimeoutMs: 5_000,
        statementTimeoutMs: 10_000,
      });
      let releaseHolder!: () => void;
      const holderGate = new Promise<void>((resolve) => {
        releaseHolder = resolve;
      });
      let firstLocked!: () => void;
      const firstReady = new Promise<void>((resolve) => {
        firstLocked = resolve;
      });
      try {
        const holder = holderDb.begin(async (tx) => {
          // Lock Goal #1 (position 1) first.
          await tx`select id from allrice_d_entry_task_queue where id=${goalIds[0]!} for update`;
          firstLocked();
          await holderGate;
          // While confirmStopped waits on Goal #1, lock Goals #2 and #3 NOWAIT:
          // succeeds ONLY if recordJoinedGoalHost has NOT locked #2/#3 out of order!
          const rest = await tx<{ id: string }[]>`
            select id from allrice_d_entry_task_queue
            where id in (${goalIds[1]!}, ${goalIds[2]!})
            order by position, id for update nowait`;
          expect(rest.map((r) => r.id)).toEqual([goalIds[1]!, goalIds[2]!]);
        });
        await firstReady;
        const [confirmPidRow] = await confirmDb<
          { pid: number }[]
        >`select pg_backend_pid() as pid`;
        const confirmPid = confirmPidRow!.pid;
        let confirmDone = false;
        const confirmStore = createDEntryAccountHostStore(confirmDb);
        const proof = await confirmStore.readPhysicalStop(host);
        const confirming = confirmStore.confirmStopped(proof!).finally(() => {
          confirmDone = true;
        });
        await expect
          .poll(
            async () => {
              const [waiting] = await db`select 1 from pg_stat_activity
                where pid = ${confirmPid} and wait_event_type = 'Lock'`;
              return Boolean(waiting);
            },
            { timeout: 3_000, interval: 10 },
          )
          .toBe(true);
        expect(confirmDone).toBe(false);
        releaseHolder();
        await holder;
        expect(await confirming).toBe(true);
        const updated = await db<{ id: string; has_retired: boolean }[]>`
          select id, (input ? 'retired') as has_retired
          from allrice_d_entry_task_queue
          where id = any(${db.array(goalIds)}::uuid[]) order by position`;
        expect(updated).toEqual(
          goalIds.map((id) => ({ id, has_retired: true })),
        );
      } finally {
        releaseHolder();
        await Promise.allSettled([
          holderDb.end({ timeout: 2 }),
          confirmDb.end({ timeout: 2 }),
        ]);
      }
    }
  }, 45_000);

  it('archives only the exact saved session after confirming its assigned native root is gone', async () => {
    const { db, context, host, jobId, employeeSession } = await setup();
    const { binding } = await employeeSession('Unavailable native root');
    const cutover = createDEntryCutoverGateStore(db);
    if (!(await cutover.read()).gate) {
      const plan = {
        cutoverId: randomUUID(),
        fence: randomUUID(),
        generation: '41',
        plan: '1'.repeat(64),
      };
      await cutover.freeze(plan);
      await cutover.openOnce(plan, '2'.repeat(64), async () => '2'.repeat(64));
    }
    const { threadId, workspaceId, employeeInstanceId } = binding;
    const selection = { threadId, workspaceId, employeeInstanceId };
    const signal = new AbortController().signal;
    const archived = async () => {
      const [row] = await db<{ archived_at: Date | null }[]>`
        select archived_at from allrice_chat_sessions where id=${threadId}`;
      return row!.archived_at;
    };
    const availableRoot = vi.fn(async () => false);
    await expect(
      archiveUnavailableDEntryAccountSession(
        context,
        selection,
        host,
        'stale-job',
        signal,
        availableRoot,
      ),
    ).rejects.toThrow();
    expect(availableRoot).not.toHaveBeenCalled();
    await expect(
      archiveUnavailableDEntryAccountSession(
        context,
        selection,
        host,
        jobId,
        signal,
        availableRoot,
      ),
    ).rejects.toMatchObject(denied);
    expect(availableRoot).toHaveBeenCalledWith(
      expect.objectContaining({
        rootNativeSessionId: binding.nativeSessionId,
        nativeWorkspaceId: binding.nativeWorkspaceId,
      }),
    );
    expect(await archived()).toBeNull();

    await expect(
      archiveUnavailableDEntryAccountSession(
        context,
        selection,
        host,
        jobId,
        signal,
        async () => {
          await db`update allrice_chat_sessions set title='Changed during probe' where id=${threadId}`;
          return true;
        },
      ),
    ).rejects.toMatchObject(denied);
    expect(await archived()).toBeNull();

    const missingRoot = vi.fn(async () => true);
    await archiveUnavailableDEntryAccountSession(
      context,
      selection,
      host,
      jobId,
      signal,
      missingRoot,
    );
    const firstArchive = await archived();
    expect(firstArchive).toBeInstanceOf(Date);
    await archiveUnavailableDEntryAccountSession(
      context,
      selection,
      host,
      jobId,
      signal,
      missingRoot,
    );
    expect(await archived()).toEqual(firstArchive);
    expect(missingRoot).toHaveBeenCalledTimes(1);
    const recorded = await db`select e.action from allrice_audit_events e
      join allrice_chat_sessions s on s.id=e.resource_id and s.archived_at=e.occurred_at
      where s.id=${threadId} and e.action='session.retire_native_root'
      and e.actor_id=s.owner_id and e.organization_id=s.organization_id and e.workspace_id=s.workspace_id`;
    expect(recorded).toEqual([{ action: 'session.retire_native_root' }]);
  });

  it('requires an exact prior root and purge receipt before archiving across disks', async () => {
    const { db, context, host, jobId, employeeSession } = await setup();
    const { binding } = await employeeSession('Prior disk');
    const signal = new AbortController().signal;
    const { workspaceId, employeeInstanceId, threadId } = binding;
    const prior = { workspaceId, employeeInstanceId, threadId };
    const fresh = await createChatSession(
      context,
      { workspaceId, employeeInstanceId, title: 'Fresh unbound session' },
      { executionGeneration: '4.0' },
    );
    await db`update person_virtual_machines set phase='deleted', disk_retained=false
      where vm_id=${host.vmId}`;
    await expect(
      requireDEntryNativeIdentity(context, prior),
    ).rejects.toMatchObject({
      code: 'not_found',
    });
    await db`update person_virtual_machines set phase='running', disk_retained=true
      where vm_id=${host.vmId}`;

    const store = createDEntryAccountHostStore(db);
    expect(
      await store.confirmStopped({
        kind: 'job-joined',
        host,
        jobId,
        receiptId: randomUUID(),
      }),
    ).toBe(true);
    const vm = {
      personId: host.personId,
      organizationId: host.organizationId,
      vmId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: host.leaseEpoch + 1,
    };
    await db`update person_virtual_machines set
      vm_id=${vm.vmId}, instance_id=${vm.instanceId}, lease_epoch=${vm.leaseEpoch},
      phase='running', disk_retained=true, native_created=true,
      egress_receipt='{}', stopped_at=null
      where person_id=${host.personId} and organization_id=${host.organizationId}`;
    const { record } = await store.reserve(vm);
    const activeJob = 'replacement-' + vm.vmId;
    await store.registerJob(record.key, activeJob);
    await store.publishReady(record.key);
    const inspect = vi.fn(async () => true);
    const archive = (target: typeof prior) =>
      archiveUnavailableDEntryAccountSession(
        context,
        target,
        record.key,
        activeJob,
        signal,
        inspect,
      );
    await expect(archive(prior)).rejects.toMatchObject(denied);
    await expect(requireDEntryNativeIdentity(context, prior)).rejects.toThrow(
      'D_ENTRY_THREAD_DISK_UNAVAILABLE',
    );
    await db`insert into person_vm_audit
      (vm_id,person_id,organization_id,request_id,action,result,lease_epoch)
      values (${host.vmId},${host.personId},${host.organizationId},${randomUUID()},
        'delete-disk','succeeded',${host.leaseEpoch})`;
    await expect(
      prepareDEntryAccountThread(context, prior, undefined, signal),
    ).rejects.toBeInstanceOf(DEntrySavedThreadUnavailable);
    await expect(
      archive({ ...prior, threadId: fresh.id }),
    ).rejects.toMatchObject(denied);
    await archive(prior);
    const rows = await db<{ id: string; archived_at: Date | null }[]>`
      select id, archived_at from allrice_chat_sessions where id in (${threadId}, ${fresh.id})
    `;
    expect(rows.find(({ id }) => id === threadId)?.archived_at).toBeInstanceOf(
      Date,
    );
    expect(rows.find(({ id }) => id === fresh.id)?.archived_at).toBeNull();
    expect(inspect).not.toHaveBeenCalled();
  });
});
