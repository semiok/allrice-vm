import type {
  MemoryReceiptQuerySchema,
  RequestContext,
} from '@allrice/contracts';
import type { z } from 'zod';
import { getDatabase } from './core/client.ts';
import { DataAccessError } from './data.ts';
import { employeeAccessTransaction } from './employees/employee-access-cancellation.ts';
import { lockEmployeeMemoryOrder } from './employee-memory-management.ts';
import { createNativeEmployeeMemoryHost } from './employee-memory-runtime.ts';
import { locateNativeMemoryTool } from './memory-runtime-workflow.ts';
import { prepareMemoryOrigins } from './memory-pins.ts';
import { employeeMemoryScope } from './workspace/employee-memory.ts';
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
    const result = await createNativeEmployeeMemoryHost().reconcileRemember(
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
    if (!('effect' in result) || !result.effect) return unknown;
    return { status: result.effect.status, current: result.effect.current };
  }
  return employeeAccessTransaction(getDatabase(), async (tx) => {
    const s = await employeeMemoryScope(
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
    if (!op) return unknown;
    const [source] =
      await tx`select m.id from allrice_messages m join allrice_chat_sessions s on m.session_id=s.id
      and s.organization_id=m.organization_id and s.workspace_id=m.workspace_id and s.owner_id=m.owner_id
      where m.id=${op.source_id} and m.role='user' and s.organization_id=${s.organizationId}
      and s.workspace_id=${s.workspaceId} and s.owner_id=${s.ownerId} and s.archived_at is null
      and coalesce(s.employee_instance_id,s.employee_assignment_id)=${s.instanceId} for share of s`;
    if (!source) return denied();
    const check = await prepareMemoryOrigins(tx, s, [], undefined, reference);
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
  });
}
