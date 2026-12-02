import { AsyncLocalStorage } from 'node:async_hooks';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { TeamService } from '@deepseek-ai/dsh-experimental-agent-team';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { z as Zod } from 'zod';

type CordisPlugin = Parameters<Context['plugin']>[0];
type TeamMember = NonNullable<ReturnType<TeamService['tryMembership']>>;

export type AntCollabPreference = Readonly<{
  enabled: boolean;
  revision: number;
}>;

export function openAccountAntCollabPreferences(
  ctx: Pick<Context, 'storageDomain'>,
  z: typeof Zod,
) {
  return ctx.storageDomain.open({
    name: 'allrice_ant_collab',
    version: 1,
    tables: {
      sessions: {
        valueSchema: z.strictObject({
          enabled: z.boolean(),
          revision: z.int().nonnegative(),
        }),
      },
    },
  });
}

type ToolAuthority = Readonly<{
  assertExecution(
    member: Agent,
    lead: Agent,
    signal: AbortSignal,
    name: string,
  ): Promise<{ signal: AbortSignal; finish(): Promise<void> }>;
  signal: AbortSignal;
}>;

type TeamRelay = {
  sender: string;
  recipient: string;
  signal: AbortSignal;
  closed: boolean;
};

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
  reconcile(id: string): Promise<void>;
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
  relay: AsyncLocalStorage<TeamRelay>,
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
    tryMembership: observeInstall,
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
      const recipient = team
        .listMembers(agent)
        .find(({ name }) => name === request.target.trim());
      if (!recipient) throw unavailable();
      const proof = {
        sender: agent.id,
        recipient: recipient.id,
        signal,
        closed: false,
      };
      return dispatch(() =>
        relay.run(proof, async () => {
          try {
            return await team.sendMessage(agent, { ...request, signal });
          } finally {
            proof.closed = true;
          }
        }),
      );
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
  function recordInstalled(agent: Agent) {
    const old = preceding.get(agent);
    if (!old || definitions.has(agent) || scopeSignal.aborted) return;
    const installed = collect(agent);
    for (const [name, definition] of installed) {
      if (old.get(name) === definition) installed.delete(name);
    }
    definitions.set(agent, installed);
  }
  function observeInstall(agent: Agent) {
    const found = member(agent);
    // The released tool plugin asks this exact scoped service just before it
    // registers the agent's tools synchronously, including on agent/created.
    if (found && !preceding.has(agent)) {
      preceding.set(agent, collect(agent));
      queueMicrotask(() => recordInstalled(agent));
    }
    return found;
  }
  const unprovide = local.provide('agentTeams', access);
  const fiber = local.plugin(plugin, {});
  const ready = Promise.resolve(fiber).then(() => {
    for (const agent of ctx.agents.list()) recordInstalled(agent);
  });
  let joined: Promise<void> | undefined;
  return {
    ready,
    definitions(agent: Agent): ReadonlyMap<string, ToolDefinition> | undefined {
      // The synchronous caller selected this mount from native membership.
      return !scopeSignal.aborted && isEnabled()
        ? definitions.get(agent)
        : undefined;
    },
    execute<T>(
      agent: Agent,
      name: string,
      signal: AbortSignal,
      run: (active: AbortSignal) => Promise<T>,
    ) {
      const { root } = requireMember(agent);
      const verified = AbortSignal.any([scopeSignal, signal]);
      return dispatch(async () => {
        const lease = await authority.assertExecution(
          agent,
          root,
          verified,
          name,
        );
        try {
          lease.signal.throwIfAborted();
          requireMember(agent);
          return await run(lease.signal);
        } finally {
          await lease.finish();
        }
      });
    },
    close() {
      closing.abort();
      return (joined ??= (async () => {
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
  const relay = new AsyncLocalStorage<TeamRelay>();
  const mounted = new Map<string, ReturnType<typeof attachAntTools>>();
  const pending = new Map<string, Promise<unknown>>();
  const unknown = new Set<string>();
  function read(rootId: string) {
    if (unknown.has(rootId)) throw unavailable();
    return store.get(rootId) ?? defaultPreference;
  }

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
      relay,
      () => !unknown.has(rootId) && read(rootId).enabled,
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
      if (unknown.has(rootId)) {
        await store.reconcile(rootId);
        active.signal.throwIfAborted();
        unknown.delete(rootId);
      }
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
      if (caller.aborted) {
        if (wanted.enabled && scope) {
          mounted.delete(rootId);
          await scope.close();
        }
        caller.throwIfAborted();
      }
      try {
        await store.compareAndSet(rootId, current.revision, next);
      } catch (error) {
        // A backend can fail after replacing the record. Fence both directions
        // until a fresh native-domain read and durable acknowledgement.
        unknown.add(rootId);
        mounted.delete(rootId);
        await scope?.close();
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

  function definitions(agent: Agent) {
    if (!mounted.size) return;
    const rootId = ctx.agentTeams.tryMembership(agent)?.root.id;
    return rootId ? mounted.get(rootId)?.definitions(agent) : undefined;
  }

  return {
    read,
    set,
    restore,
    isRelay(sender: string, recipient: string) {
      const proof = relay.getStore();
      return (
        proof?.sender === sender &&
        proof.recipient === recipient &&
        !proof.closed &&
        !proof.signal.aborted
      );
    },
    definitions,
    definition(agent: Agent, name: string) {
      return toolNames.some((tool) => tool === name)
        ? definitions(agent)?.get(name)
        : undefined;
    },
    async executeTool<T>(
      agent: Agent,
      name: string,
      signal: AbortSignal,
      run: (active: AbortSignal) => Promise<T>,
    ) {
      const rootId = ctx.agentTeams.tryMembership(agent)?.root.id;
      const scope = rootId ? mounted.get(rootId) : undefined;
      const definition = scope?.definitions(agent)?.get(name);
      if (!scope || !definition || ctx.tools.get(name, agent) !== definition)
        throw unavailable();
      return scope.execute(agent, name, signal, (active) => {
        if (
          scope.definitions(agent)?.get(name) !== definition ||
          ctx.tools.get(name, agent) !== definition
        )
          throw unavailable();
        return run(active);
      });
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
