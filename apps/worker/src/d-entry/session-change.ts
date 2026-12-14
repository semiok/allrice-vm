import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import {
  DEntrySessionActivitySchema,
  DEntrySessionChangeRequestSchema,
  type DEntrySessionChangeResultSchema,
  sameDEntryIdentity,
} from '@allrice/contracts';
import {
  authorizeSessionHistoryOwner,
  DataAccessError,
  EmployeeInstanceError,
  getDEntryHistoryRootPin,
  requireDEntrySessionChangeRoot,
  runDEntryAdmittedActivity,
  syncDEntryNativeRootArchive,
  syncDEntryNativeRootTitle,
} from '@allrice/database';
import { PersonVmError } from '@allrice/person-vm';
import type { DEntryHttpDependencies } from './http.js';
import {
  DEntryNativeUnavailable,
  currentDEntryNativeOwner,
  sameDEntryVmBinding,
  resolveDEntryNativeResource,
} from './native-owner.js';
import { observeDEntryFinish, ownDEntryCatalog } from './native-data.js';

const archiveValue = z.object({ archivedSessionIds: z.array(z.string()) });
const archiveBaseline = z.object({
  type: z.literal('baseline'),
  value: archiveValue,
});
export const nativeSessionActiveFailure = z.object({
  code: z.literal('workspace/session-active'),
  details: z.object({ activity: z.array(DEntrySessionActivitySchema).min(1) }),
});
const denied = () => new DataAccessError('authorization_denied');

/** A standalone action owns the target employee's verified Host. In
 * particular, the open sidebar's page/transport grants no rights to a sibling. */
