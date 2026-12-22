import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { isNativeContinuationInput } from '@allrice/contracts';
import { symbols, type Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-subagent';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import type { ToolExecution } from '@deepseek-ai/dsh-tools';
import {
  BUNDLED_SKILL_RANK,
  escapeText,
  isModelInvocable,
  type SkillProviderControl,
} from '@deepseek-ai/dsh-skill';
import {
  PRINCIPAL_SKILL_BODY_MAX_LENGTH,
  type DEntryScopeIssue,
  type PrincipalScopeCommand,
  type PrincipalSkillObservation,
  type PrincipalSkillRead,
  type PrincipalSkillResult,
  type PrincipalSkillSummary,
  type ScopeFrame,
} from './types.js';

type SkillNotice = Extract<ScopeFrame, { type: 'skill-read' | 'skill-cancel' }>;
const unavailable = () => Error('暂时无法核对技能授权，请稍后继续对话。');

export class PrincipalSkillClient {
  private changes = new AbortController();
  private pending?: { ready: Promise<void>; release(): void };
  private readonly bodyReads = new Map<string, Promise<string | undefined>>();
  private readonly reads = new Map<
    string,
    (result: PrincipalSkillResult) => void
  >();
  constructor(
    private readonly scopeId: string,
    private readonly lifetime: AbortSignal,
    private readonly send: (notice: SkillNotice) => void,
    private readonly invalidate: () => void,
  ) {}

  revisionSignal() {
    return AbortSignal.any([this.lifetime, this.changes.signal]);
  }

  async whenStable(signal: AbortSignal) {
    const active = AbortSignal.any([signal, this.lifetime]);
    active.throwIfAborted();
    while (this.pending) {
      let listener: Disposable | undefined;
      try {
        await Promise.race([
          this.pending.ready,
          new Promise<never>((_, reject) => {
            listener = addAbortListener(active, () => reject(active.reason));
          }),
        ]);
      } finally {
        listener?.[Symbol.dispose]();
      }
      active.throwIfAborted();
    }
  }

  async read(command: PrincipalSkillRead, signal?: AbortSignal) {
    return (await this.readObserved(command, signal)).result;
  }

  async readObserved(command: PrincipalSkillRead, signal?: AbortSignal) {
    const active = signal
      ? AbortSignal.any([signal, this.lifetime])
      : this.lifetime;
    active.throwIfAborted();
    const id = randomUUID();
    return new Promise<{ result: PrincipalSkillResult; changed: AbortSignal }>(
      (resolve, reject) => {
        const parts: string[] = [];
        let length = 0;
        const finish = () => {
          this.reads.delete(id);
          active.removeEventListener('abort', cancel);
        };
        const cancel = () => {
          finish();
          if (!this.lifetime.aborted)
            this.send({ type: 'skill-cancel', scopeId: this.scopeId, id });
          reject(active.reason);
        };
        this.reads.set(id, (result) => {
          if (
            command.kind === 'body' &&
            command.offset === undefined &&
            result.kind === 'body'
          ) {
            length += result.content.length;
            if (
              !result.content.length ||
              length > PRINCIPAL_SKILL_BODY_MAX_LENGTH ||
              (result.next !== undefined && result.next !== length)
            ) {
              result = { kind: 'unavailable' };
            } else {
              parts.push(result.content);
              if (result.next !== undefined && !active.aborted) return;
              result = { kind: 'body', content: parts.join('') };
            }
          }
          finish();
          if (active.aborted) reject(active.reason);
          // A fresh response can follow skills-changed on this same wire.
          else resolve({ result, changed: this.revisionSignal() });
        });
        active.addEventListener('abort', cancel, { once: true });
        this.send({
          type: 'skill-read',
          scopeId: this.scopeId,
          id,
          read: command,
        });
      },
    );
  }

  async readBody(name: string, revision: string, signal: AbortSignal) {
    await this.whenStable(signal);
    const changed = this.revisionSignal();
    signal.throwIfAborted();
    const key = JSON.stringify([name, revision]);
    let reading = this.bodyReads.get(key);
    if (!reading) {
      reading = this.read({ kind: 'body', name, revision }, changed)
        .then((result) =>
          !changed.aborted && result.kind === 'body'
            ? result.content
            : undefined,
        )
        .finally(() => {
          if (this.bodyReads.get(key) === reading) this.bodyReads.delete(key);
        });
      this.bodyReads.set(key, reading);
    }
    let cancel!: () => void;
    try {
      const content = await Promise.race([
        reading,
        new Promise<never>((_, reject) => {
          cancel = () => reject(signal.reason);
          signal.addEventListener('abort', cancel, { once: true });
        }),
      ]);
      await this.whenStable(signal);
      return changed.aborted ? undefined : content;
    } catch (error) {
      signal.throwIfAborted();
      if (!changed.aborted) throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  receive(
    command: Extract<
      PrincipalScopeCommand,
      {
        type:
          | 'skill-result'
          | 'skills-changed'
          | 'skills-pending'
          | 'skills-stable';
      }
    >,
  ) {
    if (command.type === 'skill-result') {
      this.reads.get(command.id)?.(command.result);
      return;
    }
    if (command.type === 'skills-pending') {
      if (!this.pending) {
        let release!: () => void;
        const ready = new Promise<void>((resolve) => {
          release = resolve;
        });
        this.pending = { ready, release };
      }
      return;
    }
    if (command.type === 'skills-changed') {
      this.changes.abort(new Error('Principal skill catalog changed'));
      this.changes = new AbortController();
      this.bodyReads.clear();
      this.invalidate();
    }
    const pending = this.pending;
    delete this.pending;
    pending?.release();
  }
}

type Scope = Readonly<{
  issue: DEntryScopeIssue;
  abort: AbortController;
  current<T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  skills: PrincipalSkillClient;
}>;

const opaque = {
  kind: 'opaque' as const,
  description: 'AllRice instruction-only Skill',
};

type LoadedSkill = {
  revision: string;
  content: string;
  scope: Scope;
  changed: AbortSignal;
};
type CatalogProof = {
  entries: readonly PrincipalSkillSummary[];
  changed: AbortSignal;
  fence: string;
};
type CatalogObservation = {
  entries: readonly PrincipalSkillSummary[];
  changed: AbortSignal;
  cwd?: string;
  publication?: PrincipalSkillObservation;
};

/** The immutable direct creator and exact live instances precede the native
 * activation check. A shared runtime root does not authorize sibling access. */
function isDirectSubagent(ctx: Context, child: Agent, parent: Agent) {
  if (
    child.session.header.origin !== 'subagent' ||
    child.session.header.parentSession !== parent.id ||
    ctx.agents.get(child.id) !== child ||
    ctx.agents.get(parent.id) !== parent
  )
    return false;
  const runtime = ctx.get('subagents');
  if (!runtime) return false;
  try {
    const root = runtime.rootOf(child);
    return root !== child && root === runtime.rootOf(parent);
  } catch {
    return false;
  }
}

function nativeAgent(agent: Agent): Agent {
  return (
    (agent as Agent & Record<symbol, Agent | undefined>)[symbols.original] ??
    agent
  );
}

type CatalogViewer = { scope?: Scope; catalog?: CatalogObservation };

function isParentRelay(
  source: { kind: string; senderSessionId?: unknown },
  parentId: string | undefined,
) {
  return (
    parentId !== undefined &&
    source.kind === 'agent-message' &&
    source.senderSessionId === parentId
  );
}

function sourceScope(message: {
  source: { kind: string };
  content?: readonly unknown[];
}): string | undefined {
  const source = message.source;
  if (
    (source.kind !== 'user' && !isNativeContinuationInput(message)) ||
    !('rpcId' in source) ||
    typeof source.rpcId !== 'string' ||
    !('principal' in source)
  )
    return;
  const principal = source.principal;
  if (
    principal &&
    typeof principal === 'object' &&
    'kind' in principal &&
    principal.kind === 'allrice-d-entry' &&
    'scopeId' in principal &&
    typeof principal.scopeId === 'string'
  )
    return principal.scopeId;
}

function nativeCatalog(source: unknown) {
  if (!source || typeof source !== 'object') return;
  const entry = source as {
    kind?: unknown;
    form?: unknown;
    entries?: { name: string; description: string }[];
    allriceCatalogRevisions?: unknown;
  };
  if (
    entry.kind === 'skill-catalog' &&
    entry.form === 'catalog' &&
    Array.isArray(entry.entries) &&
    entry.entries.every(
      (skill) =>
        typeof skill?.name === 'string' &&
        typeof skill.description === 'string',
    )
  )
    return {
      entries: entry.entries,
      revisions: Array.isArray(entry.allriceCatalogRevisions)
        ? entry.allriceCatalogRevisions
        : undefined,
    };
}

function catalogDescription(description: string) {
  // rc.2 model catalog description normalization in the sealed preset.
  const text = description.replaceAll(/\s+/gu, ' ').trim();
  return text.length <= 500 ? text : text.slice(0, 497) + '...';
}

function matchesCatalogBody(
  message: Extract<SessionEvent, { type: 'user/message' }>['data'],
  entries: readonly { name: string; description: string }[],
) {
  const [body] = message.content;
  if (message.content.length !== 1 || body?.type !== 'text') return false;
  const lines = body.text.split('\n');
  const start = lines.indexOf('<available_skills>') + 1;
  const end = lines.indexOf('</available_skills>', start);
  return (
    start > 0 &&
    end === start + entries.length &&
    entries.every(
      ({ name, description }, index) =>
        lines[start + index] === '- `' + name + '`: ' + escapeText(description),
    )
  );
}

/** Preserve the initiating native peer across a queued turn. Never borrow a
 * scope from another login merely because it is available in this process. */
export function installPrincipalSkillProvider(
  ctx: Context,
  scopes: ReadonlyMap<string, Scope>,
) {
  const current = new AsyncLocalStorage<
    | {
        scope: Scope;
        signal: AbortSignal;
        page: boolean;
        agent?: Agent;
        loads: Map<string, LoadedSkill>;
        firstCatalogChange?: AbortSignal;
        catalog?: CatalogObservation;
      }
    | undefined
  >();
  const turns = new WeakMap<
    Agent,
    { turn: number; scope?: Scope; catalog?: CatalogProof }
  >();
  const childAdmissions = new WeakMap<Agent, { parent: Agent; scope: Scope }>();
  const childInputs = new WeakMap<
    Agent,
    Map<string, { parent: Agent; scope: Scope }>
  >();
  const completedLoads = new WeakMap<
    ToolExecution,
    LoadedSkill & { name: string }
  >();
  let registry: SkillProviderControl | undefined;
  const discovery = new Map<Agent | undefined, Promise<void>>();
  const readers = new Set<Promise<void>>();
  const observed = new Map<Agent | undefined, CatalogViewer>();
  const invalidate = () => {
    // rc.2 exposes a global registry invalidation. Dirty scopes already have
    // an aborted revision signal. Defer a global clear across other readers.
    const claim = current.getStore();
    if (
      readers.size === 0 ||
      (readers.size === 1 && claim?.catalog?.changed.aborted)
    )
      registry?.invalidate();
  };
  const liveScope = (scope: Scope | undefined) =>
    scope &&
    scopes.get(scope.issue.scopeId) === scope &&
    !scope.abort.signal.aborted &&
    scope.issue.access !== 'history'
      ? scope
      : undefined;
  const run = async <T>(
    scope: Scope | undefined,
    signal: AbortSignal,
    next: () => T,
    page = false,
    agent?: Agent,
    loads = new Map<string, LoadedSkill>(),
  ): Promise<Awaited<T>> => {
    // Native pre-step and skill lookup key their catalog by the exact Agent.
    // Logins using that Agent take turns. A page lookup can resolve either
    // a live Agent or a preset scope, so it waits for every catalog user.
    const viewer = agent ? nativeAgent(agent) : undefined;
    const previous = viewer
      ? [discovery.get(viewer), discovery.get(undefined)]
      : [...discovery.values()];
    let release!: () => void;
    const joined = new Promise<void>((done) => (release = done));
    discovery.set(viewer, joined);
    await Promise.all(previous);
    try {
      for (;;) {
        signal.throwIfAborted();
        const accepted = liveScope(scope);
        if (accepted)
          await accepted.current(
            () => accepted.skills.whenStable(signal),
            signal,
          );
        let observation = observed.get(viewer);
        if (
          !observation ||
          (observation.scope === accepted &&
            !observation.catalog?.changed.aborted)
        ) {
          observation ??= { scope: accepted };
          observed.set(viewer, observation);
          readers.add(joined);
          const catalog = observation.catalog;
          const claim = accepted && {
            scope: accepted,
            signal,
            page,
            agent: viewer,
            loads,
            catalog,
            firstCatalogChange: catalog?.changed,
          };
          try {
            return await current.run(claim, next);
          } finally {
            observation.catalog = claim?.catalog;
          }
        }
        // This viewer would reuse its own stale native catalog. Wait for
        // concurrent lookups of other Agents to leave the current revision.
        await Promise.race(readers);
      }
    } finally {
      try {
        if (readers.delete(joined) && readers.size === 0) {
          observed.clear();
          invalidate();
        }
      } finally {
        if (discovery.get(viewer) === joined) discovery.delete(viewer);
        release();
      }
    }
  };
  const read = (request: PrincipalSkillRead, signal?: AbortSignal) => {
    const claim = current.getStore();
    if (!claim || !liveScope(claim.scope)) return;
    const active = signal
      ? AbortSignal.any([claim.signal, signal])
      : claim.signal;
    return claim.scope.current(
      () =>
        claim.scope.skills.readObserved(
          request.kind === 'list' && claim.page
            ? { kind: 'list', page: true }
            : request,
          active,
        ),
      active,
    );
  };
  ctx.inject(['skills', 'agents', 'tools'], (target) => {
    target.effect(() =>
      target.skills.registerProvider((control) => {
        registry = control;
        return {
          name: 'allrice-capabilities',
          async list({ cwd, signal }) {
            const claim = current.getStore();
            const reply = await read({ kind: 'list', history: true }, signal);
            const result = reply?.result;
            const changed = reply?.changed;
            if (claim && result?.kind !== 'catalog') claim.catalog = undefined;
            if (claim && changed && result?.kind === 'catalog') {
              claim.firstCatalogChange ??= changed;
              claim.catalog = {
                entries: result.entries,
                changed,
                cwd,
                publication:
                  result.observation && result.fence
                    ? { id: result.observation, fence: result.fence }
                    : undefined,
              };
              const turn = claim.agent && turns.get(claim.agent);
              if (
                turn?.scope === claim.scope &&
                !changed.aborted &&
                result.fence
              )
                turn.catalog = {
                  entries: result.entries,
                  changed,
                  fence: result.fence,
                };
            }
            // The native model catalog updates only for a complete observation.
            // A successful Worker reply is complete within this discovery turn.
            return {
              complete: result?.kind === 'catalog',
              candidates:
                result?.kind === 'catalog'
                  ? result.entries.map(
                      ({
                        name,
                        description,
                        whenToUse,
                        revision,
                        userInvocable,
                        modelInvocable,
                      }) => ({
                        name,
                        description,
                        ...(whenToUse && { whenToUse }),
                        invocation: { userInvocable, modelInvocable },
                        ...source,
                        locator: revision,
                        rank: BUNDLED_SKILL_RANK,
                      }),
                    )
                  : [],
            };
          },
          async get(candidate, { signal }) {
            const claim = current.getStore();
            if (
              !claim ||
              !liveScope(claim.scope) ||
              typeof candidate.locator !== 'string'
            )
              return;
            const revision = candidate.locator;
            const active = signal
              ? AbortSignal.any([claim.signal, signal])
              : claim.signal;
            const changed = claim.scope.skills.revisionSignal();
            const content = await claim.scope.current(
              () =>
                claim.scope.skills.readBody(candidate.name, revision, active),
              active,
            );
            if (content !== undefined && !changed.aborted) {
              const { name, description, whenToUse, invocation } = candidate;
              claim.loads.set(name, {
                revision: candidate.locator,
                content,
                scope: claim.scope,
                changed,
              });
              return {
                name,
                description,
                ...(whenToUse && { whenToUse }),
                invocation,
                ...source,
                // Private to the loaded definition. The native skill tool
                // renders instructions without the provider's metadata.
                metadata: { allriceRevision: candidate.locator },
                content,
              };
            }
          },
        };
      }),
    );
    target.on('agent/created', ({ agent, source }): undefined => {
      if (source !== 'startup' && source !== 'resume') return;
      const { origin, parentSession } = agent.session.header;
      const parent =
        origin === 'subagent' &&
        parentSession &&
        target.agents.get(parentSession);
      if (!parent) return;
      const creator = nativeAgent(parent);
      // The registry publishes creation before native activation. This is a
      // candidate for input attribution only. pre-step proves activation.
      if (target.agents.get(agent.id) !== nativeAgent(agent)) return;
      // Child creation invalidates the native session projection for refresh.
      // Capture the exact live parent's scope now and join its refresh before
      // registry lookup. The same scoped Worker reader reauthorizes it.
      const scope = liveScope(turns.get(creator)?.scope);
      if (scope)
        childAdmissions.set(nativeAgent(agent), { parent: creator, scope });
    });
    target.on(
      'agent/inbox/inserted',
      ({ agent: routed, message }) => {
        const agent = nativeAgent(routed);
        const { origin, parentSession } = agent.session.header;
        if (origin !== 'subagent' || !parentSession) return;
        const visibleParent = target.agents.get(parentSession);
        if (!visibleParent) return;
        const parent = nativeAgent(visibleParent);
        if (target.agents.get(agent.id) !== agent) return;

        const source = message.source;
        const initial = childAdmissions.get(agent);
        let scope: Scope | undefined;
        if (
          source.kind === 'user' &&
          !('rpcId' in source) &&
          !('principal' in source)
        ) {
          childAdmissions.delete(agent);
          if (initial?.parent === parent) scope = liveScope(initial.scope);
        } else if (isParentRelay(source, parent.id)) {
          // Warm continuations may reuse the Agent without an agent/created
          // event. Pin the sender's scope at native inbox admission.
          scope = liveScope(turns.get(parent)?.scope);
        }
        if (!scope) return;
        const inputs = childInputs.get(agent) ?? new Map();
        inputs.set(message.id, { parent, scope });
        childInputs.set(agent, inputs);
      },
      { global: true },
    );
    target.on(
      'agent/inbox/discarded',
      ({ agent, message }) => {
        childInputs.get(nativeAgent(agent))?.delete(message.id);
      },
      { global: true },
    );
    target.on(
      'agent/pre-step',
      async ({ agent: routedAgent, messages, turn, signal }, next) => {
        const agent = nativeAgent(routedAgent);
        if (turns.get(agent)?.turn !== turn) turns.delete(agent);
        const parentId = agent.session.header.parentSession;
        const inputs = messages.filter(
          (message) =>
            message.source.kind === 'user' ||
            message.source.kind === 'retry' ||
            isParentRelay(message.source, parentId),
        );
        if (inputs.length) {
          const existing = turns.get(agent)?.scope;
          const root =
            existing?.issue.access === 'execute' && existing.issue.root;
          const events = agent.session.snapshotEvents();
          const boundary = events.findLast(
            (event) => event.type === 'turn/start',
          );
          const currentInputs = new Map(
            events
              .slice((boundary?.seq ?? -1) + 1)
              .flatMap((event) =>
                event.type === 'user/message'
                  ? [[event.data.id, event.data] as const]
                  : [],
              ),
          );
          const authorized = inputs.map((message) => {
            const admitted = childInputs.get(agent);
            const inherited = admitted?.get(message.id);
            admitted?.delete(message.id);
            if (
              inherited &&
              target.agents.get(inherited.parent.id) === inherited.parent &&
              isDirectSubagent(target, agent, inherited.parent)
            )
              return liveScope(inherited.scope);
            const scopeId = sourceScope(message);
            const scope = scopeId ? liveScope(scopes.get(scopeId)) : undefined;
            const rootId =
              scope?.issue.access === 'execute'
                ? scope.issue.root.nativeSessionId
                : undefined;
            if (message.source.kind === 'retry')
              return parentId === undefined && rootId === agent.id
                ? scope
                : undefined;
            const rootAgent = rootId && target.agents.get(rootId as SessionId);
            // Explicit actions keep their own principal.
            if (
              rootId === agent.id ||
              (rootAgent &&
                isDirectSubagent(target, agent, nativeAgent(rootAgent)))
            )
              return scope;
            const source = message.source;
            const principal =
              'principal' in source ? source.principal : undefined;
            const targetId =
              principal &&
              typeof principal === 'object' &&
              'steerTargetMessageId' in principal &&
              principal.steerTargetMessageId;
            const original =
              typeof targetId === 'string'
                ? currentInputs.get(targetId as typeof message.id)
                : undefined;
            if (
              scopeId &&
              original &&
              existing &&
              root &&
              root.nativeSessionId === agent.id &&
              boundary?.data.turn === turn &&
              sourceScope(original) === existing.issue.scopeId
            )
              return liveScope(existing);
          });
          const scope = authorized[0];
          turns.set(agent, {
            turn,
            scope:
              scope && authorized.every((item) => item === scope)
                ? scope
                : undefined,
          });
        }
        const claimed = turns.get(agent);
        const loads = new Map<string, LoadedSkill>();
        return run(
          claimed?.turn === turn ? claimed.scope : undefined,
          signal,
          async () => {
            const decision = await next();
            if (decision.kind === 'reject') return decision;
            const claim = current.getStore();
            const requireUnchangedObservation = () => {
              if (claim?.firstCatalogChange?.aborted) throw unavailable();
            };
            if (claim) await claim.scope.skills.whenStable(signal);
            requireUnchangedObservation();
            const fresh = decision.messages.find((message) =>
              nativeCatalog(message.source),
            );
            const events = fresh ? [] : agent.session.snapshotEvents();
            const previous = fresh
              ? undefined
              : agent.session.surface.nodes
                  .map((seq) => events[seq])
                  .findLast(
                    (event) =>
                      event?.type === 'user/message' &&
                      nativeCatalog(event.data.source),
                  );
            const original =
              fresh ??
              (previous?.type === 'user/message' ? previous.data : undefined);
            const catalog = original && nativeCatalog(original.source);
            const observed = claim?.catalog;
            let replacement: typeof original;
            if (catalog && original && catalog.entries.length && observed) {
              const view = await target.skills.snapshot({
                cwd: observed.cwd,
                scope: agent,
                signal,
              });
              if (claim) await claim.scope.skills.whenStable(signal);
              requireUnchangedObservation();
              const winners = new Map(
                view.skills
                  .filter(isModelInvocable)
                  .map((skill) => [skill.name, skill]),
              );
              const revisions = new Map(
                observed.entries.map((entry) => [entry.name, entry.revision]),
              );
              const pins = catalog.entries.map(({ name, description }) => {
                const winner = winners.get(name);
                if (
                  !winner ||
                  description !== catalogDescription(winner.description)
                )
                  return undefined;
                return winner.provider === source.provider
                  ? revisions.get(name)
                  : null;
              });
              const verified =
                view.complete &&
                claim?.catalog === observed &&
                !observed.changed.aborted &&
                catalog.entries.length === winners.size &&
                new Set(catalog.entries.map(({ name }) => name)).size ===
                  winners.size &&
                pins.every((pin) => pin !== undefined) &&
                matchesCatalogBody(original, catalog.entries);
              if (fresh && !verified) throw unavailable();
              if (
                verified &&
                (fresh ||
                  pins.some((pin, index) => pin !== catalog.revisions?.[index]))
              ) {
                const pinnedSource = {
                  ...original.source,
                  allriceCatalogRevisions: pins,
                };
                replacement = {
                  ...original,
                  id: fresh?.id ?? (randomUUID() as typeof original.id),
                  source: pinnedSource,
                };
              }
            }
            const messages =
              !fresh && replacement
                ? [...decision.messages, replacement]
                : decision.messages;
            return {
              ...decision,
              messages: messages.map((message) => {
                if (message === fresh && replacement) return replacement;
                const fact = message.source;
                if (
                  fact.kind !== 'skill-invocation' ||
                  !('name' in fact) ||
                  typeof fact.name !== 'string'
                )
                  return message;
                const loaded = loads.get(fact.name);
                return loaded
                  ? {
                      ...message,
                      source: {
                        ...fact,
                        allriceSkillRevision: loaded.revision,
                      },
                    }
                  : message;
              }),
            };
          },
          false,
          agent,
          loads,
        );
      },
      { prepend: true },
    );
    target.on(
      'tools/execute',
      async (exec, next) => {
        if (exec.name !== 'skill') return next();
        const agent = exec.agent;
        const loads = new Map<string, LoadedSkill>();
        const result = await run(
          agent ? turns.get(nativeAgent(agent))?.scope : undefined,
          exec.signal,
          next,
          false,
          agent,
          loads,
        );
        const value = !result.isError ? result.value : undefined;
        if (
          !value ||
          typeof value !== 'object' ||
          Array.isArray(value) ||
          value.provider !== source.provider ||
          typeof value.name !== 'string'
        )
          return result;
        const loaded = loads.get(value.name);
        if (!loaded || loaded.content !== value.content) return result;
        if (!(await currentLoad(loaded, exec.signal))) throw unavailable();
        completedLoads.set(exec, { name: value.name, ...loaded });
        return result;
      },
      { prepend: true },
    );
    target.on(
      'tools/post-execute',
      async (exec, result, next) => {
        const loaded = completedLoads.get(exec);
        const decision = await next();
        if (
          result.isError ||
          !loaded ||
          (await currentLoad(loaded, exec.signal))
        )
          return decision;
        completedLoads.delete(exec);
        return {
          kind: 'block',
          feedback: [{ type: 'text', text: unavailable().message }],
        };
      },
      { prepend: true },
    );
  });
  async function currentLoad(loaded: LoadedSkill, signal: AbortSignal) {
    if (!liveScope(loaded.scope) || loaded.changed.aborted) return false;
    await loaded.scope.skills.whenStable(signal);
    return Boolean(liveScope(loaded.scope) && !loaded.changed.aborted);
  }
  return {
    invalidate,
    run,
    runPage<T>(scope: Scope, signal: AbortSignal, next: () => T) {
      return run(
        scope,
        signal,
        async () => {
          const value = await next();
          await scope.skills.whenStable(signal);
          const claim = current.getStore();
          const catalog = claim?.catalog;
          if (
            !liveScope(scope) ||
            !catalog?.publication ||
            catalog.changed.aborted ||
            claim?.firstCatalogChange?.aborted
          )
            throw unavailable();
          return { value, skillObservation: catalog.publication };
        },
        true,
      );
    },
    takeToolLoad(exec: ToolExecution) {
      const loaded = completedLoads.get(exec);
      completedLoads.delete(exec);
      return loaded;
    },
    observedSkillRevision(name: string, modelInvocable = true) {
      const catalog = current.getStore()?.catalog;
      return catalog && !catalog.changed.aborted
        ? catalog.entries.find(
            (skill) =>
              skill.name === name && skill.modelInvocable === modelInvocable,
          )?.revision
        : undefined;
    },
    skillDiscoveryChanged() {
      const claim = current.getStore();
      return Boolean(
        claim?.firstCatalogChange?.aborted || claim?.catalog?.changed.aborted,
      );
    },
    async readCurrent(
      routedAgent: Agent,
      signal: AbortSignal,
      options?: { allowRetiredScope?: boolean },
    ) {
      signal.throwIfAborted();
      const agent = nativeAgent(routedAgent);
      const claim = turns.get(agent);
      if (!claim) return;
      const scope = liveScope(claim.scope);
      if (!scope) {
        if (options?.allowRetiredScope && claim.scope?.abort.signal.aborted)
          return;
        throw unavailable();
      }
      const catalog = await scope.current(async () => {
        await scope.skills.whenStable(signal);
        if (claim.catalog && !claim.catalog.changed.aborted)
          return claim.catalog;
        const { result, changed } = await scope.skills.readObserved(
          { kind: 'list', history: true },
          signal,
        );
        await scope.skills.whenStable(signal);
        if (result.kind === 'catalog' && result.fence && !changed.aborted)
          return { entries: result.entries, changed, fence: result.fence };
      }, signal);
      if (
        !liveScope(scope) ||
        turns.get(agent) !== claim ||
        !catalog ||
        catalog.changed.aborted
      )
        throw unavailable();
      claim.catalog = catalog;
      return catalog;
    },
  };
}

const source = {
  provider: 'allrice-capabilities',
  source: 'allrice-managed',
  resourceBase: opaque,
};
