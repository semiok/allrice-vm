import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { TeamService } from '@deepseek-ai/dsh-experimental-agent-team';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';

type CordisPlugin = Parameters<Context['plugin']>[0];
type TeamMember = NonNullable<ReturnType<TeamService['tryMembership']>>;

export type AntCollabPreference = Readonly<{
  enabled: boolean;
  revision: number;
}>;

type ToolAuthority = Readonly<{
  assertExecution(
    member: Agent,
    lead: Agent,
    signal: AbortSignal,
  ): Promise<void>;
  signal: AbortSignal;
}>;

const defaultPreference = Object.freeze({ enabled: false, revision: 0 });
const operationNames = [
  'listMembers',
  'createTask',
  'getTask',
  'listTasks',
  'updateTask',
  'interrupt',
] as const;
const toolNames = [
  'spawn_teammate',
  'send_message',
  'list_agents',
  'interrupt_agent',
  'wait_agent',
  'team_task_create',
  'team_task_get',
  'team_task_list',
  'team_task_update',
] as const;

function unavailable() {
  return Error('D_ENTRY_ACCOUNT_ANT_COLLAB_UNAVAILABLE');
}

export type AntCollabStore = {
  get(id: string): AntCollabPreference | undefined;
  compareAndSet(
    id: string,
    expectedRevision: number,
    preference: AntCollabPreference,
  ): Promise<void>;
};

/**
 * Mount the stock Team tool plugin in a Cordis service scope. The global Team
 * service still owns the roster, the journals and every continuation. Keep
 * ordinary agent definitions and the native subagent UI outside this scope.
 */
function attachAntTools(
  ctx: Context,
  plugin: CordisPlugin,
  rootId: string,
  authority: ToolAuthority,
  isEnabled: () => boolean,
) {
  const team = ctx.agentTeams;
  const local = ctx.isolate('agentTeams');
  const closing = new AbortController();
  const scopeSignal = AbortSignal.any([closing.signal, authority.signal]);
  function member(agent: Agent): TeamMember | undefined {
    if (scopeSignal.aborted) return;
    const owned = team.tryMembership(agent);
    return owned?.root.id === rootId ? owned : undefined;
  }
  function requireMember(agent: Agent) {
    const found = isEnabled() ? member(agent) : undefined;
    if (!found) throw unavailable();
    return found;
  }
  // A plain scoped service face avoids resolving the native Cordis service's
  // context-tracked proxy back to the global Team service.
  const work = new Set<Promise<unknown>>();
  async function dispatch<T>(call: () => Promise<T>) {
    const task = call();
    work.add(task);
    try {
      return await task;
    } finally {
      work.delete(task);
    }
  }
  const access = {
    tryMembership: member,
    membership: requireMember,
    ...Object.fromEntries(
      operationNames.map((name) => [
        name,
        (agent: Agent, ...args: unknown[]) => {
          requireMember(agent);
          const value: unknown = Reflect.apply(team[name], team, [
            agent,
            ...args,
          ]);
          return value instanceof Promise ? dispatch(() => value) : value;
        },
      ]),
    ),
    waitForChange(agent: Agent, timeoutMs: number, caller: AbortSignal) {
      requireMember(agent);
      const signal = AbortSignal.any([scopeSignal, caller]);
      signal.throwIfAborted();
      return dispatch(() => team.waitForChange(agent, timeoutMs, signal));
    },
    async spawnTeammate(
      agent: Agent,
      request: Parameters<TeamService['spawnTeammate']>[1],
    ) {
      requireMember(agent);
      const signal = AbortSignal.any([scopeSignal, request.signal]);
      if (request.context !== 'fresh') throw unavailable();
      signal.throwIfAborted();
      return dispatch(() => team.spawnTeammate(agent, { ...request, signal }));
    },
    async sendMessage(
      agent: Agent,
      request: Parameters<TeamService['sendMessage']>[1],
    ) {
      requireMember(agent);
      const signal = AbortSignal.any([scopeSignal, request.signal]);
      signal.throwIfAborted();
      return dispatch(() => team.sendMessage(agent, { ...request, signal }));
    },
  };
  type Definitions = Map<string, ToolDefinition>;
  const preceding = new WeakMap<Agent, Definitions>();
  const definitions = new WeakMap<Agent, Definitions>();
  function collect(agent: Agent) {
    const current: Definitions = new Map();
    for (const name of toolNames) {
      const definition = ctx.tools.get(name, agent);
      if (definition) current.set(name, definition);
    }
    return current;
  }
  function before(agent: Agent) {
    if (member(agent)) preceding.set(agent, collect(agent));
  }
  function after(agent: Agent) {
    const old = preceding.get(agent);
    if (!old) return;
    const installed = collect(agent);
    for (const [name, definition] of installed) {
      if (old.get(name) === definition) installed.delete(name);
    }
    definitions.set(agent, installed);
  }
  // The released plugin's agent/created listener runs between these observers.
  const stopBefore = ctx.on('agent/created', ({ agent }) => {
    before(agent);
    return undefined;
  });
  for (const agent of ctx.agents.list()) before(agent);
  const unprovide = local.provide('agentTeams', access);
  const fiber = local.plugin(plugin, {});
  const ready = Promise.resolve(fiber).then(() => {
    for (const agent of ctx.agents.list()) after(agent);
  });
  const stopAfter = ctx.on('agent/created', async ({ agent }) => {
    await ready;
    after(agent);
  });
  let joined: Promise<void> | undefined;
  return {
    ready,
    definition(agent: Agent, name: string) {
      if (!member(agent) || !isEnabled()) return;
      return definitions.get(agent)?.get(name);
    },
    async assertExecution(agent: Agent, signal: AbortSignal) {
      const { root } = requireMember(agent);
      const verified = AbortSignal.any([scopeSignal, signal]);
      await authority.assertExecution(agent, root, verified);
      verified.throwIfAborted();
      requireMember(agent);
    },
    close() {
      closing.abort();
      return (joined ??= (async () => {
        stopBefore();
        stopAfter();
        await Promise.allSettled(work);
        await fiber.dispose();
        await unprovide();
      })());
    },
  };
}

