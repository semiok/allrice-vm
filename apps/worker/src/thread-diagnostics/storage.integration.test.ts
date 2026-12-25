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
      createDedicatedDatabase(fixture.db),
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
    let release!: () => void;
    let enter!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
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
            enter();
            await released;
            await assertStopped();
            return Buffer.from('native fixture bytes');
          },
        },
        async (_id, tx, owner) => {
          if (!tx || !owner)
            throw Error('Expected the existing physical lease transaction');
          const [row] = await tx<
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
        entered,
        read.then(() => {
          throw Error('Read ended before mount');
        }),
      ]);
      if (leasePid === undefined)
        throw Error('Missing physical lease connection');
      const [activity] =
        await fixture.db`select state, xact_start from pg_stat_activity where pid=${leasePid}`;
      expect(activity).toMatchObject({ state: 'idle', xact_start: null });
      const startup = vi.fn(async () => {});
      const options = { now: () => new Date(), ttlMs: 30_000 };
      await expect(
        store.withLease(pin.personId, options, startup),
      ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      expect(startup).not.toHaveBeenCalled();
      release();
      expect(await read).toMatchObject({ compressed: true });
      const [after] =
        await fixture.db`select phase, lease_owner from person_virtual_machines where vm_id=${pin.vmId}`;
      expect(after).toMatchObject({ phase: 'cold', lease_owner: null });
      await store.withLease(pin.personId, options, startup);
      expect(startup).toHaveBeenCalledOnce();
    } finally {
      release();
      await Promise.allSettled([read]);
      await fixture.close();
    }
  });
});
