import {
  dEntryEmployeeAgentPresetId,
  sameDEntryAccountHost,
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
  DataAccessError,
  DEntrySavedThreadUnavailable,
  pinDEntryEmployeeSession,
  readCurrentWorkspaceWriteContext,
  readDEntryAccountRootBirth,
  readDEntryDelegatedEmployeeSessionRootClaim,
  readDEntryEmployeeSessionOrigin,
  readDEntryEmployeeSessionRoot,
  readLockedPersonVmEmployeeInstructions,
  recordUnsentDEntryDelegatedEmployeeSessionRoot,
  releaseUnsentDEntryEmployeeSessionRoot,
  withDEntryEmployeeSessionAuthority,
  type DEntryAccountHostStore,
  type DEntryNativeBirthArtifact,
  type DEntryNativeRuntimeArtifact,
} from '@allrice/database';
import {
  createDEntryEmployeeSessionGate,
  requireDEntryEmployeeSessionTarget,
  type DEntryEmployeeSessionNativePort,
} from '@allrice/d-entry-principal/policy';
import {
  createLinkedAbortSignal,
  PostgresPersonVmStore,
  type PersonVmBinding,
} from '@allrice/person-vm';
import type { AuthorizeNativeSend } from './account-prompt-scope.js';
import { renderEmployeeInstructions } from './employee-instructions.js';
import { ApiSessionNotFound } from '@deepseek-ai/dsh-api-session-controller';

