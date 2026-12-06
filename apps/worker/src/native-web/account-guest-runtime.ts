import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type * as LinuxAccount from '@allrice/person-vm/linux-account-guest';
import type { Context } from '@deepseek-ai/cordis';
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry';
import type { WorkspaceController } from '@deepseek-ai/dsh-api-workspace-controller';
import {
  createAccountEmployeeWorkspaces,
  type AccountWorkspaceIdentity,
} from './account-employee-workspaces.js';
import {
  createNativeEmployeeSessionPort,
  installNativeEmployeeExecutionAuthority,
} from './employee-session-native.js';

type DispatchBinding = Parameters<
  typeof installNativeEmployeeExecutionAuthority
>[1]['finishesDispatchBinding'];

/** Private Host control. Browser traffic never receives this handle. */
export function accountGuestHistory(ctx: Context) {
  const workspace: WorkspaceController = ctx.workspaceController;
  return {
    async rename(id: string, title: string, signal: AbortSignal) {
      signal.throwIfAborted();
      await ctx.sessionController.rename({ sessionId: id as SessionId, title });
      signal.throwIfAborted();
    },
    async readTitle(id: string, signal: AbortSignal) {
      const result = await ctx.sessionController.projections(
        { sessionId: id as SessionId },
        signal,
      );
      return result?.kind === 'sequenced' &&
        typeof result.values.title === 'string'
        ? result.values.title
        : undefined;
    },
    async archive(
      id: string,
      archived: boolean,
      stopActivity: boolean,
      signal: AbortSignal,
    ) {
      signal.throwIfAborted();
      const sessionId = id as SessionId;
      if (archived)
        await workspace.archiveSession({
          sessionId,
          ...(stopActivity && { stopActivity: true }),
        });
      else await workspace.unarchiveSession({ sessionId });
      signal.throwIfAborted();
    },
    async readArchived(id: string, signal: AbortSignal) {
      signal.throwIfAborted();
      return ctx.workspaceRegistry.archivedSessionIds.includes(id as SessionId);
    },
  };
}

/** Install on the account Cordis scope before exposing any native traffic.
 * The private authority supplies committed A1 facts, never UI workspace IDs. */
export async function createStageAAccountGuest(
  ctx: Context,
  input: Parameters<typeof LinuxAccount.createLinuxAccountGuest>[0] & {
    linux: typeof LinuxAccount;
    plugins: PresetDefinition['plugins'];
    /** Roster selected by the Host and provisioned on the same physical boot. */
    employees: readonly AccountWorkspaceIdentity[];
    finishesDispatchBinding?: DispatchBinding;
    registerChild(
      parentId: string,
      childId: string,
      signal: AbortSignal,
    ): Promise<DEntryEmployeeSessionBinding>;
  },
) {
  const {
    createLinuxAccountGuest,
    linuxAccountEmployeeLayout,
    provisionLinuxAccountGuest,
  } = input.linux;
  const closing = new AbortController();
  const lifetime = AbortSignal.any([input.lifetime, closing.signal]);
  const sessions = createNativeEmployeeSessionPort(ctx, input.plugins);
  const linux = createLinuxAccountGuest({ ...input, lifetime });
  const closeAdmission = installNativeEmployeeExecutionAuthority(ctx, {
    lifetime,
    registerChild: input.registerChild,
    finishesDispatchBinding: input.finishesDispatchBinding,
    async readCurrent(id, signal) {
      const result = await input.authority.readSession(id, signal);
      if (!result || result.revoked.aborted) return null;
      const binding = result.binding;
      return binding.nativeSessionId === id &&
        binding.personId === input.binding.personId &&
        binding.organizationId === input.binding.organizationId &&
        binding.vmId === input.binding.vmId
        ? binding
        : null;
    },
  });
  const workspaces = createAccountEmployeeWorkspaces({
    lifetime,
    layout: linuxAccountEmployeeLayout,
    provision: provisionLinuxAccountGuest,
    register: (path) => ctx.workspaceRegistry.create(path),
    read: () => ctx.workspaceRegistry.list(),
  });
  ctx.effect(() => async () => {
    closing.abort();
    closeAdmission();
    try {
      await workspaces.close();
    } finally {
      await linux.close();
    }
  });
  for (const employee of input.employees)
    await workspaces.enroll(employee, lifetime);
  ctx.provide('allriceAccountWorkspaceScope', {
    permits: workspaces.permits,
  });
  lifetime.throwIfAborted();
  return {
    sessions,
    linux,
    history: accountGuestHistory(ctx),
    employeeWorkspace: workspaces.employeeWorkspace,
    enrollEmployee: workspaces.enroll,
  };
}
