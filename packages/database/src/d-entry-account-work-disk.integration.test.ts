import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ACCOUNT_WORK_DISK_NAME,
  createAccountWorkDiskProvisioner,
} from '@allrice/person-vm';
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

        const scratch = await mkdtemp(
          join(await realpath(tmpdir()), 'account-work-pg-'),
        );
        try {
          // Exercise the production copy and its authority checkpoints. Only
          // mount discovery and the tiny ext4 template are fixtures.
          const mount = join(scratch, 'mount');
          const path = join(scratch, 'template.ext4');
          const contents = Buffer.alloc(1024 ** 2 + 1);
          contents.writeUInt16LE(0xef53, 1024 + 56);
          await mkdir(mount, { mode: 0o700 });
          await writeFile(path, contents, { mode: 0o444 });
          const image = { device: '420', inode: '18' };
          const provisioner = createAccountWorkDiskProvisioner(
            {
              inspect: async () => ({
                state: 'ready',
                disk: { vmId: vm.vmId, tier: 'warm' },
                image,
              }),
              inspectMount: async () => ({ state: 'attached', mount, image }),
            },
            {
              path,
              sha256: createHash('sha256').update(contents).digest('hex'),
            },
            2 * 1024 ** 2,
          );
          let probes = 0;
          await withDEntryAccountWorkDisk(
            db,
            vm,
            true,
            signal,
            async (active, assertCurrent) => {
              await provisioner.provision(vm, mount, active, async () => {
                await assertCurrent();
                await expect(db`select vm_id from person_virtual_machines
                where person_id=${vm.personId} for update nowait`).resolves.toHaveLength(
                  1,
                );
                probes++;
              });
              await expect(
                withDEntryAccountWorkDisk(db, vm, true, signal, operation),
              ).rejects.toMatchObject({ code: 'authorization_denied' });
            },
          );
          expect(probes).toBeGreaterThan(0);
          expect(
            (await readFile(join(mount, ACCOUNT_WORK_DISK_NAME))).equals(
              contents,
            ),
          ).toBe(true);
        } finally {
          await rm(scratch, { recursive: true, force: true });
        }
        // A lost/aborted owner must not start another transaction (which
        // could reconnect the dedicated client without its advisory locks).
        const aborted = new AbortController();
        const previousDebug = db.options.debug;
        let begins = 0;
        db.options.debug = (_connection, query) => {
          if (/^begin\b/i.test(query.trim())) begins++;
        };
        try {
          const reason = Error('disk operation aborted');
          await expect(
            withDEntryAccountWorkDisk(
              db,
              vm,
              true,
              aborted.signal,
              async (_active, assertCurrent) => {
                aborted.abort(reason);
                await assertCurrent();
              },
            ),
          ).rejects.toBe(reason);
          expect(begins).toBe(1);
        } finally {
          db.options.debug = previousDebug;
        }
        await expect(
          withDEntryAccountWorkDisk(db, vm, true, signal, async () => {
            await db`update person_virtual_machines set lease_owner=${randomUUID()}
          where person_id=${vm.personId}`;
          }),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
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
