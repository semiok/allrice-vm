import postgres, { type Sql, type TransactionSql } from 'postgres';
import { expect, vi } from 'vitest';
import * as client from './core/client.ts';
import type { EmployeeMemoryScope } from './workspace/employee-memory.ts';

export const sizes = [0, 1, 8, 50, 101, 2048];

export async function seedIndex(
  tx: TransactionSql,
  s: EmployeeMemoryScope,
  total: number,
) {
  await tx`with inserted as (insert into allrice_memories(organization_id,workspace_id,owner_id,instance_id,employee_id,
 content,summary,details,visibility,source_type,lifecycle_state,trust_level,updated_at)
 select ${s.organizationId},${s.workspaceId},${s.ownerId},${s.instanceId},${s.employeeId},
 '事实'||i,'事实'||i,repeat('明',1800),'private','user','durable','user_confirmed',statement_timestamp()-i*interval '1 second'
 from generate_series(1,${total}::int)i returning *)
 insert into allrice_memory_revisions(organization_id,workspace_id,memory_id,revision,
 content,summary,details,trust_level,lifecycle_state,memory_class,confidence,reason,changed_by)
 select organization_id,workspace_id,id,revision,content,summary,details,trust_level,lifecycle_state,memory_class,confidence,'fixture',owner_id from inserted`;
}
export async function traceMemory(db: Sql) {
  const [location] = await db`select current_schema() as schema`;
  const url = new URL(process.env.ALLRICE_TEST_DATABASE_URL!);
  url.searchParams.set('options', `-csearch_path=${location!.schema},public`);
  const reads: { connection: number; query: string }[] = [];
  const traced = postgres(url.toString(), {
    max: 3,
    debug(connection, query) {
      reads.push({ connection, query });
    },
  });
  await traced`select 1`;
  vi.mocked(client.getDatabase).mockReturnValue(traced);
  return {
    traced,
    queries: () => reads.map((r) => r.query.toLowerCase()),
    async measure<T>(
      name: string,
      total: number,
      run: () => Promise<T>,
      transactionLimit = 1,
    ) {
      reads.length = 0;
      const start = performance.now();
      const result = await run();
      const latency = performance.now() - start;
      const connections = new Set(reads.map((row) => row.connection)).size;
      const txs = reads.filter((row) =>
        /^begin/i.test(row.query.trim()),
      ).length;
      console.info(
        'MEMORY_SQL',
        JSON.stringify({
          name,
          total,
          sql: reads.length,
          connections,
          txs,
          elapsedMs: +latency.toFixed(2),
        }),
      );
      expect(connections).toBe(1);
      expect(txs).toBeLessThanOrEqual(transactionLimit);
      expect(reads.length).toBeLessThanOrEqual(40);
      return result;
    },
    async close() {
      vi.mocked(client.getDatabase).mockReturnValue(db);
      await traced.end();
    },
  };
}
