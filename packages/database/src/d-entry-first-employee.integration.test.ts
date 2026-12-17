import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createConnection, createServer, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import * as database from './core/client.ts';
import { createDEntryCutoverGateStore } from './d-entry-account-cutover.ts';
import {
  readDEntryLoginDispatchDeadline,
  withDEntryAccountFirstModelDispatch,
} from './d-entry-account-model-selection.ts';
import {
  createDEntryFirstEmployee,
  isDEntryFirstEmployee,
  openDEntryAccountThread,
  readDEntryAccountDirectory,
  requireDEntryAccountStartupIdentity,
} from './d-entry-account-workbench.ts';
import {
  authenticateSession,
  createSession,
  ensureBootstrapPortalPrincipal,
  revokeSession,
} from './identity.ts';
import { createRuntimeFixtureDatabase } from './runtime.fixture.ts';

it.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'requires an exact ready Host, creates one employee and zero threads across logins, and never recreates an archived employee',
  async () => {
    const fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    const { db } = fixture;
    const client = vi.spyOn(database, 'getDatabase').mockReturnValue(db);
    try {
      const owner = await ensureBootstrapPortalPrincipal(
        {
          organizationSlug: 'account-onboarding',
          organizationName: 'Account onboarding',
          workspaceSlug: 'workspace',
          workspaceName: 'Archive fixture',
          email: 'onboarding@example.invalid',
          displayName: 'Onboarding',
          role: 'member',
        },
        db,
      );
      const { organizationId, workspaceId, user } = owner;
      const identity = { personId: user.id, organizationId };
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
      await db`insert into allrice_settings(scope_type,key,value)
        values('system','d_entry_rollout_policy',${db.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: [identity],
        })})`;
      const logins = await Promise.all([
        createSession(user.id),
        createSession(user.id),
      ]);
      const scope = { organizationId, workspaceId };
      const [one, two] = await Promise.all(
        logins.map(({ token }) => authenticateSession(token, scope)),
      );
      if (!one || !two) throw Error('missing fixture login');
      const signal = new AbortController().signal;
      const host = {
        ...identity,
        vmId: randomUUID(),
        instanceId: randomUUID(),
        generation: randomUUID(),
        leaseEpoch: 1,
      };
      const jobId = 'fixture-ready';
      await expect(isDEntryFirstEmployee(one, workspaceId)).resolves.toBe(true);
      await expect(
        createDEntryFirstEmployee(one, workspaceId, host, jobId, signal),
      ).rejects.toThrow('not_found');
      await db`insert into person_virtual_machines
        (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,verified_web_slot_capacity,egress_receipt)
        values (${user.id},${host.vmId},${organizationId},'running','warm',true,${host.instanceId},1,20,${db.json(
          {
            binding: host,
            bindingId: randomUUID(),
            gatewayPorts: [18205],
          },
        )})`;
      await db`insert into allrice_d_entry_account_hosts
        (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
        values (${user.id},${organizationId},${host.vmId},${host.instanceId},1,${host.generation},'running',${jobId},now())`;
      const results = await Promise.all(
        [one, two].map((context) =>
          createDEntryFirstEmployee(context, workspaceId, host, jobId, signal),
        ),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
      const result = results.find(Boolean)!;
      const [employee] =
        await db`select id, profile from allrice_employee_instances where owner_id=${user.id}`;
      expect(employee?.id).toBe(result.employeeInstanceId);
      expect(employee?.profile).toMatchObject({
        name: '小 A',
        appearance: { accentColor: 'blue', avatarValue: '小' },
      });
      const sessions =
        await db`select id, execution_generation from allrice_chat_sessions where owner_id=${user.id}`;
      expect(sessions).toEqual([]);
      expect(result).toEqual({
        mode: 'draft',
        workspaceId,
        employeeInstanceId: employee!.id,
      });
      expect(
        (await requireDEntryAccountStartupIdentity(one, result)).threadId,
      ).toBeNull();
      const selection = {
        workspaceId,
        employeeInstanceId: result.employeeInstanceId,
      };
      const directory = await readDEntryAccountDirectory(
        one,
        selection,
        host.vmId,
        signal,
        { draftStartup: true },
      );
      expect(
        directory.workspace.employees.map(({ instanceId }) => instanceId),
      ).toEqual([result.employeeInstanceId]);
      expect(directory.workspace.sessions).toEqual([]);
      expect(directory.roots).toEqual([]);

      // The remainder exercises the existing first model dispatch locks with
      // an explicitly allocated Session.
      const thread = await openDEntryAccountThread(
        one,
        selection,
        randomUUID(),
        signal,
      );
      const target = { ...identity, ...thread };
      const firstWrite = vi.fn(async () => {});
      const address = result.employeeInstanceId;
      await withDEntryAccountFirstModelDispatch(
        one,
        target,
        signal,
        async () => {
          await expect(
            db`select id from allrice_sessions where id=${one.sessionId} for update nowait`,
          ).rejects.toMatchObject({ code: '55P03' });
          await expect(
            db`select a.id from allrice_employee_assignments a
               join allrice_employee_instances i on i.assignment_id=a.id
               where i.id=${address} for update of a nowait`,
          ).rejects.toMatchObject({ code: '55P03' });
          await firstWrite();
        },
      );
      await db.begin(async (logout) => {
        await logout`select id from allrice_sessions where id=${one.sessionId} for update`;
        await expect(
          withDEntryAccountFirstModelDispatch(one, target, signal, firstWrite),
        ).rejects.toMatchObject({ code: '55P03' });
      });
      let afterVisit: Promise<void> | undefined;
      await db.begin(async (visit) => {
        await visit`update allrice_sessions set last_seen_at=now() where id=${one.sessionId}`;
        afterVisit = withDEntryAccountFirstModelDispatch(
          one,
          target,
          signal,
          firstWrite,
        );
        void afterVisit.catch(() => {});
        await delay(35);
      });
      await afterVisit;
      for (const login of [one, undefined]) {
        await expect(
          withDEntryAccountFirstModelDispatch(
            login,
            {
              ...target,
              codex: { connectionId: randomUUID(), slot: 1, revision: '0' },
            },
            signal,
            firstWrite,
          ),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
      }
      await db.begin(async (tx) => {
        expect(await readDEntryLoginDispatchDeadline(tx, one)).toBeGreaterThan(
          performance.now(),
        );
        await tx`update allrice_sessions set expires_at=clock_timestamp()+interval '450 milliseconds'
          where id=${one.sessionId}`;
        await withDEntryAccountFirstModelDispatch(
          one,
          target,
          signal,
          async (assertLoginCurrent) => {
            if (!assertLoginCurrent) throw Error('missing login guard');
            expect(assertLoginCurrent).not.toThrow();
            await delay(500);
            expect(assertLoginCurrent).toThrow('authorization_denied');
          },
          tx,
        );
        await expect(readDEntryLoginDispatchDeadline(tx, one)).rejects.toThrow(
          'authorization_denied',
        );
      });
      // A legacy sender can be backpressured after handing bytes to its
      // socket. Keep the login row pinned through the actual flush.
      const listener = createServer({ pauseOnConnect: true });
      listener.listen(0, '127.0.0.1');
      await once(listener, 'listening');
      const listenerAddress = listener.address();
      if (!listenerAddress || typeof listenerAddress === 'string')
        throw Error('Missing port');
      const accepted = once(listener, 'connection') as Promise<[Socket]>;
      const wire = createConnection(listenerAddress.port, '127.0.0.1');
      const [receiver] = await accepted;
      let markQueued!: () => void;
      let rejectQueue!: (error: unknown) => void;
      const queued = new Promise<void>((resolve, reject) => {
        markQueued = resolve;
        rejectQueue = reject;
      });
      let flushed = false;
      try {
        const dispatch = withDEntryAccountFirstModelDispatch(
          two,
          target,
          signal,
          async (assertCurrent) => {
            expect(assertCurrent).toBeTypeOf('function');
            assertCurrent!();
            await new Promise<void>((resolve, reject) => {
              wire.write(Buffer.alloc(16 * 1024 * 1024), (error) => {
                if (error) reject(error);
                else resolve();
              });
              markQueued();
            });
            flushed = true;
          },
        );
        void dispatch.catch(rejectQueue);
        try {
          await queued;
          await delay(1_200);
          expect(flushed).toBe(false);
          await expect(
            db`select id from allrice_sessions where id=${two.sessionId} for update nowait`,
          ).rejects.toMatchObject({ code: '55P03' });
        } finally {
          receiver.resume();
          await dispatch;
        }
        expect(flushed).toBe(true);
      } finally {
        wire.destroy();
        receiver.destroy();
        await new Promise<void>((resolve) => listener.close(() => resolve()));
      }
      await db`select id from allrice_sessions where id=${two.sessionId} for update nowait`;
      await revokeSession(logins[0]!.token);
      await expect(
        withDEntryAccountFirstModelDispatch(one, target, signal, firstWrite),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await db`update allrice_employee_assignments set active=false
        where id=(select assignment_id from allrice_employee_instances where id=${address})`;
      await expect(
        withDEntryAccountFirstModelDispatch(two, target, signal, firstWrite),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      expect(firstWrite).toHaveBeenCalledTimes(2);
      await db`update allrice_employee_assignments set active=true
        where id=(select assignment_id from allrice_employee_instances where id=${address})`;
      await db`update allrice_employee_instances set archived_at=now() where id=${result.employeeInstanceId}`;
      await expect(isDEntryFirstEmployee(two, workspaceId)).resolves.toBe(
        false,
      );
      await expect(
        createDEntryFirstEmployee(two, workspaceId, host, jobId, signal),
      ).resolves.toBeNull();
      await revokeSession(logins[1]!.token);
      await expect(isDEntryFirstEmployee(two, workspaceId)).rejects.toThrow(
        'authorization_denied',
      );
    } finally {
      client.mockRestore();
      await fixture.close();
    }
  },
  120_000,
);
