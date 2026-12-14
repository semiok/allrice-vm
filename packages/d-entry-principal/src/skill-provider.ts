import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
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
  type PrincipalSkillRead,
  type PrincipalSkillResult,
  type PrincipalSkillSummary,
  type ScopeFrame,
} from './types.js';

type SkillNotice = Extract<ScopeFrame, { type: 'skill-read' | 'skill-cancel' }>;

export class PrincipalSkillClient {
  private changes = new AbortController();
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

  async read(command: PrincipalSkillRead, signal?: AbortSignal) {
    const active = signal
      ? AbortSignal.any([signal, this.lifetime])
      : this.lifetime;
    active.throwIfAborted();
    const id = randomUUID();
    return new Promise<PrincipalSkillResult>((resolve, reject) => {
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
        else resolve(result);
      });
      active.addEventListener('abort', cancel, { once: true });
      this.send({
        type: 'skill-read',
        scopeId: this.scopeId,
        id,
        read: command,
      });
    });
  }

  async readBody(name: string, revision: string, signal: AbortSignal) {
    const changed = this.revisionSignal();
    const result = await this.read({ kind: 'body', name, revision }, signal);
    if (!changed.aborted && result.kind === 'body') return result.content;
  }

  receive(
    command: Extract<
      PrincipalScopeCommand,
      { type: 'skill-result' | 'skills-changed' }
    >,
  ) {
    if (command.type === 'skills-changed') {
      this.changes.abort(new Error('Principal skill catalog changed'));
      this.changes = new AbortController();
      this.invalidate();
    } else this.reads.get(command.id)?.(command.result);
  }
}

type Scope = Readonly<{
  issue: DEntryScopeIssue;
  active: boolean;
  abort: AbortController;
  skills: PrincipalSkillClient;
}>;

const opaque = {
  kind: 'opaque' as const,
  description: 'AllRice instruction-only Skill',
};

type LoadedSkill = { revision: string; content: string };
type CatalogProof = {
  entries: readonly PrincipalSkillSummary[];
  changed: AbortSignal;
  fence: string;
};