export async function changeDEntrySession(
  deps: DEntryHttpDependencies,
  token: string,
  input: z.infer<typeof DEntrySessionChangeRequestSchema>,
  caller: AbortSignal,
  cleanupFailed: (error: unknown) => void,
): Promise<z.infer<typeof DEntrySessionChangeResultSchema>> {
  const { threadId, ...selection } = input.selection;
  const { change } = input;
  if ('unavailable' in change) throw denied();
  const context = await deps.authenticate(token, {
    organizationId: input.organizationId,
    workspaceId: selection.workspaceId,
  });
  if (!context) throw new DataAccessError('authentication_required');
  const scope = { ...context, workspaceId: selection.workspaceId };
  const session = () =>
    authorizeSessionHistoryOwner(scope, selection.workspaceId, threadId);
  let root;
  try {
    root = await requireDEntrySessionChangeRoot(scope, input.selection);
  } catch (error) {
    if (
      error instanceof EmployeeInstanceError &&
      error.code === 'instance_archived'
    ) {
      if ('title' in change) throw denied();
      const target = await session();
      if (
        target.visibility !== 'private' ||
        !(await getDEntryHistoryRootPin(scope, input.selection))
      )
        throw denied();
      return { state: 'employee_archived' };
    }
    throw error;
  }
  if ('title' in change && (await session()).archivedAt) throw denied();
  const expected = root;
  const identity = { ...root.identity, threadId: null };
  const authority = await deps.watch(scope, selection, identity, caller);
  let requestFailed = false;
  let requestError: unknown;
  try {
    const signal = AbortSignal.any([caller, authority.revoked]);
    const assertRoot = async (active: AbortSignal) => {
      active.throwIfAborted();
      const fresh = await requireDEntrySessionChangeRoot(
        scope,
        input.selection,
      );
      if (
        fresh.rootOriginDigest !== expected.rootOriginDigest ||
        fresh.identity.employeeRevision !== identity.employeeRevision ||
        fresh.identity.employeeVersionId !== identity.employeeVersionId
      )
        throw denied();
      active.throwIfAborted();
    };
    const resolve = () =>
      currentDEntryNativeOwner(deps.owners, scope, identity, signal);
    await assertRoot(signal);
    const current = await resolve().catch(async (error: unknown) => {
      if (
        !(error instanceof DEntryNativeUnavailable) &&
        !(
          error instanceof PersonVmError &&
          ['LEASE_CONFLICT', 'NOT_FOUND', 'RUNTIME_NOT_READY'].includes(
            error.code,
          )
        )
      )
        throw error;
      const plan = await deps.prewarm.prepare?.(scope, identity, signal);
      // A stopped/retained disk keeps the same persistent VM namespace.
      // A lease-conflict alone is never proof that the VM can be started.
      if (
        !plan ||
        plan.target.vmId !== expected.vmId ||
        plan.upgradeRestart ||
        plan.reuse ||
        plan.orphanedInstanceId ||
        (!plan.running && plan.target.instanceId !== null) ||
        !(await deps.prewarm.isCurrent?.(
          scope,
          identity,
          plan,
          signal,
          'issue',
        ))
      )
        throw error;
      await assertRoot(signal);
      const prewarm = () =>
        deps.prewarm.prewarm(scope, identity, 'page', signal, signal, plan);
      if (deps.writeLegacySessionChange)
        await deps.writeLegacySessionChange(signal, prewarm);
      else await prewarm();
      return resolve();
    });
    const binding = current.view.receipt.binding;
    if (binding.vmId !== expected.vmId) throw denied();
    const data = deps.data();
    if (!data) throw new DEntryNativeUnavailable();
    const operationId = randomUUID();
    const owner = await data.resolveAdmissionOwner({
      context: scope,
      identity,
      owner: current.owner,
      operationId,
      signal: current.signal,
      access: 'page',
    });
    if (
      owner.context.sessionId !== scope.sessionId ||
      owner.context.workspaceId !== scope.workspaceId ||
      owner.operationId !== operationId ||
      !sameDEntryVmBinding(owner.binding, binding)
    )
      throw denied();
    return await runDEntryAdmittedActivity(
      {
        ports: observeDEntryFinish(data.admission, cleanupFailed),
        owner: {
          ...owner,
          async assertCurrent(active) {
            await assertRoot(active);
            await owner.assertCurrent(active);
          },
        },
        signal: current.signal,
      },
      (signal) => {
        const catalog = ownDEntryCatalog(current.owner, signal);
        const scopeId = randomUUID();
        const activity = catalog.owner.acquirePrincipal(
          scope,
          { access: 'page', scopeId, identity },
          signal,
        );
        async function mutate(
          active: AbortSignal,
        ): Promise<z.infer<typeof DEntrySessionChangeResultSchema>> {
          const native = await activity.run(active);
          if (
            native.opened.scopeId !== scopeId ||
            native.opened.principal.scopeId !== scopeId ||
            native.opened.baseline.owner !== false ||
            !sameDEntryIdentity(native.opened.principal.identity, identity)
          )
            throw denied();
          const sessionId = expected.rootNativeSessionId;
          const call = async (
            endpoint: string,
            request: Record<string, string | boolean>,
            signal: AbortSignal,
          ) => {
            await assertRoot(signal);
            await owner.assertCurrent(signal);
            if (endpoint === 'session/rename' && (await session()).archivedAt)
              throw denied();
            signal.throwIfAborted();
            const result = await native.invokePage(
              { kind: 'page', scopeId, endpoint, args: { request } },
              signal,
            );
            if (result.endpoint !== endpoint || result.attachments.length)
              throw new DEntryNativeUnavailable();
            return result.value;
          };
          if ('title' in change) {
            TYPERT_REMOTE.methods['session/rename'].result
              .create()
              .parse(
                await call(
                  'session/rename',
                  { sessionId, title: change.title },
                  active,
                ),
              );
            await syncDEntryNativeRootTitle(
              scope,
              expected,
              binding,
              async (signal) => {
                const result = TYPERT_REMOTE.methods[
                  'session/projections'
                ].result
                  .create()
                  .parse(
                    await call('session/projections', { sessionId }, signal),
                  );
                const title =
                  result?.kind === 'sequenced' && result.values.title;
                if (typeof title !== 'string')
                  throw new DEntryNativeUnavailable();
                return title;
              },
              active,
              // A concurrent archive can commit after the native rename.
              // Its title projection still belongs to the exact history row.
              true,
            );
          } else {
            const assertNativeRoot = (signal: AbortSignal) =>
              resolveDEntryNativeResource({
                context: scope,
                identity: expected.identity,
                owner: catalog.owner,
                nativeSessionId: sessionId,
                signal,
                root: async (context, selection) => {
                  const root = await requireDEntrySessionChangeRoot(
                    context,
                    DEntrySessionChangeRequestSchema.shape.selection.parse(
                      selection,
                    ),
                  );
                  if (root.rootOriginDigest !== expected.rootOriginDigest)
                    throw denied();
                  return root;
                },
              });
            await assertNativeRoot(active);
            try {
              const answer = archiveValue.parse(
                await call(
                  change.archived
                    ? 'workspace/archiveSession'
                    : 'workspace/unarchiveSession',
                  {
                    sessionId,
                    ...(change.archived &&
                      change.stopActivity && { stopActivity: true }),
                  },
                  active,
                ),
              );
              if (
                answer.archivedSessionIds.includes(sessionId) !==
                change.archived
              )
                throw new DEntryNativeUnavailable();
            } catch (error) {
              const failure = nativeSessionActiveFailure.safeParse(error);
              if (change.archived && !change.stopActivity && failure.success)
                return {
                  state: 'active',
                  activity: failure.data.details.activity,
                };
              throw error;
            }
            await syncDEntryNativeRootArchive(
              scope,
              expected,
              binding,
              async (signal) => {
                await assertNativeRoot(signal);
                await owner.assertCurrent(signal);
                // Read the current native archive state for each PG CAS attempt.
                // An earlier RPC receipt alone can predate a concurrent reversal.
                for await (const frame of native.streamPage(
                  {
                    kind: 'page',
                    scopeId,
                    endpoint: 'workspace/follow',
                    args: {},
                  },
                  signal,
                ))
                  return archiveBaseline
                    .parse(frame.value)
                    .value.archivedSessionIds.includes(sessionId);
                throw new DEntryNativeUnavailable();
              },
              active,
            );
          }
          await assertRoot(active);
          return { state: 'changed', session: await session() };
        }
        return {
          async run(active) {
            return deps.writeLegacySessionChange
              ? deps.writeLegacySessionChange(active, () => mutate(active))
              : mutate(active);
          },
          async close() {
            try {
              await catalog.close();
            } catch (error) {
              cleanupFailed(error);
              throw error;
            }
          },
        };
      },
    );
  } catch (error) {
    requestFailed = true;
    requestError = error;
    throw error;
  } finally {
    await authority.close().catch((error: unknown) => {
      cleanupFailed(error);
      if (requestFailed)
        throw new AggregateError(
          [requestError, error],
          'Session change cleanup unconfirmed',
          { cause: requestError },
        );
      throw error;
    });
  }
}
