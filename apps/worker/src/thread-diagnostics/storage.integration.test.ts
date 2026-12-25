import { randomUUID } from 'node:crypto';
import { createDedicatedDatabase } from '@allrice/database';
import type { ThreadJournalPin } from '@allrice/database/thread-diagnostics';
import { PostgresPersonVmStore } from '@allrice/person-vm';
import { describe, expect, it, vi } from 'vitest';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import { createStoppedThreadJournalReader } from './source.js';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;
suite('stopped journal physical lease', () => {
  it('excludes a competing startup without a SQL transaction during disk I/O', async () => {
    const fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    const store = new PostgresPersonVmStore(() =>
      createDedicatedDatabase(fixture.db, { max: 1 }),
    );
    const pin: ThreadJournalPin = {
      personId: randomUUID(),
      vmId: randomUUID(),
      organizationId: randomUUID(),
      instanceId: null,
      leaseEpoch: '0',
      phase: 'cold',
      diskTier: 'cold',
      leased: false,
      egress: false,
      nativeSessionId: 'session-' + randomUUID(),
      cwd: '/work/employees/' + randomUUID(),
    };
    const released = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let leasePid: number | undefined;
    let read:
      | ReturnType<ReturnType<typeof createStoppedThreadJournalReader>>
      | undefined;
    try {
      await fixture.db`insert into person_virtual_machines
        (person_id, vm_id, organization_id, phase, disk_tier)
        values (${pin.personId}, ${pin.vmId}, ${pin.organizationId}, 'cold', 'cold')`;
      const inspect = createStoppedThreadJournalReader(
        store,
        {
          async inspectWorkDiskObject(_disk, { assertStopped }) {
            await assertStopped();
            entered.resolve();
            await released.promise;
            await assertStopped();
            return Buffer.from('native fixture bytes');
          },
        },
        async (_id, tx, owner) => {
          const [row] = await tx!<
            { pid: number }[]
          >`select pg_backend_pid() as pid
            from person_virtual_machines
            where vm_id=${pin.vmId} and lease_owner=${owner} and phase='cold'`;
          leasePid = row?.pid;
          return row ? pin : null;
        },
      );
      read = inspect(
        'd'.repeat(64),
        pin,
        ['native-root'],
        AbortSignal.timeout(8_000),
      );
      await Promise.race([
        entered.promise,
        read.then(() => {
          throw Error('Read ended before mount');
        }),
      ]);
      const [activity] =
        await fixture.db`select state, xact_start from pg_stat_activity where pid=${leasePid}`;
      expect(activity).toMatchObject({ state: 'idle', xact_start: null });
      const startup = vi.fn(async () => {});
      const options = { now: () => new Date(), ttlMs: 30_000 };
      await expect(
        store.withLease(pin.personId, options, startup),
      ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      expect(startup).not.toHaveBeenCalled();
      released.resolve();
      expect(await read).toMatchObject({ compressed: true });
      const [after] =
        await fixture.db`select phase, lease_owner from person_virtual_machines where vm_id=${pin.vmId}`;
      expect(after).toMatchObject({ phase: 'cold', lease_owner: null });
      await store.withLease(pin.personId, options, startup);
      expect(startup).toHaveBeenCalledOnce();
    } finally {
      released.resolve();
      await Promise.allSettled([read]);
      await fixture.close();
    }
  });
});
