import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { TYPERT_REMOTE as ScheduleRemote } from '@deepseek-ai/dsh-schedule/remote';
import { describe, expect, it, vi } from 'vitest';
import { createDedicatedDatabase } from '../../../../packages/database/src/core/client.ts';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import { deferred } from '../../../../packages/d-entry-principal/test/host-fixture.ts';
import { harness } from '../../../../packages/person-vm/src/test-support.ts';
import {
  PostgresPersonVmStore,
  type PersonVmBinding,
} from '@allrice/person-vm';
import * as NativeTransport from '../native-web/transport.js';
import { setupNativeWebFixture } from '../native-web/owner.native.fixture.js';
import { DEntryScheduleJoinUnknown } from './native-owner.js';
import {
  closePage,
  closes,
  fixture,
  messages,
  open,
  send,
} from './principal-page-carrier.fixture.js';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;

async function entryBoundary(binding: PersonVmBinding) {
  const database = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
  closes.push(database.close);
  const { db } = database;
  const { personId, vmId, organizationId, instanceId, leaseEpoch } = binding;
  const openSql = () => createDedicatedDatabase(db);
  await db`insert into person_virtual_machines
    (person_id,vm_id,organization_id,instance_id,lease_epoch,phase,disk_tier,native_created,egress_receipt)
    values (${personId}, ${vmId}, ${organizationId}, ${instanceId}, ${leaseEpoch}, 'running','warm',true,
      ${db.json({ bindingId: randomUUID(), gatewayPorts: [38990] })})`;
  const { service } = harness(new PostgresPersonVmStore(openSql));
  return { db, boundary: service.createAdmissionHost({ openSql }) };
}

