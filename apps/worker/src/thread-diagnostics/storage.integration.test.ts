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
  it('excludes a competing startup without writing the VM row or holding a transaction during disk I/O', async () => {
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
      const readVmRow = async () => {
        const [row] =
          await fixture.db`select phase, lease_owner, xmin::text as version
            from person_virtual_machines where vm_id=${pin.vmId}`;
        return row;
      };
      const original = await readVmRow();
      expect(original).toMatchObject({
        phase: 'cold',
        lease_owner: null,
        version: expect.any(String),
      });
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
        async (_id, tx) => {
          if (!tx)
            throw Error('Expected a read-only transaction on the lock owner');
          const [row] = await tx<
            { pid: number; mode: string; version: string }[]
          >`select pg_backend_pid() as pid, current_setting('transaction_read_only') as mode,
              xmin::text as version
            from person_virtual_machines
            where vm_id=${pin.vmId} and lease_owner is null and phase='cold'`;
          expect(row).toMatchObject({ mode: 'on', version: original?.version });
          expect(row!.pid).toBe(leasePid ?? row!.pid);
          leasePid = row!.pid;
          return pin;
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
      expect(await readVmRow()).toEqual(original);
      const startup = vi.fn(async () => {});
      const options = { now: () => new Date(), ttlMs: 30_000 };
      await expect(
        store.withLease(pin.personId, options, startup),
      ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      expect(startup).not.toHaveBeenCalled();
      expect(await readVmRow()).toEqual(original);
      release();
      expect(await read).toMatchObject({ compressed: true });
      expect(await readVmRow()).toEqual(original);

      await store.withLease(pin.personId, options, async () => {
        await expect(
          inspect(
            'd'.repeat(64),
            pin,
            ['native-root'],
            AbortSignal.timeout(2_000),
          ),
        ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      });
    } finally {
      release();
      await Promise.allSettled([read]);
      await fixture.close();
    }
  });
});
