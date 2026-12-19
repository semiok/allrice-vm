import { isDirectCreator } from './account-capabilities/subagent-policy.js';
import { inspectNativeSession } from './native-session-observation.js';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import type { Context } from '@deepseek-ai/cordis';
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace';
import type { DEntryEmployeeSessionNativePort } from '@allrice/d-entry-principal/policy';
import { employeePresetDefinition } from './employee-preset.js';

/** Account Host only. Bind the real rc.2 services from the same Cordis scope
 * that will dispatch. The account launcher owns this adapter's lifetime. */
export function createNativeEmployeeSessionPort(
  ctx: Context,
  plugins: PresetDefinition['plugins'],
): DEntryEmployeeSessionNativePort & {
  create(
    args: Parameters<DEntryEmployeeSessionNativePort['create']>[0],
  ): Promise<
    Awaited<ReturnType<DEntryEmployeeSessionNativePort['create']>> & {
      freshBirth?: true;
    }
  >;
} {
  const installed = new Map<
    string,
    { instructions: string; registration: Promise<() => Promise<void>> }
  >();
  const creating = new Map<
    string,
    Promise<{ sessionId: string; agentPreset?: string; freshBirth?: true }>
  >();
  let closing = false;
  ctx.effect(() => async () => {
    closing = true;
    const results = await Promise.allSettled(
      [...installed.values()].map(async ({ registration }) => {
        const dispose = await registration.catch(() => undefined);
        await dispose?.();
      }),
    );
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  });

  return {
    async ensurePreset(snapshot) {
      if (closing) throw Error('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
      const { agentPreset, instructions } = snapshot;
      let entry = installed.get(agentPreset);
      if (!entry) {
        const registration = ctx.agentPresets.register(
          employeePresetDefinition(snapshot, plugins),
        );
        entry = { instructions, registration };
        installed.set(agentPreset, entry);
      }
      if (entry.instructions !== instructions)
        throw Error('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
      try {
        await entry.registration;
      } catch (cause) {
        if (installed.get(agentPreset) === entry) installed.delete(agentPreset);
        throw cause;
      }
      const resolved = await ctx.agentPresets.resolve(agentPreset);
      if (
        closing ||
        resolved.id !== agentPreset ||
        resolved.broken !== undefined
      )
        throw Error('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
    },

    async create({ workspaceId, agentPreset, sessionId }) {
      const placement = {
        workspaceId: workspaceId as WorkspaceId,
        agentPreset,
      };
      if (!sessionId)
        return {
          ...(await ctx.sessionController.create(placement)),
          freshBirth: true,
        };
      if (creating.has(sessionId))
        return Promise.reject(Error('PRINCIPAL_EMPLOYEE_SESSION_DENIED'));
      const id = sessionId as SessionId;
      const creation = (async () => {
        // rc.2 may fork a new ID when the requested Session already exists
        // but its original Workspace attachment failed. Restore that exact
        // blank birth before allowing the regular creation entry point.
        if (ctx.sessions.get(id) || (await ctx.sessionPersistence.stat(id))) {
          const workspace = ctx.workspaceRegistry.get(placement.workspaceId);
          const { meta, events } = await inspectNativeSession(ctx, id);
          if (
            !workspace ||
            meta.cwd !== workspace.path ||
            meta.origin ||
            meta.parentSession ||
            meta.isSeeded ||
            meta.agentPreset !== agentPreset ||
            ctx.workspaceRegistry.archivedSessionIds.includes(id) ||
            events.some(
              ({ type }) => type === 'user/message' || type === 'turn/start',
            )
          )
            throw Error('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
          await workspace.attachSession(id);
          return { sessionId: id, agentPreset };
        }
        return {
          ...(await ctx.sessionController.create({
            ...placement,
            sessionId: id,
          })),
          freshBirth: true as const,
        };
      })().finally(() => creating.delete(sessionId));
      creating.set(sessionId, creation);
      return creation;
    },

    async inspect(sessionId, workspaceId, signal, _assertCurrent, liveModel) {
      const id = sessionId as SessionId;
      signal.throwIfAborted();
      const attached = liveModel ? ctx.sessions.get(id) : undefined;
      if (liveModel && !attached)
        throw Error('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
      const snapshot = attached
        ? undefined
        : await inspectNativeSession(ctx, id, signal);
      const meta = attached?.header ?? snapshot?.meta;
      if (!meta) throw Error('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
      const agent = ctx.agents.get(id);
      if (attached && (!agent || agent.session.id !== attached.id))
        throw Error('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
      const workspace = ctx.workspaceRegistry.get(workspaceId as WorkspaceId);
      const subagent = meta.origin === 'subagent';
      const member =
        workspace?.path === meta.cwd &&
        !!workspace &&
        !ctx.workspaceRegistry.archivedSessionIds.includes(id) &&
        (subagent || workspace.sessionIds.includes(id));
      const selected = snapshot?.events.findLast(
        (event) => event.type === 'agent-preset/selected',
      );
      const preset =
        attached && ctx.sessionProjections.stateOf(attached, 'agentPreset');
      return {
        nativeSessionId: meta.id,
        parentNativeSessionId: meta.parentSession ?? null,
        cwd: meta.cwd,
        nativeWorkspaceId: member ? workspace.id : undefined,
        agentPreset:
          typeof preset === 'string'
            ? preset
            : (selected?.data.agentPreset ?? meta.agentPreset),
        ...(agent &&
          freshChildBirths.has(agent.session) && {
            freshChildBirth: true as const,
          }),
        liveAgentPreset: agent
          ? (ctx.agentPresets.composedPreset(agent.ctx) ?? null)
          : undefined,
        started:
          !!attached ||
          snapshot?.events.some(
            (event) =>
              event.type === 'turn/start' || event.type === 'user/message',
          ) === true,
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

export function assertNativeEmployeeAgent(
  ctx: Context,
  agent: Agent,
  binding: Pick<
    DEntryEmployeeSessionBinding,
    'nativeSessionId' | 'cwd' | 'parentNativeSessionId' | 'preset'
  > | null,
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

const freshChildBirths = new WeakSet<object>();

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
    finishesDispatchBinding?(agent: Agent, caller: AbortSignal): boolean;
  },
) {
  const closeChild = ctx.on(
    'agent/created',
    async ({ agent, signal, source }) => {
      const { header } = agent.session;
      if (header.origin !== 'subagent') return;
      const active = signal
        ? AbortSignal.any([input.lifetime, signal])
        : input.lifetime;
      active.throwIfAborted();
      const parent =
        header.parentSession && ctx.agents.get(header.parentSession);
      const subagents = ctx.get('subagents');
      if (!parent || !subagents || !isDirectCreator(ctx, agent, parent))
        throw Error('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
      // RC.4 publishes agent/created before adding the child to the tree.
      // Check the creator's live root now. Execution still requires residency.
      const root = subagents.rootOf(parent);
      if (source === 'startup') freshChildBirths.add(agent.session);
      try {
        const binding = await input.registerChild(parent.id, agent.id, active);
        active.throwIfAborted();
        if (
          !isDirectCreator(ctx, agent, parent) ||
          subagents.rootOf(parent) !== root
        )
          throw Error('PRINCIPAL_EMPLOYEE_SESSION_DENIED');
        assertNativeEmployeeAgent(ctx, agent, binding);
      } finally {
        freshChildBirths.delete(agent.session);
      }
    },
  );
  const closeDispatch = ctx.on(
    'agent/request',
    async ({ agent, signal }, next) => {
      const active = AbortSignal.any([input.lifetime, signal]);
      active.throwIfAborted();
      // The enclosing request hook checks this binding before returning the
      // DSH configuration. Without it the original preflight stays in force.
      if (input.finishesDispatchBinding?.(agent, signal)) return next();
      const binding = await input.readCurrent(agent.id, active);
      active.throwIfAborted();
      assertNativeEmployeeAgent(ctx, agent, binding);
      return next();
    },
  );
  return () => {
    closeDispatch();
    closeChild();
  };
}
