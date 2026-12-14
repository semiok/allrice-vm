import { randomUUID } from 'node:crypto';
import {
  DSH_INSTALLED_DISTRIBUTION,
  dEntryEmployeeAgentPresetId,
  type DEntryEmployeeSessionBinding,
} from '@allrice/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from './core/client.ts';
import { DataAccessError } from './data.ts';
import {
  claimDEntryDelegatedEmployeeSessionRoot,
  claimDEntryEmployeeSessionRoot,
  pinDEntryEmployeeSession,
  readDEntryEmployeeSessionOrigin,
  readDEntryEmployeeSessionRoot,
  recordUnsentDEntryDelegatedEmployeeSessionRoot,
  releaseUnsentDEntryEmployeeSessionRoot,
  withDEntryEmployeeSessionAuthority,
} from './d-entry-employee-session.ts';
import {
  inspectUnconfirmedDEntryRoots,
  readDEntryPageScheduleRoster,
  registerDEntryPageNativeRoot,
} from './d-entry-native-root.ts';
import { readDEntryAccountDirectory } from './d-entry-account-workbench.ts';
import { dEntryReleasePolicyKey } from './d-entry-release-policy.ts';
import { createEmployeeInstance } from './employees/employee-instances.ts';
import { authenticateSession, createSession } from './identity.ts';
import { createRunAuthorityFixture } from './run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from './runtime.fixture.ts';
import {
  createChatSession,
  readDEntrySidebarSessionPage,
} from './workspace/service.ts';

