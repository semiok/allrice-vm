import {
  ClearEmployeeMemorySchema,
  MemoryReceiptQuerySchema,
  CreatePersonalEmployeeMemoryInputSchema,
  EmployeeMemoryDetailResponseSchema,
  EmployeeMemoryListSchema,
  EmployeeMemoryManageQuerySchema,
  EmployeeMemoryWriteResponseSchema,
  MemoryAdminDetailQueryProjectionSchema,
  MemoryAdminListQueryProjectionSchema,
  MemoryCorrectCommandProjectionSchema,
  MemoryDetailQueryProjectionSchema,
  MemoryMutationCommandProjectionSchema,
  MemorySourceQueryProjectionSchema,
  type EmployeeMemoryListQuerySchema,
  type MemoryAdminDetailQueryProjection,
  type MemoryAdminListQueryProjection,
  type MemoryCorrectCommandProjection,
  type MemoryDetailQueryProjection,
  type MemoryMutationCommandProjection,
  type MemorySourceQueryProjection,
  type MemorySourceViewProjection,
  type RequestContext,
} from '@allrice/contracts';
import type { z } from 'zod';
import { checkMemoryReceipt } from './employee-memory-receipt.ts';
import { clearEmployeeMemory } from './employee-memory-clear.ts';
import { DataAccessError } from './data.ts';
import {
  EmployeeMemoryWriteOutcomeUnknown,
  issueNativeEmployeeMemoryContext,
  readNativeEmployeeMemoryOrdinal,
  rememberNativeEmployeeMemory,
  reconcileNativeEmployeeMemory,
  type NativeMemoryRestoreTarget,
  type NativeMemoryTarget,
} from './employee-memory-runtime.ts';
import {
  getAdminEmployeeMemory,
  getAdminEmployeeMemorySource,
  getPersonalEmployeeMemory,
  getPersonalEmployeeMemorySource,
  listAdminEmployeeMemories,
  listPersonalEmployeeMemories,
} from './employee-memory-management.ts';
import {
  correctManagedEmployeeMemory,
  createManagedEmployeeMemory,
  deleteManagedEmployeeMemory,
  promoteManagedEmployeeMemory,
} from './workspace/service.ts';
export {
  createNativeEmployeeMemoryHost,
  EmployeeMemoryWriteOutcomeUnknown,
} from './employee-memory-runtime.ts';

type ListQuery = z.input<typeof EmployeeMemoryListQuerySchema>;
type CreateCommand = z.input<typeof CreatePersonalEmployeeMemoryInputSchema>;
type ListResult = z.output<typeof EmployeeMemoryListSchema>;
type DetailResult = z.output<typeof EmployeeMemoryDetailResponseSchema>;
type WriteResult = z.output<typeof EmployeeMemoryWriteResponseSchema>;

/** Host assembly dependency for MET-273's current enterprise/employee module
 * qualification. It grants no resource or administrator authority. The reused
 * transaction still checks current principal/instance; those legacy internal
 * joins have not yet been replaced by the identity owner's public port.
 * Pre/post checks are not an atomic module-revocation transaction guarantee. */
export interface EmployeeMemoryModuleQualification {
  requireCurrentAccess(
    context: RequestContext,
    target: ListQuery,
    signal: AbortSignal,
  ): Promise<void>;
}

/** Business-only surface. Native methods use the memory-owned original caller
 * transaction. Their missing production current/B/call/source assembly is
 * closed; no host-supplied SQL or test assembly appears in these options. */
