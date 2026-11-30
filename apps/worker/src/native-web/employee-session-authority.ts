import {
  dEntryEmployeeAgentPresetId,
  type DEntryEmployeeSessionTarget,
  type RequestContext,
} from '@allrice/contracts';
import {
  pinDEntryEmployeeSession,
  readDEntryEmployeeSessionOrigin,
  readLockedPersonVmEmployeeInstructions,
  withDEntryEmployeeSessionAuthority,
} from '@allrice/database';
import {
  createDEntryEmployeeSessionGate,
  requireDEntryEmployeeSessionTarget,
  type DEntryEmployeeSessionNativePort,
} from '@allrice/d-entry-principal/policy';
import type { PersonVmBinding } from '@allrice/person-vm';
import { renderEmployeeInstructions } from './employee-instructions.js';

function deny(): never {
  throw Error('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
}

/** A8 composes this per running account Host, with an authenticated native
 * port and the server-selected Workspace. UI values cannot supply either. */
export function createEmployeeSessionAuthority(
  native: DEntryEmployeeSessionNativePort,
) {
  const gate = createDEntryEmployeeSessionGate(native);
  return {
    async open(
      context: RequestContext,
      host: PersonVmBinding,
      target: DEntryEmployeeSessionTarget,
      signal: AbortSignal,
      reuseNativeSessionId?: string,
    ) {
      if (target.cwd !== '/work/employees/' + target.employeeInstanceId)
        return deny();
      return withDEntryEmployeeSessionAuthority(
        context,
        host,
        target,
        signal,
        async (tx, current, active) => {
          if (reuseNativeSessionId !== undefined) {
            const stored = await readDEntryEmployeeSessionOrigin(
              { ...target, nativeSessionId: reuseNativeSessionId },
              tx,
            );
            const binding = requireDEntryEmployeeSessionTarget(
              target,
              stored?.binding,
            );
            if (!stored || binding.parentNativeSessionId !== null)
              return deny();
            await gate.beforeDispatch(binding, stored.preset, active);
            return binding;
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
          const binding = await gate.create(target, snapshot, active);
          return pinDEntryEmployeeSession(tx, binding, snapshot);
        },
      );
    },

    inherit(
      context: RequestContext,
      host: PersonVmBinding,
      target: DEntryEmployeeSessionTarget,
      parentNativeSessionId: string,
      childNativeSessionId: string,
      signal: AbortSignal,
    ) {
      return withDEntryEmployeeSessionAuthority(
        context,
        host,
        target,
        signal,
        async (tx, _current, active) => {
          const parent = await readDEntryEmployeeSessionOrigin(
            { ...target, nativeSessionId: parentNativeSessionId },
            tx,
          );
          const binding = requireDEntryEmployeeSessionTarget(
            target,
            parent?.binding,
          );
          if (!parent) return deny();
          const child = await gate.inherit(
            binding,
            childNativeSessionId,
            active,
          );
          return pinDEntryEmployeeSession(tx, child, parent.preset);
        },
      );
    },

    /** Only the native inbox ACK belongs inside the authority transaction. */
    dispatch<T>(
      context: RequestContext,
      host: PersonVmBinding,
      target: DEntryEmployeeSessionTarget,
      nativeSessionId: string,
      signal: AbortSignal,
      send: (nativeSessionId: string, signal: AbortSignal) => Promise<T>,
    ) {
      return withDEntryEmployeeSessionAuthority(
        context,
        host,
        target,
        signal,
        async (tx, _current, active) => {
          const stored = await readDEntryEmployeeSessionOrigin(
            { ...target, nativeSessionId },
            tx,
          );
          const binding = requireDEntryEmployeeSessionTarget(
            target,
            stored?.binding,
          );
          if (!stored) return deny();
          await gate.beforeDispatch(binding, stored.preset, active);
          active.throwIfAborted();
          return send(binding.nativeSessionId, active);
        },
      );
    },
  };
}
