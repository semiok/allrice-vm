import { createHash } from 'node:crypto';
import type {} from '@allrice/d-entry-principal/host';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Context } from '@deepseek-ai/cordis';
import type { ContentBlock, GenerateOptions } from '@deepseek-ai/dsh-llm';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type { renderSkillContent } from '@deepseek-ai/dsh-skill';
import type {
  ToolDispatchExecution,
  ToolExecutionResult,
} from '@deepseek-ai/dsh-tools';
import {
  managedSkillProvider,
  needsLiveSkillProof,
  projectSkillHistory,
  readSkillHistory,
  readSkillLoadProof,
  skillHistorySource,
  type AppendSkillHistory,
} from './skill-history.js';

const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

type CommittedLoad = {
  revision: string;
  managed: boolean;
  content: string;
  messageId: string;
};
type TurnContext = {
  pending: Map<string, { name: string; revision?: string }>;
  committed: Map<string, CommittedLoad>;
};
type SkillLookup = { cwd: string; signal: AbortSignal; scope: Agent };
const newTurnContext = (): TurnContext => ({
  pending: new Map(),
  committed: new Map(),
});
const repeatMessage =
  '该技能已在当前上下文中且版本未变，请直接推进任务，勿重复加载。';

/** The native result proves a successful load. The final model projection
 * proves that its content was still supplied in this turn. */
export function installSkillLoadGuard(
  ctx: Context,
  render: typeof renderSkillContent,
  appendHistory?: AppendSkillHistory,
) {
  const turns = new WeakMap<Agent['session'], TurnContext>();
  const requests = new WeakMap<AbortSignal, GenerateOptions>();
  ctx.on(
    'session/event',
    (session, event) => {
      const current = turns.get(session);
      if (event.type === 'turn/end') {
        turns.delete(session);
      } else if (
        event.type === 'turn/start' ||
        (current &&
          (event.type === 'compaction/start' ||
            event.type === 'compaction/end' ||
            event.type === 'compaction/prune' ||
            (event.type === 'user/message' &&
              ['user', 'user-question-reply'].includes(
                event.data.source.kind,
              ))))
      ) {
        turns.set(session, newTurnContext());
      } else if (current && event.type === 'tool/result') {
        const { message, meta } = event.data;
        const pending = current.pending.get(message.toolCallId);
        if (!pending) return;
        current.pending.delete(message.toolCallId);
        if (message.isError) return;
        const managed = readSkillLoadProof(meta, pending.name);
        const revision = managed ?? pending.revision;
        if (revision)
          current.committed.set(pending.name, {
            revision,
            managed: !!managed,
            content: digest(message.content),
            messageId: message.id,
          });
      }
    },
    { global: true },
  );
  return {
    observeContext(request: GenerateOptions, signal?: AbortSignal) {
      if (signal && request.sessionId && !request.purpose)
        requests.set(signal, request);
    },
    async prepareHistory(request: GenerateOptions, signal: AbortSignal) {
      const id = request.sessionId as SessionId | undefined;
      if (!id) return { request };
      const agent = ctx.get('agents')?.get(id);
      const session = agent?.session;
      const events =
        session?.snapshotEvents() ??
        (await ctx.get('sessionController')?.inspect(id, signal))?.events;
      if (!events) throw Error('Native skill history is unavailable');
      const history = readSkillHistory(events);
      const allowed = new Set<string>();
      const principal = ctx.get('allricePrincipal')?.skills;
      const live =
        agent && needsLiveSkillProof(request, history)
          ? await principal?.readCurrent(agent, signal)
          : undefined;
      signal.throwIfAborted();
      for (const entry of live?.entries ?? []) {
        if (entry.modelInvocable)
          allowed.add(skillHistorySource(entry.name, entry.revision, 'model'));
        if (entry.userInvocable)
          allowed.add(skillHistorySource(entry.name, entry.revision, 'user'));
      }
      const projection = projectSkillHistory(
        request,
        history,
        allowed,
        session && appendHistory
          ? (proof) => appendHistory(session, proof)
          : undefined,
      );
      return {
        request: projection.request,
        ...(projection.exposesSkills && live && { revoked: live.changed }),
      };
    },
    /** Called only inside the employee tool guard, with live scoped authority. */
    async execute(
      exec: ToolDispatchExecution,
      invocation: AbortSignal,
      next: () => Promise<ToolExecutionResult>,
    ): Promise<ToolExecutionResult> {
      const { agent, arguments: args, signal } = exec;
      const request = requests.get(invocation);
      if (
        !agent ||
        exec.parent ||
        request?.sessionId !== agent.id ||
        !args ||
        typeof args !== 'object' ||
        !('name' in args) ||
        typeof args.name !== 'string'
      )
        return next();
      const { name } = args;
      let current = turns.get(agent.session);
      if (!current) {
        if (agent.status !== 'running') return next();
        current = newTurnContext();
        turns.set(agent.session, current);
      }
      const skills = ctx.get('skills');
      const workingDirectory = ctx.get('workingDirectory');
      if (!skills || !workingDirectory) return next();
      const sameContext = () => turns.get(agent.session) === current;
      const original = current.committed.get(name);
      const visible =
        original &&
        request.messages.find(
          (message) =>
            message.role === 'tool' && message.id === original.messageId,
        );
      let lookup: SkillLookup | undefined;
      if (original && visible && digest(visible.content) === original.content) {
        lookup = {
          cwd: await workingDirectory.ensure(agent, signal),
          signal,
          scope: agent,
        };
        const winner = (await skills.list(lookup)).find(
          (candidate) => candidate.name === name,
        );
        const revision =
          winner?.invocation.modelInvocable &&
          (original.managed
            ? winner.provider === managedSkillProvider &&
              ctx.get('allricePrincipal')?.skills.observedModelRevision(name)
            : winner.provider !== managedSkillProvider &&
              (await localRevision(name, lookup)));
        signal.throwIfAborted();
        if (sameContext() && revision === original.revision)
          return {
            isError: true,
            error: {
              message: repeatMessage,
              info: {
                name: 'SkillAlreadyLoaded',
                code: 'SKILL_ALREADY_LOADED',
              },
            },
            content: [{ type: 'text', text: repeatMessage }],
          };
        current.committed.delete(name);
      }
      const result = await next();
      if (result.isError || !sameContext()) return result;
      const value = result.value;
      if (!value || typeof value !== 'object' || Array.isArray(value))
        return result;
      if (value.provider === managedSkillProvider) {
        // The principal provider adds the exact revision from the native body
        // read to the durable result. No second body read is needed.
        current.pending.set(exec.callId, { name });
      } else {
        lookup ??= {
          cwd: await workingDirectory.ensure(agent, signal),
          signal,
          scope: agent,
        };
        const revision = await localRevision(name, lookup, result.content);
        if (revision && sameContext())
          current.pending.set(exec.callId, { name, revision });
      }
      return result;

      async function localRevision(
        name: string,
        lookup: SkillLookup,
        content?: ContentBlock[],
      ) {
        const definition = await skills!.get(name, lookup);
        if (
          !definition?.invocation.modelInvocable ||
          definition.provider === managedSkillProvider
        )
          return;
        try {
          if (
            content &&
            digest(content) !==
              digest([{ type: 'text', text: render(definition) }])
          )
            return;
          return digest(definition);
        } catch {
          // Native provider metadata can be opaque. Leave the tool usable.
          return;
        }
      }
    },
  };
}
