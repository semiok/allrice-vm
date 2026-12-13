import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ToolExecution } from '@deepseek-ai/dsh-tools';
import {
  BUNDLED_SKILL_RANK,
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
    const parts: string[] = [];
    let offset = 0;
    for (;;) {
      const part = await this.read(
        { kind: 'body', name, revision, offset },
        signal,
      );
      if (part.kind !== 'body' || !part.content.length) return;
      parts.push(part.content);
      offset += part.content.length;
      if (offset > PRINCIPAL_SKILL_BODY_MAX_LENGTH) return;
      if (part.next === undefined) return parts.join('');
      if (part.next !== offset) return;
    }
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
        loads: Map<string, LoadedSkill>;
        catalog?: {
          entries: readonly PrincipalSkillSummary[];
          changed: AbortSignal;
        };
      }
    | undefined
  >();
  const turns = new WeakMap<Agent, { turn: number; scope: Scope }>();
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
        accepted && { scope: accepted, signal, page, loads },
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
          async list({ signal }) {
            const claim = current.getStore();
            const changed = claim?.scope.skills.revisionSignal();
            const result = await read({ kind: 'list' }, signal);
            if (claim && changed && result?.kind === 'catalog')
              claim.catalog = { entries: result.entries, changed };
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
        if (messages.length) {
          const inputs = messages.filter(
            ({ source }) => source.kind === 'user',
          );
          const id = inputs[0] && sourceScope(inputs[0]);
          const scope =
            id && inputs.every((message) => sourceScope(message) === id)
              ? bound(scopes.get(id))
              : undefined;
          if (scope) turns.set(agent, { scope, turn });
          else if (inputs.length) turns.delete(agent);
        }
        const claimed = turns.get(agent);
        const loads = new Map<string, LoadedSkill>();
        const decision = await run(
          claimed?.turn === turn ? claimed.scope : undefined,
          signal,
          next,
          false,
          agent,
          loads,
        );
        if (decision.kind === 'reject' || !loads.size) return decision;
        return {
          ...decision,
          messages: decision.messages.map((message) => {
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
                  source: { ...fact, allriceSkillRevision: loaded.revision },
                }
              : message;
          }),
        };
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
    async readCurrent(agent: Agent, signal: AbortSignal) {
      const claim = turns.get(agent);
      if (!claim) return;
      const unavailable = () => Error('暂时无法核对技能授权，请稍后继续对话。');
      for (let attempt = 0; attempt < 2; attempt++) {
        const scope = bound(claim.scope);
        if (!scope || turns.get(agent) !== claim) throw unavailable();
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
        )
          return { entries: result.entries, changed, fence: result.fence };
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
