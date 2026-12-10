import { randomUUID } from 'node:crypto';
import {
  dEntryEmployeeAgentPresetId,
  type DEntryEmployeeSessionBinding,
} from '@allrice/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from './core/client.ts';
import { DataAccessError } from './data.ts';
import {
  claimDEntryEmployeeSessionRoot,
  pinDEntryEmployeeSession,
  withDEntryEmployeeSessionAuthority,
} from './d-entry-employee-session.ts';
import { dEntryReleasePolicyKey } from './d-entry-release-policy.ts';
import { createEmployeeInstance } from './employees/employee-instances.ts';
import { authenticateSession, createSession } from './identity.ts';
import { createRunAuthorityFixture } from './run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from './runtime.fixture.ts';
import { createChatSession } from './workspace/service.ts';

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
  },
);
