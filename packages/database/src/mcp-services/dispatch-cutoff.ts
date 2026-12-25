import type { ISql } from 'postgres';

export function mcpDispatchCutoff(sql: ISql) {
  return sql`(statement_timestamp() - interval '60 seconds')`;
}
