import {
  dEntryEmployeeAgentPresetId,
  sameDEntryAccountVm,
  sameDEntryEmployeeSessionTarget,
  type DEntryAccountHostKey,
  type DEntryEmployeePresetRevision,
  type DEntryEmployeePresetSnapshot,
  type DEntryEmployeeSessionBinding,
  type DEntryEmployeeSessionTarget,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import {
  assertDEntryAccountHostWriter,
  claimDEntryDelegatedEmployeeSessionRoot,
  claimDEntryEmployeeSessionRoot,
  getDatabase,
  pinDEntryEmployeeSession,
  readCurrentWorkspaceWriteContext,
  readDEntryEmployeeSessionOrigin,
  readDEntryEmployeeSessionRoot,
  readLockedPersonVmEmployeeInstructions,
  releaseUnsentDEntryEmployeeSessionRoot,
  withDEntryEmployeeSessionAuthority,
} from '@allrice/database';
import {
  createDEntryEmployeeSessionGate,
  requireDEntryEmployeeSessionTarget,
  type DEntryEmployeeSessionNativePort,
} from '@allrice/d-entry-principal/policy';
import {
  PostgresPersonVmStore,
  type PersonVmBinding,
} from '@allrice/person-vm';
import { renderEmployeeInstructions } from './employee-instructions.js';

function deny(): never {
  throw Error('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
}

export class NativePromptReprepare extends Error {}

export const nativePromptPreparationMs = 3_000;
export type EmployeeInboxTransaction = Parameters<
  Parameters<typeof withDEntryEmployeeSessionAuthority>[4]
>[0];

function assertRevision(
  preset: DEntryEmployeePresetRevision,
  current: Pick<DEntryIdentity, 'employeeRevision' | 'employeeVersionId'>,
) {
  if (
    preset.employeeRevision !== current.employeeRevision ||
    preset.employeeVersionId !== current.employeeVersionId
  )
    return deny();
}

/** A8 composes this per running account Host, with an authenticated native
 * port and a server-selected Workspace. UI values cannot supply either. */
export function createEmployeeSessionAuthority(
  native: DEntryEmployeeSessionNativePort,
  accountHost?: DEntryAccountHostKey,
  requireCutover = false,
) {
  const gate = createDEntryEmployeeSessionGate(native);

  function withAuthority<T>(
    context: RequestContext,
    host: PersonVmBinding,
    target: DEntryEmployeeSessionTarget,
    signal: AbortSignal,
    operation: Parameters<typeof withDEntryEmployeeSessionAuthority<T>>[4],
    nativeDispatch = false,
  ) {
    if (accountHost && !sameDEntryAccountVm(accountHost, host)) return deny();
    return withDEntryEmployeeSessionAuthority(
      context,
      host,
      target,
      signal,
      async (tx, current, active) => {
        if (accountHost)
          await assertDEntryAccountHostWriter(tx, accountHost, requireCutover);
        active.throwIfAborted();
        return PostgresPersonVmStore.withDedicatedReads(() =>
          operation(tx, current, active),
        );
      },
      undefined,
      nativeDispatch,
    );
  }

  function read(
    context: RequestContext,
    host: PersonVmBinding,
    target: DEntryEmployeeSessionTarget,
    nativeSessionId: string,
    signal: AbortSignal,
  ) {
    return withAuthority(context, host, target, signal, async (tx) => {
      const stored = await readDEntryEmployeeSessionOrigin(
        { ...target, nativeSessionId },
        tx,
      );
      if (!stored) return deny();
      requireDEntryEmployeeSessionTarget(target, stored.binding);
      return stored;
    });
  }

  function prepare(
    context: RequestContext,
    host: PersonVmBinding,
    target: DEntryEmployeeSessionTarget,
    binding: DEntryEmployeeSessionBinding,
    preset: DEntryEmployeePresetSnapshot,
    signal: AbortSignal,
  ) {
    return gate.beforeDispatch(binding, preset, signal, () =>
      withAuthority(context, host, target, signal, async () => {}),
    );
  }

  return {
    async open(
      context: RequestContext,
      host: PersonVmBinding,
      target: DEntryEmployeeSessionTarget,
      signal: AbortSignal,
      reuseNativeSessionId?: string,
      delegatedOperationId?: string,
    ) {
      if (
        target.cwd !== '/work/employees/' + target.employeeInstanceId ||
        (delegatedOperationId && delegatedOperationId !== target.threadId)
      )
        return deny();
      const plan = await withAuthority(
        context,
        host,
        target,
        signal,
        async (tx, current) => {
          const existing = await readDEntryEmployeeSessionRoot(tx, target);
          if (existing) {
            requireDEntryEmployeeSessionTarget(target, existing.binding);
            if (
              reuseNativeSessionId !== undefined &&
              existing.binding.nativeSessionId !== reuseNativeSessionId
            )
              return deny();
            if (
              delegatedOperationId &&
              existing.binding.nativeSessionId !== delegatedOperationId
            )
              return deny();
            return { kind: 'existing', existing } as const;
          }
          if (reuseNativeSessionId !== undefined) return deny();
          const profile = await readLockedPersonVmEmployeeInstructions(tx, {
            ...target,
            ...current,
          });
          const snapshot = {
            ...current,
            agentPreset: dEntryEmployeeAgentPresetId(
              target.employeeInstanceId,
              current.employeeRevision,
              current.employeeVersionId,
            ),
            instructions: renderEmployeeInstructions(profile),
          };
          const claim = delegatedOperationId
            ? await claimDEntryDelegatedEmployeeSessionRoot(
                tx,
                target,
                snapshot,
                delegatedOperationId,
              )
            : {
                operationId: await claimDEntryEmployeeSessionRoot(
                  tx,
                  target,
                  snapshot,
                ),
                fresh: true,
                snapshot,
              };
          if (!claim?.operationId) return deny();
          return {
            kind: 'create',
            currentPreset: snapshot,
            snapshot: claim.snapshot,
            operationId: claim.operationId,
            fresh: claim.fresh,
          } as const;
        },
      );

      if (plan.kind === 'existing') {
        const { binding, preset } = plan.existing;
        await prepare(context, host, target, binding, preset, signal);
        return withAuthority(
          context,
          host,
          target,
          signal,
          async (_tx, _current, active) => {
            await gate.assertPreset(binding, active);
            return binding;
          },
        );
      }
      // A previously authorized delivery keeps its birth preset and fixed
      // native ID even if the original create's outcome was unconfirmed.
      // Dispatch and pin still require the current employee and login.
      const { snapshot, operationId, fresh, currentPreset } = plan;
      let dispatched = false;
      const binding = await gate
        .create(
          target,
          snapshot,
          signal,
          () =>
            withAuthority(context, host, target, signal, async (_tx, current) =>
              assertRevision(currentPreset, current),
            ),
          () => {
            dispatched = true;
          },
          delegatedOperationId,
        )
        .catch(async (error: unknown) => {
          if (!dispatched && fresh) {
            if (delegatedOperationId && accountHost) {
              await getDatabase().begin(async (tx) => {
                await assertDEntryAccountHostWriter(
                  tx,
                  accountHost,
                  requireCutover,
                );
                await releaseUnsentDEntryEmployeeSessionRoot(
                  target,
                  operationId,
                  tx,
                );
              });
            } else {
              await releaseUnsentDEntryEmployeeSessionRoot(target, operationId);
            }
          }
          throw error;
        });
      return withAuthority(
        context,
        host,
        target,
        signal,
        async (tx, current, active) => {
          assertRevision(currentPreset, current);
          await gate.assertPreset(binding, active);
          return pinDEntryEmployeeSession(tx, binding);
        },
      );
    },

    async inherit(
      context: RequestContext,
      host: PersonVmBinding,
      target: DEntryEmployeeSessionTarget,
      parentNativeSessionId: string,
      childNativeSessionId: string,
      signal: AbortSignal,
    ) {
      const parent = await read(
        context,
        host,
        target,
        parentNativeSessionId,
        signal,
      );
      return withAuthority(
        context,
        host,
        target,
        signal,
        async (tx, _current, active) => {
          const child = await gate.inherit(
            parent.binding,
            childNativeSessionId,
            active,
          );
          return pinDEntryEmployeeSession(tx, child);
        },
      );
    },

    /** Prepare the exact principal without retaining a physical or Host pin
     * while the Guest establishes its control scope and observers. */
    async prepareDispatch(
      context: RequestContext,
      host: PersonVmBinding,
      target: DEntryEmployeeSessionTarget,
      nativeSessionId: string,
      signal: AbortSignal,
    ) {
      const preparing = AbortSignal.any([
        signal,
        AbortSignal.timeout(nativePromptPreparationMs),
      ]);
      const { binding, preset } = await read(
        context,
        host,
        target,
        nativeSessionId,
        preparing,
      );
      await prepare(context, host, target, binding, preset, preparing);
      const snapshot = await withAuthority(
        context,
        host,
        target,
        preparing,
        async (tx, current) => ({
          ...current,
          context: await readCurrentWorkspaceWriteContext(
            context,
            target.workspaceId,
            tx,
          ),
        }),
      );
      return {
        ...snapshot,
        async withInboxAuthority<T>(
          send: (
            active: AbortSignal,
            tx: EmployeeInboxTransaction,
          ) => Promise<T>,
        ) {
          // Inspect the real Guest before locking PG. The immutable placement
          // is rechecked on the single locked transaction below.
          await gate.assertPreset(
            binding,
            AbortSignal.any([
              signal,
              AbortSignal.timeout(nativePromptPreparationMs),
            ]),
          );
          return withAuthority(
            context,
            host,
            target,
            signal,
            async (tx, current, active) => {
              if (
                current.employeeRevision !== snapshot.employeeRevision ||
                current.employeeVersionId !== snapshot.employeeVersionId
              )
                throw new NativePromptReprepare();
              const currentRoot = await readDEntryEmployeeSessionOrigin(
                binding,
                tx,
              );
              if (
                !currentRoot ||
                !sameDEntryEmployeeSessionTarget(
                  currentRoot.binding,
                  binding,
                ) ||
                currentRoot.binding.parentNativeSessionId !== null ||
                currentRoot.binding.preset.agentPreset !==
                  binding.preset.agentPreset ||
                currentRoot.binding.preset.employeeVersionId !==
                  binding.preset.employeeVersionId ||
                currentRoot.binding.preset.employeeRevision !==
                  binding.preset.employeeRevision
              )
                return deny();
              await readCurrentWorkspaceWriteContext(
                context,
                target.workspaceId,
                tx,
              );
              active.throwIfAborted();
              return send(active, tx);
            },
            true,
          );
        },
      };
    },

    /** Only cancellation-aware native reads and the exact inbox ACK are
     * held inside the current-authority fence. The callback must join. */
    async dispatch<T>(
      context: RequestContext,
      host: PersonVmBinding,
      target: DEntryEmployeeSessionTarget,
      nativeSessionId: string,
      signal: AbortSignal,
      send: (
        nativeSessionId: string,
        signal: AbortSignal,
        authority: {
          current: Pick<
            DEntryIdentity,
            'employeeRevision' | 'employeeVersionId'
          >;
          currentContext(): Promise<RequestContext>;
        },
      ) => Promise<T>,
    ) {
      const { binding, preset } = await read(
        context,
        host,
        target,
        nativeSessionId,
        signal,
      );
      await prepare(context, host, target, binding, preset, signal);
      return withAuthority(
        context,
        host,
        target,
        signal,
        async (tx, current, active) => {
          await gate.assertPreset(binding, active);
          active.throwIfAborted();
          return send(binding.nativeSessionId, active, {
            current,
            currentContext: () =>
              readCurrentWorkspaceWriteContext(context, target.workspaceId, tx),
          });
        },
      );
    },
  };
}