describe.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'd-entry-employee-session PostgreSQL concurrency and isolation',
  () => {
    let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    const signal = new AbortController().signal;

    beforeAll(async () => {
      fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
      vi.spyOn(database, 'getDatabase').mockReturnValue(fixture.db);
    }, 120_000);

    afterAll(async () => {
      try {
        await fixture?.close();
      } finally {
        vi.restoreAllMocks();
      }
    }, 30_000);

    async function setupAccount(name = 'Concurrent preset employee') {
      const { db } = fixture;
      const f = await createRunAuthorityFixture(db, { configure: false });
      const login = await createSession(f.user);
      const context = await authenticateSession(login.token, {
        organizationId: f.org,
        workspaceId: f.workspace,
      });
      if (!context) throw Error('Fixture login unavailable');
      await db`delete from allrice_settings
        where scope_type='system' and scope_id is null and key=${dEntryReleasePolicyKey}`;
      await db`insert into allrice_settings(scope_type,key,value)
        values ('system',${dEntryReleasePolicyKey},${db.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: [{ organizationId: f.org, personId: f.user }],
        })})`;
      const host = {
        organizationId: f.org,
        personId: f.user,
        vmId: randomUUID(),
        instanceId: randomUUID(),
        leaseEpoch: 1,
      };
      await db`insert into person_virtual_machines
        (person_id,organization_id,vm_id,instance_id,lease_epoch,phase,disk_tier,native_created,egress_receipt,verified_web_slot_capacity)
        values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},${host.leaseEpoch},
          'running','warm',true,'{}',20)`;
      const employee = await createEmployeeInstance(context, {
        expectedOwnerId: f.user,
        workspaceId: f.workspace,
        requestId: randomUUID(),
        profile: { name },
      });
      const nativeWorkspaceId = randomUUID();
      const preset = {
        agentPreset: dEntryEmployeeAgentPresetId(
          employee.id,
          employee.revision,
          employee.source.employeeVersionId,
        ),
        employeeRevision: employee.revision,
        employeeVersionId: employee.source.employeeVersionId,
      };

      async function createTarget(title: string) {
        const thread = await createChatSession(
          context!,
          {
            workspaceId: f.workspace,
            employeeInstanceId: employee.id,
            title,
          },
          { executionGeneration: '4.0' },
        );
        return {
          organizationId: f.org,
          personId: f.user,
          vmId: host.vmId,
          workspaceId: f.workspace,
          employeeInstanceId: employee.id,
          threadId: thread.id,
          nativeWorkspaceId,
          cwd: '/work/employees/' + employee.id,
        };
      }

      return { db, f, context, host, employee, preset, createTarget };
    }

    it('skips the session query for empty native candidates and retains the unfiltered directory', async () => {
      const { db, context, host, preset, createTarget } = await setupAccount();
      const targets = [];
      const pinned = [];
      const snapshot = {
        ...preset,
        instructions: 'Schedule directory fixture',
      };
      for (let i = 0; i < 50; i++) {
        const target = await createTarget(`Visible schedule root ${i}`);
        const nativeSessionId = randomUUID();
        await db.begin(async (tx) => {
          expect(
            await claimDEntryEmployeeSessionRoot(tx, target, snapshot),
          ).toBeTruthy();
          await pinDEntryEmployeeSession(tx, {
            ...target,
            nativeSessionId,
            parentNativeSessionId: null,
            preset,
          });
        });
        targets.push(target);
        pinned.push(nativeSessionId);
      }
      const { workspaceId, employeeInstanceId, threadId } = targets[0]!;
      const selection = { workspaceId, employeeInstanceId, threadId };
      const queries: { connection: number; sql: string }[] = [];
      const previous = db.options.debug;
      db.options.debug = (connection, sql) => queries.push({ connection, sql });
      const costs = [];
      try {
        for (const count of [0, 1, 8, 50]) {
          const nativeSessionIds = pinned.slice(0, count);
          const started = performance.now();
          const directory = await readDEntryAccountDirectory(
            context,
            selection,
            host.vmId,
            signal,
            {
              allowArchivedAnchor: true,
              nativeSessionIds,
            },
          );
          costs.push({
            count,
            elapsedMs: Math.round((performance.now() - started) * 100) / 100,
            statements: queries.length,
            connections: new Set(queries.map(({ connection }) => connection))
              .size,
            sessionReads: queries.filter(({ sql }) =>
              sql.includes('as cursor_updated_at'),
            ).length,
          });
          expect(directory.workspace.employees).toContainEqual(
            expect.objectContaining({ instanceId: employeeInstanceId }),
          );
          expect(directory.workspace.sessions).toHaveLength(count);
          expect(
            directory.roots
              .map(({ nativeSessionId }) => nativeSessionId)
              .toSorted(),
          ).toEqual(nativeSessionIds.toSorted());
          expect(directory.nextCursor).toBeUndefined();
          queries.length = 0;
        }
        console.info(
          'Account directory PostgreSQL cost',
          JSON.stringify(costs),
        );
        expect(costs.map(({ sessionReads }) => sessionReads)).toEqual([
          0, 1, 1, 1,
        ]);
        expect(
          new Set(costs.slice(1).map(({ statements }) => statements)).size,
        ).toBe(1);
        expect(costs[0]!.statements + 1).toBe(costs[1]!.statements);

        const full = await readDEntryAccountDirectory(
          context,
          selection,
          host.vmId,
          signal,
          { allowArchivedAnchor: true },
        );
        expect(
          full.roots.map(({ nativeSessionId }) => nativeSessionId).toSorted(),
        ).toEqual(pinned.toSorted());
        expect(
          queries.filter(({ sql }) => sql.includes('as cursor_updated_at')),
        ).toHaveLength(1);
      } finally {
        db.options.debug = previous;
      }
    });

    it('reads Page Schedule roots in one batch and drops archived roots on publication recheck', async () => {
      const { db, f, context, host, employee, preset } = await setupAccount();
      const identity = {
        organizationId: context.organizationId,
        workspaceId: f.workspace,
        personId: host.personId,
        employeeInstanceId: employee.id,
        employeeRevision: preset.employeeRevision,
        employeeVersionId: preset.employeeVersionId,
        threadId: null,
      };
      const pinned = [];
      for (let i = 0; i < 50; i++) {
        pinned.push(
          await registerDEntryPageNativeRoot(
            context,
            identity,
            {
              nativeSessionId: randomUUID(),
              host: {
                binding: host,
                bindingRef: host.instanceId,
                rosterDigest: 'test-roster',
              },
            },
            signal,
          ),
        );
      }
      const candidates = pinned.map(({ rootNativeSessionId }) => ({
        employeeId: employee.id,
        nativeSessionId: rootNativeSessionId,
      }));
      const queries: number[] = [];
      const previous = db.options.debug;
      db.options.debug = (connection) => queries.push(connection);
      try {
        const costs = [];
        for (const count of [0, 1, 8, 50]) {
          queries.length = 0;
          const page = await readDEntryPageScheduleRoster(context, signal, {
            vmId: host.vmId,
            sessions: candidates.slice(0, count),
          });
          expect(
            page.roster.map(({ identity }) => identity.employeeInstanceId),
          ).toContain(employee.id);
          expect(
            [...page.roots.values()]
              .map(({ rootNativeSessionId }) => rootNativeSessionId)
              .toSorted(),
          ).toEqual(
            candidates
              .slice(0, count)
              .map(({ nativeSessionId }) => nativeSessionId)
              .toSorted(),
          );
          costs.push({
            count,
            statements: queries.length,
            connections: new Set(queries).size,
          });
        }
        console.info('Page Schedule PostgreSQL cost', JSON.stringify(costs));
        expect(costs.map(({ connections }) => connections)).toEqual([
          1, 1, 1, 1,
        ]);
        expect(costs.slice(1).map(({ statements }) => statements)).toEqual(
          Array(3).fill(costs[0]!.statements + 1),
        );
        expect(costs[3]!.statements).toBeLessThanOrEqual(12);
      } finally {
        db.options.debug = previous;
      }
      await db`update allrice_chat_sessions set archived_at=now() where id=${pinned[0]!.thread.id}`;
      const current = await readDEntryPageScheduleRoster(context, signal, {
        vmId: host.vmId,
        sessions: candidates,
      });
      expect(current.roots.size).toBe(49);
      expect(
        current.roots.has(
          JSON.stringify([employee.id, candidates[0]!.nativeSessionId]),
        ),
      ).toBe(false);
    });

    async function runAtWriteGate<T>(
      table:
        | 'allrice_d_entry_employee_presets'
        | 'allrice_d_entry_employee_sessions',
      expectedWaiters: number,
      launch: () => Promise<T>,
    ): Promise<T> {
      const { db } = fixture;
      let release!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      let notifyPid!: (pid: number) => void;
      const held = new Promise<number>((resolve) => {
        notifyPid = resolve;
      });
      const locker = db.begin(async (tx) => {
        if (table === 'allrice_d_entry_employee_presets') {
          await tx`lock table allrice_d_entry_employee_presets in share mode`;
        } else {
          await tx`lock table allrice_d_entry_employee_sessions in share mode`;
        }
        const [row] = await tx<
          { pid: number }[]
        >`select pg_backend_pid() as pid`;
        notifyPid(row!.pid);
        await wait;
      });
      const pid = await Promise.race([
        held,
        locker.then(() => {
          throw Error('Fixture share lock closed early');
        }),
      ]);
      const running = launch();
      void running.catch(() => {});
      let released = false;
      try {
        await expect
          .poll(
            async () => {
              const [row] = await db<
                { count: number }[]
              >`select count(*)::int count
                from pg_stat_activity where ${pid}=any(pg_blocking_pids(pid))`;
              return row?.count ?? 0;
            },
            { timeout: 10_000, interval: 10 },
          )
          .toBeGreaterThanOrEqual(expectedWaiters);
        released = true;
      } finally {
        release();
        await locker;
        if (!released) await Promise.allSettled([running]);
      }
      return running;
    }

    it('handles 4-way concurrent claimDEntryEmployeeSessionRoot for the same employee across distinct threads without 23505', async () => {
      for (let round = 0; round < 5; round++) {
        const { db, context, host, preset, createTarget } = await setupAccount(
          `Concurrent root claim round ${round}`,
        );
        const targets = await Promise.all([
          createTarget(`Thread 0 r${round}`),
          createTarget(`Thread 1 r${round}`),
          createTarget(`Thread 2 r${round}`),
          createTarget(`Thread 3 r${round}`),
        ]);
        const snapshot = {
          ...preset,
          instructions: `Canonical employee instructions round ${round}`,
        };

        const operationIds = await runAtWriteGate(
          'allrice_d_entry_employee_presets',
          4,
          () =>
            Promise.all(
              targets.map((target) =>
                withDEntryEmployeeSessionAuthority(
                  context,
                  host,
                  target,
                  signal,
                  async (tx) => {
                    // Lift the 500ms lock timeout inside the callback only for
                    // the test write-gate barrier so slow CI runners never flake.
                    await tx`set local lock_timeout = '10s'`;
                    await tx`set local statement_timeout = '10s'`;
                    return claimDEntryEmployeeSessionRoot(tx, target, snapshot);
                  },
                  db,
                ),
              ),
            ),
        );

        expect(operationIds.every((id) => typeof id === 'string')).toBe(true);
        expect(new Set(operationIds).size).toBe(4);

        const presets = await db<
          { id: string; instructions: string }[]
        >`select id,instructions from allrice_d_entry_employee_presets
          where id=${preset.agentPreset}`;
        expect(presets).toEqual([
          { id: preset.agentPreset, instructions: snapshot.instructions },
        ]);

        const claims = await db<
          { thread_id: string; preset_id: string }[]
        >`select thread_id,preset_id from allrice_d_entry_employee_root_claims
          where thread_id=any(${db.array(targets.map((t) => t.threadId))}::uuid[])
          order by thread_id`;
        expect(claims).toEqual(
          targets
            .map((t) => t.threadId)
            .sort()
            .map((thread_id) => ({ thread_id, preset_id: preset.agentPreset })),
        );

        // Tampered instructions on the same preset must deny cleanly without 23505.
        const extraTarget = await createTarget(`Tampered preset r${round}`);
        await expect(
          db.begin((tx) =>
            claimDEntryEmployeeSessionRoot(tx, extraTarget, {
              ...preset,
              instructions: 'Tampered instructions',
            }),
          ),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
      }
    }, 30_000);

    it('handles concurrent idempotent pinDEntryEmployeeSession and denies competing roots or mismatched fields without 23505', async () => {
      for (let round = 0; round < 5; round++) {
        const { db, preset, createTarget } = await setupAccount(
          `Concurrent pin round ${round}`,
        );
        const snapshot = {
          ...preset,
          instructions: `Pin fixture instructions round ${round}`,
        };

        // 1. 4-way idempotent concurrent root pin (same vm_id + native_session_id + fields).
        const idempotentTarget = await createTarget(
          `Idempotent root r${round}`,
        );
        await db.begin(async (tx) => {
          expect(
            await claimDEntryEmployeeSessionRoot(
              tx,
              idempotentTarget,
              snapshot,
            ),
          ).toBeTruthy();
        });
        const rootBinding: DEntryEmployeeSessionBinding = {
          ...idempotentTarget,
          nativeSessionId: randomUUID(),
          parentNativeSessionId: null,
          preset,
        };
        const pinnedRoots = await runAtWriteGate(
          'allrice_d_entry_employee_sessions',
          4,
          () =>
            Promise.all(
              Array.from({ length: 4 }, () =>
                db.begin((tx) => pinDEntryEmployeeSession(tx, rootBinding)),
              ),
            ),
        );
        for (const result of pinnedRoots) {
          expect(result).toEqual(rootBinding);
        }
        expect(
          await db`select native_session_id from allrice_d_entry_employee_sessions
            where thread_id=${idempotentTarget.threadId}`,
        ).toEqual([{ native_session_id: rootBinding.nativeSessionId }]);

        // 2. 4-way idempotent concurrent child pin (same child native_session_id).
        const childBinding: DEntryEmployeeSessionBinding = {
          ...idempotentTarget,
          nativeSessionId: randomUUID(),
          parentNativeSessionId: rootBinding.nativeSessionId,
          preset,
        };
        const pinnedChildren = await runAtWriteGate(
          'allrice_d_entry_employee_sessions',
          4,
          () =>
            Promise.all(
              Array.from({ length: 4 }, () =>
                db.begin((tx) => pinDEntryEmployeeSession(tx, childBinding)),
              ),
            ),
        );
        for (const result of pinnedChildren) {
          expect(result).toEqual(childBinding);
        }

        // 3. 4-way competing roots on the same thread (different native_session_id,
        // parent_native_session_id IS NULL): exactly 1 wins, 3 deny cleanly with ZERO 23505.
        const competingTarget = await createTarget(`Competing root r${round}`);
        await db.begin(async (tx) => {
          expect(
            await claimDEntryEmployeeSessionRoot(tx, competingTarget, snapshot),
          ).toBeTruthy();
        });
        const candidates: DEntryEmployeeSessionBinding[] = Array.from(
          { length: 4 },
          () => ({
            ...competingTarget,
            nativeSessionId: randomUUID(),
            parentNativeSessionId: null,
            preset,
          }),
        );
        const settled = await runAtWriteGate(
          'allrice_d_entry_employee_sessions',
          4,
          () =>
            Promise.allSettled(
              candidates.map((candidate) =>
                db.begin((tx) => pinDEntryEmployeeSession(tx, candidate)),
              ),
            ),
        );
        const fulfilled = settled.filter(
          (
            entry,
          ): entry is PromiseFulfilledResult<DEntryEmployeeSessionBinding> =>
            entry.status === 'fulfilled',
        );
        const rejected = settled.filter(
          (entry): entry is PromiseRejectedResult =>
            entry.status === 'rejected',
        );
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(3);
        for (const entry of rejected) {
          expect(entry.reason).toBeInstanceOf(DataAccessError);
          expect((entry.reason as DataAccessError).code).toBe(
            'authorization_denied',
          );
          expect((entry.reason as { code?: string }).code).not.toBe('23505');
        }
        expect(
          await db`select native_session_id from allrice_d_entry_employee_sessions
            where thread_id=${competingTarget.threadId} and parent_native_session_id is null`,
        ).toEqual([{ native_session_id: fulfilled[0]!.value.nativeSessionId }]);
      }

      // 4. Mismatched thread or cross-tenant collision on an already-pinned
      // (vm_id, native_session_id) denies cleanly with zero 23505.
      const ownerA = await setupAccount('Pin owner A');
      const ownerB = await setupAccount('Pin owner B');
      const targetA1 = await ownerA.createTarget('Owner A thread 1');
      const targetA2 = await ownerA.createTarget('Owner A thread 2');
      const snapshotA = { ...ownerA.preset, instructions: 'Owner A preset' };
      await ownerA.db.begin(async (tx) => {
        await claimDEntryEmployeeSessionRoot(tx, targetA1, snapshotA);
        await claimDEntryEmployeeSessionRoot(tx, targetA2, snapshotA);
      });
      const pinnedA1: DEntryEmployeeSessionBinding = {
        ...targetA1,
        nativeSessionId: randomUUID(),
        parentNativeSessionId: null,
        preset: ownerA.preset,
      };
      await ownerA.db.begin((tx) => pinDEntryEmployeeSession(tx, pinnedA1));

      // Same (vm_id, native_session_id) bound to a different thread -> authorization_denied.
      await expect(
        ownerA.db.begin((tx) =>
          pinDEntryEmployeeSession(tx, {
            ...targetA2,
            nativeSessionId: pinnedA1.nativeSessionId,
            parentNativeSessionId: null,
            preset: ownerA.preset,
          }),
        ),
      ).rejects.toMatchObject({ code: 'authorization_denied' });

      // Cross-tenant attempt reusing ownerA's (vm_id, native_session_id) on ownerB's valid thread -> authorization_denied.
      const targetB = await ownerB.createTarget('Owner B thread');
      const targetBWithVmA = { ...targetB, vmId: targetA1.vmId };
      await ownerB.db.begin(async (tx) => {
        await claimDEntryEmployeeSessionRoot(tx, targetBWithVmA, {
          ...ownerB.preset,
          instructions: 'Owner B preset',
        });
      });
      await expect(
        ownerB.db.begin((tx) =>
          pinDEntryEmployeeSession(tx, {
            ...targetBWithVmA,
            nativeSessionId: pinnedA1.nativeSessionId,
            parentNativeSessionId: null,
            preset: ownerB.preset,
          }),
        ),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
    }, 30_000);

    it('authorizes a replacement VM root on an existing thread only after purge-disk proof while preserving prior origins', async () => {
      const { db, f, context, host, preset, createTarget } = await setupAccount(
        'Purged VM re-root employee',
      );
      const targetV1 = await createTarget('Purged VM thread 1');
      const targetV1Second = await createTarget('Purged VM thread 2');
      const delayedThreadV1 = await createTarget('Delayed unpinned V1 thread');
      const snapshot = {
        ...preset,
        instructions: 'Canonical purged VM preset',
      };

      // Measure wire-level SQL statement count for an ordinary first claim (D1/P2-9):
      // BEGIN + preset insert + preset readback + single guarded claim insert + COMMIT <= 5.
      const prevDebug = db.options.debug;
      let ordinaryClaimStatements = 0;
      const ordinaryClaimConnections = new Set<number>();
      db.options.debug = (connection) => {
        ordinaryClaimStatements += 1;
        ordinaryClaimConnections.add(connection);
      };
      try {
        await db.begin(async (tx) => {
          expect(
            await claimDEntryEmployeeSessionRoot(tx, targetV1, snapshot),
          ).toBeTruthy();
        });
      } finally {
        db.options.debug = prevDebug;
      }
      expect(ordinaryClaimStatements).toBeLessThanOrEqual(5);
      expect(ordinaryClaimConnections.size).toBe(1);

      const rootV1: DEntryEmployeeSessionBinding = {
        ...targetV1,
        nativeSessionId: randomUUID(),
        parentNativeSessionId: null,
        preset,
      };
      await db.begin((tx) => pinDEntryEmployeeSession(tx, rootV1));

      const childV1 = {
        ...rootV1,
        nativeSessionId: randomUUID(),
        parentNativeSessionId: rootV1.nativeSessionId,
      };
      await db.begin((tx) => pinDEntryEmployeeSession(tx, childV1));
      // A direct writer is waiting for the VM lock when archive commits.
      // It must take a fresh locked thread read before inserting the claim.
      const archived = await createTarget('Archive before direct claim');
      let insert!: Promise<unknown>;
      await db.begin(async (tx) => {
        const [blocker] =
          await tx`select pg_backend_pid() as pid from person_virtual_machines
          where vm_id=${host.vmId} for update`;
        insert = db`insert into allrice_d_entry_employee_root_claims
          (thread_id, operation_id, vm_id, native_workspace_id, preset_id)
          values (${archived.threadId}, ${randomUUID()}, ${host.vmId}, ${archived.nativeWorkspaceId}, ${preset.agentPreset})`.then(
          () => 'inserted',
          (error: unknown) => error,
        );
        await expect
          .poll(
            async () => {
              const [row] = await db`select exists(select from pg_stat_activity
            where ${blocker!.pid}=any(pg_blocking_pids(pid))) waiting`;
              return row!.waiting;
            },
            { timeout: 5000, interval: 10 },
          )
          .toBe(true);
        await tx`update allrice_chat_sessions set archived_at=now() where id=${archived.threadId}`;
      });
      expect(await insert).toMatchObject({ code: '23514' });
      expect(
        await db`select thread_id from allrice_d_entry_employee_root_claims where thread_id=${archived.threadId}`,
      ).toHaveLength(0);

      // Open a second thread on V1 (to verify ordinary directory discoverability on V2).
      await db.begin(async (tx) => {
        expect(
          await claimDEntryEmployeeSessionRoot(tx, targetV1Second, snapshot),
        ).toBeTruthy();
      });
      const rootV1Second: DEntryEmployeeSessionBinding = {
        ...targetV1Second,
        nativeSessionId: randomUUID(),
        parentNativeSessionId: null,
        preset,
      };
      await db.begin((tx) => pinDEntryEmployeeSession(tx, rootV1Second));

      // Claim delayedThreadV1 on V1 WITHOUT pinning it yet (to test delayed V1 root pin after purge).
      await db.begin(async (tx) => {
        expect(
          await claimDEntryEmployeeSessionRoot(tx, delayedThreadV1, snapshot),
        ).toBeTruthy();
      });

      // Before V1 is purged, another VM cannot claim or pin a root on the same thread.
      const unpurgedVmId = randomUUID();
      const targetV2 = { ...targetV1, vmId: unpurgedVmId };
      await expect(
        db.begin((tx) =>
          claimDEntryEmployeeSessionRoot(tx, targetV2, snapshot),
        ),
      ).resolves.toBeNull();
      await expect(
        db`insert into allrice_d_entry_employee_root_claims
          (thread_id,operation_id,vm_id,native_workspace_id,preset_id)
          values (${targetV2.threadId},${randomUUID()},${targetV2.vmId},${targetV2.nativeWorkspaceId},${preset.agentPreset})`,
      ).rejects.toMatchObject({ code: '23514' });

      // Record completed purge-disk proof for V1 and promote V2 as the current retained VM.
      const purgeMeta = {
        personId: f.user,
        vmId: host.vmId,
        organizationId: f.org,
      };
      await db`insert into allrice_audit_events
        (organization_id,actor_id,action,resource_type,resource_id,decision,reason,request_id,metadata)
        values (${f.org},${f.user},'person_vm.platform.purge-disk.succeeded','person_vm',${host.vmId},
          'recorded','explicit_platform_vm_deletion',${randomUUID()},
          ${db.json(purgeMeta)})`;
      const hostV2 = {
        ...host,
        vmId: unpurgedVmId,
        instanceId: randomUUID(),
        leaseEpoch: 2,
      };
      await db`update person_virtual_machines
        set vm_id=${hostV2.vmId}, instance_id=${hostV2.instanceId}, lease_epoch=${hostV2.leaseEpoch},
          phase='running', disk_retained=true, native_created=true, egress_receipt='{}', lease_owner=null
        where person_id=${host.personId}`;

      // An already-purged VM cannot claim any new thread.
      const freshThread = await createTarget('Fresh thread after purge');
      await expect(
        db.begin((tx) =>
          claimDEntryEmployeeSessionRoot(
            tx,
            { ...freshThread, vmId: host.vmId },
            snapshot,
          ),
        ),
      ).resolves.toBeNull();
      await expect(
        db`insert into allrice_d_entry_employee_root_claims
          (thread_id,operation_id,vm_id,native_workspace_id,preset_id)
          values (${freshThread.threadId},${randomUUID()},${host.vmId},${freshThread.nativeWorkspaceId},${preset.agentPreset})`,
      ).rejects.toMatchObject({ code: '23514' });

      // Unsent claim on V2 can be released cleanly without being blocked by V1's historical session row.
      const unsentOp = await withDEntryEmployeeSessionAuthority(
        context,
        hostV2,
        targetV2,
        signal,
        (tx) => claimDEntryEmployeeSessionRoot(tx, targetV2, snapshot),
        db,
      );
      expect(unsentOp).toBeTruthy();
      await releaseUnsentDEntryEmployeeSessionRoot(targetV2, unsentOp!);
      expect(
        await db`select vm_id from allrice_d_entry_employee_root_claims
          where thread_id=${targetV2.threadId} and vm_id=${hostV2.vmId}`,
      ).toEqual([]);

      // Re-claim and pin the replacement root on V2 through full session authority.
      const opV2 = await withDEntryEmployeeSessionAuthority(
        context,
        hostV2,
        targetV2,
        signal,
        (tx) => claimDEntryEmployeeSessionRoot(tx, targetV2, snapshot),
        db,
      );
      expect(opV2).toBeTruthy();
      const rootV2: DEntryEmployeeSessionBinding = {
        ...targetV2,
        nativeSessionId: randomUUID(),
        parentNativeSessionId: null,
        preset,
      };
      await withDEntryEmployeeSessionAuthority(
        context,
        hostV2,
        targetV2,
        signal,
        (tx) => pinDEntryEmployeeSession(tx, rootV2),
        db,
      );

      // P2-6: Ordinary account directory on V2 lists BOTH thread 1 (rooted on V2)
      // and thread 2 (prior purged V1 root) in workspace.sessions, while roots
      // discloses ONLY thread 1 on V2 (zero V1 native addresses!).
      const directoryBeforeSelect = await readDEntryAccountDirectory(
        context,
        {
          workspaceId: targetV2.workspaceId,
          employeeInstanceId: targetV2.employeeInstanceId,
          threadId: targetV2.threadId,
        },
        hostV2.vmId,
        signal,
      );
      expect(directoryBeforeSelect.workspace.sessions.map((s) => s.id)).toEqual(
        expect.arrayContaining([targetV1.threadId, targetV1Second.threadId]),
      );
      expect(directoryBeforeSelect.roots).toEqual([
        expect.objectContaining({
          vmId: hostV2.vmId,
          threadId: targetV1.threadId,
          nativeSessionId: rootV2.nativeSessionId,
        }),
      ]);
      expect(JSON.stringify(directoryBeforeSelect)).not.toContain(
        rootV1.nativeSessionId,
      );
      expect(JSON.stringify(directoryBeforeSelect)).not.toContain(
        rootV1Second.nativeSessionId,
      );

      // Delegated root re-entry on V2 for delayedThreadV1 succeeds with matching
      // operationId, while stale V1 delegated calls and wrong operationIds return null.
      const delayedTargetV2 = { ...delayedThreadV1, vmId: hostV2.vmId };
      const delegatedOp = randomUUID();
      const birth = {
        birthGeneration: DSH_INSTALLED_DISTRIBUTION.generation,
        artifactId: 'sha256:' + 'b'.repeat(64),
      };
      const claimDelegated = () =>
        db.begin((tx) =>
          claimDEntryDelegatedEmployeeSessionRoot(
            tx,
            delayedTargetV2,
            snapshot,
            delegatedOp,
            birth,
          ),
        );
      // Force failure of the audit INSERT inside the transaction, after the
      // original claim SQL ran. Rollback must leave neither half committed.
      await db`create function reject_guest_audit_for_test() returns trigger language plpgsql as $$
        begin
          if new.action='d_entry_root.dispatch' then
            raise exception 'forced Guest audit rollback';
          end if;
          return new;
        end $$`;
      await db`create trigger reject_guest_audit_for_test before insert on allrice_audit_events
        for each row execute function reject_guest_audit_for_test()`;
      try {
        await expect(claimDelegated()).rejects.toThrow(
          'forced Guest audit rollback',
        );
        expect(
          await db`select 1 from allrice_d_entry_employee_root_claims
          where thread_id=${delayedTargetV2.threadId} and vm_id=${delayedTargetV2.vmId}`,
        ).toHaveLength(0);
      } finally {
        await db`drop trigger reject_guest_audit_for_test on allrice_audit_events`;
        await db`drop function reject_guest_audit_for_test()`;
      }
      // Simulate a caller disappearing after COMMIT, before receiving a plan.
      await expect(
        claimDelegated().then(() => {
          throw Error('claim ACK lost');
        }),
      ).rejects.toThrow('claim ACK lost');
      const replayDelegated = await claimDelegated();
      expect(replayDelegated).toMatchObject({
        operationId: delegatedOp,
        fresh: false,
      });
      expect(
        await db`select metadata->>'artifactId' as artifact_id from allrice_audit_events
        where resource_id=${delayedTargetV2.threadId} and action='d_entry_root.dispatch'`,
      ).toEqual([{ artifact_id: birth.artifactId }]);
      await expect(
        db.begin((tx) =>
          claimDEntryDelegatedEmployeeSessionRoot(
            tx,
            delayedTargetV2,
            snapshot,
            randomUUID(),
            birth,
          ),
        ),
      ).resolves.toBeNull();
      await expect(
        db.begin((tx) =>
          claimDEntryDelegatedEmployeeSessionRoot(
            tx,
            delayedThreadV1,
            snapshot,
            delegatedOp,
            birth,
          ),
        ),
      ).resolves.toBeNull();

      // P2-5: Pin delayedThreadV1 on V2, then prove a late V1 root pin (even with V1's
      // existing claim row) is rejected by BOTH pinDEntryEmployeeSession and raw SQL (23514),
      // while idempotent re-pin of already-pinned historical rootV1 still succeeds!
      const delayedRootV2: DEntryEmployeeSessionBinding = {
        ...delayedTargetV2,
        nativeSessionId: randomUUID(),
        parentNativeSessionId: null,
        preset,
      };
      await db.begin((tx) => pinDEntryEmployeeSession(tx, delayedRootV2));
      const lateRootV1: DEntryEmployeeSessionBinding = {
        ...delayedThreadV1,
        nativeSessionId: randomUUID(),
        parentNativeSessionId: null,
        preset,
      };
      await expect(
        db.begin((tx) => pinDEntryEmployeeSession(tx, lateRootV1)),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await expect(
        db`insert into allrice_d_entry_employee_sessions
          (vm_id,native_session_id,organization_id,workspace_id,person_id,employee_instance_id,thread_id,
            native_workspace_id,cwd,preset_id,parent_native_session_id)
          values (${lateRootV1.vmId},${lateRootV1.nativeSessionId},${lateRootV1.organizationId},
            ${lateRootV1.workspaceId},${lateRootV1.personId},${lateRootV1.employeeInstanceId},
            ${lateRootV1.threadId},${lateRootV1.nativeWorkspaceId},${lateRootV1.cwd},
            ${preset.agentPreset},null)`,
      ).rejects.toMatchObject({ code: '23514' });
      await expect(db`insert into allrice_d_entry_employee_sessions
        (vm_id,native_session_id,organization_id,workspace_id,person_id,employee_instance_id,thread_id,
         native_workspace_id,cwd,preset_id,parent_native_session_id)
        select vm_id,${randomUUID()},organization_id,workspace_id,person_id,employee_instance_id,thread_id,
          native_workspace_id,cwd,preset_id,native_session_id from allrice_d_entry_employee_sessions
        where vm_id=${host.vmId} and native_session_id=${rootV1.nativeSessionId}`).rejects.toMatchObject(
        { code: '23514' },
      );
      await expect(
        db.begin((tx) => pinDEntryEmployeeSession(tx, childV1)),
      ).resolves.toEqual(childV1);
      // Historical already-pinned V1 root retains exact idempotent readback.
      await expect(
        db.begin((tx) => pinDEntryEmployeeSession(tx, rootV1)),
      ).resolves.toEqual(rootV1);

      // Both V1's historical origin and V2's new root are intact and independently addressable.
      const originV1 = await readDEntryEmployeeSessionOrigin(rootV1, db);
      const originV2 = await readDEntryEmployeeSessionOrigin(rootV2, db);
      expect(originV1?.binding).toEqual(rootV1);
      expect(originV2?.binding).toEqual(rootV2);
      const foundV2 = await db.begin((tx) =>
        readDEntryEmployeeSessionRoot(tx, targetV2),
      );
      const foundV1 = await db.begin((tx) =>
        readDEntryEmployeeSessionRoot(tx, targetV1),
      );
      expect(foundV2?.binding).toEqual(rootV2);
      expect(foundV1?.binding).toEqual(rootV1);

      // P2-5 deterministic 2-connection write-gate: concurrent cross-VM claim for targetV1Second
      // on V2 serializes on person_virtual_machines FOR SHARE against a deletion writer on V2!
      const deleteDb = database.createDedicatedDatabase(db, {
        max: 1,
        lockTimeoutMs: 5_000,
        statementTimeoutMs: 10_000,
      });
      const claimDb = database.createDedicatedDatabase(db, {
        max: 1,
        lockTimeoutMs: 5_000,
        statementTimeoutMs: 10_000,
      });
      let releaseDelete!: () => void;
      const deleteGate = new Promise<void>((resolve) => {
        releaseDelete = resolve;
      });
      let deleteLocked!: () => void;
      const lockedReady = new Promise<void>((resolve) => {
        deleteLocked = resolve;
      });
      try {
        const deleting = deleteDb.begin(async (tx) => {
          await tx`update person_virtual_machines
            set phase='deleted', disk_retained=false, native_created=false, instance_id=null
            where person_id=${host.personId} and vm_id=${hostV2.vmId}`;
          deleteLocked();
          await deleteGate;
        });
        await lockedReady;
        const [claimPidRow] = await claimDb<
          { pid: number }[]
        >`select pg_backend_pid() as pid`;
        const claimPid = claimPidRow!.pid;
        let claimFinished = false;
        const racingClaim = claimDb
          .begin((tx) =>
            claimDEntryEmployeeSessionRoot(
              tx,
              { ...targetV1Second, vmId: hostV2.vmId },
              snapshot,
            ),
          )
          .finally(() => {
            claimFinished = true;
          });
        await expect
          .poll(
            async () => {
              const [waiting] = await db`select 1 from pg_stat_activity
                where pid = ${claimPid} and wait_event_type = 'Lock'`;
              return Boolean(waiting);
            },
            { timeout: 3_000, interval: 10 },
          )
          .toBe(true);
        expect(claimFinished).toBe(false);
        releaseDelete();
        await deleting;
        await expect(racingClaim).resolves.toBeNull();
      } finally {
        releaseDelete();
        await Promise.allSettled([
          deleteDb.end({ timeout: 2 }),
          claimDb.end({ timeout: 2 }),
        ]);
      }

      // P1-3: Unified lock order (VM SHARE -> thread SHARE -> advisory)
      // and active retained-disk VM invariant apply to ALL fresh claims & pins (not only cross-VM):
      // 1) Reject fresh first-time claim & pin during erasing checkpoint (phase='deleted', disk_retained=true, no purge audit).
      // 2) Deterministic 2-connection write-gates for first-time claim AND delayed pin vs deletion in BOTH commit orders.
      await db`update person_virtual_machines
        set phase='deleted', disk_retained=true, native_created=false, instance_id=null
        where person_id=${host.personId} and vm_id=${hostV2.vmId}`;
      const erasingTarget = {
        ...(await createTarget('Erasing checkpoint thread')),
        vmId: hostV2.vmId,
      };
      await expect(
        db.begin((tx) =>
          claimDEntryEmployeeSessionRoot(tx, erasingTarget, snapshot),
        ),
      ).resolves.toBeNull();
      await expect(
        db`insert into allrice_d_entry_employee_root_claims
          (thread_id,operation_id,vm_id,native_workspace_id,preset_id)
          values (${erasingTarget.threadId},${randomUUID()},${hostV2.vmId},${erasingTarget.nativeWorkspaceId},${preset.agentPreset})`,
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        db`insert into allrice_d_entry_employee_sessions
          (vm_id,native_session_id,organization_id,workspace_id,person_id,employee_instance_id,
            thread_id,native_workspace_id,cwd,preset_id,parent_native_session_id)
          values (${hostV2.vmId},${randomUUID()},${f.org},${f.workspace},${f.user},${targetV1.employeeInstanceId},
            ${erasingTarget.threadId},${erasingTarget.nativeWorkspaceId},${erasingTarget.cwd},${preset.agentPreset},null)`,
      ).rejects.toMatchObject({ code: '23514' });

      // Restore V2 as active running retained-disk VM before first-claim/pin write-gates and scale checks.
      await db`update person_virtual_machines
        set phase='running', disk_retained=true, native_created=true, instance_id=${hostV2.instanceId}
        where person_id=${host.personId} and vm_id=${hostV2.vmId}`;
      const raceDb1 = database.createDedicatedDatabase(db, {
        max: 1,
        lockTimeoutMs: 5_000,
        statementTimeoutMs: 10_000,
      });
      const raceDb2 = database.createDedicatedDatabase(db, {
        max: 1,
        lockTimeoutMs: 5_000,
        statementTimeoutMs: 10_000,
      });
      try {
        // Order A: Deletion locks V2 first -> concurrent first-time claim waits on VM FOR SHARE, then fails after delete commits.
        const firstClaimDelFirst = {
          ...(await createTarget('First claim vs delete-first')),
          vmId: hostV2.vmId,
        };
        let releaseA!: () => void;
        const gateA = new Promise<void>((r) => {
          releaseA = r;
        });
        let lockedA!: () => void;
        const readyA = new Promise<void>((r) => {
          lockedA = r;
        });
        const delA = raceDb1.begin(async (tx) => {
          await tx`update person_virtual_machines
            set phase='deleted', disk_retained=true, native_created=false, instance_id=null
            where person_id=${host.personId} and vm_id=${hostV2.vmId}`;
          lockedA();
          await gateA;
        });
        await readyA;
        const [pidRowA] = await raceDb2<
          { pid: number }[]
        >`select pg_backend_pid() as pid`;
        const claimA = raceDb2.begin((tx) =>
          claimDEntryEmployeeSessionRoot(tx, firstClaimDelFirst, snapshot),
        );
        await expect
          .poll(
            async () => {
              const [w] = await db`select 1 from pg_stat_activity
                where pid = ${pidRowA!.pid} and wait_event_type = 'Lock'`;
              return Boolean(w);
            },
            { timeout: 3_000, interval: 10 },
          )
          .toBe(true);
        releaseA();
        await delA;
        await expect(claimA).resolves.toBeNull();

        // Order B: First-time claim locks V2 FOR SHARE first -> concurrent deletion waits, claim commits, then deletion commits.
        await db`update person_virtual_machines
          set phase='running', disk_retained=true, native_created=true, instance_id=${hostV2.instanceId}
          where person_id=${host.personId} and vm_id=${hostV2.vmId}`;
        const firstClaimWins = {
          ...(await createTarget('First claim wins before delete')),
          vmId: hostV2.vmId,
        };
        let releaseB!: () => void;
        const gateB = new Promise<void>((r) => {
          releaseB = r;
        });
        let lockedB!: () => void;
        const readyB = new Promise<void>((r) => {
          lockedB = r;
        });
        const claimB = raceDb1.begin(async (tx) => {
          const op = await claimDEntryEmployeeSessionRoot(
            tx,
            firstClaimWins,
            snapshot,
          );
          lockedB();
          await gateB;
          return op;
        });
        await readyB;
        const [pidRowB] = await raceDb2<
          { pid: number }[]
        >`select pg_backend_pid() as pid`;
        const delB = raceDb2.begin(async (tx) => {
          await tx`update person_virtual_machines
            set phase='deleted', disk_retained=true, native_created=false, instance_id=null
            where person_id=${host.personId} and vm_id=${hostV2.vmId}`;
        });
        await expect
          .poll(
            async () => {
              const [w] = await db`select 1 from pg_stat_activity
                where pid = ${pidRowB!.pid} and wait_event_type = 'Lock'`;
              return Boolean(w);
            },
            { timeout: 3_000, interval: 10 },
          )
          .toBe(true);
        releaseB();
        const opB = await claimB;
        expect(opB).toBeTruthy();
        await delB;

        // Delayed pin vs deletion (Order C: delete commits first -> pin rejected; Order D: pin commits first -> delete waits then commits).
        await db`update person_virtual_machines
          set phase='running', disk_retained=true, native_created=true, instance_id=${hostV2.instanceId}
          where person_id=${host.personId} and vm_id=${hostV2.vmId}`;
        let releaseC!: () => void;
        const gateC = new Promise<void>((r) => {
          releaseC = r;
        });
        let lockedC!: () => void;
        const readyC = new Promise<void>((r) => {
          lockedC = r;
        });
        const delC = raceDb1.begin(async (tx) => {
          await tx`update person_virtual_machines
            set phase='deleted', disk_retained=true, native_created=false, instance_id=null
            where person_id=${host.personId} and vm_id=${hostV2.vmId}`;
          lockedC();
          await gateC;
        });
        await readyC;
        const [pidRowC] = await raceDb2<
          { pid: number }[]
        >`select pg_backend_pid() as pid`;
        const pinC = raceDb2.begin((tx) =>
          pinDEntryEmployeeSession(tx, {
            ...firstClaimWins,
            nativeSessionId: opB!,
            parentNativeSessionId: null,
            preset,
          }),
        );
        await expect
          .poll(
            async () => {
              const [w] = await db`select 1 from pg_stat_activity
                where pid = ${pidRowC!.pid} and wait_event_type = 'Lock'`;
              return Boolean(w);
            },
            { timeout: 3_000, interval: 10 },
          )
          .toBe(true);
        releaseC();
        await delC;
        await expect(pinC).rejects.toMatchObject({
          code: 'authorization_denied',
        });

        await db`update person_virtual_machines
          set phase='running', disk_retained=true, native_created=true, instance_id=${hostV2.instanceId}
          where person_id=${host.personId} and vm_id=${hostV2.vmId}`;
        let releaseD!: () => void;
        const gateD = new Promise<void>((r) => {
          releaseD = r;
        });
        let lockedD!: () => void;
        const readyD = new Promise<void>((r) => {
          lockedD = r;
        });
        const pinD = raceDb1.begin(async (tx) => {
          const bound = await pinDEntryEmployeeSession(tx, {
            ...firstClaimWins,
            nativeSessionId: opB!,
            parentNativeSessionId: null,
            preset,
          });
          lockedD();
          await gateD;
          return bound;
        });
        await readyD;
        const [pidRowD] = await raceDb2<
          { pid: number }[]
        >`select pg_backend_pid() as pid`;
        const delD = raceDb2.begin(async (tx) => {
          await tx`update person_virtual_machines
            set phase='deleted', disk_retained=true, native_created=false, instance_id=null
            where person_id=${host.personId} and vm_id=${hostV2.vmId}`;
        });
        await expect
          .poll(
            async () => {
              const [w] = await db`select 1 from pg_stat_activity
                where pid = ${pidRowD!.pid} and wait_event_type = 'Lock'`;
              return Boolean(w);
            },
            { timeout: 3_000, interval: 10 },
          )
          .toBe(true);
        releaseD();
        expect((await pinD).nativeSessionId).toBe(opB);
        await delD;
        // Historical idempotent readback still succeeds even when VM is deleted.
        await expect(
          db.begin((tx) =>
            pinDEntryEmployeeSession(tx, {
              ...firstClaimWins,
              nativeSessionId: opB!,
              parentNativeSessionId: null,
              preset,
            }),
          ),
        ).resolves.toMatchObject({ nativeSessionId: opB });
      } finally {
        await Promise.allSettled([
          raceDb1.end({ timeout: 2 }),
          raceDb2.end({ timeout: 2 }),
        ]);
      }

      // Restore V2 as active live VM before seeding multi-generation scale dataset!
      await db`update person_virtual_machines
        set phase='running', disk_retained=true, native_created=true, instance_id=${hostV2.instanceId}
        where person_id=${host.personId} and vm_id=${hostV2.vmId}`;

      // P2-9 / P2-2 / D4.7: Representative row volume (2,000 audit rows + 120 active V2 sessions
      // + prior purged V1 threads), ANALYZE, PG keyset pagination, and EXPLAIN (ANALYZE, BUFFERS)
      // with DEFAULT planner settings on BOTH index queries AND the FULL production directory SQL.
      await db`insert into allrice_audit_events
        (organization_id,actor_id,action,resource_type,resource_id,decision,reason,request_id,metadata)
        select ${f.org},${f.user},
          case when g % 5 = 0 then 'employee.instance.create' else 'session.access' end,
          case when g % 5 = 0 then 'employee_instance' else 'chat_session' end,
          gen_random_uuid(),'allowed','benchmark',gen_random_uuid(),'{}'::jsonb
        from generate_series(1, 2000) g`;
      const extraTargets = await Promise.all(
        Array.from({ length: 120 }, async (_, idx) => ({
          ...(await createTarget(`Scale session ${idx}`)),
          vmId: hostV2.vmId,
        })),
      );
      await db.begin(async (tx) => {
        for (const extra of extraTargets) {
          const op = await claimDEntryEmployeeSessionRoot(tx, extra, snapshot);
          await pinDEntryEmployeeSession(tx, {
            ...extra,
            nativeSessionId: op!,
            parentNativeSessionId: null,
            preset,
          });
        }
      });
      await db`analyze allrice_chat_sessions, allrice_d_entry_employee_sessions, allrice_d_entry_employee_root_claims, allrice_audit_events, person_virtual_machines`;

      // P2-2: Walk paginated readDEntryAccountDirectory (limit 40) across all pages and verify
      // exact keyset continuity, zero duplicates, bounded page sizes, and discovery of prior purged-VM
      // thread targetV1Second without disclosing V1 native IDs. Also verify sidebar pagination.
      const seenPageIds: string[] = [];
      let countedWork = 0;
      let projectedWorkCount: number | undefined;
      let pageCursor: string | undefined;
      let pageCount = 0;
      do {
        const page = await readDEntryAccountDirectory(
          context,
          {
            workspaceId: f.workspace,
            employeeInstanceId: targetV1.employeeInstanceId,
            threadId: targetV2.threadId,
          },
          hostV2.vmId,
          signal,
          { limit: 40, ...(pageCursor ? { cursor: pageCursor } : {}) },
        );
        expect(page.workspace.sessions.length).toBeLessThanOrEqual(40);
        expect(page.roots.every((r) => r.vmId === hostV2.vmId)).toBe(true);
        const workCount = page.workspace.employees.find(
          ({ instanceId }) => instanceId === targetV1.employeeInstanceId,
        )?.workCount;
        if (pageCount === 0) projectedWorkCount = workCount;
        expect(workCount).toBe(projectedWorkCount);
        countedWork += page.workspace.sessions.filter(
          (session) =>
            session.employeeInstanceId === targetV1.employeeInstanceId &&
            !('teamSession' in session && session.teamSession),
        ).length;
        seenPageIds.push(...page.workspace.sessions.map((s) => s.id));
        pageCursor = page.nextCursor ?? undefined;
        pageCount += 1;
      } while (pageCursor);
      expect(pageCount).toBeGreaterThanOrEqual(4);
      expect(new Set(seenPageIds).size).toBe(seenPageIds.length);
      expect(seenPageIds).toContain(targetV1Second.threadId);
      expect(seenPageIds).toContain(targetV2.threadId);
      expect(projectedWorkCount).toBeGreaterThan(120);
      expect(projectedWorkCount).toBe(countedWork);

      // Sidebar pagination with accountVmId also discovers prior purged-VM threads.
      const sidebarIds: string[] = [];
      let sidebarCursor: string | undefined;
      await db.begin(async (tx) => {
        do {
          const page = await readDEntrySidebarSessionPage(
            context,
            f.workspace,
            [targetV1.employeeInstanceId],
            sidebarCursor,
            tx,
            { accountVmId: hostV2.vmId },
          );
          sidebarIds.push(...page.sessions.map((s) => s.id));
          sidebarCursor = page.nextCursor ?? undefined;
        } while (sidebarCursor);
      });
      expect(sidebarIds).toContain(targetV1Second.threadId);

      const [rootPlan] = await db<[{ 'QUERY PLAN': unknown }]>`
        explain (analyze, buffers, format json)
        select native_session_id from allrice_d_entry_employee_sessions
        where thread_id=${targetV2.threadId} and vm_id=${hostV2.vmId}
          and parent_native_session_id is null`;
      const [purgePlan] = await db<[{ 'QUERY PLAN': unknown }]>`
        explain (analyze, buffers, format json)
        select coalesce(e.request_id,e.id) as request_id
        from allrice_audit_events e
        where e.resource_type='person_vm'
          and e.action='person_vm.platform.purge-disk.succeeded'
          and e.organization_id=${f.org}
          and e.resource_id=${host.vmId}
          and e.metadata @> ${db.json({ personId: f.user })}
        order by e.occurred_at desc, e.id desc limit 1`;
      const [otherAuditPlan] = await db<[{ 'QUERY PLAN': unknown }]>`
        explain (analyze, buffers, format json)
        select 1 from allrice_audit_events
        where organization_id=${f.org}
          and actor_id=${f.user}
          and action='employee.instance.create'
          and resource_type='employee_instance'
          and decision='allowed'`;
      // P2-1 & D4.1: Verify alphabetical BEFORE INSERT trigger order on
      // allrice_d_entry_employee_sessions (00_root_vm_guard fires BEFORE immutable)
      // and verify that first claim / first pin are rejected when NO person_virtual_machines row exists!
      const rootTriggers = await db<{ tgname: string }[]>`
        select t.tgname
        from pg_trigger t
        where t.tgrelid = 'allrice_d_entry_employee_sessions'::regclass
          and not t.tgisinternal
          and t.tgname in (
            'allrice_d_entry_employee_session_00_root_vm_guard',
            'allrice_d_entry_employee_session_immutable'
          )
        order by t.tgname`;
      expect(rootTriggers.map((r) => r.tgname)).toEqual([
        'allrice_d_entry_employee_session_00_root_vm_guard',
        'allrice_d_entry_employee_session_immutable',
      ]);
      {
        const orphanAuth = await createRunAuthorityFixture(db, {
          configure: false,
        });
        const orphanLogin = await createSession(orphanAuth.user);
        const orphanCtx = (await authenticateSession(orphanLogin.token, {
          organizationId: orphanAuth.org,
          workspaceId: orphanAuth.workspace,
        }))!;
        await db`delete from allrice_settings
          where scope_type='system' and scope_id is null and key=${dEntryReleasePolicyKey}`;
        await db`insert into allrice_settings(scope_type,key,value)
          values ('system',${dEntryReleasePolicyKey},${db.json({
            revision: randomUUID(),
            defaultGeneration: '3.x',
            selections: [
              { organizationId: f.org, personId: f.user },
              { organizationId: orphanAuth.org, personId: orphanAuth.user },
            ],
          })})`;
        const orphanEmp = await createEmployeeInstance(orphanCtx, {
          expectedOwnerId: orphanAuth.user,
          workspaceId: orphanAuth.workspace,
          requestId: randomUUID(),
          profile: { name: 'Orphan No-VM Employee' },
        });
        const orphanThread = await createChatSession(
          orphanCtx,
          {
            workspaceId: orphanAuth.workspace,
            employeeInstanceId: orphanEmp.id,
            title: 'Orphan No-VM Thread',
          },
          { executionGeneration: '4.0' },
        );
        const orphanVmId = randomUUID();
        const orphanTarget = {
          organizationId: orphanAuth.org,
          personId: orphanAuth.user,
          vmId: orphanVmId,
          workspaceId: orphanAuth.workspace,
          employeeInstanceId: orphanEmp.id,
          threadId: orphanThread.id,
          nativeWorkspaceId: `ws-${orphanEmp.id}`,
          cwd: '/work/employees/' + orphanEmp.id,
        };
        const orphanPreset = {
          agentPreset: dEntryEmployeeAgentPresetId(
            orphanEmp.id,
            orphanEmp.revision,
            orphanEmp.source.employeeVersionId,
          ),
          employeeRevision: orphanEmp.revision,
          employeeVersionId: orphanEmp.source.employeeVersionId,
          instructions: 'Orphan VM guard test',
        };
        // Helper claim rejects (returns null) when no person_virtual_machines row exists!
        const orphanClaim = await db.begin((tx) =>
          claimDEntryEmployeeSessionRoot(tx, orphanTarget, orphanPreset),
        );
        expect(orphanClaim).toBeNull();
        // Direct SQL claim insert is rejected by 0283 trigger!
        await expect(
          db`insert into allrice_d_entry_employee_root_claims
            (thread_id, operation_id, vm_id, native_workspace_id, preset_id)
            values (${orphanThread.id}, ${randomUUID()}, ${orphanVmId}, ${orphanTarget.nativeWorkspaceId}, ${orphanPreset.agentPreset})`,
        ).rejects.toMatchObject({
          code: '23514',
          message: expect.stringContaining('requires active retained-disk VM'),
        });
        // Helper pin rejects when no person_virtual_machines row exists!
        await expect(
          db.begin((tx) =>
            pinDEntryEmployeeSession(tx, {
              ...orphanTarget,
              nativeSessionId: randomUUID(),
              parentNativeSessionId: null,
              preset: {
                agentPreset: orphanPreset.agentPreset,
                employeeRevision: orphanPreset.employeeRevision,
                employeeVersionId: orphanPreset.employeeVersionId,
              },
            }),
          ),
        ).rejects.toBeInstanceOf(DataAccessError);
        // Direct SQL root session insert is rejected by 0283 00_root_vm_guard trigger
        // BEFORE immutable trigger runs (proving D4.1 alphabetical trigger order)!
        await expect(
          db`insert into allrice_d_entry_employee_sessions
            (vm_id, native_session_id, organization_id, workspace_id, person_id,
             employee_instance_id, thread_id, native_workspace_id, cwd, preset_id, parent_native_session_id)
            values (${orphanVmId}, ${randomUUID()}, ${orphanAuth.org}, ${orphanAuth.workspace}, ${orphanAuth.user},
             ${orphanEmp.id}, ${orphanThread.id}, ${orphanTarget.nativeWorkspaceId}, ${orphanTarget.cwd}, ${orphanPreset.agentPreset}, null)`,
        ).rejects.toMatchObject({
          code: '23514',
          message: expect.stringContaining('requires active retained-disk VM'),
        });
      }

      // Full production readAccountDirectorySessions SQL EXPLAIN (ANALYZE, BUFFERS) for BOTH
      // Page 1 and Page 2 (keyset continuation cursor), including active_run_ids, pending_approval,
      // pending_question, team_session, brand_media, and delegation predicates (AGENTS.md D4.7).
      // Capture the statements actually sent by the production reader. The
      // driver serializes parameters in place, so replay the wire values.
      const captured: {
        query: string;
        params: Parameters<typeof db.unsafe>[1];
      }[] = [];
      const countQueries: typeof captured = [];
      const priorDebug = db.options.debug;
      db.options.debug = (_, query, params) => {
        if (
          query.includes('as cursor_updated_at') &&
          query.includes('from allrice_chat_sessions s')
        )
          captured.push({ query, params });
        if (query.includes('group by s.employee_instance_id'))
          countQueries.push({ query, params });
      };
      try {
        const page = (cursor?: string) =>
          readDEntryAccountDirectory(
            context,
            {
              workspaceId: f.workspace,
              employeeInstanceId: targetV1.employeeInstanceId,
              threadId: targetV2.threadId,
            },
            hostV2.vmId,
            signal,
            { limit: 40, cursor },
          );
        const firstPage = await page();
        expect(firstPage.nextCursor).toBeTruthy();
        await page(firstPage.nextCursor!);
      } finally {
        db.options.debug = priorDebug;
      }
      expect(captured).toHaveLength(2);
      const explainDirectoryPage = (index: number) => {
        const { query, params } = captured[index]!;
        return db.unsafe<[{ 'QUERY PLAN': unknown }]>(
          `explain (analyze,buffers,format json) ${query}`,
          params,
        );
      };
      const [directoryPlan] = await explainDirectoryPage(0);
      const [directoryPlanPage2] = await explainDirectoryPage(1);
      expect(JSON.stringify(rootPlan)).toContain(
        'allrice_d_entry_employee_sessions_one_root',
      );
      expect(JSON.stringify(purgePlan)).toContain(
        'allrice_audit_events_person_vm_purge_succeeded',
      );
      expect(JSON.stringify(otherAuditPlan)).not.toContain(
        'allrice_audit_events_person_vm_purge_succeeded',
      );
      type DirectoryPlanNode = {
        Plan: {
          'Node Type': string;
          'Actual Rows': number;
          'Actual Total Time': number;
          'Shared Hit Blocks': number;
          Plans?: { 'Sort Method'?: string }[];
        };
      };
      const page1Json = directoryPlan['QUERY PLAN'] as [DirectoryPlanNode];
      const page2Json = directoryPlanPage2['QUERY PLAN'] as [DirectoryPlanNode];
      expect(countQueries).toHaveLength(2);
      const countQuery = countQueries[0]!;
      const [workCountPlan] = await db.unsafe<
        [{ 'QUERY PLAN': DirectoryPlanNode[] }]
      >(
        `explain (analyze,buffers,format json) ${countQuery.query}`,
        countQuery.params,
      );
      const summary = workCountPlan['QUERY PLAN'][0]!.Plan;
      expect(summary['Actual Total Time']).toBeLessThan(150);
      console.info(
        'DIRECTORY_EXPLAIN_WORK_COUNT',
        JSON.stringify({
          nodeType: summary['Node Type'],
          actualRows: summary['Actual Rows'],
          actualTotalTimeMs: summary['Actual Total Time'],
          sharedHitBlocks: summary['Shared Hit Blocks'],
        }),
      );
      for (const [label, planJson] of [
        ['DIRECTORY_EXPLAIN_PAGE1', page1Json],
        ['DIRECTORY_EXPLAIN_PAGE2', page2Json],
      ] as const) {
        const indexes = [
          ...new Set(
            [
              ...JSON.stringify(planJson).matchAll(/"Index Name":"([^"]+)"/g),
            ].map((match) => match[1]),
          ),
        ];
        expect(indexes).toContain('allrice_audit_events_directory_marker');
        expect(indexes).toContain(
          'allrice_audit_events_person_vm_purge_succeeded',
        );
        expect(JSON.stringify(otherAuditPlan)).not.toContain(
          'allrice_audit_events_directory_marker',
        );
        expect(planJson[0].Plan['Node Type']).toBe('Limit');
        expect(planJson[0].Plan['Actual Rows']).toBe(41);
        expect(planJson[0].Plan['Actual Total Time']).toBeLessThan(150);
        expect(planJson[0].Plan['Shared Hit Blocks']).toBeLessThan(2000);
        console.info(
          label,
          JSON.stringify({
            indexes,
            nodeType: planJson[0].Plan['Node Type'],
            actualRows: planJson[0].Plan['Actual Rows'],
            actualTotalTimeMs: planJson[0].Plan['Actual Total Time'],
            sharedHitBlocks: planJson[0].Plan['Shared Hit Blocks'],
            sortMethod: planJson[0].Plan.Plans?.[0]?.['Sort Method'],
          }),
        );
      }
    }, 60_000);

    it('uses both bounded handoff audit lookups after an unsent delegation is recovered', async () => {
      const { db, preset, createTarget } = await setupAccount();
      const target = await createTarget('Retained delegated root');
      const snapshot = { ...preset, instructions: 'Synthetic handoff' };
      const birth = {
        birthGeneration: DSH_INSTALLED_DISTRIBUTION.generation,
        artifactId: 'sha256:' + 'b'.repeat(64),
      };
      const claim = () =>
        db.begin((tx) =>
          claimDEntryDelegatedEmployeeSessionRoot(
            tx,
            target,
            snapshot,
            target.threadId,
            birth,
          ),
        );
      const inventory = () =>
        db.begin((tx) => inspectUnconfirmedDEntryRoots(tx, true, false));
      const pending = expect.objectContaining({ thread_id: target.threadId });

      expect(await claim()).toMatchObject({ fresh: true });
      await recordUnsentDEntryDelegatedEmployeeSessionRoot(
        target,
        target.threadId,
        snapshot,
        birth,
      );
      expect(await inventory()).not.toContainEqual(pending);
      expect(await claim()).toMatchObject({ fresh: false });

      await db`insert into allrice_audit_events
        (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason)
        select ${target.organizationId},${target.workspaceId},${target.personId},
          'fixture.noise','chat_session',gen_random_uuid(),'recorded','fixture'
        from generate_series(1,4000)`;
      await db`analyze allrice_audit_events`;

      let inventoryQuery: string | undefined;
      const previousDebug = db.options.debug;
      db.options.debug = (_connection, query) => {
        if (query.includes("a.action='d_entry_root.unsent'"))
          inventoryQuery = query;
      };
      try {
        expect(await inventory()).toContainEqual(pending);
      } finally {
        db.options.debug = previousDebug;
      }
      if (!inventoryQuery) throw Error('Missing release inventory statement');
      const [plan] = await db.unsafe<[{ 'QUERY PLAN': unknown }]>(
        `explain (analyze, buffers, format json) ${inventoryQuery}`,
      );
      const index = 'allrice_audit_events_d_entry_root_handoff';
      const serialized = JSON.stringify(plan['QUERY PLAN']);
      expect(
        serialized.match(new RegExp(`"Index Name":"${index}"`, 'g')),
      ).toHaveLength(2);
    }, 30_000);
  },
);
