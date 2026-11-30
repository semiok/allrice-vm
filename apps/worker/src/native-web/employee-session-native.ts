import type { Context } from '@deepseek-ai/cordis';
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace';
import type { DEntryEmployeeSessionNativePort } from '@allrice/d-entry-principal/policy';
import { employeePresetDefinition } from './employee-instructions.js';

/** Account Host only. Bind the real rc.2 services from the same Cordis scope
 * that will dispatch. The account launcher owns this adapter's lifetime. */
export function createNativeEmployeeSessionPort(
  ctx: Context,
  plugins: PresetDefinition['plugins'],
): DEntryEmployeeSessionNativePort {
  const installed = new Map<
    string,
    { instructions: string; registration: Promise<() => Promise<void>> }
  >();
  ctx.effect(() => async () => {
    await Promise.all(
      [...installed.values()].map(async ({ registration }) => {
        const dispose = await registration;
        await dispose();
      }),
    );
  });

  return {
    async ensurePreset(snapshot) {
      const existing = installed.get(snapshot.agentPreset);
      if (existing) {
        if (existing.instructions !== snapshot.instructions)
          throw Error('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
        await existing.registration;
        return;
      }
      const registration = ctx.agentPresets.register(
        employeePresetDefinition(snapshot, plugins),
      );
      installed.set(snapshot.agentPreset, {
        instructions: snapshot.instructions,
        registration,
      });
      await registration;
    },

    create({ workspaceId, agentPreset }) {
      return ctx.sessionController.create({
        workspaceId: workspaceId as WorkspaceId,
        agentPreset,
      });
    },

    async inspect(sessionId, workspaceId, signal) {
      const id = sessionId as SessionId;
      const { meta, events } = await ctx.sessionController.inspect(id, signal);
      const workspace = ctx.workspaceRegistry.get(workspaceId as WorkspaceId);
      const subagent = meta.origin === 'subagent';
      const member =
        workspace?.path === meta.cwd &&
        !!workspace &&
        !ctx.workspaceRegistry.archivedSessionIds.includes(id) &&
        (subagent || workspace.sessionIds.includes(id));
      const selected = events.findLast(
        (event) => event.type === 'agent-preset/selected',
      );
      const agent = ctx.agents.get(id);
      return {
        nativeSessionId: meta.id,
        parentNativeSessionId: meta.parentSession ?? null,
        cwd: meta.cwd,
        nativeWorkspaceId: member ? workspace.id : undefined,
        agentPreset: selected?.data.agentPreset ?? meta.agentPreset,
        liveAgentPreset: agent
          ? (ctx.agentPresets.composedPreset(agent.ctx) ?? null)
          : undefined,
        started: events.some(
          (event) =>
            event.type === 'turn/start' || event.type === 'user/message',
        ),
        subagent,
      };
    },

    async selectBlankPreset(sessionId, agentPreset) {
      const resolved = await ctx.sessionController.resolveAgent(
        sessionId as SessionId,
      );
      if ('error' in resolved) throw resolved.error;
      await ctx.agentPresets.select(resolved.agent, agentPreset);
    },
  };
}
