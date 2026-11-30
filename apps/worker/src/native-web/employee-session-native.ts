import type { Agent } from '@deepseek-ai/dsh-agent';
import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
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

/** Install on the account Host before it accepts direct native traffic.
 * These callbacks must use the authenticated Host and current business
 * authority. The serial creation listener runs before a child's first inbox
 * admission. The request listener covers native sources such as schedules. */
export function installNativeEmployeeExecutionAuthority(
  ctx: Context,
  input: {
    lifetime: AbortSignal;
    registerChild(
      parentId: string,
      childId: string,
      signal: AbortSignal,
    ): Promise<DEntryEmployeeSessionBinding>;
    readCurrent(
      nativeSessionId: string,
      signal: AbortSignal,
    ): Promise<DEntryEmployeeSessionBinding | null>;
  },
) {
  function assertAgent(
    agent: Agent,
    binding: DEntryEmployeeSessionBinding | null,
  ) {
    const { header } = agent.session;
    if (
      !binding ||
      ctx.agents.get(agent.id) !== agent ||
      header.id !== binding.nativeSessionId ||
      header.cwd !== binding.cwd ||
      (header.parentSession ?? null) !== binding.parentNativeSessionId ||
      ctx.sessionProjections.stateOf(agent.session, 'agentPreset') !==
        binding.preset.agentPreset ||
      ctx.agentPresets.composedPreset(agent.ctx) !== binding.preset.agentPreset
    )
      throw Error('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
  }

  const closeChild = ctx.on('agent/created', async ({ agent, signal }) => {
    const { header } = agent.session;
    if (header.origin !== 'subagent') return;
    const active = signal
      ? AbortSignal.any([input.lifetime, signal])
      : input.lifetime;
    active.throwIfAborted();
    const parent = header.parentSession && ctx.agents.get(header.parentSession);
    if (!parent || !ctx.agents.isOwnedBy(agent.id, parent))
      throw Error('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
    const binding = await input.registerChild(parent.id, agent.id, active);
    active.throwIfAborted();
    assertAgent(agent, binding);
  });
  const closeDispatch = ctx.on(
    'agent/request',
    async ({ agent, signal }, next) => {
      const active = AbortSignal.any([input.lifetime, signal]);
      active.throwIfAborted();
      const binding = await input.readCurrent(agent.id, active);
      active.throwIfAborted();
      assertAgent(agent, binding);
      return next();
    },
  );
  return () => {
    closeDispatch();
    closeChild();
  };
}
