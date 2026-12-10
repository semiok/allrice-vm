import { AsyncLocalStorage } from 'node:async_hooks';
import { addAbortListener } from 'node:events';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { TeamService } from '@deepseek-ai/dsh-experimental-agent-team';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { createScope } from '@deepseek-ai/dsh-scope';
import { DEntryDelegationToolName } from './account-delegation-wire.js';
import { matchesTeamReturnPreference } from './account-capabilities/native-proof.js';
import type { z as Zod } from 'zod';

type CordisPlugin = Parameters<Context['plugin']>[0];
type TeamMember = NonNullable<ReturnType<TeamService['tryMembership']>>;

export type AntCollabPreference = Readonly<{
  enabled: boolean;
  revision: number;
}>;
type EmployeePreference = AntCollabPreference & {
  nativeWorkspaceId: string;
  imported?: true;
};

export function openAccountAntCollabPreferences(
  ctx: Pick<Context, 'storageDomain'>,
  z: typeof Zod,
) {
  const preference = z.object({
    enabled: z.boolean(),
    revision: z.int().nonnegative(),
  });
  return ctx.storageDomain.open({
    name: 'allrice_ant_collab',
    version: 1,
    tables: {
      sessions: {
        valueSchema: preference.strict().extend({
          grantEpoch: z.uuid().optional(),
        }),
      },
      employees: {
        valueSchema: preference.strict().extend({
          nativeWorkspaceId: z.string().min(1).max(256),
          imported: z.literal(true).optional(),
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
  get(epoch: string): AntCollabPreference | undefined;
  hasEnabled(rootId: string, exceptEpoch?: string): boolean;
  available(): boolean;
  ensureAvailable(): Promise<void>;
  isUnconfirmed(epoch: string): boolean;
  legacyRevision?(rootId: string, epoch: string): number | undefined;
  reconcile(epoch: string): Promise<void>;
  compareAndSet(
    rootId: string,
    epoch: string,
    expectedRevision: number,
    preference: AntCollabPreference,
  ): Promise<void>;
};

export function createAccountAntCollabPreferenceStore(
  ctx: Pick<Context, 'agents' | 'storageDomain' | 'workspaceRegistry'>,
  z: typeof Zod,
) {
  const open = () => openAccountAntCollabPreferences(ctx, z);
  type Domain = Awaited<ReturnType<typeof open>>;
  const confirmed = new Map<string, EmployeePreference>();
  const unconfirmed = new Map<string, string>();
  const legacyPreferences = new Map<
    string,
    AntCollabPreference & { grantEpoch?: string }
  >();
  let initial: AntCollabPreference | undefined;
  let domain: Domain | undefined;
  let requiresReadback = false;
  let writes = Promise.resolve();
  function update(write: () => Promise<void>) {
    const result = writes.then(write);
    writes = result.catch(() => {});
    return result;
  }

  async function importLegacy(opened: Domain) {
    const legacy = opened.table('sessions');
    const employees = opened.table('employees');
    const legacyRows = [...legacy.entries()];
    // Legacy OFF rows lack an epoch. Reserve all previously issued revisions
    // for unimported grants so an OFF followed by ON cannot revive old receipts.
    const baseline = {
      enabled: false,
      revision: legacyRows.reduce(
        (max, [, { revision }]) => Math.max(max, revision),
        0,
      ),
    };
    // The Host issues one unique grant epoch for a specific employee. Legacy
    // enabled rows carry that epoch. Disabled rows have no epoch, so use the
    // native employee workspace's root membership to find conflicting choices.
    // Session revisions cannot order changes made in different conversations.
    if (legacyRows.length) {
      const imported = new Map<string, EmployeePreference>();
      for (const workspace of ctx.workspaceRegistry.list()) {
        const rows = workspace.sessionIds
          .map((id) => legacy.get(id))
          .filter((row) => row !== undefined);
        const epochs = new Set(
          rows.flatMap((row) =>
            row.enabled && row.grantEpoch ? [row.grantEpoch] : [],
          ),
        );
        for (const epoch of epochs) {
          if (employees.get(epoch)) continue;
          const current = rows.filter(
            (row) =>
              row.grantEpoch === epoch || (!row.enabled && !row.grantEpoch),
          );
          const singleWorkspace = !imported.has(epoch);
          imported.set(epoch, {
            enabled: singleWorkspace && current.every((row) => row.enabled),
            revision: baseline.revision + 1,
            nativeWorkspaceId: workspace.id,
            ...(singleWorkspace && { imported: true }),
          });
        }
      }
      for (const [epoch, preference] of imported)
        await employees.put(epoch, preference);
    }

    for (const [epoch, preference] of employees.entries())
      confirmed.set(epoch, preference);
    for (const [id, preference] of legacyRows)
      legacyPreferences.set(id, preference);
    return baseline;
  }

  async function currentDomain() {
    if (domain && !requiresReadback) return domain;
    await domain?.close();
    domain = undefined;
    const reopened = await open();
    try {
      if (!initial) initial = await importLegacy(reopened);
      const stored = reopened.table('employees');
      if ([...confirmed.keys()].some((epoch) => !stored.get(epoch))) {
        // An acknowledged record cannot disappear during ordinary readback.
        throw unavailable();
      }
      domain = reopened;
      requiresReadback = false;
      return reopened;
    } catch (error) {
      await reopened.close();
      throw error;
    }
  }

  async function put(
    opened: Domain,
    epoch: string,
    preference: EmployeePreference,
  ) {
    try {
      await opened.table('employees').put(epoch, preference);
    } catch (error) {
      // rc.2 can fail after replacing the shared JSON file and roll back only
      // its in-memory image. No queued write may use that handle again.
      requiresReadback = true;
      unconfirmed.set(epoch, preference.nativeWorkspaceId);
      throw error;
    }
    confirmed.set(epoch, preference);
    unconfirmed.delete(epoch);
  }

  function workspaceFor(id: string) {
    // Workspace metadata selects candidates for restoration. Only the Host's
    // exact root grant (rechecked at mount) can authorize an actual tool.
    const root = id as SessionId;
    const cwd = ctx.agents.get(root)?.session.header.cwd;
    return ctx.workspaceRegistry
      .list()
      .find((workspace) =>
        cwd ? workspace.path === cwd : workspace.sessionIds.includes(root),
      );
  }

  return {
    available: () => initial !== undefined,
    get: (epoch) =>
      unconfirmed.has(epoch) ? undefined : (confirmed.get(epoch) ?? initial),
    isUnconfirmed: (epoch) => unconfirmed.has(epoch),
    legacyRevision(rootId, epoch) {
      const current = confirmed.get(epoch);
      const legacy = legacyPreferences.get(rootId);
      if (
        !unconfirmed.has(epoch) &&
        current?.imported &&
        legacy?.enabled &&
        legacy.grantEpoch === epoch &&
        workspaceFor(rootId)?.id === current.nativeWorkspaceId
      )
        return legacy.revision;
    },
    hasEnabled(rootId, exceptEpoch?: string) {
      // When startup storage is transiently unavailable, the next caller can
      // retry opening it without restarting the Workbench.
      if (!initial) return true;
      const candidates = [...confirmed].filter(
        ([epoch, row]) => row.enabled && epoch !== exceptEpoch,
      );
      if (!candidates.length && !unconfirmed.size) return false;
      const id = workspaceFor(rootId)?.id;
      return (
        id !== undefined &&
        (candidates.some(([, row]) => row.nativeWorkspaceId === id) ||
          [...unconfirmed.values()].includes(id))
      );
    },
    async ensureAvailable() {
      if (domain && !requiresReadback) return;
      await update(async () => {
        await currentDomain();
      });
    },
    compareAndSet: (rootId, epoch, expected, preference) =>
      update(async () => {
        const opened = await currentDomain();
        if (
          unconfirmed.has(epoch) ||
          (confirmed.get(epoch)?.revision ?? initial?.revision) !== expected
        )
          throw Error('ANT_COLLAB_REVISION_CHANGED');
        const workspace = workspaceFor(rootId);
        if (!workspace) throw unavailable();
        await put(opened, epoch, {
          ...preference,
          nativeWorkspaceId: workspace.id,
        });
      }),
    reconcile: (epoch) =>
      update(async () => {
        const opened = await currentDomain();
        const preference = opened.table('employees').get(epoch);
        if (preference) await put(opened, epoch, preference);
        else unconfirmed.delete(epoch);
      }),
    close: () => update(async () => domain?.close()),
  } satisfies AntCollabStore & { close(): Promise<void> };
}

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
  store: AntCollabStore | undefined,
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
  const draining = new Map<
    string,
    ReturnType<Mount['scope']['close']> & { epoch: string }
  >();
  const pending = new Map<string, Promise<unknown>>();
  const unknown = new Set<string>();
  const saving = new Set<string>();
  const writers = new Map<
    string,
    { count: number; done: Promise<void>; finish(): void }
  >();
  function isUnknown(epoch: string) {
    return unknown.has(epoch) || store?.isUnconfirmed(epoch);
  }
  function preference(epoch: string): AntCollabPreference {
    if (isUnknown(epoch)) throw unavailable();
    return store?.get(epoch) ?? defaultPreference;
  }

  function read(
    rootId: string,
    requiredEpoch?: string,
    storedOnly = false,
  ): AntCollabPreference {
    const owner = mounted.get(rootId);
    const epoch = requiredEpoch ?? owner?.epoch;
    const stored = epoch ? preference(epoch) : defaultPreference;
    return {
      enabled: stored.enabled && (storedOnly || owner?.epoch === epoch),
      revision: stored.revision,
    };
  }

  function returnPreference(rootId: string, epoch: string) {
    const current = read(rootId, epoch, true);
    const legacyRevision = store?.legacyRevision?.(rootId, epoch);
    return {
      ...current,
      ...(legacyRevision !== undefined && { legacyRevision }),
    };
  }

  function checkReadyReturnPreference(
    rootId: string,
    epoch: string,
    signal: AbortSignal,
  ) {
    AbortSignal.any([active.signal, signal]).throwIfAborted();
    if (!store?.available() || isUnknown(epoch) || saving.has(epoch))
      return null;
    return returnPreference(rootId, epoch);
  }

  function pinWritePreference(
    rootId: string,
    epoch: string,
    revision: number,
    legacy: boolean,
  ) {
    const preference = checkReadyReturnPreference(rootId, epoch, active.signal);
    if (preference === null) return null;
    if (
      legacy
        ? !matchesTeamReturnPreference(preference, revision)
        : !preference.enabled || preference.revision !== revision
    )
      return false;
    let entry = writers.get(epoch);
    if (!entry) {
      let finish!: () => void;
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      entry = { count: 0, done, finish };
      writers.set(epoch, entry);
    }
    const held = entry;
    held.count++;
    return () => {
      if (--held.count !== 0) return;
      writers.delete(epoch);
      held.finish();
    };
  }

  async function readReturnPreference(
    rootId: string,
    epoch: string,
    signal: AbortSignal,
  ) {
    const checking = AbortSignal.any([active.signal, signal]);
    checking.throwIfAborted();
    if (!store) throw unavailable();
    if (!store.available()) await store.ensureAvailable();
    if (isUnknown(epoch))
      await serialize(`grant:${epoch}`, () => reconcile(epoch, checking));
    checking.throwIfAborted();
    // The control socket can close while the durable put is still running.
    // Report an unavailable receipt until the previous value is settled.
    if (saving.has(epoch)) throw unavailable();
    // A conservative OFF import may still have a previously authorized
    // return on one old root. Writes and new tools read only the employee row.
    return returnPreference(rootId, epoch);
  }

  async function serialize<T>(key: string, apply: () => Promise<T>) {
    const previous = pending.get(key);
    const current = Promise.resolve(previous)
      .catch(() => {})
      .then(apply);
    pending.set(key, current);
    try {
      return await current;
    } finally {
      if (pending.get(key) === current) pending.delete(key);
    }
  }

  async function reconcile(epoch: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (store && isUnknown(epoch)) {
      await store.reconcile(epoch);
      unknown.delete(epoch);
    }
    signal.throwIfAborted();
  }

  function retire(rootId: string, owner: Mount) {
    if (mounted.get(rootId) !== owner) return;
    mounted.delete(rootId);
    // Stop authorizing immediately, including when a running tool notices the
    // revocation itself. Wait for native disposal before any later mount.
    const retirement = { ...owner.scope.close(), epoch: owner.epoch };
    draining.set(rootId, retirement);
    void retirement.joined.then(
      () => {
        if (draining.get(rootId) === retirement) draining.delete(rootId);
      },
      () => {},
    );
    return retirement;
  }

  async function retireGrant(epoch: string) {
    for (const [rootId, owner] of mounted) {
      if (owner.epoch === epoch) retire(rootId, owner);
    }
    await Promise.all(
      [...draining.values()]
        .filter((retirement) => retirement.epoch === epoch)
        .map(({ joined }) => joined),
    );
  }

  async function mount(
    rootId: string,
    epoch: string,
    signal: AbortSignal,
    leasedEpoch?: () => string | null | undefined,
  ) {
    await draining.get(rootId)?.joined;
    await active.waitForPreviousGrant?.(rootId, epoch);
    signal.throwIfAborted();
    const current = leasedEpoch
      ? leasedEpoch()
      : await active.readGrant(rootId, signal);
    if (current !== epoch) throw unavailable();
    signal.throwIfAborted();
    const revision = preference(epoch).revision;
    const isEnabled = () => {
      const stored = store?.get(epoch);
      return (
        !unknown.has(epoch) &&
        stored?.enabled === true &&
        stored.revision === revision
      );
    };
    const scope = delegation
      ? attachDelegationTool(
          ctx,
          delegation,
          rootId,
          epoch,
          revision,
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
      if (leasedEpoch && leasedEpoch() !== epoch) throw unavailable();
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
  ) {
    try {
      return await active.readGrant(rootId, signal, forExecution);
    } catch {
      // An unavailable read grants nothing. Keep its distinction from a
      // confirmed deletion so the next request can recheck the same opt-in.
      return undefined;
    }
  }

  async function restore(
    rootId: string,
    caller = active.signal,
    expectedEpoch?: string,
    leasedEpoch?: () => string | null | undefined,
  ) {
    if (!store) return;
    const signal = AbortSignal.any([active.signal, caller]);
    signal.throwIfAborted();
    if (!expectedEpoch && !mounted.has(rootId) && !store.hasEnabled(rootId))
      return;
    if (!store.available()) await store.ensureAvailable();
    signal.throwIfAborted();
    const mayBeEnabled = expectedEpoch
      ? isUnknown(expectedEpoch) || store.get(expectedEpoch)?.enabled
      : store.hasEnabled(rootId);
    if (!mounted.has(rootId) && !mayBeEnabled) return;
    return serialize(`root:${rootId}`, async () => {
      signal.throwIfAborted();
      const grant = leasedEpoch
        ? leasedEpoch()
        : await presentGrant(rootId, signal);
      signal.throwIfAborted();
      const owner = mounted.get(rootId);
      if (grant === undefined) return;
      if (owner && grant !== owner.epoch) await retire(rootId, owner)?.removed;
      if (!grant) return;
      await serialize(`grant:${grant}`, async () => {
        await reconcile(grant, signal);
        if (preference(grant).enabled && !mounted.has(rootId))
          await mount(rootId, grant, signal, leasedEpoch);
      });
    });
  }

  async function set(
    rootId: string,
    wanted: AntCollabPreference,
    permittedEpoch: string,
    caller: AbortSignal = active.signal,
  ) {
    if (!store) throw unavailable();
    return serialize(`root:${rootId}`, async () => {
      const signal = AbortSignal.any([active.signal, caller]);
      signal.throwIfAborted();
      const grant = await presentGrant(rootId, signal);
      signal.throwIfAborted();
      const owner = mounted.get(rootId);
      if (owner && grant !== undefined && owner.epoch !== grant) {
        retire(rootId, owner);
      }
      if (!grant || grant !== permittedEpoch) throw unavailable();
      return serialize(`grant:${grant}`, async () => {
        signal.throwIfAborted();
        if (!store.available()) await store.ensureAvailable();
        signal.throwIfAborted();
        const current = preference(grant);
        if (current.revision !== wanted.revision) throw unavailable();
        if (current.enabled !== wanted.enabled) {
          saving.add(grant);
          let offered = false;
          try {
            const writer = writers.get(grant);
            if (writer) {
              let stop!: (reason: unknown) => void;
              const canceled = new Promise<never>((_, reject) => {
                stop = reject;
              });
              const listening = addAbortListener(signal, () =>
                stop(signal.reason),
              );
              try {
                await Promise.race([writer.done, canceled]);
              } finally {
                listening[Symbol.dispose]();
              }
            }
            signal.throwIfAborted();
            offered = true;
            await store.compareAndSet(rootId, grant, current.revision, {
              enabled: wanted.enabled,
              revision: current.revision + 1,
            });
          } catch (error) {
            // A lost acknowledgement fences all the employee's roots until
            // a fresh native-domain read confirms the durable value.
            if (offered) {
              unknown.add(grant);
              await retireGrant(grant);
            }
            throw error;
          } finally {
            saving.delete(grant);
          }
        }
        if (wanted.enabled) {
          if (!mounted.has(rootId)) await mount(rootId, grant, signal);
        } else {
          await retireGrant(grant);
        }
        signal.throwIfAborted();
        return read(rootId, grant);
      });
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

  async function liveGrant(agent: Agent, caller: AbortSignal) {
    if (!mounted.size && !draining.size) return;
    const root = rootOf(agent);
    if (!root) return;
    const owner = mounted.get(root.id);
    if (owner) {
      const signal = AbortSignal.any([caller, active.signal]);
      const grant = await presentGrant(root.id, signal, true);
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

  async function returnGrant(agent: Agent, caller: AbortSignal) {
    if (!mounted.size && !draining.size) return;
    const root = rootOf(agent);
    if (!root) return;
    const owner = mounted.get(root.id);
    if (owner) {
      const signal = AbortSignal.any([caller, active.signal]);
      const grant = await presentGrant(root.id, signal);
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
    readReturnPreference,
    checkReadyReturnPreference,
    pinWritePreference,
    allowsReturnHistory(agent: Agent, epoch: string, revision: number) {
      const root = rootOf(agent);
      return (
        !!root &&
        !!store?.available() &&
        !isUnknown(epoch) &&
        !saving.has(epoch) &&
        matchesTeamReturnPreference(returnPreference(root.id, epoch), revision)
      );
    },
    set,
    restore,
    restoreFromLease(
      agent: Agent,
      leasedEpoch: () => string | null | undefined,
      signal = active.signal,
    ) {
      const root = rootOf(agent);
      if (root) return restore(root.id, signal, undefined, leasedEpoch);
    },
    liveGrant,
    returnGrant,
    async restoreAfterReadFailure(agent: Agent, signal: AbortSignal) {
      if (!store) return false;
      const root = rootOf(agent);
      if (!root || !store.hasEnabled(root.id, mounted.get(root.id)?.epoch))
        return false;
      const previous = definitions(agent);
      try {
        await restore(root.id, signal);
        const restored = definitions(agent);
        return restored !== undefined && restored !== previous;
      } catch {
        signal.throwIfAborted();
        return false;
      }
    },
    async liveDefinitions(agent: Agent, caller: AbortSignal) {
      return (await liveGrant(agent, caller))?.definitions;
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