function deny(): never {
  throw Error('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
}

export class NativePromptReprepare extends Error {}

export const nativePromptPreparationMs = 3_000;
export type EmployeeInboxTransaction = Parameters<
  Parameters<typeof withDEntryEmployeeSessionAuthority>[4]
>[0];

type DelegatedRootAuthority = Readonly<{
  operationId: string;
  lockSender(
    tx: EmployeeInboxTransaction,
    signal: AbortSignal,
  ): Promise<() => void>;
}>;

type InboxGuest = {
  jobId: string;
  readHost: DEntryAccountHostStore['read'];
  assertAttached(signal: AbortSignal): Promise<void>;
};

export type EmployeeSessionNativePort = DEntryEmployeeSessionNativePort & {
  readonly runtimeArtifact?: DEntryNativeRuntimeArtifact;
  createAuthorized?(
    input: Parameters<DEntryEmployeeSessionNativePort['create']>[0],
    signal: AbortSignal,
    authorizeSend: AuthorizeNativeSend,
  ): ReturnType<DEntryEmployeeSessionNativePort['create']>;
};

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
  native: EmployeeSessionNativePort,
  accountHost?: DEntryAccountHostKey,
  requireCutover = false,
  inboxGuest?: InboxGuest,
) {
  const gate = createDEntryEmployeeSessionGate(native);
  // A live, exactly observed preset is immutable on this attached Guest.
  // This cache saves registration only. Placement, login and writer proofs
  // are read on every dispatch, including continuations of the same turn.
  const preparedPresets = new Map<string, DEntryEmployeePresetSnapshot>();

  function withAuthority<T>(
    context: RequestContext,
    host: PersonVmBinding,
    target: DEntryEmployeeSessionTarget,
    signal: AbortSignal,
    operation: Parameters<typeof withDEntryEmployeeSessionAuthority<T>>[4],
    nativeDispatch = false,
    offer?: 'exact-job',
  ) {
    if (accountHost && !sameDEntryAccountVm(accountHost, host)) return deny();
    return withDEntryEmployeeSessionAuthority(
      context,
      host,
      target,
      signal,
      async (tx, current, active) => {
        if (offer === 'exact-job') {
          if (!accountHost || !inboxGuest) return deny();
          await assertDEntryAccountHostWriter(tx, accountHost, requireCutover);
          const row = await inboxGuest.readHost(host.personId, tx);
          if (
            !row ||
            row.phase !== 'running' ||
            !sameDEntryAccountHost(accountHost, row.key) ||
            row.jobId !== inboxGuest.jobId
          )
            return deny();
          await inboxGuest.assertAttached(active);
        } else if (accountHost) {
          await assertDEntryAccountHostWriter(tx, accountHost, requireCutover);
        }
        active.throwIfAborted();
        return PostgresPersonVmStore.withDedicatedReads(() =>
          operation(tx, current, active),
        );
      },
      undefined,
      nativeDispatch,
    );
  }

  async function readLockedOrigin(
    tx: EmployeeInboxTransaction,
    target: DEntryEmployeeSessionTarget,
    nativeSessionId: string,
  ) {
    const stored = await readDEntryEmployeeSessionOrigin(
      { ...target, nativeSessionId },
      tx,
    );
    if (!stored) return deny();
    requireDEntryEmployeeSessionTarget(target, stored.binding);
    return stored;
  }

  function read(
    context: RequestContext,
    host: PersonVmBinding,
    target: DEntryEmployeeSessionTarget,
    nativeSessionId: string,
    signal: AbortSignal,
  ) {
    return withAuthority(context, host, target, signal, (tx) =>
      readLockedOrigin(tx, target, nativeSessionId),
    );
  }

  function prepare(
    context: RequestContext,
    host: PersonVmBinding,
    target: DEntryEmployeeSessionTarget,
    binding: DEntryEmployeeSessionBinding,
    preset: DEntryEmployeePresetSnapshot,
    signal: AbortSignal,
    preparationGate = gate,
  ) {
    return preparationGate.beforeDispatch(binding, preset, signal, () =>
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
      delegation?: DelegatedRootAuthority,
      mode?: 'workbench',
    ) {
      const delegatedOperationId = delegation?.operationId;
      if (
        target.cwd !== '/work/employees/' + target.employeeInstanceId ||
        (delegatedOperationId && delegatedOperationId !== target.threadId)
      )
        return deny();
      const runtime = native.runtimeArtifact;
      const birthArtifact = runtime && {
        birthGeneration: runtime.runtimeGeneration,
        artifactId: runtime.artifactId,
      };
      const delegated =
        delegation && birthArtifact
          ? { ...delegation, birth: birthArtifact }
          : undefined;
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
          if (mode === 'workbench') {
            const birth = await readDEntryAccountRootBirth(tx, target);
            if (!birth || birth.prior) throw new DataAccessError('not_found');
            if (birth.pending)
              throw Error('D_ENTRY_ACCOUNT_ROOT_CREATION_UNCONFIRMED');
            if (!birth.explicit) throw new DataAccessError('not_found');
          }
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
          if (delegatedOperationId && !delegated)
            throw Error('DSH_NATIVE_D_ENTRY_BIRTH_EVIDENCE_MISSING');
          const prior = delegated
            ? await readDEntryDelegatedEmployeeSessionRootClaim(
                tx,
                target,
                delegated.operationId,
                delegated.birth,
              )
            : null;
          const operationId =
            delegated?.operationId ??
            (await claimDEntryEmployeeSessionRoot(tx, target, snapshot));
          if (!operationId) return deny();
          return {
            kind: 'create',
            currentPreset: snapshot,
            snapshot: prior?.snapshot ?? snapshot,
            operationId,
          } as const;
        },
      );

      if (plan.kind === 'existing') {
        const { binding, preset } = plan.existing;
        using presetLink = createLinkedAbortSignal([signal], {
          timeoutMs: nativePromptPreparationMs,
        });
        await prepare(
          context,
          host,
          target,
          binding,
          preset,
          presetLink.signal,
        ).catch((error: unknown) => {
          if (mode === 'workbench' && error instanceof ApiSessionNotFound)
            throw new DEntrySavedThreadUnavailable();
          throw error;
        });
        return withAuthority(
          context,
          host,
          target,
          signal,
          async (tx, _current, active) => {
            const currentRoot = await readLockedOrigin(
              tx,
              target,
              binding.nativeSessionId,
            );
            if (
              currentRoot.binding.parentNativeSessionId !== null ||
              currentRoot.binding.preset.agentPreset !==
                binding.preset.agentPreset ||
              currentRoot.binding.preset.employeeVersionId !==
                binding.preset.employeeVersionId ||
              currentRoot.binding.preset.employeeRevision !==
                binding.preset.employeeRevision
            )
              return deny();
            active.throwIfAborted();
            return binding;
          },
        );
      }
      // A previously authorized delivery keeps its birth preset and fixed
      // native ID even if the original create's outcome was unconfirmed.
      // Dispatch and pin still require the current employee and login.
      const createAuthorized = native.createAuthorized?.bind(native);
      if (delegated && !createAuthorized) return deny();
      const { snapshot, operationId, currentPreset } = plan;
      let dispatched = false;
      let freshDelegatedClaim = false;
      let writeAttempted = false;
      let sendAuthorizationFailed = false;
      let birth: DEntryNativeBirthArtifact | undefined;
      const create = runtime
        ? createDEntryEmployeeSessionGate({
            ...native,
            async create(args) {
              const reply =
                delegated && createAuthorized
                  ? await createAuthorized(args, signal, async (write) => {
                      try {
                        await withAuthority(
                          context,
                          host,
                          target,
                          signal,
                          async (tx, current, active) => {
                            assertRevision(currentPreset, current);
                            const assertSenderCurrent =
                              await delegated.lockSender(tx, active);
                            assertSenderCurrent();
                            active.throwIfAborted();
                            // The connected transport hands off bytes here. The
                            // native reply is joined after this transaction ends.
                            writeAttempted = true;
                            write();
                          },
                        );
                      } catch (error) {
                        sendAuthorizationFailed = true;
                        throw error;
                      }
                    })
                  : await native.create(args);
              if (
                ('freshBirth' in reply && reply.freshBirth === true) ||
                (delegatedOperationId && reply.sessionId === operationId)
              )
                birth = birthArtifact;
              return reply;
            },
          })
        : gate;
      const binding = await create
        .create(
          target,
          snapshot,
          signal,
          async () => {
            freshDelegatedClaim = await withAuthority(
              context,
              host,
              target,
              signal,
              async (tx, current, active) => {
                assertRevision(currentPreset, current);
                if (!delegated) return false;
                const assertSenderCurrent = await delegated.lockSender(
                  tx,
                  active,
                );
                active.throwIfAborted();
                const claim = await claimDEntryDelegatedEmployeeSessionRoot(
                  tx,
                  target,
                  snapshot,
                  delegated.operationId,
                  delegated.birth,
                );
                if (claim?.snapshot.agentPreset !== snapshot.agentPreset)
                  return deny();
                assertSenderCurrent();
                active.throwIfAborted();
                return claim.fresh;
              },
            );
          },
          () => {
            dispatched = true;
          },
          delegatedOperationId,
          mode === 'workbench' ? true : undefined,
        )
        .catch(async (error: unknown) => {
          if (
            delegated &&
            freshDelegatedClaim &&
            sendAuthorizationFailed &&
            !writeAttempted
          ) {
            await recordUnsentDEntryDelegatedEmployeeSessionRoot(
              target,
              operationId,
              snapshot,
              delegated.birth,
            );
          } else if (!dispatched && !delegatedOperationId) {
            await releaseUnsentDEntryEmployeeSessionRoot(target, operationId);
          }
          throw error;
        });
      // The workbench just verified the new native ID, placement and live
      // preset inside create(). Its next step is the current-authority pin.
      if (mode !== 'workbench') {
        using presetLink = createLinkedAbortSignal([signal], {
          timeoutMs: nativePromptPreparationMs,
        });
        await gate.assertPreset(binding, presetLink.signal);
      }
      return withAuthority(
        context,
        host,
        target,
        signal,
        async (tx, current, active) => {
          assertRevision(currentPreset, current);
          active.throwIfAborted();
          return pinDEntryEmployeeSession(tx, binding, birth);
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
      using inspectLink = createLinkedAbortSignal([signal], {
        timeoutMs: nativePromptPreparationMs,
      });
      const child = await gate.inherit(
        parent.binding,
        childNativeSessionId,
        inspectLink.signal,
      );
      return withAuthority(
        context,
        host,
        target,
        signal,
        async (tx, _current, active) => {
          const currentParent = await readLockedOrigin(
            tx,
            target,
            parentNativeSessionId,
          );
          if (
            currentParent.binding.preset.agentPreset !==
              parent.binding.preset.agentPreset ||
            currentParent.binding.preset.employeeRevision !==
              parent.binding.preset.employeeRevision ||
            currentParent.binding.preset.employeeVersionId !==
              parent.binding.preset.employeeVersionId
          )
            return deny();
          active.throwIfAborted();
          return pinDEntryEmployeeSession(tx, child);
        },
      );
    },

    /** Admission to the durable queue only needs the business root and the
     * current Host. Prepare the native preset when the dispatcher owns the
     * attempt, immediately before it can offer anything to the Guest. */
    async authorizeEnqueue(
      context: RequestContext,
      host: PersonVmBinding,
      nativeSessionId: string,
      signal: AbortSignal,
    ) {
      const active = AbortSignal.any([
        signal,
        AbortSignal.timeout(nativePromptPreparationMs),
      ]);
      active.throwIfAborted();
      const origin = await readDEntryEmployeeSessionOrigin({
        ...host,
        nativeSessionId,
      });
      if (!origin || origin.binding.parentNativeSessionId !== null)
        throw new DataAccessError('authorization_denied');
      const { binding } = await read(
        context,
        host,
        origin.binding,
        nativeSessionId,
        active,
      );
      return binding;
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
      // Capture the preparatory root and current login once. Opening a scope
      // or an observer cannot offer a prompt. The separately pinned write
      // below still rechecks the current login, root, revision and Host.
      const { binding, preset, snapshot } = await withAuthority(
        context,
        host,
        target,
        preparing,
        async (tx, current) => ({
          ...(await readLockedOrigin(tx, target, nativeSessionId)),
          snapshot: {
            ...current,
            context: await readCurrentWorkspaceWriteContext(
              context,
              target.workspaceId,
              tx,
            ),
          },
        }),
      );
      let sessionStarted = false;
      let livePreset: string | null | undefined;
      // The existing native read tells the caller whether a previously used
      // model could exist. A blank root keeps the normal synchronization path.
      const preparationGate = createDEntryEmployeeSessionGate({
        async ensurePreset(snapshot, active = preparing) {
          active.throwIfAborted();
          const prepared = preparedPresets.get(snapshot.agentPreset);
          if (
            !inboxGuest ||
            !prepared ||
            prepared.employeeRevision !== snapshot.employeeRevision ||
            prepared.employeeVersionId !== snapshot.employeeVersionId ||
            prepared.instructions !== snapshot.instructions
          )
            await native.ensurePreset(snapshot, active);
        },
        create: native.create.bind(native),
        selectBlankPreset: native.selectBlankPreset.bind(native),
        async inspect(id, workspaceId, active, assertCurrent, liveModel) {
          // This private observation only prepares the eventual offer.
          // Its database fences are independently pinned at the write.
          const check = assertCurrent ?? inboxGuest?.assertAttached;
          const observed = check
            ? await native.inspect(id, workspaceId, active, check, liveModel)
            : await native.inspect(id, workspaceId, active);
          sessionStarted = observed.started;
          livePreset = observed.liveAgentPreset;
          return observed;
        },
      });
      try {
        await prepare(
          context,
          host,
          target,
          binding,
          preset,
          preparing,
          preparationGate,
        );
      } catch (error) {
        preparedPresets.delete(preset.agentPreset);
        throw error;
      }
      if (inboxGuest && sessionStarted && livePreset === preset.agentPreset)
        preparedPresets.set(preset.agentPreset, { ...preset });
      else preparedPresets.delete(preset.agentPreset);
      return {
        ...snapshot,
        binding,
        sessionStarted,
        async withInboxAuthority<T>(
          send: (
            active: AbortSignal,
            tx: EmployeeInboxTransaction,
          ) => Promise<T>,
          offer?: 'exact-job' | 'prepare-exact-job',
        ) {
          // Model preparation can reuse the exact job's observation above.
          // Writes to the Guest still take a fresh native preset observation.
          if (offer !== 'prepare-exact-job')
            await gate.assertPreset(
              binding,
              AbortSignal.any([
                signal,
                AbortSignal.timeout(nativePromptPreparationMs),
              ]),
              inboxGuest?.assertAttached,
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
              active.throwIfAborted();
              return send(active, tx);
            },
            false,
            offer && 'exact-job',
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
      using presetLink = createLinkedAbortSignal([signal], {
        timeoutMs: nativePromptPreparationMs,
      });
      await gate.assertPreset(binding, presetLink.signal);
      return withAuthority(
        context,
        host,
        target,
        signal,
        async (tx, current, active) => {
          const currentOrigin = await readLockedOrigin(
            tx,
            target,
            nativeSessionId,
          );
          if (
            currentOrigin.binding.preset.agentPreset !==
              binding.preset.agentPreset ||
            currentOrigin.binding.preset.employeeRevision !==
              binding.preset.employeeRevision ||
            currentOrigin.binding.preset.employeeVersionId !==
              binding.preset.employeeVersionId
          )
            return deny();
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
