import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createDedicatedDatabase } from '../../../../packages/database/src/core/client.ts';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import { deferred } from '../../../../packages/d-entry-principal/test/host-fixture.ts';
import { harness } from '../../../../packages/person-vm/src/test-support.ts';
import { PostgresPersonVmStore } from '@allrice/person-vm';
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

suite('Worker page disconnect with PostgreSQL admission', () => {
  it.each(['joined', 'failed release'] as const)(
    'holds the exact permit until pending work joins and settles %s independently',
    async (mode) => {
      const database = await createRuntimeFixtureDatabase({
        ownSchemaOnly: true,
      });
      closes.push(database.close);
      const { db } = database;
      const f = await fixture();
      const { personId, vmId, organizationId, instanceId, leaseEpoch } =
        f.binding;
      const openSql = () => createDedicatedDatabase(db);
      await db`insert into person_virtual_machines
        (person_id,vm_id,organization_id,instance_id,lease_epoch,phase,disk_tier,native_created,egress_receipt)
        values (${personId}, ${vmId}, ${organizationId}, ${instanceId}, ${leaseEpoch}, 'running','warm',true,
          ${db.json({ bindingId: randomUUID(), gatewayPorts: [38990] })})`;
      const { service } = harness(new PostgresPersonVmStore(openSql));
      const boundary = service.createAdmissionHost({ openSql });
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
});