export interface EmployeeMemoryPort {
  issueContext(
    context: RequestContext,
    input: NativeMemoryTarget,
    signal: AbortSignal,
  ): Promise<string>;
  restoreContext(
    context: RequestContext,
    input: NativeMemoryRestoreTarget,
    signal: AbortSignal,
  ): Promise<string>;
  readOrdinal(
    context: RequestContext,
    target: NativeMemoryTarget,
    ordinal: unknown,
    signal: AbortSignal,
  ): ReturnType<typeof readNativeEmployeeMemoryOrdinal>;
  remember(
    context: RequestContext,
    target: NativeMemoryTarget,
    input: unknown,
    signal: AbortSignal,
  ): ReturnType<typeof rememberNativeEmployeeMemory>;
  checkReceipt(
    context: RequestContext,
    input: unknown,
    signal: AbortSignal,
  ): ReturnType<typeof checkMemoryReceipt>;
  clear(
    context: RequestContext,
    input: unknown,
    signal: AbortSignal,
    checkOnly?: boolean,
  ): ReturnType<typeof clearEmployeeMemory>;
  reconcileRemember: typeof reconcileNativeEmployeeMemory;
  source(
    context: RequestContext,
    input: MemorySourceQueryProjection,
    signal: AbortSignal,
  ): Promise<MemorySourceViewProjection>;
  list(
    context: RequestContext,
    input: z.input<typeof EmployeeMemoryManageQuerySchema>,
    signal: AbortSignal,
  ): Promise<ListResult>;
  detail(
    context: RequestContext,
    input: MemoryDetailQueryProjection,
    signal: AbortSignal,
  ): Promise<DetailResult>;
  create(
    context: RequestContext,
    input: CreateCommand,
    signal: AbortSignal,
  ): Promise<WriteResult>;
  correct(
    context: RequestContext,
    input: MemoryCorrectCommandProjection,
    signal: AbortSignal,
  ): Promise<WriteResult>;
  confirm(
    context: RequestContext,
    input: MemoryMutationCommandProjection,
    signal: AbortSignal,
  ): Promise<WriteResult>;
  withdraw(
    context: RequestContext,
    input: MemoryMutationCommandProjection,
    signal: AbortSignal,
  ): Promise<void>;
  listAdmin(
    context: RequestContext,
    input: MemoryAdminListQueryProjection,
    signal: AbortSignal,
  ): Promise<ListResult>;
  detailAdmin(
    context: RequestContext,
    input: MemoryAdminDetailQueryProjection,
    signal: AbortSignal,
  ): Promise<DetailResult>;
}

/** Await the actual owner transaction even when the caller has canceled. An
 * abort suppresses delivery; it cannot undo a committed operation receipt. */
async function joinOwner<T>(signal: AbortSignal, operation: () => Promise<T>) {
  signal.throwIfAborted();
  const result = await operation();
  signal.throwIfAborted();
  return result;
}

function writeResult(
  row: Awaited<ReturnType<typeof createManagedEmployeeMemory>>,
) {
  const { counts, ...memory } = row;
  return EmployeeMemoryWriteResponseSchema.parse({
    schemaVersion: 2,
    memory,
    counts,
  });
}

