import type {
  MemoryReceiptQuerySchema,
  RequestContext,
} from '@allrice/contracts';
import type { z } from 'zod';
import { getDatabase } from './core/client.ts';
import { DataAccessError } from './data.ts';
import { withRetryableTransaction } from './core/transaction-retries.ts';
import { lockEmployeeMemoryOrder } from './employee-memory-management.ts';
import { checkNativeMemoryEffect } from './employee-memory-runtime.ts';
import { locateNativeMemoryTool } from './memory-runtime-workflow.ts';
import { prepareMemoryOrigins, retryMemorySource } from './memory-pins.ts';
import { employeeMemoryAccess } from './workspace/employee-memory.ts';
import {
  operationScope,
  originalOperation,
} from './workspace/memory-action.ts';

const unknown = { status: 'unknown' as const };
const denied = (): never => {
  throw new DataAccessError('authorization_denied');
};
export async function checkMemoryReceipt(
  context: RequestContext,
  query: z.output<typeof MemoryReceiptQuerySchema>,
  signal: AbortSignal,
) {
  const { reference, workspaceId, instanceId } = query;
  if (!reference.startsWith('run:')) {
    const {
      threadId,
      employeeInstanceId,
      workspaceId: actual,
      b,
    } = await locateNativeMemoryTool(context, reference, signal);
    if (actual !== workspaceId || employeeInstanceId !== instanceId)
      return denied();
    const result = await checkNativeMemoryEffect(
      context,
      {
        workspaceId,
        threadId,
        employeeInstanceId,
        b,
        nativeRequestRef: reference,
      },
      signal,
    );
    return result
      ? { status: result.status, current: result.current }
      : unknown;
  }
  return withRetryableTransaction(
    getDatabase(),
    async (tx) => {
      await tx`select set_config('statement_timeout','5s',true),set_config('lock_timeout','2s',true)`;
      const { scope: s, principal } = await employeeMemoryAccess(
        context,
        workspaceId,
        instanceId,
        tx,
        'read',
      );
      // Resolve the original caller separately from the old item's creator.
      const [op] = await tx<{ source_id: string }[]>`
      select response->>'sourceMessageId' source_id from allrice_employee_memory_operations
      where ${operationScope(tx, s)} and operation_key=${reference} and response->>'kind'='memory'
      and response->>'version'='3' and response->>'rootContextRef' like 'run:%'`;
      if (op && !op.source_id) return denied();
      // A miss here is just a preflight. If a writer commits before we get both
      // locks, originalOperation must restart before acquiring new source locks.
      const check = op
        ? await prepareMemoryOrigins(
            tx,
            s,
            [],
            undefined,
            reference,
            {
              messageId: op.source_id,
            },
            principal,
          )
        : retryMemorySource;
      await lockEmployeeMemoryOrder(tx, s);
      const effect = await originalOperation(
        tx,
        s,
        reference,
        reference.slice('run:v3:'.length),
        undefined,
        check,
      );
      return effect
        ? { status: effect.status, current: effect.current }
        : unknown;
    },
    { site: 'employee-memory-run-receipt', signal, retryLockTimeout: false },
  );
}
