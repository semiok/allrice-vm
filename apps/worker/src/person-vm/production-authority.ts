import { AsyncLocalStorage } from 'node:async_hooks';
import {
  DEntryIdentitySchema,
  RequestContextSchema,
  sameDEntryIdentity,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import {
  DataAccessError,
  requireCurrentPlatformAdmin,
  readContentPrincipal,
  readPersonVmWakeRoster,
  withOwnedPersonVmAuthorityTransaction,
  getDatabase,
  isDEntryFirstEmployee,
  requireDEntryNativeIdentity,
} from '@allrice/database';
import {
  PersonVmError,
  PostgresPersonVmStore,
  withLinkedAbortSignal,
  type PersonVmAction,
  type PersonVmAuthority,
  type PersonVmBinding,
} from '@allrice/person-vm';
import type { BusinessTransaction } from './production-dentry-business.js';

export async function authorizeProductionPersonVmDeletion(
  context: RequestContext,
  signal: AbortSignal,
  sql?: ReturnType<typeof getDatabase>,
) {
  signal.throwIfAborted();
  try {
    await requireCurrentPlatformAdmin(context, sql, Boolean(sql));
  } catch (error) {
    if (error instanceof DataAccessError)
      throw new PersonVmError('AUTHORIZATION_DENIED', { cause: error });
    throw error;
  }
  signal.throwIfAborted();
}

type Operation = {
  context: RequestContext;
  expected?: DEntryIdentity;
  signal: AbortSignal;
  active: boolean;
  pending: Set<Promise<unknown>>;
};
function denied(): never {
  throw new PersonVmError('AUTHORIZATION_DENIED');
}
function user(context: RequestContext) {
  const parsed = RequestContextSchema.parse(context);
  if (parsed.actor.type !== 'user') denied();
  return parsed;
}

/** Current database reads only. The private operation carries a selector and
 * expected identity, never a reusable permit or a writer transaction fence. */
export function createProductionPersonVmAuthority(lifetime?: AbortSignal) {
  const operations = new AsyncLocalStorage<Operation>();
  const modelReads = new Map<
    string,
    {
      context: RequestContext;
      signal: AbortSignal;
      verify(signal: AbortSignal): Promise<unknown>;
    }
  >();
  const stopped = new AbortController();
  const pending = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined;
  const sources = (signal: AbortSignal, operation?: Operation) => [
    stopped.signal,
    signal,
    ...(lifetime ? [lifetime] : []),
    ...(operation ? [operation.signal] : []),
  ];
  function own<T>(work: () => Promise<T>, operation?: Operation) {
    const task = Promise.resolve().then(work);
    pending.add(task);
    operation?.pending.add(task);
    const settled = () => {
      pending.delete(task);
      operation?.pending.delete(task);
    };
    void task.then(settled, settled);
    return task;
  }
  function guard(operation: Operation, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!operation.active) denied();
  }
  async function lockSelectedThread(
    tx: BusinessTransaction,
    target: DEntryIdentity,
  ) {
    if (!target.threadId) return;
    const [thread] = await tx`select t.id from allrice_chat_sessions t
      where t.id=${target.threadId} and t.workspace_id=${target.workspaceId}
        and t.organization_id=${target.organizationId} and t.owner_id=${target.personId}
        and t.execution_generation='4.0' and t.archived_at is null
        and coalesce(t.employee_instance_id,t.employee_assignment_id)=${target.employeeInstanceId}
      for share of t nowait`;
    if (!thread) denied();
  }
  async function current(
    operation: Operation,
    signal: AbortSignal,
    transaction?: BusinessTransaction,
  ) {
    guard(operation, signal);
    const { expected, context } = operation;
    if (!expected) {
      if (
        !context.workspaceId ||
        !(await isDEntryFirstEmployee(
          context,
          context.workspaceId,
          signal,
          transaction,
          transaction ? { lock: false } : undefined,
        ))
      )
        denied();
      guard(operation, signal);
      return {
        personId: context.actor.id,
        organizationId: context.organizationId,
      };
    }
    const fallbackAudits: (() => Promise<void>)[] = [];
    const proof = transaction
      ? {
          tx: transaction,
          deferDenialAudit: (record: () => Promise<void>) => {
            if (
              !PostgresPersonVmStore.deferAfterActiveLease(
                context.actor.id,
                record,
              )
            )
              fallbackAudits.push(record);
          },
        }
      : undefined;
    let identity: DEntryIdentity;
    try {
      identity = await requireDEntryNativeIdentity(
        context,
        {
          workspaceId: expected.workspaceId,
          employeeInstanceId: expected.employeeInstanceId,
          ...(expected.threadId ? { threadId: expected.threadId } : {}),
        },
        ...(proof ? [proof] : []),
      );
    } finally {
      if (fallbackAudits.length) {
        const settled = await Promise.allSettled(
          fallbackAudits.map((record) => Promise.resolve().then(record)),
        );
        for (const outcome of settled) {
          if (outcome.status === 'rejected') {
            const reason: unknown = outcome.reason;
            console.error('[person-vm] deferred denial audit write failed', {
              personId: context.actor.id,
              errorName: reason instanceof Error ? reason.name : typeof reason,
              errorCode:
                reason && typeof reason === 'object' && 'code' in reason
                  ? String(reason.code)
                  : undefined,
            });
          }
        }
      }
    }
    guard(operation, signal);
    if (!sameDEntryIdentity(identity, expected)) denied();
    // The original gate awaits rollout policy. Re-read the original current
    // principal afterward; old RC memberships cannot survive that async gap.
    const principal = await readContentPrincipal(
      {
        ...context,
        workspaceId: expected.workspaceId,
      },
      transaction,
    );
    guard(operation, signal);
    if (
      !principal ||
      !principal.writable ||
      principal.userId !== expected.personId ||
      principal.organizationId !== expected.organizationId
    )
      denied();
    return {
      personId: principal.userId,
      organizationId: principal.organizationId,
    };
  }
  async function run<T>(operation: Operation, work: () => Promise<T>) {
    return operations.run(operation, async () => {
      let result: T;
      try {
        await current(operation, operation.signal);
        result = await work();
        await current(operation, operation.signal);
      } finally {
        operation.active = false;
        // Detached descendants cannot authorize. Already started reads join.
        await Promise.allSettled([...operation.pending]);
      }
      operation.signal.throwIfAborted();
      return result;
    });
  }
  const authority: PersonVmAuthority = Object.freeze({
    authorize(
      context: RequestContext,
      action: PersonVmAction,
      signal: AbortSignal,
      transaction?: BusinessTransaction,
      write?: 'materialize-roster',
    ) {
      const operation = operations.getStore();
      return own(
        () =>
          withLinkedAbortSignal(sources(signal, operation), async (stop) => {
            stop.throwIfAborted();
            if (operation) guard(operation, stop);
            const scope = user(context);
            const modelRead = modelReads.get(scope.requestId);
            if (modelRead) {
              if (
                transaction ||
                action !== 'read' ||
                JSON.stringify(scope) !== JSON.stringify(modelRead.context)
              )
                denied();
              await withLinkedAbortSignal(
                [stop, modelRead.signal],
                async (caller) => {
                  caller.throwIfAborted();
                  await modelRead.verify(caller);
                  caller.throwIfAborted();
                },
              );
              return {
                personId: scope.actor.id,
                organizationId: scope.organizationId,
              };
            }
            if (action === 'read') {
              const principal = await (transaction
                ? readContentPrincipal(scope, transaction)
                : readContentPrincipal(scope));
              stop.throwIfAborted();
              if (operation) guard(operation, stop);
              if (
                !principal ||
                principal.userId !== scope.actor.id ||
                principal.organizationId !== scope.organizationId
              )
                denied();
              return {
                personId: principal.userId,
                organizationId: principal.organizationId,
              };
            }
            // No new public stop/delete permission. Existing internal owner cleanup
            // does not obtain authority by pretending to be a read/start request.
            if (action !== 'create' && action !== 'start') denied();
            if (
              !operation ||
              !operation.active ||
              operation.context.sessionId !== scope.sessionId ||
              operation.context.actor.id !== scope.actor.id ||
              operation.context.organizationId !== scope.organizationId ||
              operation.context.workspaceId !== scope.workspaceId
            )
              denied();
            if (write && operation.expected) {
              if (!transaction || action !== 'start') denied();
              // Roster admission already holds this login and all writable
              // memberships. Fence the selected revision, rollout and thread
              // through the INSERTs, only when an assignment is missing.
              const target = operation.expected;
              if (
                !(await readPersonVmWakeRoster(
                  transaction,
                  target,
                  [target],
                  'dispatch',
                ))
              )
                denied();
              await lockSelectedThread(transaction, target);
            }
            return current(operation, stop, transaction);
          }),
        operation,
      );
    },
  });
  return Object.freeze({
    authority,
    /** A private model call can admit its exact VM read without a browser
     * login. No write, start, stop, or other request inherits this authority. */
    registerModelRead(
      context: RequestContext,
      signal: AbortSignal,
      verify: (active: AbortSignal) => Promise<unknown>,
    ) {
      const scope = user(context);
      for (const source of sources(signal)) source.throwIfAborted();
      if (modelReads.has(scope.requestId)) denied();
      modelReads.set(scope.requestId, { context: scope, signal, verify });
      return () => {
        modelReads.delete(scope.requestId);
      };
    },
    withCurrentSelection<T>(
      context: RequestContext,
      expected: DEntryIdentity,
      signal: AbortSignal,
      work: () => Promise<T>,
    ): Promise<T> {
      return own(async () => {
        const scope = user(context);
        const identity = DEntryIdentitySchema.parse(expected);
        if (
          identity.personId !== scope.actor.id ||
          identity.organizationId !== scope.organizationId ||
          (scope.workspaceId !== null &&
            scope.workspaceId !== identity.workspaceId)
        )
          denied();
        return withLinkedAbortSignal(sources(signal), (active) =>
          run(
            {
              context: scope,
              expected: Object.freeze(identity),
              signal: active,
              active: true,
              pending: new Set(),
            },
            work,
          ),
        );
      });
    },
    withFirstAccount<T>(
      context: RequestContext,
      signal: AbortSignal,
      work: () => Promise<T>,
    ) {
      return own(() =>
        withLinkedAbortSignal(sources(signal), (active) =>
          run(
            {
              context: user(context),
              signal: active,
              active: true,
              pending: new Set(),
            },
            work,
          ),
        ),
      );
    },
    dispatchUpgradeStop(
      context: RequestContext,
      expected: DEntryIdentity,
      binding: PersonVmBinding,
      signal: AbortSignal,
      assertTicket: (
        sql: Parameters<
          Parameters<typeof withOwnedPersonVmAuthorityTransaction>[3]
        >[0],
        signal: AbortSignal,
      ) => Promise<void>,
      dispatch: () => Promise<void>,
    ) {
      const operation = operations.getStore();
      return own(
        () =>
          withLinkedAbortSignal(
            sources(signal, operation),
            async (checking) => {
              if (
                !operation ||
                !operation.expected ||
                !sameDEntryIdentity(operation.expected, expected) ||
                operation.context.sessionId !== context.sessionId ||
                context.actor.type !== 'user' ||
                context.actor.id !== binding.personId ||
                expected.personId !== binding.personId ||
                expected.organizationId !== binding.organizationId
              )
                denied();
              guard(operation, checking);
              let stopping: Promise<void> | undefined;
              try {
                await withOwnedPersonVmAuthorityTransaction(
                  getDatabase(),
                  'isolation level read committed',
                  checking,
                  async (tx, locked) => {
                    await tx`set local statement_timeout = '3000ms'`;
                    const roster = await readPersonVmWakeRoster(
                      tx,
                      binding,
                      [expected],
                      true,
                    );
                    if (!roster) denied();
                    const [session] =
                      await tx`select s.id from allrice_sessions s
              where s.id=${context.sessionId} and s.user_id=${binding.personId}
                and s.revoked_at is null and s.expires_at > clock_timestamp()
              for share of s nowait`;
                    if (!session) denied();
                    await lockSelectedThread(tx, expected);
                    // readPersonVmWakeRoster already holds the granting membership.
                    await assertTicket(tx, locked);
                    guard(operation, locked);
                    // stopIdle has completed its probes. Its callback submits the
                    // command synchronously, before these authority locks release.
                    stopping = dispatch();
                    // Observe early failure while COMMIT/close is still pending.
                    void stopping.catch(() => {});
                  },
                );
              } finally {
                // Always join an admitted command, including after a failed
                // COMMIT or disconnect. Never hold the transaction for its I/O.
                await stopping;
              }
            },
          ),
        operation,
      );
    },
    close() {
      if (closing) return closing;
      stopped.abort(new PersonVmError('RUNTIME_NOT_READY'));
      closing = Promise.allSettled([...pending]).then(() => {});
      return closing;
    },
  });
}
