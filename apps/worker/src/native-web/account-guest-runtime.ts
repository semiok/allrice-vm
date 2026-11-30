import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type * as LinuxAccount from '@allrice/person-vm/linux-account-guest';
import type { Context } from '@deepseek-ai/cordis';
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry';
import type { WorkspaceController } from '@deepseek-ai/dsh-api-workspace-controller';
import {
  createNativeEmployeeSessionPort,
  installNativeEmployeeExecutionAuthority,
} from './employee-session-native.js';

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
    employees: readonly string[];
    registerChild(
      parentId: string,
      childId: string,
      signal: AbortSignal,
    ): Promise<DEntryEmployeeSessionBinding>;
  },
) {
  const { createLinuxAccountGuest, linuxAccountEmployeeLayout } = input.linux;
  const closing = new AbortController();
  const lifetime = AbortSignal.any([input.lifetime, closing.signal]);
  const sessions = createNativeEmployeeSessionPort(ctx, input.plugins);
  const linux = createLinuxAccountGuest({ ...input, lifetime });
  const closeAdmission = installNativeEmployeeExecutionAuthority(ctx, {
    lifetime,
    registerChild: input.registerChild,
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
  ctx.effect(() => async () => {
    closing.abort();
    closeAdmission();
    await linux.close();
  });
  const workspaces = new Map<string, { path: string; id: string }>();
  const employees = input.employees.map(linuxAccountEmployeeLayout);
  if (new Set(employees.map(({ uid }) => uid)).size !== employees.length)
    throw Error('ACCOUNT_GUEST_EMPLOYEE_UID_CONFLICT');
  for (const { employeeId } of employees) {
    lifetime.throwIfAborted();
    const path = '/work/employees/' + employeeId;
    const workspace = await ctx.workspaceRegistry.create(path);
    if (workspace.path !== path)
      throw Error('ACCOUNT_GUEST_WORKSPACE_MISMATCH');
    workspaces.set(employeeId, { path, id: workspace.id });
  }
  lifetime.throwIfAborted();
  return {
    sessions,
    linux,
    history: accountGuestHistory(ctx),
    async employeeWorkspace(employeeId: string, signal: AbortSignal) {
      lifetime.throwIfAborted();
      signal.throwIfAborted();
      const allowed = workspaces.get(employeeId);
      const actual = ctx.workspaceRegistry
        .list()
        .find(({ id }) => id === allowed?.id);
      return allowed && actual?.path === allowed.path ? actual.id : null;
    },
  };
}