export function createEmployeeMemoryPort(
  options: { qualification?: EmployeeMemoryModuleQualification } = {},
): EmployeeMemoryPort {
  async function qualify(
    context: RequestContext,
    target: ListQuery,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const qualification = options.qualification;
    // There is no production MET-273 binding or implicit module-on default.
    if (!qualification) throw new DataAccessError('authorization_denied');
    const selected = {
      workspaceId: target.workspaceId,
      instanceId: target.instanceId,
    };
    await qualification.requireCurrentAccess(context, selected, signal);
    signal.throwIfAborted();
    return { qualification, selected };
  }

  async function employee<T>(
    context: RequestContext,
    target: ListQuery,
    signal: AbortSignal,
    operation: () => Promise<T>,
  ) {
    const { qualification, selected } = await qualify(context, target, signal);
    const result = await joinOwner(signal, operation);
    await qualification.requireCurrentAccess(context, selected, signal);
    signal.throwIfAborted();
    return result;
  }

  async function write<T, R>(
    context: RequestContext,
    target: ListQuery,
    signal: AbortSignal,
    operation: () => Promise<T>,
    project: (value: T) => R,
  ) {
    const { qualification, selected } = await qualify(context, target, signal);
    // Input and admission failures above have no write effect. The owner's
    // transaction rejection keeps its existing rollback/domain-error contract.
    signal.throwIfAborted();
    const committed = await operation();
    try {
      signal.throwIfAborted();
      const result = project(committed);
      await qualification.requireCurrentAccess(context, selected, signal);
      signal.throwIfAborted();
      return result;
    } catch (cause) {
      // Neither a post-commit ZodError nor a revoked/canceled delivery can
      // prove that no write occurred. Do not expose the now-unauthorized result.
      throw new EmployeeMemoryWriteOutcomeUnknown(cause);
    }
  }

  return {
    issueContext: (context, input, signal) =>
      issueNativeEmployeeMemoryContext(context, input, signal, 'issue'),
    restoreContext: (context, input, signal) =>
      issueNativeEmployeeMemoryContext(context, input, signal, 'restore'),
    readOrdinal: (context, input, ordinal, signal) =>
      readNativeEmployeeMemoryOrdinal(context, input, ordinal, signal),
    async remember(context, target, input, signal) {
      const receipt = await rememberNativeEmployeeMemory(
        context,
        target,
        input,
        signal,
      );
      try {
        signal.throwIfAborted();
        return receipt;
      } catch (cause) {
        // The actual outer transaction completed. A lost delivery does not
        // authorize another key; reconcile this same original call instead.
        throw new EmployeeMemoryWriteOutcomeUnknown(cause);
      }
    },
    checkReceipt(context, input, signal) {
      const query = MemoryReceiptQuerySchema.parse(input);
      return employee(context, query, signal, async () => {
        try {
          return await checkMemoryReceipt(
            { ...context, workspaceId: query.workspaceId },
            query,
            signal,
          );
        } catch (error) {
          // Never reveal whether an inaccessible reference exists. Return
          // through employee() so a concurrent revocation still wins.
          if (
            error instanceof DataAccessError &&
            (error.code === 'authorization_denied' ||
              error.code === 'not_found')
          )
            return { status: 'unknown' as const };
          throw error;
        }
      });
    },
    clear(context, input, signal, checkOnly = false) {
      const command = ClearEmployeeMemorySchema.parse(input);
      return write(
        context,
        command,
        signal,
        () => clearEmployeeMemory(context, command, checkOnly),
        (value) => value,
      );
    },
    reconcileRemember: reconcileNativeEmployeeMemory,
    async source(context, input, signal) {
      const query = MemorySourceQueryProjectionSchema.parse(input);
      if ('organizationId' in query)
        return joinOwner(signal, () =>
          getAdminEmployeeMemorySource(
            context,
            query.organizationId,
            query.ownerId,
            query.instanceId,
            query.memoryId,
          ),
        );
      return employee(context, query, signal, () =>
        getPersonalEmployeeMemorySource(
          context,
          query.workspaceId,
          query.instanceId,
          query.memoryId,
        ),
      );
    },
    async list(context, input, signal) {
      const { workspaceId, instanceId, ...page } =
        EmployeeMemoryManageQuerySchema.parse(input);
      return employee(context, { workspaceId, instanceId }, signal, async () =>
        EmployeeMemoryListSchema.parse(
          await listPersonalEmployeeMemories(
            context,
            workspaceId,
            instanceId,
            page,
          ),
        ),
      );
    },
    async detail(context, input, signal) {
      const query = MemoryDetailQueryProjectionSchema.parse(input);
      return employee(context, query, signal, async () =>
        EmployeeMemoryDetailResponseSchema.parse(
          await getPersonalEmployeeMemory(
            context,
            query.workspaceId,
            query.instanceId,
            query.memoryId,
          ),
        ),
      );
    },
    async create(context, input, signal) {
      const command = CreatePersonalEmployeeMemoryInputSchema.parse(input);
      return write(
        context,
        command,
        signal,
        () => createManagedEmployeeMemory(context, command),
        writeResult,
      );
    },
    async correct(context, input, signal) {
      const command = MemoryCorrectCommandProjectionSchema.parse(input);
      return write(
        context,
        {
          workspaceId: command.target.workspaceId,
          instanceId: command.body.instanceId,
        },
        signal,
        () =>
          correctManagedEmployeeMemory(
            context,
            command.target.workspaceId,
            command.target.memoryId,
            command.body,
          ),
        writeResult,
      );
    },
    async confirm(context, input, signal) {
      const command = MemoryMutationCommandProjectionSchema.parse(input);
      return write(
        context,
        {
          workspaceId: command.target.workspaceId,
          instanceId: command.body.instanceId,
        },
        signal,
        () =>
          promoteManagedEmployeeMemory(
            context,
            command.target.workspaceId,
            command.target.memoryId,
            command.body,
          ),
        writeResult,
      );
    },
    async withdraw(context, input, signal) {
      const command = MemoryMutationCommandProjectionSchema.parse(input);
      return write(
        context,
        {
          workspaceId: command.target.workspaceId,
          instanceId: command.body.instanceId,
        },
        signal,
        () =>
          deleteManagedEmployeeMemory(
            context,
            command.target.workspaceId,
            command.target.memoryId,
            command.body,
          ),
        () => undefined,
      );
    },
    async listAdmin(context, input, signal) {
      const { organizationId, ownerId, instanceId, ...page } =
        MemoryAdminListQueryProjectionSchema.parse(input);
      // Employee module qualification is separate from real admin inspection.
      return joinOwner(signal, async () =>
        EmployeeMemoryListSchema.parse(
          await listAdminEmployeeMemories(
            context,
            organizationId,
            ownerId,
            instanceId,
            page,
          ),
        ),
      );
    },
    async detailAdmin(context, input, signal) {
      const query = MemoryAdminDetailQueryProjectionSchema.parse(input);
      return joinOwner(signal, async () =>
        EmployeeMemoryDetailResponseSchema.parse(
          await getAdminEmployeeMemory(
            context,
            query.organizationId,
            query.ownerId,
            query.instanceId,
            query.memoryId,
          ),
        ),
      );
    },
  };
}