export function createAccountAntCollab(
  ctx: Context,
  plugin: CordisPlugin,
  store: AntCollabStore,
  authority: ToolAuthority,
) {
  const closing = new AbortController();
  const active = {
    ...authority,
    signal: AbortSignal.any([authority.signal, closing.signal]),
  };
  const mounted = new Map<string, ReturnType<typeof attachAntTools>>();
  const pending = new Map<string, Promise<unknown>>();
  const read = (rootId: string) => store.get(rootId) ?? defaultPreference;

  async function serialize<T>(rootId: string, apply: () => Promise<T>) {
    const previous = pending.get(rootId);
    const current = Promise.resolve(previous)
      .catch(() => {})
      .then(apply);
    pending.set(rootId, current);
    try {
      return await current;
    } finally {
      if (pending.get(rootId) === current) pending.delete(rootId);
    }
  }

  async function mount(rootId: string) {
    active.signal.throwIfAborted();
    const scope = attachAntTools(
      ctx,
      plugin,
      rootId,
      active,
      () => read(rootId).enabled,
    );
    try {
      await scope.ready;
      active.signal.throwIfAborted();
      mounted.set(rootId, scope);
    } catch (error) {
      await scope.close();
      throw error;
    }
    return scope;
  }

  async function restore(rootId: string) {
    return serialize(rootId, async () => {
      if (read(rootId).enabled && !mounted.has(rootId)) await mount(rootId);
    });
  }

  async function set(
    rootId: string,
    wanted: AntCollabPreference,
    caller: AbortSignal = active.signal,
  ) {
    return serialize(rootId, async () => {
      active.signal.throwIfAborted();
      caller.throwIfAborted();
      const current = read(rootId);
      if (current.revision !== wanted.revision) throw unavailable();
      if (current.enabled === wanted.enabled) return current;
      const next = { enabled: wanted.enabled, revision: current.revision + 1 };
      const scope = wanted.enabled ? await mount(rootId) : mounted.get(rootId);
      try {
        caller.throwIfAborted();
        await store.compareAndSet(rootId, current.revision, next);
      } catch (error) {
        if (wanted.enabled && scope) {
          mounted.delete(rootId);
          await scope.close();
        }
        throw error;
      }
      if (!next.enabled && scope) {
        mounted.delete(rootId);
        await scope.close();
      }
      active.signal.throwIfAborted();
      return next;
    });
  }

  return {
    read,
    set,
    restore,
    definition(agent: Agent, name: string) {
      const rootId = ctx.agentTeams.tryMembership(agent)?.root.id;
      return rootId ? mounted.get(rootId)?.definition(agent, name) : undefined;
    },
    async assertToolExecution(agent: Agent, name: string, signal: AbortSignal) {
      const rootId = ctx.agentTeams.tryMembership(agent)?.root.id;
      const scope = rootId ? mounted.get(rootId) : undefined;
      const definition = scope?.definition(agent, name);
      if (!scope || !definition || ctx.tools.get(name, agent) !== definition)
        throw unavailable();
      await scope.assertExecution(agent, signal);
      if (
        scope.definition(agent, name) !== definition ||
        ctx.tools.get(name, agent) !== definition
      )
        throw unavailable();
    },
    async close() {
      closing.abort();
      await Promise.allSettled([...pending.values()]);
      const owned = [...mounted.values()];
      mounted.clear();
      await Promise.all(owned.map((scope) => scope.close()));
    },
  };
}