suite('Worker page disconnect with PostgreSQL admission', () => {
  it.each(['joined', 'failed release'] as const)(
    'holds the exact permit until pending work joins and settles %s independently',
    async (mode) => {
      const f = await fixture();
      const { personId } = f.binding;
      const { db, boundary } = await entryBoundary(f.binding);
      f.data.admission = {
        boundary,
        participant: boundary.participant('entry'),
      };
      const settled = deferred();
      const finish = boundary.finish.bind(boundary);
      vi.spyOn(boundary, 'finish').mockImplementation(async (permit) => {
        try {
          await finish(permit);
        } finally {
          settled.resolve();
        }
      });
      if (mode === 'failed release') {
        await db.unsafe(`create function fixture_refuse_entry_release() returns trigger language plpgsql
          as $$ begin raise exception 'fixture release rejected'; end $$`);
        await db.unsafe(`create trigger fixture_refuse_entry_release
          before delete on person_vm_admission_permits for each row execute function fixture_refuse_entry_release()`);
      }
      const read =
        () => db`select permit_id, owner_ref, disposition from person_vm_admission_permits
        where person_id=${personId}`;
      const life = await open(f);
      const originals = await read();
      expect(originals).toEqual([
        {
          permit_id: expect.any(String),
          owner_ref: expect.any(String),
          disposition: 'active',
        },
      ]);
      const entered = deferred();
      const resume = deferred();
      f.authenticate.mockImplementationOnce(async () => {
        entered.resolve();
        await resume.promise;
        return f.context;
      });
      send(life.peer, {
        type: 'open',
        streamId: 'resource',
        endpoint: '$events',
        payload: { args: {} },
      });
      try {
        await entered.promise;
        const disconnected = once(life.peer, 'close');
        life.peer.terminate();
        await disconnected;
        await expect.poll(() => life.revoked.aborted).toBe(true);
        expect(await read()).toEqual(originals);
        expect(boundary.finish).not.toHaveBeenCalled();
      } finally {
        resume.resolve();
      }
      await settled.promise;
      if (mode === 'failed release') {
        expect(await read()).toEqual(originals);
        await db.unsafe(
          'drop trigger fixture_refuse_entry_release on person_vm_admission_permits',
        );
        vi.spyOn(boundary, 'admit').mockRejectedValueOnce(
          new Error('fixture PG failed before the permit was inserted'),
        );
        await expect
          .poll(
            async () => {
              const peer = f.connect();
              await once(peer, 'open');
              const disconnected = once(peer, 'close');
              const receive = messages(peer);
              send(peer, {
                type: 'open',
                streamId: 'life',
                endpoint: '$d-entry/page',
                payload: {
                  args: {
                    reuseEmployee: true,
                    reconnect: {
                      scopeId: life.scopeId,
                      sessionId: f.context.sessionId,
                      identity: f.identity,
                      bindingRef: f.owner.bindingRef,
                    },
                  },
                },
              });
              try {
                const frame = await receive();
                if (frame.value?.type !== 'opened') return false;
                expect(await read()).not.toContainEqual(originals[0]);
                closePage(peer);
                expect(await receive()).toMatchObject({
                  value: { type: 'closed' },
                });
                await receive();
                return true;
              } finally {
                peer.terminate();
                await disconnected;
              }
            },
            { timeout: 5000 },
          )
          .toBe(true);
      }
      expect(await read()).toEqual([]);
    },
    25_000,
  );

  it.each(['matched', 'missing'] as const)(
    'does not release a disconnected schedule write before join: %s',
    async (outcome) => {
      const f = await fixture();
      const { db, boundary } = await entryBoundary(f.binding);
      f.data.admission = {
        boundary,
        participant: boundary.participant('entry'),
      };
      const entered = deferred();
      const reply = deferred();
      const finished = deferred();
      const id = randomUUID();
      const root = await f.selectedRoot(f.context, f.selection);
      if (!root) throw Error('Missing selected schedule root');
      const sessionId = root.rootNativeSessionId;
      const task = ScheduleRemote.methods['schedule/view'].result
        .create()
        .parse({
          id,
          kind: 'at',
          title: 'Scheduled fixture',
          prompt: 'Check the fixture.',
          scheduledAt: '2029-01-01T00:00:00.000Z',
          target: { kind: 'session', sessionId },
          involvedSessionIds: [sessionId],
          status: 'active',
        });
      if (!('target' in task)) throw Error('Missing fixture task');
      const edit = { id, action: 'delete' };
      f.findRoot.mockResolvedValue(root);
      f.setFixtureSchedules(
        async () => [
          {
            id: f.identity.employeeInstanceId,
            workspaceId: f.identity.workspaceId,
            name: 'fixture',
          },
        ],
        async (taskId) => (taskId === id ? task : undefined),
        async (employee, method, args) => {
          expect(employee).toBe(f.identity.employeeInstanceId);
          expect(method).toBe('schedule/edit');
          expect(args).toEqual({ request: edit, boundSessionId: sessionId });
          entered.resolve();
          await reply.promise;
          if (outcome === 'missing')
            throw new DEntryScheduleJoinUnknown(
              Error('fixture lost native reply'),
            );
          return { ok: true, value: { id, deleted: true } };
        },
      );
      const finish = boundary.finish.bind(boundary);
      vi.spyOn(boundary, 'finish').mockImplementation(async (permit) => {
        try {
          await finish(permit);
        } finally {
          finished.resolve();
        }
      });
      const life = await open(f);
      const read =
        () => db`select permit_id, disposition from person_vm_admission_permits
        where person_id=${f.binding.personId}`;
      const before = await read();
      expect(before).toEqual([
        { permit_id: expect.any(String), disposition: 'active' },
      ]);
      const request = f.invoke(life.scopeId, undefined, {
        selection: f.selection,
        rpcId: randomUUID(),
        endpoint: 'schedule/edit',
        payload: { args: { request: edit } },
      });
      try {
        await Promise.race([
          entered.promise,
          request.then(() => {
            throw Error('Schedule write did not reach the native owner');
          }),
        ]);
        const disconnected = once(life.peer, 'close');
        life.peer.terminate();
        await disconnected;
        await expect.poll(() => life.revoked.aborted).toBe(true);
        expect(await read()).toEqual(before);
        expect(boundary.finish).not.toHaveBeenCalled();
      } finally {
        reply.resolve();
      }
      await request;
      await finished.promise;
      expect(await read()).toEqual(outcome === 'matched' ? [] : before);
      if (outcome === 'missing') {
        const peer = f.connect();
        await once(peer, 'open');
        const receive = messages(peer);
        try {
          send(peer, {
            type: 'open',
            streamId: 'life',
            endpoint: '$d-entry/page',
            payload: {
              args: {
                reconnect: {
                  scopeId: life.scopeId,
                  sessionId: f.context.sessionId,
                  identity: f.identity,
                  bindingRef: f.owner.bindingRef,
                },
              },
            },
          });
          expect(await receive()).toMatchObject({ type: 'error' });
          expect(await read()).toEqual(before);
        } finally {
          peer.terminate();
        }
      }
    },
    25_000,
  );

  it.each(['matched', 'missing', 'mismatched'] as const)(
    'settles a disconnected child preflight according to its real native reply: %s',
    async (fault) => {
      const roots: string[] = [];
      const nativeCloses: (() => Promise<void>)[] = [];
      closes.push(async () => {
        try {
          for (const close of nativeCloses.reverse()) await close();
        } finally {
          for (const root of roots)
            await rm(root, { recursive: true, force: true });
        }
      });
      const install = createRequire(
        new URL(
          '../../../../packages/dsh-web-composition/package.json',
          import.meta.url,
        ),
      );
      const cli = join(
        dirname(install.resolve('@deepseek-ai/dsh/package.json')),
        'lib/bin.js',
      );
      const readStarted = deferred();
      const replyAllowed = deferred();
      let armed = false;
      const makeTransport = NativeTransport.nativeWebTransport;
      const spy = vi
        .spyOn(NativeTransport, 'nativeWebTransport')
        .mockImplementation((...args) => {
          const transport = makeTransport(...args);
          return {
            ...transport,
            async readUnaryReply(method, body, active, options) {
              const response = transport.readUnaryReply(
                method,
                body,
                active,
                options,
              );
              if (method !== 'session/list' || !armed) return response;
              void response.catch(() => {});
              readStarted.resolve();
              await replyAllowed.promise;
              active.throwIfAborted();
              const wire = await response;
              if (fault === 'matched') return wire;
              if (fault === 'missing')
                throw Error('native reply did not reach the Worker');
              return JSON.stringify({
                ...JSON.parse(wire),
                rpcId: randomUUID(),
              });
            },
          };
        });
      closes.push(async () => spy.mockRestore());
      const beforePrompt = vi.fn(async () => undefined);
      const f = await setupNativeWebFixture(
        cli,
        roots,
        nativeCloses,
        undefined,
        {},
        {
          origin: 'http://127.0.0.1:1',
          capability: 'a'.repeat(43),
          provider: 'openai-codex',
          model: 'fixture-codex',
          modelInfo: {
            provider: 'openai-codex',
            id: 'fixture-codex',
            name: 'fixture-codex',
          },
        },
        beforePrompt,
      );
      const binding = f.owner.binding;
      const { db, boundary } = await entryBoundary(binding);
      const controller = new AbortController();
      const permit = await boundary.admit(
        f.context,
        binding,
        {
          participant: 'entry',
          operationId: randomUUID(),
        },
        controller.signal,
      );
      const scopeId = randomUUID();
      const activate = boundary.activate(
        permit,
        async (current) => {
          const activity = f.owner.acquirePrincipal(
            {
              scopeId,
              identity: {
                ...f.principalProfile,
                personId: binding.personId,
                organizationId: binding.organizationId,
                threadId: null,
              },
              access: 'page',
            },
            current,
            f.context,
          );
          let cancelled: unknown;
          try {
            const page = await activity.run(current);
            armed = true;
            await page.invokePage(
              {
                kind: 'page',
                scopeId,
                endpoint: 'subagents/prompt',
                args: {
                  request: {
                    requestId: randomUUID(),
                    childSessionId: 'fixture-child',
                    delivery: 'queue',
                    content: [{ type: 'text', text: 'Synthetic preflight' }],
                  },
                },
              },
              current,
            );
          } catch (error) {
            cancelled = error;
          } finally {
            await activity.close();
          }
          return { cancelled };
        },
        controller.signal,
      );
      const outcome = activate.catch((error: unknown) => error);
      const rows = () =>
        db`select disposition from person_vm_admission_permits where permit_id=${permit.permitId}`;
      try {
        await Promise.race([
          readStarted.promise,
          activate.then(() => {
            throw Error('Child preflight did not reach the native owner');
          }),
        ]);
        controller.abort();
        expect(await rows()).toEqual([{ disposition: 'active' }]);
      } finally {
        replyAllowed.resolve();
      }
      const retirement = await outcome;
      expect(beforePrompt).not.toHaveBeenCalled();
      if (fault === 'matched') {
        expect(retirement).toMatchObject({ cancelled: expect.any(Error) });
        await boundary.finish(permit);
        expect(await rows()).toEqual([]);
      } else {
        expect(retirement).toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
        await expect(boundary.finish(permit)).rejects.toMatchObject({
          code: 'CLEANUP_INCOMPLETE',
        });
        expect(await rows()).toEqual([{ disposition: 'active' }]);
      }
    },
    40_000,
  );
});
