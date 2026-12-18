import { AsyncLocalStorage } from 'node:async_hooks';
import { addAbortListener } from 'node:events';
import type {
  BuiltInDelegationEvidence,
  DEntryAdmittedTeamIntent,
} from '@allrice/contracts';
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
      roots: {
        valueSchema: preference.strict().extend({ grantEpoch: z.uuid() }),
      },
      legacy_membership: {
        valueSchema: z.array(z.tuple([z.string(), z.string()])),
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

type TeamGrantRead =
  string | null | undefined | (() => string | null | undefined);

function currentTeamGrant(read: TeamGrantRead) {
  return typeof read === 'function' ? read() : read;
}

type ToolAuthority = Readonly<{
  readGrant(
    rootId: string,
    signal: AbortSignal,
    forExecution?: true,
  ): Promise<TeamGrantRead>;
  teamAvailable?(agent: Agent, epoch: string): boolean | undefined;
  teamGrantAbsent?(agent: Agent): boolean;
  waitForPreviousGrant?(rootId: string, epoch: string): Promise<void>;
  assertExecution?(
    member: Agent,
    lead: Agent,
    signal: AbortSignal,
    name: string,
    grantEpoch: string,
  ): Promise<{ signal: AbortSignal; finish(): Promise<void> }>;
  signal: AbortSignal;
  admittedTurns?: true;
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
  get(rootId: string, epoch: string): AntCollabPreference | undefined;
  hasEnabled(rootId: string, exceptEpoch?: string): boolean;
  available(): boolean;
  ensureAvailable(): Promise<void>;
  isUnconfirmed(rootId: string, epoch: string): boolean;
  legacyRevision?(rootId: string, epoch: string): number | undefined;
  reconcile(rootId: string, epoch: string): Promise<void>;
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
  historicalOnly = false,
) {
  const open = () => openAccountAntCollabPreferences(ctx, z);
  type Domain = Awaited<ReturnType<typeof open>>;
  type RootPreference = AntCollabPreference & { grantEpoch?: string };
  const confirmed = new Map<string, RootPreference>();
  const unconfirmed = new Set<string>();
  const employees = new Map<string, EmployeePreference>();
  const legacy = new Map<string, RootPreference>();
  const startupRoots = ctx.workspaceRegistry
    .list()
    .flatMap((workspace) =>
      workspace.sessionIds.map((id): [string, string] => [id, workspace.id]),
    );
  let legacyWorkspaceByRoot = new Map<string, string>();
  let domain: Domain | undefined;
  let hasOpened = false;
  let requiresReadback = false;
  // StorageDomain writes one file. Serialize handle recovery with native
  // storage writes; revisions, reservations and lost receipts are per root.
  let writes = Promise.resolve();
  function update(write: () => Promise<void>) {
    const result = writes.then(write);
    writes = result.catch(() => {});
    return result;
  }

  async function currentDomain() {
    if (domain && !requiresReadback) return domain;
    await domain?.close();
    domain = undefined;
    const reopened = await open();
    try {
      const stored = reopened.table('roots');
      for (const [id, known] of confirmed) {
        const current = stored.get(id);
        if (!current || current.revision < known.revision) throw unavailable();
      }
      for (const [id, row] of stored.entries()) {
        if (!unconfirmed.has(id)) confirmed.set(id, row);
      }
      for (const [id, row] of reopened.table('sessions').entries())
        legacy.set(id, row);
      for (const [epoch, row] of reopened.table('employees').entries())
        employees.set(epoch, row);
      const membership = reopened.table('legacy_membership');
      let legacyRoots = membership.get('roots');
      if (!legacyRoots) {
        const workspaces = new Set(
          [...employees.values()].map(
            ({ nativeWorkspaceId }) => nativeWorkspaceId,
          ),
        );
        legacyRoots = startupRoots.filter(([, workspaceId]) =>
          workspaces.has(workspaceId),
        );
        await membership.put('roots', legacyRoots);
      }
      legacyWorkspaceByRoot = new Map(legacyRoots);
      domain = reopened;
      requiresReadback = false;
      hasOpened = true;
      return reopened;
    } catch (error) {
      await reopened.close();
      throw error;
    }
  }

  function workspaceFor(id: string) {
    const root = id as SessionId;
    const cwd = ctx.agents.get(root)?.session.header.cwd;
    return ctx.workspaceRegistry
      .list()
      .find((workspace) =>
        cwd ? workspace.path === cwd : workspace.sessionIds.includes(root),
      );
  }

  function preference(rootId: string, epoch: string): AntCollabPreference {
    const current = confirmed.get(rootId);
    if (current)
      return {
        enabled: current.enabled && current.grantEpoch === epoch,
        revision: current.revision,
      };
    // The upgrade preserves the choice only for roots that already existed.
    const employee = employees.get(epoch);
    if (
      employee &&
      legacyWorkspaceByRoot.get(rootId) === employee.nativeWorkspaceId &&
      workspaceFor(rootId)?.id === employee.nativeWorkspaceId
    )
      return { enabled: employee.enabled, revision: employee.revision };
    const old = legacy.get(rootId);
    if (old && workspaceFor(rootId))
      return {
        enabled: old.enabled && old.grantEpoch === epoch,
        revision: old.revision,
      };
    return defaultPreference;
  }

  return {
    available: () => hasOpened,
    get: (rootId, epoch) =>
      unconfirmed.has(rootId) ? undefined : preference(rootId, epoch),
    isUnconfirmed: (rootId) => unconfirmed.has(rootId),
    legacyRevision(rootId, epoch) {
      const old = legacy.get(rootId);
      if (
        !confirmed.has(rootId) &&
        old?.enabled &&
        old.grantEpoch === epoch &&
        workspaceFor(rootId)?.id === employees.get(epoch)?.nativeWorkspaceId
      )
        return old.revision;
    },
    hasEnabled(rootId, exceptEpoch) {
      if (!hasOpened || unconfirmed.has(rootId)) return true;
      const own = confirmed.get(rootId);
      if (own) return own.enabled && own.grantEpoch !== exceptEpoch;
      const workspace = workspaceFor(rootId)?.id;
      const old = legacy.get(rootId);
      if (
        workspace &&
        old?.enabled &&
        old.grantEpoch &&
        old.grantEpoch !== exceptEpoch &&
        !employees.has(old.grantEpoch)
      )
        return true;
      return (
        !!workspace &&
        legacyWorkspaceByRoot.get(rootId) === workspace &&
        [...employees].some(
          ([epoch, row]) =>
            row.enabled &&
            epoch !== exceptEpoch &&
            row.nativeWorkspaceId === workspace,
        )
      );
    },
    ensureAvailable: () =>
      update(async () => {
        await currentDomain();
      }),
    compareAndSet: (rootId, epoch, expected, wanted) =>
      update(async () => {
        if (historicalOnly) throw unavailable();
        const opened = await currentDomain();
        if (
          unconfirmed.has(rootId) ||
          preference(rootId, epoch).revision !== expected
        )
          throw Error('ANT_COLLAB_REVISION_CHANGED');
        if (!workspaceFor(rootId)) throw unavailable();
        const record = { ...wanted, grantEpoch: epoch };
        try {
          await opened.table('roots').put(rootId, record);
        } catch (error) {
          // A native write can fail after the file replacement. Reopen it
          // before trusting the image, and quarantine only this receipt.
          requiresReadback = true;
          unconfirmed.add(rootId);
          throw error;
        }
        confirmed.set(rootId, record);
      }),
    reconcile: (rootId) =>
      update(async () => {
        const opened = await currentDomain();
        const preference = opened.table('roots').get(rootId);
        if (preference) confirmed.set(rootId, preference);
        unconfirmed.delete(rootId);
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
  delegationTool(
    epoch: string,
    revision: number | (() => number | 'built-in' | undefined),
  ): ToolDefinition;
};

function attachDelegationTool(
  ctx: Context,
  mode: DelegationToolScope,
  rootId: string,
  epoch: string,
  revision: number | (() => number | 'built-in' | undefined),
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
  const admitted = new Map<
    string,
    BuiltInDelegationEvidence | DEntryAdmittedTeamIntent
  >();
  if (active.admittedTurns) {
    ctx.on(
      'session/event',
      (session, event) => {
        if (event.type === 'turn/end' || event.type === 'turn/start')
          admitted.delete(session.id);
      },
      { global: true },
    );
  }

  function isUnknown(rootId: string, epoch: string) {
    return unknown.has(rootId) || store?.isUnconfirmed(rootId, epoch);
  }
  function preference(rootId: string, epoch: string): AntCollabPreference {
    if (isUnknown(rootId, epoch)) throw unavailable();
    return store?.get(rootId, epoch) ?? defaultPreference;
  }

  function read(
    rootId: string,
    requiredEpoch?: string,
    storedOnly = false,
  ): AntCollabPreference {
    const owner = mounted.get(rootId);
    const epoch = requiredEpoch ?? owner?.epoch;
    const stored = epoch ? preference(rootId, epoch) : defaultPreference;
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
    if (!store?.available() || isUnknown(rootId, epoch) || saving.has(rootId))
      return null;
    return returnPreference(rootId, epoch);
  }

  function pinWritePreference(
    rootId: string,
    epoch: string,
    revision: number,
    legacy: boolean,
  ) {
    const current = checkReadyReturnPreference(rootId, epoch, active.signal);
    if (current === null) return null;
    if (
      legacy
        ? !matchesTeamReturnPreference(current, revision)
        : !current.enabled || current.revision !== revision
    )
      return false;
    let entry = writers.get(rootId);
    if (!entry) {
      let finish!: () => void;
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      entry = { count: 0, done, finish };
      writers.set(rootId, entry);
    }
    const held = entry;
    held.count++;
    return () => {
      if (--held.count !== 0) return;
      writers.delete(rootId);
      held.finish();
    };
  }

  async function readReturnPreference(
    rootId: string,
    epoch: string,
    caller: AbortSignal,
  ) {
    const signal = AbortSignal.any([active.signal, caller]);
    signal.throwIfAborted();
    if (!store) throw unavailable();
    if (!store.available()) await store.ensureAvailable();
    if (isUnknown(rootId, epoch))
      await serialize(rootId, () => reconcile(rootId, epoch, signal));
    signal.throwIfAborted();
    if (saving.has(rootId)) throw unavailable();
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

  async function reconcile(rootId: string, epoch: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (store && isUnknown(rootId, epoch)) {
      await store.reconcile(rootId, epoch);
      unknown.delete(rootId);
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

  async function mount(
    rootId: string,
    epoch: string,
    signal: AbortSignal,
    leasedEpoch?: () => string | null | undefined,
  ) {
    await draining.get(rootId)?.joined;
    await active.waitForPreviousGrant?.(rootId, epoch);
    signal.throwIfAborted();
    const proof = leasedEpoch ?? (await active.readGrant(rootId, signal));
    signal.throwIfAborted();
    if (currentTeamGrant(proof) !== epoch) throw unavailable();
    const revision = active.admittedTurns
      ? () => {
          const intent = admitted.get(rootId);
          if (intent && 'kind' in intent) return 'built-in';
          return intent?.enabled && intent.grantEpoch === epoch
            ? intent.preferenceRevision
            : undefined;
        }
      : preference(rootId, epoch).revision;
    const isEnabled = () => {
      if (active.admittedTurns) return true;
      const stored = store?.get(rootId, epoch);
      return (
        !unknown.has(rootId) &&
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
      if (typeof proof === 'function' && proof() !== epoch) throw unavailable();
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
    if (
      !active.admittedTurns &&
      !expectedEpoch &&
      !mounted.has(rootId) &&
      !store.hasEnabled(rootId)
    )
      return;
    return serialize(rootId, async () => {
      signal.throwIfAborted();
      if (active.admittedTurns && expectedEpoch) {
        if (!store.available()) await store.ensureAvailable();
        await reconcile(rootId, expectedEpoch, signal);
        return;
      }
      const proof = leasedEpoch ?? (await presentGrant(rootId, signal));
      signal.throwIfAborted();
      const grant = currentTeamGrant(proof);
      const owner = mounted.get(rootId);
      if (grant === undefined) return;
      if (owner && grant !== owner.epoch) await retire(rootId, owner)?.removed;
      if (!grant) return;
      if (!active.admittedTurns) {
        if (!store.available()) await store.ensureAvailable();
        await reconcile(rootId, grant, signal);
      }
      if (
        (active.admittedTurns || preference(rootId, grant).enabled) &&
        !mounted.has(rootId)
      )
        await mount(rootId, grant, signal, leasedEpoch);
    });
  }

  async function set(
    rootId: string,
    wanted: AntCollabPreference,
    permittedEpoch: string,
    caller: AbortSignal = active.signal,
  ) {
    if (!store) throw unavailable();
    return serialize(rootId, async () => {
      const signal = AbortSignal.any([active.signal, caller]);
      signal.throwIfAborted();
      const proof = await presentGrant(rootId, signal);
      signal.throwIfAborted();
      const grant = currentTeamGrant(proof);
      const owner = mounted.get(rootId);
      if (owner && grant !== undefined && owner.epoch !== grant)
        retire(rootId, owner);
      if (!grant || grant !== permittedEpoch) throw unavailable();
      if (!store.available()) await store.ensureAvailable();
      signal.throwIfAborted();
      const current = preference(rootId, grant);
      if (current.revision !== wanted.revision) throw unavailable();
      if (current.enabled !== wanted.enabled) {
        saving.add(rootId);
        let offered = false;
        try {
          const writer = writers.get(rootId);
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
          if (offered) {
            unknown.add(rootId);
            if (!active.admittedTurns && owner)
              await retire(rootId, owner)?.joined;
          }
          throw error;
        } finally {
          saving.delete(rootId);
        }
      }
      if (!active.admittedTurns) {
        if (wanted.enabled && !mounted.has(rootId))
          await mount(rootId, grant, signal);
        else if (!wanted.enabled && owner) await retire(rootId, owner)?.joined;
      }
      signal.throwIfAborted();
      return read(rootId, grant, true);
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
      const proof = await presentGrant(root.id, signal, true);
      signal.throwIfAborted();
      const grant = currentTeamGrant(proof);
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
      const proof = await presentGrant(root.id, signal);
      signal.throwIfAborted();
      const grant = currentTeamGrant(proof);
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
    setTurnIntent(
      agent: Agent,
      intent: BuiltInDelegationEvidence | DEntryAdmittedTeamIntent | undefined,
    ) {
      if (!active.admittedTurns) return;
      const root = rootOf(agent);
      if (!root || root !== agent) return;
      const id =
        intent &&
        ('kind' in intent
          ? intent.binding.nativeSessionId
          : intent.rootSessionId);
      if (intent && id === root.id) admitted.set(root.id, intent);
      else admitted.delete(root.id);
    },
    permitsTurnTools(agent: Agent, epoch: string) {
      if (!active.admittedTurns) return true;
      const root = rootOf(agent);
      const intent = root && admitted.get(root.id);
      return Boolean(
        intent &&
        ('kind' in intent || (intent.enabled && intent.grantEpoch === epoch)) &&
        active.teamAvailable?.(agent, epoch) === true,
      );
    },
    teamGrantAbsent(agent: Agent) {
      return active.teamGrantAbsent?.(agent) === true;
    },
    readReturnPreference,
    checkReadyReturnPreference,
    pinWritePreference,
    allowsReturnHistory(
      agent: Agent,
      epoch: string,
      revision: number | undefined,
    ) {
      const root = rootOf(agent);
      return (
        !!root &&
        (active.admittedTurns
          ? mounted.get(root.id)?.epoch === epoch
          : !!store?.available() &&
            !isUnknown(root.id, epoch) &&
            !saving.has(root.id) &&
            revision !== undefined &&
            matchesTeamReturnPreference(
              returnPreference(root.id, epoch),
              revision,
            ))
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
      if (
        !root ||
        (!active.admittedTurns &&
          !store.hasEnabled(root.id, mounted.get(root.id)?.epoch))
      )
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
      admitted.clear();
      await Promise.all([
        ...owned.map(({ scope }) => scope.close().joined),
        ...[...draining.values()].map(({ joined }) => joined),
      ]);
    },
  };
}
