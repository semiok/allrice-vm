import { AsyncLocalStorage } from 'node:async_hooks';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { TeamService } from '@deepseek-ai/dsh-experimental-agent-team';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { createScope } from '@deepseek-ai/dsh-scope';
import { DEntryDelegationToolName } from './account-delegation-wire.js';
import type { z as Zod } from 'zod';

type CordisPlugin = Parameters<Context['plugin']>[0];
type TeamMember = NonNullable<ReturnType<TeamService['tryMembership']>>;

export type AntCollabPreference = Readonly<{
  enabled: boolean;
  revision: number;
}>;

type StoredAntCollabPreference = AntCollabPreference & {
  grantEpoch?: string;
};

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
          grantEpoch: z.uuid().optional(),
        }),
      },
    },
  });
}

type ToolAuthority = Readonly<{
  readGrant(
    rootId: string,
    signal: AbortSignal,
    forExecution?: true,
    firstTimeoutMs?: number,
  ): Promise<string | null | undefined>;
  waitForPreviousGrant?(rootId: string, epoch: string): Promise<void>;
  assertExecution?(
    member: Agent,
    lead: Agent,
    signal: AbortSignal,
    name: string,
    grantEpoch: string,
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

export function isAccountAntCollabTool(name: string) {
  return (
    name === DEntryDelegationToolName || toolNames.some((tool) => tool === name)
  );
}

export type AntCollabStore = {
  get(id: string): StoredAntCollabPreference | undefined;
  reconcile(id: string): Promise<void>;
  compareAndSet(
    id: string,
    expectedRevision: number,
    preference: StoredAntCollabPreference,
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
  grantEpoch: string,
  authority: ToolAuthority,
  relay: AsyncLocalStorage<TeamRelay>,
  isEnabled: () => boolean,
) {
  const team = ctx.agentTeams;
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
    // The native required context asks for identity while a fiber is mounting
    // or retiring. The model boundary checks whether to disclose it.
    membership(agent: Agent) {
      const found = team.tryMembership(agent);
      if (found?.root.id !== rootId) throw unavailable();
      return found;
    },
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
  // isolate() changes service visibility but shares the caller's fiber store.
  // Give the scoped provider its own lifecycle before mounting its consumer.
  let local: Context | undefined;
  const provider = ctx.isolate('agentTeams').plugin({
    name: 'allrice-account-team-scope',
    apply(scope) {
      scope.provide('agentTeams', access);
      local = scope;
    },
  });
  let tools: ReturnType<Context['plugin']> | undefined;
  const ready = Promise.resolve(provider).then(async () => {
    scopeSignal.throwIfAborted();
    if (!local) throw unavailable();
    tools = local.plugin(plugin, {});
    await tools;
    scopeSignal.throwIfAborted();
    for (const agent of ctx.agents.list()) recordInstalled(agent);
  });
  let retirement:
    { removed: Promise<unknown>; joined: Promise<void> } | undefined;
  return {
    ready,
    signal: scopeSignal,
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
        if (!authority.assertExecution) throw unavailable();
        const lease = await authority.assertExecution(
          agent,
          root,
          verified,
          name,
          grantEpoch,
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
      if (retirement) return retirement;
      closing.abort();
      // The stock plugin owns both tool definitions and required prompt
      // context. Remove these registrations before waiting for tool receipts.
      const removed = Promise.resolve(tools?.dispose());
      const joined = removed.then(async () => {
        await Promise.allSettled(work);
        await provider.dispose();
      });
      return (retirement = { removed, joined });
    },
  };
}

type DelegationToolScope = {
  createScope: typeof createScope;
  delegationTool(epoch: string, revision: number): ToolDefinition;
};

function attachDelegationTool(
  ctx: Context,
  mode: DelegationToolScope,
  rootId: string,
  epoch: string,
  revision: number,
  caller: AbortSignal,
  isEnabled: () => boolean,
) {
  const closing = new AbortController();
  const signal = AbortSignal.any([closing.signal, caller]);
  const definition = mode.delegationTool(epoch, revision);
  const definitions = new Map([[definition.name, definition]]);
  let registration:
    { agent: Agent; remove(): void; dispose(): Promise<void> } | undefined;
  const disposals = new Set<Promise<void>>();
  function unmount() {
    const current = registration;
    registration = undefined;
    if (!current) return;
    current.remove();
    const joined = current.dispose();
    disposals.add(joined);
    void joined.then(
      () => disposals.delete(joined),
      () => {},
    );
  }
  function register(agent: Agent) {
    if (
      agent.id !== rootId ||
      agent.session.header.parentSession !== undefined ||
      signal.aborted ||
      registration?.agent === agent
    )
      return;
    unmount();
    const scope = mode.createScope(ctx, agent);
    registration = {
      agent,
      remove: scope.ctx.tools.register(definition),
      dispose: () => scope.dispose(),
    };
  }
  const stopCreate = ctx.on('agent/created', async ({ agent }) => {
    register(agent);
    return undefined;
  });
  const stopDispose = ctx.on('agent/disposed', ({ agent }) => {
    if (registration?.agent === agent) unmount();
  });
  const agent = ctx.agents.get(rootId as SessionId);
  if (agent) register(agent);
  function available(agent: Agent) {
    return !signal.aborted && isEnabled() && registration?.agent === agent;
  }
  const work = new Set<Promise<unknown>>();
  return {
    ready: Promise.resolve(),
    signal,
    definitions: (agent: Agent) => (available(agent) ? definitions : undefined),
    async execute<T>(
      agent: Agent,
      _name: string,
      caller: AbortSignal,
      run: (active: AbortSignal) => Promise<T>,
    ) {
      if (!available(agent)) throw unavailable();
      const active = AbortSignal.any([signal, caller]);
      active.throwIfAborted();
      const task = run(active);
      work.add(task);
      try {
        return await task;
      } finally {
        work.delete(task);
      }
    },
    close() {
      closing.abort();
      stopCreate();
      stopDispose();
      unmount();
      return {
        removed: Promise.resolve(),
        joined: Promise.allSettled([...work, ...disposals]).then(() => {}),
      };
    },
  };
}

export function createAccountAntCollab(
  ctx: Context,
  plugin: CordisPlugin | DelegationToolScope,
  store: AntCollabStore,
  authority: ToolAuthority,
) {
  const closing = new AbortController();
  const active = {
    ...authority,
    signal: AbortSignal.any([authority.signal, closing.signal]),
  };
  const relay = new AsyncLocalStorage<TeamRelay>();
  const delegation =
    plugin && typeof plugin === 'object' && 'delegationTool' in plugin
      ? plugin
      : undefined;
  const rootOf = (agent: Agent) =>
    delegation
      ? agent.session.header.parentSession === undefined
        ? agent
        : undefined
      : ctx.agentTeams.tryMembership(agent)?.root;
  type Mount = {
    epoch: string;
    scope:
      | ReturnType<typeof attachAntTools>
      | ReturnType<typeof attachDelegationTool>;
  };
  const mounted = new Map<string, Mount>();
  const draining = new Map<string, ReturnType<Mount['scope']['close']>>();
  const pending = new Map<string, Promise<unknown>>();
  const unknown = new Set<string>();
  const retries = new Set<string>();
  function preference(rootId: string): StoredAntCollabPreference {
    if (unknown.has(rootId)) throw unavailable();
    return store.get(rootId) ?? defaultPreference;
  }

  function read(
    rootId: string,
    requiredEpoch?: string,
    storedOnly = false,
  ): AntCollabPreference {
    const stored = preference(rootId);
    return {
      enabled:
        stored.enabled &&
        stored.grantEpoch !== undefined &&
        (requiredEpoch === undefined || stored.grantEpoch === requiredEpoch) &&
        (storedOnly || mounted.get(rootId)?.epoch === stored.grantEpoch),
      revision: stored.revision,
    };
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

  function retire(rootId: string, owner: Mount) {
    if (mounted.get(rootId) !== owner) return;
    mounted.delete(rootId);
    // Stop authorizing immediately, including when a running tool notices the
    // revocation itself. Wait for native disposal before any later mount.
    const retirement = owner.scope.close();
    draining.set(rootId, retirement);
    void retirement.joined.then(
      () => {
        if (draining.get(rootId) === retirement) draining.delete(rootId);
      },
      () => {},
    );
    return retirement;
  }

  async function mount(rootId: string, epoch: string, signal: AbortSignal) {
    await draining.get(rootId)?.joined;
    await active.waitForPreviousGrant?.(rootId, epoch);
    signal.throwIfAborted();
    if ((await active.readGrant(rootId, signal)) !== epoch) throw unavailable();
    signal.throwIfAborted();
    const isEnabled = () => !unknown.has(rootId) && read(rootId).enabled;
    const scope = delegation
      ? attachDelegationTool(
          ctx,
          delegation,
          rootId,
          epoch,
          preference(rootId).revision,
          active.signal,
          isEnabled,
        )
      : attachAntTools(
          ctx,
          plugin as CordisPlugin,
          rootId,
          epoch,
          active,
          relay,
          isEnabled,
        );
    try {
      await scope.ready;
      signal.throwIfAborted();
      const owner = { scope, epoch };
      mounted.set(rootId, owner);
      return owner;
    } catch (error) {
      await scope.close().joined;
      throw error;
    }
  }

  async function presentGrant(
    rootId: string,
    signal: AbortSignal,
    forExecution?: true,
    firstTimeoutMs?: number,
  ) {
    try {
      return await active.readGrant(
        rootId,
        signal,
        forExecution,
        firstTimeoutMs,
      );
    } catch {
      // An unavailable read grants nothing. Keep its distinction from a
      // confirmed deletion so the next request can recheck the same opt-in.
      return undefined;
    }
  }

  async function restore(rootId: string, caller = active.signal) {
    return serialize(rootId, async () => {
      const signal = AbortSignal.any([active.signal, caller]);
      signal.throwIfAborted();
      if (unknown.has(rootId)) {
        await store.reconcile(rootId);
        signal.throwIfAborted();
        unknown.delete(rootId);
      }
      const stored = preference(rootId);
      if (!stored.enabled || !stored.grantEpoch) {
        retries.delete(rootId);
        return;
      }
      const grant = await presentGrant(rootId, signal);
      signal.throwIfAborted();
      const owner = mounted.get(rootId);
      if (grant === undefined) {
        if (!owner) retries.add(rootId);
        return;
      }
      retries.delete(rootId);
      if (grant !== stored.grantEpoch) {
        if (owner) await retire(rootId, owner)?.removed;
      } else if (!owner) {
        retries.add(rootId);
        await mount(rootId, grant, signal);
        retries.delete(rootId);
      }
    });
  }

  async function set(
    rootId: string,
    wanted: AntCollabPreference,
    permittedEpoch: string,
    caller: AbortSignal = active.signal,
  ) {
    return serialize(rootId, async () => {
      const signal = AbortSignal.any([active.signal, caller]);
      signal.throwIfAborted();
      const current = preference(rootId);
      if (current.revision !== wanted.revision) throw unavailable();
      const grant = await presentGrant(rootId, signal);
      signal.throwIfAborted();
      let owner = mounted.get(rootId);
      if (owner && grant !== undefined && owner.epoch !== grant) {
        retire(rootId, owner);
        owner = undefined;
      }
      if (!grant || grant !== permittedEpoch) throw unavailable();
      const enabled = current.enabled && current.grantEpoch === grant;
      if (enabled === wanted.enabled) {
        if (wanted.enabled && !owner) await mount(rootId, grant, signal);
        retries.delete(rootId);
        return read(rootId);
      }

      const next = {
        enabled: wanted.enabled,
        revision: current.revision + 1,
        ...(wanted.enabled && { grantEpoch: grant }),
      };
      try {
        signal.throwIfAborted();
        await store.compareAndSet(rootId, current.revision, next);
      } catch (error) {
        // A backend can fail after replacing the record. Fence both directions
        // until a fresh native-domain read and durable acknowledgement.
        unknown.add(rootId);
        if (owner) await retire(rootId, owner)?.joined;
        throw error;
      }
      if (next.enabled && !owner) await mount(rootId, grant, signal);
      if (!next.enabled && owner) await retire(rootId, owner)?.joined;
      signal.throwIfAborted();
      retries.delete(rootId);
      return read(rootId);
    });
  }

  function mountedFor(agent: Agent) {
    if (!mounted.size) return;
    const root = rootOf(agent);
    return root && mounted.get(root.id);
  }

  function mountGrant(agent: Agent) {
    const owner = mountedFor(agent);
    const definitions = owner?.scope.definitions(agent);
    return owner && definitions?.size
      ? { epoch: owner.epoch, signal: owner.scope.signal, definitions }
      : undefined;
  }
  function definitions(agent: Agent) {
    return mountedFor(agent)?.scope.definitions(agent);
  }

  async function liveGrant(
    agent: Agent,
    caller: AbortSignal,
    firstTimeoutMs?: number,
  ) {
    if (!mounted.size && !draining.size) return;
    const root = rootOf(agent);
    if (!root) return;
    const owner = mounted.get(root.id);
    if (owner) {
      const signal = AbortSignal.any([caller, active.signal]);
      const grant = await presentGrant(root.id, signal, true, firstTimeoutMs);
      signal.throwIfAborted();
      if (grant === undefined) return;
      if (grant !== owner.epoch) retire(root.id, owner);
      else if (mounted.get(root.id) === owner) {
        const definitions = owner.scope.definitions(agent);
        if (definitions?.size)
          return { epoch: grant, definitions, signal: owner.scope.signal };
      }
    }
    await draining.get(root.id)?.removed;
  }

  return {
    read,
    set,
    restore,
    liveGrant,
    async restoreAfterReadFailure(agent: Agent, signal: AbortSignal) {
      if (!retries.size) return false;
      const root = rootOf(agent);
      if (!root || !retries.has(root.id)) return false;
      if (mounted.has(root.id)) {
        retries.delete(root.id);
        return false;
      }
      try {
        await restore(root.id, signal);
        return definitions(agent) !== undefined;
      } catch {
        signal.throwIfAborted();
        return false;
      }
    },
    async liveDefinitions(
      agent: Agent,
      caller: AbortSignal,
      firstTimeoutMs?: number,
    ) {
      return (await liveGrant(agent, caller, firstTimeoutMs))?.definitions;
    },
    isRelay(sender: string, recipient: string) {
      const proof = relay.getStore();
      return (
        proof?.sender === sender &&
        proof.recipient === recipient &&
        !proof.closed &&
        !proof.signal.aborted
      );
    },
    mountGrant,
    mountSignal(agent: Agent) {
      return mountedFor(agent)?.scope.signal;
    },
    definitions,
    definition(agent: Agent, name: string) {
      return isAccountAntCollabTool(name)
        ? definitions(agent)?.get(name)
        : undefined;
    },
    async executeTool<T>(
      agent: Agent,
      name: string,
      signal: AbortSignal,
      run: (active: AbortSignal) => Promise<T>,
    ) {
      const rootId = rootOf(agent)?.id;
      const scope = rootId ? mounted.get(rootId)?.scope : undefined;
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
      await Promise.all([
        ...owned.map(({ scope }) => scope.close().joined),
        ...[...draining.values()].map(({ joined }) => joined),
      ]);
    },
  };
}
