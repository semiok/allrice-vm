/** Offline CLI, invoked with the dedicated installation's database connection. */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import { deploymentProfile } from '@allrice/contracts/deployment';
import { z } from 'zod';
import type { TransactionSql } from 'postgres';
import { closeDatabase, getDatabase } from './core/client.ts';
import {
  enableSingleCompanyDatabase,
  verifySingleCompanyDatabase,
} from './single-company.ts';
import {
  createDEntryCutoverGateStore,
  type DEntryAccountCutoverScope,
} from './d-entry-account-cutover.ts';
import {
  assertNativeJournalContractCovers,
  readNativeJournalContractHighWater,
} from './native-journal-contract-store.ts';
import { ReleaseBundleManifestSchema } from './release-bundle.ts';
import {
  createPostgresPersonVmScheduledWakeStore,
  PERSON_VM_RELEASE_WAKE_RESERVE_MS,
} from './capabilities/person-vm-scheduled-wake.ts';

type DB = ReturnType<typeof getDatabase>;
type Sql = DB | TransactionSql;

const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function quiet(sql: Sql) {
  const [database] = await sql<{ name: string; clients: number }[]>`
    select current_database() name,
      (select count(*)::int from pg_stat_activity
        where datname=current_database() and pid<>pg_backend_pid()
          and backend_type='client backend') clients
  `;
  if (
    !database ||
    database.clients !== 0 ||
    !database.name.startsWith('allrice_') ||
    ['allrice_dev', 'allrice_b2'].includes(database.name)
  )
    throw Error('OPS_DATABASE_WRITER_NOT_RETIRED');
  const [physical] = await sql<{ active: boolean }[]>`
    select exists (
      select 1 from person_virtual_machines
      where phase in ('running','starting') or lease_owner is not null
        or egress_receipt is not null
    ) active
  `;
  if (physical?.active !== false) throw Error('OPS_VM_OWNER_NOT_RETIRED');
  const [controls] = await sql<{ live: boolean }[]>`
    select exists(select 1 from allrice_native_once_partitions where not closed) live
  `;
  if (controls?.live !== false) throw Error('OPS_SCHEDULE_WRITER_NOT_RETIRED');
  return database.name;
}

async function compatible(sql: DB, releasePath: string) {
  const manifest = ReleaseBundleManifestSchema.parse(
    JSON.parse(await readFile(releasePath, 'utf8')),
  );
  const migrations = new Set(
    (await readdir(new URL('../migrations/', import.meta.url))).filter((file) =>
      file.endsWith('.sql'),
    ),
  );
  const applied = await sql<{ name: string }[]>`
    select name from allrice_schema_migrations order by name
  `;
  if (applied.some(({ name }) => !migrations.has(name)))
    throw Error('OPS_RELEASE_MIGRATION_AHEAD');
  const { highWater } = await readNativeJournalContractHighWater(sql);
  assertNativeJournalContractCovers(manifest.journalContract, highWater);
  return {
    migrationHighWater: applied.at(-1)?.name,
    journalHighWater: highWater,
  };
}

async function verifyRestoredScheduleStorage(sql: Sql, root: string) {
  const controls = await sql<
    { partition_id: string; reference: unknown; closed: boolean }[]
  >`
    select partition_id,reference,closed from allrice_native_once_partitions order by partition_id
  `;
  for (const row of controls) {
    const configured =
      row.partition_id === 'allrice-once-v1'
        ? {
            enabled: process.env.ALLRICE_NATIVE_ONCE_ENABLED,
            receipt: process.env.ALLRICE_NATIVE_ONCE_REFERENCE,
          }
        : row.partition_id === 'allrice-recurring-v1'
          ? {
              enabled: process.env.ALLRICE_NATIVE_RECURRING_ENABLED,
              receipt: process.env.ALLRICE_NATIVE_RECURRING_REFERENCE,
            }
          : undefined;
    const reference = z.object({ stateRoot: z.string() }).parse(row.reference);
    const path = reference.stateRoot;
    const child = relative(root, path);
    if (
      !row.closed ||
      !configured ||
      !isAbsolute(path) ||
      child === '..' ||
      child.startsWith('../') ||
      isAbsolute(child) ||
      (await realpath(path)) !== path ||
      !(await stat(path)).isDirectory()
    )
      throw Error('OPS_RESTORE_SCHEDULE_STORAGE_UNCONFIRMED');
    if (
      configured.enabled === '1' &&
      !isDeepStrictEqual(
        row.reference,
        JSON.parse(configured.receipt ?? 'null'),
      )
    )
      throw Error('OPS_RESTORE_SCHEDULE_REFERENCE_CHANGED');
  }
  return { partitions: controls.length };
}

async function run(command: string, args: string[]) {
  if (deploymentProfile() === 'dev')
    throw Error('OPS_PRODUCTION_PROFILE_REQUIRED');
  const db = getDatabase();
  switch (command) {
    case 'single-company-enable':
      await enableSingleCompanyDatabase(db);
      return { enforced: true };
    case 'single-company-check':
      await verifySingleCompanyDatabase(AbortSignal.timeout(5_000), db);
      return { enforced: true };
    case 'compatible':
      return compatible(db, z.string().min(1).parse(args[0]));
    case 'freeze-initial':
    case 'open-initial': {
      const scope: DEntryAccountCutoverScope = JSON.parse(
        await readFile(z.string().parse(args[0]), 'utf8'),
      );
      const gate = createDEntryCutoverGateStore(db);
      if (command === 'freeze-initial') return gate.freeze(scope);
      const database = await quiet(db);
      const activation = digest({ database, scope });
      return gate.openOnce(scope, activation, async (tx) => {
        if (database !== (await quiet(tx)))
          throw Error('OPS_DATABASE_TARGET_CHANGED');
        return activation;
      });
    }
    case 'restored-schedules':
      return verifyRestoredScheduleStorage(
        db,
        z.string().min(1).parse(args[0]),
      );
    case 'quiet':
      return {
        database: await quiet(db),
        wake: await createPostgresPersonVmScheduledWakeStore(
          db,
        ).readUpgradeHandoff(AbortSignal.timeout(5_000)),
      };
    case 'wake':
    case 'wake-window':
      return createPostgresPersonVmScheduledWakeStore(db).readUpgradeHandoff(
        AbortSignal.timeout(5_000),
        command === 'wake-window'
          ? PERSON_VM_RELEASE_WAKE_RESERVE_MS +
              z.coerce
                .number()
                .int()
                .min(0)
                .max(15_000)
                .parse(args[0] ?? '0')
          : undefined,
      );
    default:
      throw Error('OPS_DATABASE_ACTION_UNKNOWN');
  }
}

try {
  const [command = '', ...args] = process.argv.slice(2);
  console.info(JSON.stringify(await run(command, args)));
} catch (error) {
  // Connection strings are not operator receipts.
  console.error(
    error instanceof Error && /^(OPS_|DSH_NATIVE_JOURNAL_)/.test(error.message)
      ? error.message
      : 'OPS_DATABASE_PROOF_UNCONFIRMED',
  );
  process.exitCode = 1;
} finally {
  await closeDatabase();
}
