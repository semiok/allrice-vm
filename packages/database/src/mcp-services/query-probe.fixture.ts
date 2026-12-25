import postgres from 'postgres';
import { assertRuntimeFixtureDatabase } from '../runtime-fixture-database.ts';

export async function mcpServiceQueryProbe(fixture: postgres.Sql) {
  const url = new URL(process.env.ALLRICE_TEST_DATABASE_URL!);
  assertRuntimeFixtureDatabase(url);
  const [row] = await fixture<
    { schema: string }[]
  >`select current_schema() as schema`;
  if (!row || !/^p25_[a-f0-9]{32}$/.test(row.schema))
    throw new Error('Isolated MCP fixture schema required');
  url.searchParams.set('options', `-csearch_path=${row.schema}`);
  const statements: {
    connection: number;
    sql: string;
    parameters: NonNullable<Parameters<postgres.Sql['unsafe']>[1]>;
  }[] = [];
  const db = postgres(url.toString(), {
    max: 2,
    onnotice: () => {},
    debug: (connection, sql, parameters) =>
      statements.push({ connection, sql, parameters }),
  });
  return { db, statements };
}
