import {
  sameDEntryEmployeeSessionTarget,
  type AccountNativeDraftCatalog,
  type DEntryEmployeePresetSnapshot,
  type DEntryEmployeeSessionBinding,
  type DEntryEmployeeSessionTarget,
} from '@allrice/contracts';

/** The account Host derives these fields from native storage and the Agent.
 * Page inputs may name a Session, but supply none of these observations. */
export type DEntryNativeEmployeeSessionObservation = Readonly<{
  nativeSessionId: string;
  parentNativeSessionId: string | null;
  cwd: string | undefined;
  nativeWorkspaceId: string | undefined;
  agentPreset: string | undefined;
  liveAgentPreset: string | null | undefined;
  started: boolean;
  subagent: boolean;
}>;

export type DEntryEmployeeSessionNativePort = Readonly<{
  ensurePreset(
    snapshot: DEntryEmployeePresetSnapshot,
    signal?: AbortSignal,
  ): Promise<void>;
  create(input: {
    workspaceId: string;
    agentPreset: string;
    sessionId?: string;
    inspect?: true;
  }): Promise<{
    sessionId: string;
    agentPreset?: string;
    freshBirth?: true;
    observation?: DEntryNativeEmployeeSessionObservation;
    nativeDraft?: AccountNativeDraftCatalog;
  }>;
  inspect(
    sessionId: string,
    workspaceId: string,
    signal: AbortSignal,
    assertCurrent?: (signal: AbortSignal) => Promise<void>,
    liveModel?: true,
  ): Promise<DEntryNativeEmployeeSessionObservation>;
  selectBlankPreset(
    sessionId: string,
    agentPreset: string,
    signal?: AbortSignal,
  ): Promise<void>;
}>;

function deny(): never {
  throw new Error('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
}

function assertPlacement(
  expected: DEntryEmployeeSessionBinding,
  actual: DEntryNativeEmployeeSessionObservation,
) {
  if (
    actual.nativeSessionId !== expected.nativeSessionId ||
    actual.parentNativeSessionId !== expected.parentNativeSessionId ||
    actual.cwd !== expected.cwd ||
    actual.subagent !== (expected.parentNativeSessionId !== null) ||
    actual.nativeWorkspaceId !== expected.nativeWorkspaceId
  )
    deny();
}

function presetMatches(
  expected: DEntryEmployeeSessionBinding,
  actual: DEntryNativeEmployeeSessionObservation,
) {
  return (
    actual.agentPreset === expected.preset.agentPreset &&
    (actual.liveAgentPreset === undefined ||
      actual.liveAgentPreset === expected.preset.agentPreset)
  );
}

export function requireDEntryEmployeeSessionTarget(
  target: DEntryEmployeeSessionTarget,
  registered: DEntryEmployeeSessionBinding | undefined | null,
): DEntryEmployeeSessionBinding {
  if (!registered || !sameDEntryEmployeeSessionTarget(target, registered))
    return deny();
  return registered;
}

/** Stage A principal seam. Use only inside a current account Host authority
 * callback. Acks are published only after the caller commits the pin. */
export function createDEntryEmployeeSessionGate(
  native: DEntryEmployeeSessionNativePort,
) {
  async function inspect(
    binding: DEntryEmployeeSessionBinding,
    signal: AbortSignal,
    assertCurrent?: (active: AbortSignal) => Promise<void>,
  ) {
    signal.throwIfAborted();
    const observed = assertCurrent
      ? await native.inspect(
          binding.nativeSessionId,
          binding.nativeWorkspaceId,
          signal,
          assertCurrent,
        )
      : await native.inspect(
          binding.nativeSessionId,
          binding.nativeWorkspaceId,
          signal,
        );
    signal.throwIfAborted();
    assertPlacement(binding, observed);
    return observed;
  }

  return {
    async create(
      target: DEntryEmployeeSessionTarget,
      snapshot: DEntryEmployeePresetSnapshot,
      signal: AbortSignal,
      assertCurrent: () => Promise<void>,
      onDispatch: () => void,
      sessionId?: string,
      inspectOnCreate?: true,
    ): Promise<DEntryEmployeeSessionBinding> {
      signal.throwIfAborted();
      await native.ensurePreset(snapshot, signal);
      await assertCurrent();
      signal.throwIfAborted();
      onDispatch();
      const reply = await native.create({
        workspaceId: target.nativeWorkspaceId,
        agentPreset: snapshot.agentPreset,
        ...(sessionId && { sessionId }),
        ...(inspectOnCreate && { inspect: true }),
      });
      signal.throwIfAborted();
      const preset = {
        agentPreset: snapshot.agentPreset,
        employeeRevision: snapshot.employeeRevision,
        employeeVersionId: snapshot.employeeVersionId,
      };
      const binding = {
        ...target,
        nativeSessionId: reply.sessionId,
        parentNativeSessionId: null,
        preset,
      };
      if (
        !reply.sessionId ||
        (sessionId !== undefined && reply.sessionId !== sessionId) ||
        reply.agentPreset !== preset.agentPreset
      )
        return deny();
      // Newer Guests inspect on the same command. A Guest that only returns
      // the create ACK still requires the original read of that exact ID.
      const observed = reply.observation ?? (await inspect(binding, signal));
      assertPlacement(binding, observed);
      if (!presetMatches(binding, observed)) return deny();
      return binding;
    },

    async inherit(
      parent: DEntryEmployeeSessionBinding,
      nativeSessionId: string,
      signal: AbortSignal,
    ): Promise<DEntryEmployeeSessionBinding> {
      if (nativeSessionId === parent.nativeSessionId) return deny();
      const child = {
        ...parent,
        nativeSessionId,
        parentNativeSessionId: parent.nativeSessionId,
      };
      if (!presetMatches(child, await inspect(child, signal))) return deny();
      return child;
    },

    async assertPreset(
      binding: DEntryEmployeeSessionBinding,
      signal: AbortSignal,
      assertCurrent?: (active: AbortSignal) => Promise<void>,
    ) {
      if (
        !presetMatches(binding, await inspect(binding, signal, assertCurrent))
      )
        return deny();
    },

    async beforeDispatch(
      binding: DEntryEmployeeSessionBinding,
      snapshot: DEntryEmployeePresetSnapshot,
      signal: AbortSignal,
      assertCurrent: () => Promise<void>,
    ) {
      if (
        binding.preset.agentPreset !== snapshot.agentPreset ||
        binding.preset.employeeRevision !== snapshot.employeeRevision ||
        binding.preset.employeeVersionId !== snapshot.employeeVersionId
      )
        return deny();
      signal.throwIfAborted();
      // Restore this exact revision after an account Host restart. New
      // sessions register a different id and cannot recompose this revision.
      await native.ensurePreset(snapshot, signal);
      const observed = await inspect(binding, signal);
      if (presetMatches(binding, observed)) return;
      if (observed.started || observed.subagent) return deny();
      await assertCurrent();
      signal.throwIfAborted();
      await native.selectBlankPreset(
        binding.nativeSessionId,
        snapshot.agentPreset,
        signal,
      );
      if (!presetMatches(binding, await inspect(binding, signal)))
        return deny();
    },
  };
}