function sourceScope(message: {
  source: { kind: string };
}): string | undefined {
  const source = message.source;
  if (
    source.kind !== 'user' ||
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
        catalog?: {
          entries: readonly PrincipalSkillSummary[];
          changed: AbortSignal;
          cwd?: string;
        };
      }
    | undefined
  >();
  const turns = new WeakMap<
    Agent,
    { turn: number; scope?: Scope; catalog?: CatalogProof }
  >();
  const completedLoads = new WeakMap<
    ToolExecution,
    LoadedSkill & { name: string }
  >();
  let registry: SkillProviderControl | undefined;
  const discovery = new Map<Agent | undefined, Promise<void>>();
  const invalidate = () => registry?.invalidate();
  const bound = (scope: Scope | undefined) =>
    scope?.active &&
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
    const previous = agent
      ? [discovery.get(agent), discovery.get(undefined)]
      : [...discovery.values()];
    let release!: () => void;
    const joined = new Promise<void>((done) => (release = done));
    discovery.set(agent, joined);
    await Promise.all(previous);
    try {
      signal.throwIfAborted();
      invalidate();
      const accepted = bound(scope);
      return await current.run(
        accepted && { scope: accepted, signal, page, agent, loads },
        next,
      );
    } finally {
      try {
        invalidate();
      } finally {
        if (discovery.get(agent) === joined) discovery.delete(agent);
        release();
      }
    }
  };
  const read = (request: PrincipalSkillRead, signal?: AbortSignal) => {
    const claim = current.getStore();
    if (!claim || !bound(claim.scope)) return;
    return claim.scope.skills.read(
      request.kind === 'list' && claim.page
        ? { kind: 'list', page: true }
        : request,
      signal ? AbortSignal.any([claim.signal, signal]) : claim.signal,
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
            const changed = claim?.scope.skills.revisionSignal();
            const result = await read({ kind: 'list', history: true }, signal);
            if (claim && changed && result?.kind === 'catalog') {
              claim.firstCatalogChange ??= changed;
              claim.catalog = { entries: result.entries, changed, cwd };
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
              !bound(claim.scope) ||
              typeof candidate.locator !== 'string'
            )
              return;
            const content = await claim.scope.skills.readBody(
              candidate.name,
              candidate.locator,
              signal ? AbortSignal.any([claim.signal, signal]) : claim.signal,
            );
            if (content !== undefined) {
              const { name, description, whenToUse, invocation } = candidate;
              claim.loads.set(name, { revision: candidate.locator, content });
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
    target.on(
      'agent/pre-step',
      async ({ agent, messages, turn, signal }, next) => {
        if (turns.get(agent)?.turn !== turn) turns.delete(agent);
        const inputs = messages.filter(({ source }) => source.kind === 'user');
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
            const scopeId = sourceScope(message);
            const scope = scopeId ? bound(scopes.get(scopeId)) : undefined;
            const rootId =
              scope?.issue.access === 'execute'
                ? scope.issue.root.nativeSessionId
                : undefined;
            const rootAgent = rootId && target.agents.get(rootId as SessionId);
            // A principal carried by a native input is usable by its exact
            // recipient or a DSH-owned child of that recipient. A delegated
            // employee has a separate root and must present its own input.
            if (
              rootId === agent.id ||
              (rootAgent && target.agents.isOwnedBy(agent.id, rootAgent))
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
              return bound(existing);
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
              if (claim?.firstCatalogChange?.aborted)
                throw Error('暂时无法核对技能授权，请稍后继续对话。');
            };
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
              if (fresh && !verified)
                throw Error('暂时无法核对技能授权，请稍后继续对话。');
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
          agent ? turns.get(agent)?.scope : undefined,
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
        completedLoads.set(exec, { name: value.name, ...loaded });
        return result;
      },
      { prepend: true },
    );
  });
  return {
    invalidate,
    run,
    takeToolLoad(exec: ToolExecution) {
      const loaded = completedLoads.get(exec);
      completedLoads.delete(exec);
      return loaded;
    },
    observedModelRevision(name: string) {
      const catalog = current.getStore()?.catalog;
      return catalog && !catalog.changed.aborted
        ? catalog.entries.find(
            (skill) => skill.name === name && skill.modelInvocable,
          )?.revision
        : undefined;
    },
    observedSkillAvailability(name: string) {
      const catalog = current.getStore()?.catalog;
      if (!catalog || catalog.changed.aborted) return;
      return (
        catalog.entries.find(
          (skill) => skill.name === name && skill.modelInvocable,
        )?.revision ?? 'missing'
      );
    },
    async readCurrent(agent: Agent, signal: AbortSignal) {
      const claim = turns.get(agent);
      if (!claim) return;
      const unavailable = () => Error('暂时无法核对技能授权，请稍后继续对话。');
      for (let attempt = 0; attempt < 2; attempt++) {
        const scope = bound(claim.scope);
        if (!scope || turns.get(agent) !== claim) throw unavailable();
        if (claim.catalog && !claim.catalog.changed.aborted)
          return claim.catalog;
        const changed = scope.skills.revisionSignal();
        const result = await scope.skills.read(
          { kind: 'list', history: true },
          signal,
        );
        if (
          result.kind === 'catalog' &&
          result.fence &&
          !changed.aborted &&
          bound(scope) &&
          turns.get(agent) === claim
        ) {
          claim.catalog = {
            entries: result.entries,
            changed,
            fence: result.fence,
          };
          return claim.catalog;
        }
        if (attempt === 0) await delay(75, undefined, { signal });
      }
      throw unavailable();
    },
  };
}

const source = {
  provider: 'allrice-capabilities',
  source: 'allrice-managed',
  resourceBase: opaque,
};
