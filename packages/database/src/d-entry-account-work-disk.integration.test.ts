import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  createDEntryCutoverGateStore,
  withDEntryAccountWorkDisk,
} from './d-entry-account-cutover.ts';
import { createRunAuthorityFixture } from './run-authority.fixture.ts';
import { createRuntimeFixtureDatabase } from './runtime.fixture.ts';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;

suite('physical account work disk custody', () => {
  it(
    'requires the account release and exact live VM binding, and protects the captured start while the owner works',
    { timeout: 120_000 },
    async () => {
      const fixture = await createRuntimeFixtureDatabase({
        ownSchemaOnly: true,
      });
      const { db } = fixture;
      const signal = new AbortController().signal;
      try {
        const authority = await createRunAuthorityFixture(db, {
          configure: false,
        });
        const vm = {
          organizationId: authority.org,
          personId: authority.user,
          vmId: randomUUID(),
          instanceId: randomUUID(),
          leaseEpoch: 1,
        };
        const owner = randomUUID();
        await db`insert into person_virtual_machines
        (vm_id,organization_id,person_id,instance_id,lease_epoch,phase,disk_tier,
          lease_owner,lease_expires_at,disk_retained,native_created)
        values (${vm.vmId},${vm.organizationId},${vm.personId},${vm.instanceId},${vm.leaseEpoch},
          'starting','warm',${owner},clock_timestamp()+'1 minute'::interval,true,false)`;
        const operation = vi.fn(async () => {});
        await expect(
          withDEntryAccountWorkDisk(db, vm, true, signal, operation),
        ).rejects.toMatchObject({ code: 'authorization_denied' });

        const gate = createDEntryCutoverGateStore(db);
        const plan = {
          cutoverId: randomUUID(),
          generation: '41',
          fence: randomUUID(),
          plan: 'a'.repeat(64),
        };
        await gate.freeze(plan);
        await expect(
          withDEntryAccountWorkDisk(db, vm, true, signal, operation),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
        const proof = 'b'.repeat(64);
        await gate.openOnce(plan, proof, async () => proof);
        await expect(
          withDEntryAccountWorkDisk(
            db,
            { ...vm, instanceId: randomUUID() },
            true,
            signal,
            operation,
          ),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
        expect(operation).not.toHaveBeenCalled();

        await withDEntryAccountWorkDisk(
          db,
          vm,
          true,
          signal,
          async (active, assertCurrent) => {
            await assertCurrent();
            active.throwIfAborted();
            await expect(db`select vm_id from person_virtual_machines
          where person_id=${vm.personId} for update nowait`).rejects.toMatchObject(
              { code: '55P03' },
            );
            await expect(
              withDEntryAccountWorkDisk(db, vm, true, signal, operation),
            ).rejects.toMatchObject({ code: 'authorization_denied' });
          },
        );
        await db`update person_virtual_machines
        set phase='running',native_created=true,lease_owner=null,lease_expires_at=null,egress_receipt='{}'
        where person_id=${vm.personId}`;
        await expect(
          withDEntryAccountWorkDisk(db, vm, true, signal, operation),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
        await withDEntryAccountWorkDisk(db, vm, false, signal, operation);
        expect(operation).toHaveBeenCalledTimes(1);
      } finally {
        await fixture.close();
      }
    },
  );
});
