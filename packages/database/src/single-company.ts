import { singleCompanyAccountGuest } from '@allrice/contracts/account-guest-runtime';
import type postgres from 'postgres';
import { getDatabase, withDatabaseShortReadProjection } from './core/client.ts';

const index = 'allrice_single_company_limit';

export class SingleCompanyLimitError extends Error {
  readonly code = 'single_company_limit';

  constructor() {
    super('当前实例仅允许一家企业。');
  }
}

export function isSingleCompanyLimitViolation(error: unknown) {
  return (
    error instanceof Error &&
    'code' in error &&
    error.code === '23505' &&
    'constraint_name' in error &&
    error.constraint_name === index
  );
}

function readLimit(sql: postgres.ISql) {
  return sql<{ count: number; enforced: boolean }[]>`
    select (select count(*)::int from
              (select 1 from allrice_organizations limit 2) organizations) count,
           exists (
             select 1
             from pg_catalog.pg_index i
             join pg_catalog.pg_class c on c.oid=i.indexrelid
             where i.indrelid='allrice_organizations'::regclass
               and c.relname=${index} and i.indisunique and i.indisvalid
               and i.indisready and i.indislive and i.indimmediate
               and i.indnatts=1 and i.indkey[0]=0 and i.indpred is null
               and pg_catalog.pg_get_expr(i.indexprs, i.indrelid)='true'
           ) enforced
  `;
}

function assertLimit(
  row: Awaited<ReturnType<typeof readLimit>>[number] | undefined,
) {
  if (!row) throw Error('OPS_SINGLE_COMPANY_DATABASE_UNAVAILABLE');
  if (row.count > 1) throw Error('OPS_SINGLE_COMPANY_MULTIPLE_ORGANIZATIONS');
  if (!row.enforced) throw Error('OPS_SINGLE_COMPANY_DATABASE_LOCK_MISSING');
}

/** One bounded projection before any Worker producer is installed. */
export async function verifySingleCompanyDatabase(
  signal: AbortSignal,
  database = getDatabase(),
) {
  const [row] = await withDatabaseShortReadProjection(
    signal,
    readLimit,
    database,
  ).catch(() => {
    signal.throwIfAborted();
    throw Error('OPS_SINGLE_COMPANY_DATABASE_UNAVAILABLE');
  });
  assertLimit(row);
}

async function lockOrganizationCreation(tx: postgres.TransactionSql) {
  await tx`set local lock_timeout = '5s'`;
  await tx`lock table allrice_organizations in share row exclusive mode`;
  return (await readLimit(tx))[0];
}

export async function existingSingleCompanyForBootstrap(
  tx: postgres.TransactionSql,
  slug: string,
) {
  const limit = await lockOrganizationCreation(tx);
  assertLimit(limit);
  if (!limit?.count) return undefined;
  const [existing] = await tx<
    { id: string; managed: boolean; workspace: string | null }[]
  >`
    select o.id, o.managed_employee_roster as managed, w.slug as workspace
    from allrice_organizations o
    left join allrice_workspaces w on w.id=o.default_workspace_id
      and w.organization_id=o.id and w.archived_at is null
    where o.slug=${slug} and o.archived_at is null
  `;
  if (!existing) throw new SingleCompanyLimitError();
  if (!existing.managed || existing.workspace !== 'default')
    throw Error('OPS_SINGLE_COMPANY_BOOTSTRAP_CONFLICT');
  return existing.id;
}

/** A live management process also fails closed if the installation fence was
 * removed after boot. PostgreSQL's unique key covers every other writer. */
export async function assertSingleCompanyCreationAllowed(
  tx: postgres.TransactionSql,
) {
  if (!singleCompanyAccountGuest()) return;
  const row = await lockOrganizationCreation(tx);
  if (row?.count) throw new SingleCompanyLimitError();
  assertLimit(row);
}

/** Installation-owned DDL, while the destination services are offline.
 * All INSERT entry points, including older clients, contend on one index key. */
export async function enableSingleCompanyDatabase(database = getDatabase()) {
  await database.begin(async (tx) => {
    await tx`set local lock_timeout = '5s'`;
    await tx`set local statement_timeout = '15s'`;
    await tx`lock table allrice_organizations in share row exclusive mode`;
    const [existing] = await readLimit(tx);
    if (!existing) throw Error('OPS_SINGLE_COMPANY_DATABASE_UNAVAILABLE');
    if (existing.count > 1)
      throw Error('OPS_SINGLE_COMPANY_MULTIPLE_ORGANIZATIONS');
    if (!existing.enforced)
      await tx`create unique index if not exists ${tx(index)} on allrice_organizations ((true))`;
    const [verified] = await readLimit(tx);
    assertLimit(verified);
  });
}
